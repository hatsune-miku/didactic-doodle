import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

import { FmsDatabase } from './db.mjs'
import { createEventStreams } from './events.mjs'
import { mediaTools, supportsFrames } from './frames.mjs'
import { handleMcpRequest } from './mcp.mjs'
import { createMedia } from './media.mjs'
import { buildPostRichText, extractMessageImages, parseIngestPayload } from './parser.mjs'
import { createReactions } from './reactions.mjs'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
const UI_HTML_PATH = path.join(MODULE_DIR, 'ui.html')
const MAX_BODY_BYTES = 16 * 1024 * 1024
const MAX_CARD_JSON_BYTES = 256 * 1024
const DEFAULT_RATE_LIMIT_WINDOW_MS = 30 * 1000
const DEFAULT_RATE_LIMIT_MAX = 600
const DEFAULT_WRITE_RATE_LIMIT_WINDOW_MS = 60 * 1000
const DEFAULT_WRITE_RATE_LIMIT_MAX = 100
const SYNC_TASK_STALE_MS = 60 * 1000
const BRIDGE_ACTION_TIMEOUT_MS = 15 * 1000
// 飞书侧取任务的请求最多挂起这么久：期间有任务立即返回，没有则到时返回空列表
const BRIDGE_POLL_MAX_WAIT_MS = 25 * 1000
// 最近一次见到桥接后，这么久内仍算在线
const BRIDGE_ONLINE_WINDOW_MS = 15 * 1000
const IMAGE_FETCH_TIMEOUT_MS = 30 * 1000
const MAX_IMAGE_CACHE_FILES = 200
const SERVER_VERSION = '0.17.0'
const SUBSCRIPTION_STALE_MS = 60000
const SUBSCRIPTION_EVENTS = {
  5065: 'PUSH_MESSAGES_V2',
  5000: 'PUSH_MESSAGES',
  5011: 'PUSH_DOWNLOAD_FILE',
  5090: 'PUSH_MESSAGE_REACTIONS',
  5028: 'PUSH_THREADS',
  5069: 'PUSH_THREADS_TO_INDIVIDUAL_TAB',
  5070: 'PUSH_MESSAGES_TO_INDIVIDUAL_TAB',
  2542: 'PUSH_FEED_ENTITY',
  5130: 'PUSH_FEED_ENTITY_PREVIEWS',
  5003: 'PUSH_CHATS',
  5066: 'PUSH_OFFLINE_UPDATED_CHATS',
  5002: 'PUSH_FEED_CARDS',
  5085: 'PUSH_PRELOAD_UPDATED_CHATS',
  32603: 'PUSH_CHAT_MESSAGE_CHANGED',
}
const BUILTIN_DEFAULT_CARD_APP_ID = 'cli_a7451669221f100d' // Miku 机器人 App ID
export const EXPECTED_BRIDGE_CAPABILITIES = [
  'feed_scan',
  'backfill_chat',
  'sync_chatters',
  'list_bots',
  'invite_bot',
  'send_card',
  'send_card_topic',
  'fetch_image',
  'avatars',
  'fetch_attachment',
  'reactions',
]
const MEDIA_TASKS = new Set(['avatars', 'fetch_attachment'])
// 桥接约定：游标不大于 1 时从会话最新的消息开始读。对外只提供 latest 参数，不暴露这个约定。
const BACKFILL_FROM_LATEST = 1
const LEGACY_BRIDGE_CAPABILITIES = ['backfill_chat', 'sync_chatters']

// 1001/2003 的 CARD 通道只保留 v1 富文本，直接发送 7004 的 jsonBody 会得到空卡片。
// 只转换可表达的内容，避免丢失操作按钮、图片等元素后仍然报发送成功。
function buildTopicCardBody(card, db) {
  const elements = card.body?.elements ?? card.elements
  function checkElements(items) {
    if (!Array.isArray(items)) throw new Error('话题卡片缺少正文 elements')
    for (const item of items) {
      if (item?.tag === 'note') checkElements(item.elements)
      else if (item?.tag === 'column_set' && Array.isArray(item.columns)) {
        for (const column of item.columns) checkElements(column.elements)
      } else if (!['markdown', 'div', 'plain_text', 'lark_md', 'text', 'hr'].includes(item?.tag) || item.extra) {
        throw new Error(`话题卡片无法保留组件 ${item?.tag || 'unknown'} 或附加操作，未发送`)
      }
    }
  }
  checkElements(elements)
  if (card.card_link || card.behaviors?.length) throw new Error('话题卡片不支持整卡跳转，未发送')
  const title = card.header?.title?.content || card.header?.title
  const body =
    typeof title === 'string' && title.trim() ? [{ tag: 'plain_text', content: title }, ...elements] : elements
  const { richText } = buildPostRichText({
    card: { elements: body },
    resolveUserName: (id) => db.getChatterDisplayName(id),
  })
  if (!richText.innerText.trim()) throw new Error('话题卡片正文不能为空')
  if (Buffer.byteLength(JSON.stringify(richText), 'utf8') > MAX_CARD_JSON_BYTES) {
    throw new Error('话题卡片转换后正文过长，请精简内容')
  }
  return richText
}

function detectImageContentType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return ''
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif'
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp'
  }
  return ''
}

function createSlidingWindowLimiter(windowMs, maxRequests) {
  const buckets = new Map()
  return function check(key) {
    const now = Date.now()
    const cutoff = now - windowMs
    let timestamps = buckets.get(key)
    if (!timestamps) {
      timestamps = []
      buckets.set(key, timestamps)
    }
    while (timestamps.length > 0 && timestamps[0] <= cutoff) {
      timestamps.shift()
    }
    if (timestamps.length >= maxRequests) {
      const oldest = timestamps[0]
      const retryAfterMs = Math.max(1000, oldest + windowMs - now)
      return {
        allowed: false,
        limit: maxRequests,
        remaining: 0,
        resetEpochSec: Math.ceil((oldest + windowMs) / 1000),
        retryAfterSec: Math.ceil(retryAfterMs / 1000),
      }
    }
    timestamps.push(now)
    // 清理长期不活跃的桶，防止内存堆积
    if (buckets.size > 200) {
      for (const [k, list] of buckets.entries()) {
        if (list.length === 0 || list[list.length - 1] <= cutoff) {
          buckets.delete(k)
        }
      }
    }
    return {
      allowed: true,
      limit: maxRequests,
      remaining: Math.max(0, maxRequests - timestamps.length),
      resetEpochSec: Math.ceil((timestamps[0] + windowMs) / 1000),
      retryAfterSec: 0,
    }
  }
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) {
    return false
  }
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ba.length !== bb.length) {
    return false
  }
  return crypto.timingSafeEqual(ba, bb)
}

// /health 公开可读，只保留固定事件的状态、计数和时间，不透传 SDK 异常或推送内容。
function parseSubscriptionReport(body) {
  function counter(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : 0
  }
  const startedAt = counter(body?.startedAt)
  if (!startedAt || !body?.events || typeof body.events !== 'object' || Array.isArray(body.events)) {
    throw new Error('Invalid subscription report')
  }
  const events = {}
  let registered = 0
  for (const [id, name] of Object.entries(SUBSCRIPTION_EVENTS)) {
    const row = body.events[id] || {}
    const status = ['waiting', 'pending', 'registered', 'failed'].includes(row.status) ? row.status : 'unknown'
    if (status === 'registered') registered++
    events[id] = {
      name,
      status,
      attempts: counter(row.attempts),
      failures: counter(row.failures),
      lastAttemptAt: counter(row.lastAttemptAt) || null,
      lastFailure: ['exception', 'rejected', 'refused', 'timeout'].includes(row.lastFailure) ? row.lastFailure : null,
      lastFailureAt: counter(row.lastFailureAt) || null,
      nextRetryAt: counter(row.nextRetryAt) || null,
      received: counter(row.received),
      lastEventAt: counter(row.lastEventAt) || null,
      handlerErrors: counter(row.handlerErrors),
    }
  }
  return { startedAt, reportedAt: Date.now(), registered, total: Object.keys(events).length, events }
}

function isAllowedIngestOrigin(origin) {
  if (!origin || origin === 'null') {
    return true
  }
  return origin.startsWith('file://') || origin.startsWith('native-resource://')
}

function ingestCorsHeaders(req) {
  const origin = req.headers.origin
  if (!isAllowedIngestOrigin(origin)) {
    return {}
  }
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-FMS-Ingest-Token',
    'Access-Control-Allow-Private-Network': 'true',
  }
}

function extractBearerOrHeaderToken(req) {
  const auth = req.headers.authorization || ''
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim()
  }
  const header = req.headers['x-fms-token']
  return typeof header === 'string' ? header.trim() : ''
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Payload too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('Invalid JSON'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = data === null ? '' : JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  })
  res.end(body)
}

// code 是给程序判断用的，error 是给人看的，措辞可能变。Node 自身的错误码（大写）不对外
function errorBody(err) {
  return {
    error: String(err?.message || err),
    ...(/^[a-z_]+$/.test(err?.code) ? { code: err.code } : {}),
    ...(err?.retryAfterSec ? { retryAfterSec: err.retryAfterSec } : {}),
  }
}

export function createFmsServer({
  port = 19533,
  host = '127.0.0.1',
  dataDir = path.join(process.cwd(), 'data'),
  dbPath,
  watchdog = { enabled: false, restarts: 0 },
  mediaCacheBytes,
  bridgeTimeoutMs = BRIDGE_ACTION_TIMEOUT_MS,
  ingestToken = '',
  adminToken = '',
  defaultCardAppId = process.env.FMS_DEFAULT_CARD_APP_ID ?? BUILTIN_DEFAULT_CARD_APP_ID,
  rateLimitWindowMs = DEFAULT_RATE_LIMIT_WINDOW_MS,
  rateLimitMax = DEFAULT_RATE_LIMIT_MAX,
  writeRateLimitWindowMs = DEFAULT_WRITE_RATE_LIMIT_WINDOW_MS,
  writeRateLimitMax = DEFAULT_WRITE_RATE_LIMIT_MAX,
} = {}) {
  const resolvedDbPath = dbPath || path.join(dataDir, 'fms.db')
  const db = new FmsDatabase(resolvedDbPath)
  const streams = createEventStreams(db)
  const effectiveIngestToken = ingestToken || crypto.randomBytes(24).toString('hex')
  const effectiveAdminToken = adminToken || effectiveIngestToken
  const startedAt = Date.now()
  const checkRateLimit = createSlidingWindowLimiter(rateLimitWindowMs, rateLimitMax)
  const checkWriteRateLimit = createSlidingWindowLimiter(writeRateLimitWindowMs, writeRateLimitMax)

  // 本地任务桥接：WebUI / REST / MCP 发起任务，由飞书侧注入脚本轮询执行
  let bridgeLastSeenAt = 0
  let bridgeVersion = null
  let bridgeCapabilities = null
  let subscriptionReport = null
  let feedScan = null
  const missingGroups = new Set()
  const tasks = []
  const taskWaiters = new Map()
  const inFlightIdempotencyKeys = new Set()
  const MAX_TASKS = 30
  // 正挂起等待任务的取任务请求（长轮询）。挂着的请求说明飞书侧此刻在线：
  // 飞书窗口在后台时计时器会被限流到每分钟一次，长轮询不靠计时器，所以不受影响
  const heldPolls = new Set()
  let stopping = false

  function isBridgeOnline() {
    return heldPolls.size > 0 || (bridgeLastSeenAt > 0 && Date.now() - bridgeLastSeenAt < BRIDGE_ONLINE_WINDOW_MS)
  }

  function getSubscriptionHealth() {
    if (!subscriptionReport) return { status: 'unknown' }
    const { reportedAt, registered, total } = subscriptionReport
    let status = registered === total ? 'ok' : 'degraded'
    if (Date.now() - reportedAt > SUBSCRIPTION_STALE_MS) status = 'stale'
    if (!isBridgeOnline()) status = 'offline'
    return { status, ...subscriptionReport }
  }

  function wakeHeldPolls() {
    for (const poll of [...heldPolls]) {
      poll.wake()
    }
  }

  function isBridgeOutdated() {
    if (!isBridgeOnline() || !Array.isArray(bridgeCapabilities)) {
      return false
    }
    return EXPECTED_BRIDGE_CAPABILITIES.some((cap) => !bridgeCapabilities.includes(cap))
  }

  // 管理本服务的程序（WAL 的服务面板）原样显示这些提示，不需要懂桥接版本
  function getNotices() {
    if (!isBridgeOutdated()) return []
    return [
      {
        tone: 'warning',
        text: `飞书侧补丁为旧版（${bridgeVersion || 'legacy'}），部分新接口不可用。请先同步源文件、重新应用 Mod 并重启飞书。`,
      },
    ]
  }

  function getEffectiveDefaultCardAppId() {
    const stored = db.getMeta('default_card_app_id')
    if (stored !== null && stored.trim()) {
      return stored.trim()
    }
    return String(defaultCardAppId || '').trim()
  }

  function enforceWritePermission(verified, action, { countRateLimit = true } = {}) {
    if (!verified || verified.scope !== 'write') {
      const err = new Error(
        `无写操作权限：当前 Access Token（${verified?.name || 'unknown'}）为只读令牌（scope=read），执行 ${action} 需要在 WAL 本地服务中签发可写令牌（scope=write）`
      )
      err.status = 403
      throw err
    }
    if (countRateLimit) {
      const writeRate = checkWriteRateLimit(`w:${verified.id}`)
      if (!writeRate.allowed) {
        const err = new Error(
          `Write rate limit exceeded: max ${writeRate.limit} write actions per ${Math.round(writeRateLimitWindowMs / 1000)} seconds`
        )
        err.status = 429
        err.code = 'rate_limited'
        err.retryAfterSec = writeRate.retryAfterSec
        err.jsonRpcCode = -32029
        throw err
      }
    }
  }

  function findTask(id) {
    return tasks.find((t) => t.id === id) || null
  }

  function pushTask(type, params) {
    const now = Date.now()
    const task = {
      id: crypto.randomUUID(),
      type,
      params,
      status: 'queued',
      fetchedMessages: 0,
      fetchedChatters: 0,
      reachedBeginning: false,
      result: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    }
    tasks.unshift(task)
    if (tasks.length > MAX_TASKS) {
      const index = tasks.findLastIndex((t) => !MEDIA_TASKS.has(t.type) && !taskWaiters.has(t.id) && t !== task)
      if (index >= 0) tasks.splice(index, 1)
    }
    wakeHeldPolls()
    return task
  }

  function notifyTaskWaiters(task) {
    if (task.status !== 'done' && task.status !== 'error') {
      return
    }
    const waiters = taskWaiters.get(task.id)
    if (waiters) {
      taskWaiters.delete(task.id)
      for (const resolve of waiters) {
        resolve(task)
      }
    }
  }

  function waitForTask(taskId, timeoutMs = 15000) {
    const existing = findTask(taskId)
    if (!existing || existing.status === 'done' || existing.status === 'error') {
      return Promise.resolve(existing)
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const list = taskWaiters.get(taskId)
        if (list) {
          const next = list.filter((fn) => fn !== done)
          if (next.length > 0) taskWaiters.set(taskId, next)
          else taskWaiters.delete(taskId)
        }
        resolve(findTask(taskId))
      }, timeoutMs)
      const done = (task) => {
        clearTimeout(timer)
        resolve(task)
      }
      const list = taskWaiters.get(taskId) || []
      list.push(done)
      taskWaiters.set(taskId, list)
    })
  }

  function findActiveSyncTask() {
    const now = Date.now()
    for (const task of tasks) {
      if (task.status === 'queued' || task.status === 'dispatched' || task.status === 'running') {
        if (now - task.updatedAt > SYNC_TASK_STALE_MS) {
          task.status = 'error'
          task.error = 'Task expired'
          task.updatedAt = now
          notifyTaskWaiters(task)
          continue
        }
        if (task.type === 'backfill_chat' || task.type === 'sync_chatters') {
          return task
        }
      }
    }
    return null
  }

  function assertNoActiveSync() {
    const active = findActiveSyncTask()
    if (!active) return
    const err = new Error(`A sync task (${active.type}) is already in progress; please wait until it finishes`)
    err.status = 429
    err.code = 'sync_busy'
    throw err
  }

  function validateSingleId(value, label) {
    if (typeof value !== 'string') {
      const err = new Error(`${label} must be a single ID string`)
      err.status = 400
      throw err
    }
    const id = value.trim()
    if (!id || /[\s,;|*]/.test(id)) {
      const err = new Error(`${label} must be a single valid ID`)
      err.status = 400
      throw err
    }
    return id
  }

  function assertBridgeOnline() {
    if (!isBridgeOnline()) {
      const err = new Error('Feishu client bridge is offline; please ensure Feishu is running with the updated FMS Mod')
      err.status = 503
      throw err
    }
  }

  function makeOutdatedBridgeError(type) {
    const ver = bridgeVersion || 'legacy (<0.5.0)'
    const err = new Error(
      `飞书侧 FMS 补丁为旧版（当前 ${ver}，不支持 ${type}），请在 WAL 中同步或重新导入最新 wal-mod-fms.yaml、重新应用补丁并重启飞书`
    )
    err.status = 426
    return err
  }

  async function executeBridgeAction(type, params, timeoutMs = bridgeTimeoutMs) {
    assertBridgeOnline()
    if (type === 'send_card_topic' && !bridgeCapabilities?.includes(type)) {
      const err = new Error('当前飞书桥接不支持话题卡片（send_card_topic），未发送。请重新应用 FMS 并重启飞书')
      err.status = 502
      throw err
    }
    if ((type === 'reactions' || Array.isArray(bridgeCapabilities)) && !bridgeCapabilities?.includes(type)) {
      throw makeOutdatedBridgeError(type)
    }
    const task = pushTask(type, params)
    // 部分客户端漏报 5011。只在服务生成的路径已出现完整文件时补足完成信号。
    let observe
    if (type === 'fetch_attachment' && params.expectedSize > 0) {
      observe = (stat) => {
        if (task.status !== 'dispatched' || !stat.isFile() || stat.size !== params.expectedSize) return
        task.status = 'done'
        notifyTaskWaiters(task)
      }
      fs.watchFile(params.outputPath, { interval: 500, persistent: false }, observe)
    }
    const finalTask = await waitForTask(task.id, timeoutMs)
    if (observe) fs.unwatchFile(params.outputPath, observe)
    if (MEDIA_TASKS.has(type) || type === 'reactions') {
      const index = tasks.indexOf(task)
      if (index !== -1) tasks.splice(index, 1)
    }
    if (!finalTask || (finalTask.status !== 'done' && finalTask.status !== 'error')) {
      const err = new Error(`Timed out waiting for Feishu bridge (${type})`)
      err.status = 504
      if (type === 'reactions' && ['create', 'delete'].includes(params.operation) && task.status !== 'queued') {
        err.unconfirmed = true
        err.message = '表情回应操作超时，请刷新消息核实结果'
      }
      if (task.status === 'queued') {
        // 已经没有人等这个结果，留在队列里会在飞书重新连上后被执行
        task.status = 'error'
        task.error = err.message
      } else if ((type === 'send_card' || type === 'send_card_topic') && !params.dryRun) {
        err.message = '卡片投递超时，结果未知，请先在飞书核实，勿重复发送'
        err.unconfirmed = true
      }
      throw err
    }
    if (finalTask.status === 'error') {
      const msg = String(finalTask.error || `Feishu bridge action failed (${type})`)
      if (msg.includes('Unsupported task:')) {
        throw makeOutdatedBridgeError(type)
      }
      const err = new Error(msg)
      err.status = 502
      err.taskResult = finalTask.result || null
      if (finalTask.result?.deliveryUnconfirmed) err.unconfirmed = true
      throw err
    }
    return { taskId: finalTask.id, ...(finalTask.result || {}) }
  }

  const media = createMedia({ db, executeBridgeAction, sendJson, cacheBytes: mediaCacheBytes })
  const reactions = createReactions({
    db,
    executeBridgeAction,
    enforceWritePermission,
    getBridgeInfo: () => syncController.getBridgeInfo(),
  })
  function features() {
    const supported = [...media.features, 'events', 'edits', 'stickers', 'backfill_latest']
    if (bridgeCapabilities?.includes('reactions')) supported.push('reactions')
    return supported
  }
  const syncController = {
    reactions,
    getAttachment: media.mcp,
    isBridgeOnline,
    getBridgeInfo: () => ({
      online: isBridgeOnline(),
      lastSeenAt: bridgeLastSeenAt || null,
      heldPolls: heldPolls.size,
      version: bridgeVersion,
      capabilities: bridgeCapabilities,
      outdated: isBridgeOutdated(),
    }),
    getBridgeLastSeenAt: () => bridgeLastSeenAt || null,
    listTasks: () => tasks.filter((task) => !MEDIA_TASKS.has(task.type)).slice(0, 20),
    getTask: (id) => {
      const task = findTask(id)
      return MEDIA_TASKS.has(task?.type) ? null : task
    },
    enqueueBackfillChat({ chatId, count = 50, beforePosition = null, latest = false } = {}) {
      if (typeof chatId !== 'string') {
        throw new Error('chatId must be a single chat ID string')
      }
      const id = chatId.trim()
      if (!id || /[\s,;|*]/.test(id)) {
        throw new Error('chatId must be a single valid chat ID')
      }
      assertNoActiveSync()
      const safeCount = Math.min(Math.max(Number(count) || 50, 1), 200)
      const explicitPos =
        beforePosition !== null && beforePosition !== undefined && beforePosition !== '' ? Number(beforePosition) : null
      let startPos = Number.isFinite(explicitPos) && explicitPos > 0 ? explicitPos : db.getChatMinPosition(id)
      if (latest === true) startPos = BACKFILL_FROM_LATEST
      return pushTask('backfill_chat', {
        chatId: id,
        count: safeCount,
        beforePosition: startPos,
      })
    },
    enqueueSyncChatters({ chatterIds } = {}) {
      assertNoActiveSync()
      const list =
        Array.isArray(chatterIds) && chatterIds.length > 0
          ? [...new Set(chatterIds.map((x) => String(x).trim()).filter(Boolean))].slice(0, 200)
          : db.listUnnamedSenderIds(150)
      if (list.length === 0) {
        return null
      }
      return pushTask('sync_chatters', { chatterIds: list })
    },
    async listBots({ q = '', offset = 0, count = 20, timeoutMs = bridgeTimeoutMs } = {}) {
      const safeOffset = Math.max(Number(offset) || 0, 0)
      const safeCount = Math.min(Math.max(Number(count) || 20, 1), 50)
      const cleanQ = String(q || '').trim()
      return executeBridgeAction('list_bots', { q: cleanQ, offset: safeOffset, count: safeCount }, timeoutMs)
    },
    async inviteBot({ chatId, botId, botIds, verifiedToken = null, timeoutMs = bridgeTimeoutMs } = {}) {
      if (verifiedToken) {
        enforceWritePermission(verifiedToken, 'invite_bot')
      }
      const id = validateSingleId(chatId, 'chatId')
      const rawList = Array.isArray(botIds) ? botIds : botId !== undefined ? [botId] : []
      const cleaned = [...new Set(rawList.map((item) => validateSingleId(String(item), 'botId')))]
      if (cleaned.length === 0) {
        const err = new Error('At least one botId is required')
        err.status = 400
        throw err
      }
      if (cleaned.length > 10) {
        const err = new Error('At most 10 bots can be invited in a single request')
        err.status = 400
        throw err
      }
      const summary = `botIds=${cleaned.join(',')}`
      try {
        const result = await executeBridgeAction('invite_bot', { chatId: id, botIds: cleaned }, timeoutMs)
        db.recordWriteAudit({
          tokenId: verifiedToken?.id,
          tokenName: verifiedToken?.name,
          tokenPrefix: verifiedToken?.tokenPrefix,
          action: 'invite_bot',
          targetChatId: id,
          summary: `${summary} newlyAdded=${(result.newlyAdded || []).join(',')} alreadyInChat=${(result.alreadyInChat || []).join(',')}`,
          status: 'ok',
        })
        return result
      } catch (err) {
        db.recordWriteAudit({
          tokenId: verifiedToken?.id,
          tokenName: verifiedToken?.name,
          tokenPrefix: verifiedToken?.tokenPrefix,
          action: 'invite_bot',
          targetChatId: id,
          summary,
          status: 'error',
          error: String(err?.message || err),
        })
        throw err
      }
    },
    async sendCard({
      chatId,
      threadId,
      card,
      cardContent,
      text,
      markdown,
      appId,
      dryRun = false,
      idempotencyKey = '',
      verifiedToken = null,
      timeoutMs = bridgeTimeoutMs,
    } = {}) {
      const id = validateSingleId(chatId, 'chatId')
      const target = { chatId: id }
      if (threadId !== undefined) {
        target.threadId = validateSingleId(threadId, 'threadId')
        if (!/^[1-9]\d*$/.test(target.threadId)) {
          const err = new Error('threadId 必须是话题首条消息的数字 ID 字符串')
          err.status = 400
          throw err
        }
      }
      const cleanIdemKey = String(idempotencyKey || '').trim()
      if (cleanIdemKey.length > 128) {
        const err = new Error('idempotencyKey exceeds 128 characters limit')
        err.status = 400
        throw err
      }
      const rawCard = card !== undefined ? card : cardContent
      const rawText = typeof text === 'string' ? text.trim() : typeof markdown === 'string' ? markdown.trim() : ''
      let parsedCardObj = null
      if (rawCard !== undefined && rawCard !== null && rawCard !== '') {
        if (typeof rawCard === 'string') {
          const trimmed = rawCard.trim()
          if (!trimmed) {
            const err = new Error('card JSON string cannot be empty')
            err.status = 400
            throw err
          }
          try {
            const parsed = JSON.parse(trimmed)
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              throw new Error('must be a JSON object')
            }
            parsedCardObj = parsed
          } catch (parseErr) {
            const err = new Error(`Invalid card JSON: ${String(parseErr?.message || parseErr)}`)
            err.status = 400
            throw err
          }
        } else if (rawCard && typeof rawCard === 'object' && !Array.isArray(rawCard)) {
          parsedCardObj = rawCard
        } else {
          const err = new Error('card must be a JSON object or JSON string')
          err.status = 400
          throw err
        }
      } else if (rawText) {
        // 素净卡片快捷入参：不自动添加 header 标题，使用 div + lark_md
        parsedCardObj = {
          elements: [{ tag: 'div', text: { tag: 'lark_md', content: rawText } }],
        }
      } else {
        const err = new Error('card (or text) must be provided')
        err.status = 400
        throw err
      }

      // 飞书 7004 CARD_JSON_TO_PB (tt.sendMessageCard) 要求外层必须有 { msg_type: "interactive", card: {...} } 信封，
      // 否则飞书会静默丢弃全部正文只剩底部应用脚标；此处自动补齐信封且绝不自行添加 header 标题
      const envelope =
        parsedCardObj.msg_type === 'interactive' && parsedCardObj.card && typeof parsedCardObj.card === 'object'
          ? parsedCardObj
          : {
              msg_type: 'interactive',
              update_multi: false,
              card: parsedCardObj,
            }
      const innerCard = envelope.card && typeof envelope.card === 'object' ? envelope.card : parsedCardObj
      const cardTitle = String(innerCard?.header?.title?.content || innerCard?.header?.title || '').trim()
      const cardJson = JSON.stringify(envelope)

      if (Buffer.byteLength(cardJson, 'utf8') > MAX_CARD_JSON_BYTES) {
        const err = new Error(`card JSON exceeds ${MAX_CARD_JSON_BYTES} bytes limit`)
        err.status = 400
        throw err
      }
      const effectiveAppId =
        String(appId !== undefined && appId !== null ? appId : '').trim() || getEffectiveDefaultCardAppId()
      if (!effectiveAppId) {
        const err = new Error(
          '缺少 appId：飞书 7004 CARD_JSON_TO_PB 强制校验应用 appId（cli_xxx）。请在请求中传入 appId，或在 WAL 本地服务面板中配置默认 Card App ID（或设置环境变量 FMS_DEFAULT_CARD_APP_ID）'
        )
        err.status = 400
        throw err
      }

      // 校验写权限（先验权限再查幂等记录，避免只读令牌探测）
      if (verifiedToken) {
        enforceWritePermission(verifiedToken, 'send_card', { countRateLimit: false })
      }

      const requestHash = cleanIdemKey
        ? crypto
            .createHash('sha256')
            .update(JSON.stringify({ ...target, appId: effectiveAppId, cardJson, dryRun: Boolean(dryRun) }), 'utf8')
            .digest('hex')
        : ''
      if (cleanIdemKey) {
        const existing = db.getIdempotencyRecord(cleanIdemKey)
        if (existing) {
          if (existing.requestHash !== requestHash) {
            const err = new Error('idempotencyKey 已被用于不同的请求参数，请更换新的幂等键')
            err.status = 409
            throw err
          }
          if (existing.action === 'send_card_unconfirmed') {
            const err = new Error(existing.response.error)
            err.status = existing.response.status
            err.unconfirmed = true
            throw err
          }
          return { ...existing.response, idempotentReplay: true }
        }
        if (inFlightIdempotencyKeys.has(cleanIdemKey)) {
          const err = new Error('相同 idempotencyKey 的请求正在执行中，请勿并发重发')
          err.status = 409
          throw err
        }
      }

      const topicBody = target.threadId ? { richText: buildTopicCardBody(innerCard, db) } : {}
      if (verifiedToken) {
        enforceWritePermission(verifiedToken, 'send_card', { countRateLimit: true })
      }

      const summary = `appId=${effectiveAppId} dryRun=${Boolean(dryRun)}${target.threadId ? ` threadId=${target.threadId}` : ''}${cleanIdemKey ? ` idem=${cleanIdemKey}` : ''}${cardTitle ? ` title=${cardTitle}` : ''}`
      if (cleanIdemKey) inFlightIdempotencyKeys.add(cleanIdemKey)
      try {
        const result = await executeBridgeAction(
          target.threadId ? 'send_card_topic' : 'send_card',
          { ...target, ...topicBody, cardJson, appId: effectiveAppId, dryRun: Boolean(dryRun) },
          timeoutMs
        )
        if (
          target.threadId &&
          (result.chatId !== id ||
            result.threadId !== target.threadId ||
            result.dryRun !== Boolean(dryRun) ||
            (!dryRun && !result.messageId))
        ) {
          const err = new Error('飞书未确认目标话题，请先在飞书核实，勿重复发送')
          err.status = 502
          err.unconfirmed = !dryRun
          throw err
        }
        if (result.openChatId) {
          db.setChatOpenId(id, result.openChatId)
        }
        if (result.messageId && result.openMessageId) {
          db.setMessageOpenId(result.messageId, result.openMessageId)
        }
        if (cleanIdemKey) {
          db.saveIdempotencyRecord({
            key: cleanIdemKey,
            action: dryRun ? 'send_card_dry_run' : 'send_card',
            requestHash,
            response: result,
          })
        }
        db.recordWriteAudit({
          tokenId: verifiedToken?.id,
          tokenName: verifiedToken?.name,
          tokenPrefix: verifiedToken?.tokenPrefix,
          action: dryRun ? 'send_card_dry_run' : 'send_card',
          targetChatId: id,
          summary: `${summary}${result.openChatId ? ` openChatId=${result.openChatId}` : ''}${result.openMessageId ? ` openMessageId=${result.openMessageId}` : ''}`,
          status: 'ok',
        })
        return result
      } catch (err) {
        if (cleanIdemKey && !dryRun && err.unconfirmed) {
          db.saveIdempotencyRecord({
            key: cleanIdemKey,
            action: 'send_card_unconfirmed',
            requestHash,
            response: { status: err.status, error: err.message },
          })
        }
        if (err?.taskResult?.openChatId) {
          db.setChatOpenId(id, err.taskResult.openChatId)
        }
        db.recordWriteAudit({
          tokenId: verifiedToken?.id,
          tokenName: verifiedToken?.name,
          tokenPrefix: verifiedToken?.tokenPrefix,
          action: dryRun ? 'send_card_dry_run' : 'send_card',
          targetChatId: id,
          summary,
          status: 'error',
          error: String(err?.message || err),
        })
        throw err
      } finally {
        if (cleanIdemKey) inFlightIdempotencyKeys.delete(cleanIdemKey)
      }
    },
    async fetchImage({ messageId = '', candidates = [], cacheKey = '', timeoutMs = IMAGE_FETCH_TIMEOUT_MS } = {}) {
      const cleanCandidates = Array.isArray(candidates)
        ? candidates
            .map((c) => ({
              key: String(c?.key || '').trim(),
              fsUnit: String(c?.fsUnit || '').trim(),
              crypto: String(c?.crypto || '').trim(),
            }))
            .filter((c) => c.key)
        : []
      if (cleanCandidates.length === 0) {
        const err = new Error('Image has no downloadable key')
        err.status = 404
        throw err
      }

      const effectiveCacheKey = String(cacheKey || cleanCandidates[0].key)
      const cacheDir = db.dbPath !== ':memory:' ? path.join(path.dirname(db.dbPath), 'image-cache') : null
      const hashName = crypto.createHash('sha256').update(effectiveCacheKey, 'utf8').digest('hex')

      if (cacheDir) {
        for (const [ext, mime] of [
          ['png', 'image/png'],
          ['jpg', 'image/jpeg'],
        ]) {
          const p = path.join(cacheDir, `${hashName}.${ext}`)
          try {
            if (fs.existsSync(p)) {
              const buf = fs.readFileSync(p)
              if (buf.length > 0) {
                return { buffer: buf, contentType: detectImageContentType(buf) || mime, cached: true }
              }
            }
          } catch {}
        }
      }

      const result = await executeBridgeAction(
        'fetch_image',
        { messageId: String(messageId || ''), candidates: cleanCandidates },
        timeoutMs
      )

      let buf = null
      if (typeof result.base64 === 'string' && result.base64.length > 0) {
        buf = Buffer.from(result.base64, 'base64')
      } else if (typeof result.filePath === 'string' && result.filePath.trim()) {
        try {
          buf = fs.readFileSync(result.filePath.trim())
        } catch (readErr) {
          const err = new Error(`Failed to read fetched image file: ${String(readErr?.message || readErr)}`)
          err.status = 502
          throw err
        }
      }
      if (!buf || buf.length === 0) {
        const err = new Error('Feishu bridge returned empty image data')
        err.status = 502
        throw err
      }
      const detected = detectImageContentType(buf)
      const contentType = detected || String(result.contentType || 'image/png')

      if (cacheDir && (contentType === 'image/png' || contentType === 'image/jpeg')) {
        try {
          fs.mkdirSync(cacheDir, { recursive: true })
          const ext = contentType === 'image/jpeg' ? 'jpg' : 'png'
          fs.writeFileSync(path.join(cacheDir, `${hashName}.${ext}`), buf)
          // 超过上限时按修改时间清理最旧缓存
          const entries = fs.readdirSync(cacheDir)
          if (entries.length > MAX_IMAGE_CACHE_FILES) {
            const withStat = entries
              .map((name) => {
                const full = path.join(cacheDir, name)
                try {
                  return { full, mtimeMs: fs.statSync(full).mtimeMs }
                } catch {
                  return null
                }
              })
              .filter(Boolean)
              .sort((a, b) => a.mtimeMs - b.mtimeMs)
            const excess = withStat.length - MAX_IMAGE_CACHE_FILES
            for (let i = 0; i < excess; i++) {
              try {
                fs.unlinkSync(withStat[i].full)
              } catch {}
            }
          }
        } catch {}
      }

      return { buffer: buf, contentType, cached: false }
    },
    waitForTask,
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${host}:${port}`)
    const pathname = url.pathname

    // 1. Ingest / Bridge CORS 预检（仅放行飞书 WebView 来源）
    if (req.method === 'OPTIONS' && (pathname === '/ingest' || pathname.startsWith('/bridge/'))) {
      const cors = ingestCorsHeaders(req)
      if (Object.keys(cors).length === 0) {
        sendJson(res, 403, { error: 'Origin not allowed' })
        return
      }
      res.writeHead(204, cors)
      res.end()
      return
    }

    // 1.5 内置数据检视 WebUI（静态页面不含任何聊天数据，登录后通过 Access Token 调 /api/*）
    if (req.method === 'GET' && (pathname === '/' || pathname === '/ui' || pathname === '/ui/')) {
      try {
        const html = fs.readFileSync(UI_HTML_PATH, 'utf8')
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': Buffer.byteLength(html),
          'Cache-Control': 'no-store',
        })
        res.end(html)
      } catch (err) {
        sendJson(res, 500, { error: `Failed to load WebUI: ${String(err?.message || err)}` })
      }
      return
    }

    // 2. 健康检查（不含敏感聊天数据）
    if (req.method === 'GET' && pathname === '/health') {
      try {
        sendJson(res, 200, {
          ok: true,
          service: 'feishu-message-server',
          version: SERVER_VERSION,
          watchdog,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          runtime: { platform: process.platform, arch: process.arch, node: process.versions.node, ...mediaTools() },
          bridgeOnline: isBridgeOnline(),
          bridgeVersion,
          bridgeCapabilities: bridgeCapabilities || [],
          features: features(),
          bridgeOutdated: isBridgeOutdated(),
          notices: getNotices(),
          subscriptions: getSubscriptionHealth(),
          feedScan,
          currentUserId: db.getCurrentUser()?.userId || null,
          latestSeq: db.getLatestSeq(),
          defaultCardAppIdConfigured: Boolean(getEffectiveDefaultCardAppId()),
          stats: db.getHealthStats(),
        })
      } catch (err) {
        console.error('[FMS] health check failed', err.code || err.name)
        sendJson(res, 503, { ok: false, service: 'feishu-message-server', error: 'Health check failed' })
      }
      return
    }

    // 2.5 飞书侧只读任务桥接端点（需 X-FMS-Ingest-Token）
    if (pathname.startsWith('/bridge/')) {
      const cors = ingestCorsHeaders(req)
      if (Object.keys(cors).length === 0) {
        sendJson(res, 403, { error: 'Origin not allowed' })
        return
      }
      const token = String(req.headers['x-fms-ingest-token'] || '')
      if (!safeEqual(token, effectiveIngestToken)) {
        sendJson(res, 401, { error: 'Invalid ingest token' }, cors)
        return
      }
      // 即便 SDK 尚未就绪也能报告注册情况，诊断报告本身不代表可以执行桥接任务。
      if (req.method === 'POST' && pathname === '/bridge/subscriptions') {
        try {
          const report = parseSubscriptionReport(await readJsonBody(req))
          if (!subscriptionReport || report.startedAt >= subscriptionReport.startedAt) {
            subscriptionReport = report
          }
          sendJson(res, 200, { ok: true }, cors)
        } catch (err) {
          sendJson(res, 400, { error: String(err?.message || err) }, cors)
        }
        return
      }
      bridgeLastSeenAt = Date.now()

      // 扫描只提交会话索引，实际消息仍通过 /ingest 统一过滤、去重并写入。
      if (req.method === 'POST' && pathname === '/bridge/feed-scan') {
        try {
          const { groups, pages } = await readJsonBody(req)
          if (!Array.isArray(groups) || groups.length > 300 || !Number.isInteger(pages) || pages < 0 || pages > 10) {
            return sendJson(res, 400, { error: 'Invalid feed scan' }, cors)
          }
          const missing = db.getMissingGroupIds(groups)
          missingGroups.clear()
          for (const id of missing) missingGroups.add(id)
          feedScan = { scannedAt: Date.now(), pages, groups: groups.length, missing: missing.length, recovered: 0 }
          console.log(`[FMS] feed scan pages=${pages} groups=${groups.length} missing=${missing.length}`)
          sendJson(res, 200, { missing }, cors)
        } catch (err) {
          sendJson(res, 400, { error: String(err?.message || err) }, cors)
        }
        return
      }

      if (req.method === 'POST' && pathname === '/bridge/identity') {
        try {
          const body = await readJsonBody(req)
          const saved = db.setCurrentUser(body)
          if (!saved) {
            sendJson(res, 400, { error: 'userId is required' }, cors)
            return
          }
          sendJson(res, 200, { ok: true, user: saved }, cors)
        } catch (err) {
          sendJson(res, 400, { error: String(err?.message || err) }, cors)
        }
        return
      }

      if (req.method === 'GET' && pathname === '/bridge/tasks') {
        const reportedVersion = (url.searchParams.get('bridgeVersion') || '').trim()
        const reportedCaps = (url.searchParams.get('capabilities') || '').trim()
        bridgeVersion = reportedVersion || 'legacy (<0.5.0)'
        const pollCapabilities = reportedCaps
          ? reportedCaps
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : [...LEGACY_BRIDGE_CAPABILITIES]
        bridgeCapabilities = pollCapabilities
        // 新旧页面可能同时持有长轮询，新增任务只交给这次请求明确支持它的页面。
        const canDispatch = (task) =>
          task.status === 'queued' &&
          ((!MEDIA_TASKS.has(task.type) && task.type !== 'send_card_topic' && task.type !== 'reactions') ||
            pollCapabilities.includes(task.type))
        // wait>0：长轮询，没有排队任务时挂起，直到有任务、到时或飞书侧断开。
        // 要水位的请求（飞书侧启动时和每 5 分钟一次）立即返回，好让红点补收尽快用上
        const includeWatermarks = url.searchParams.get('includeWatermarks') === '1'
        const waitMs = Math.min(
          Math.max(Math.floor(Number(url.searchParams.get('wait')) || 0), 0),
          BRIDGE_POLL_MAX_WAIT_MS
        )
        if (waitMs > 0 && !includeWatermarks && !tasks.some(canDispatch)) {
          await new Promise((resolve) => {
            const poll = { wake: finish }
            const timer = setTimeout(finish, waitMs)
            function finish() {
              clearTimeout(timer)
              heldPolls.delete(poll)
              res.off('close', finish)
              resolve()
            }
            heldPolls.add(poll)
            res.on('close', finish)
          })
          if (res.destroyed || res.writableEnded || req.socket?.destroyed) {
            return
          }
          bridgeLastSeenAt = Date.now()
        }
        const pending = []
        for (let i = tasks.length - 1; i >= 0; i--) {
          if (canDispatch(tasks[i])) {
            tasks[i].status = 'dispatched'
            tasks[i].updatedAt = Date.now()
            pending.push(tasks[i])
          }
        }
        const payload = {
          tasks: pending,
          wait: waitMs,
          feedScanEpoch: pollCapabilities.includes('feed_scan') ? startedAt : undefined,
          excludedChatIds: db.getExcludedChatIds(),
          topicChatIds: db.getTopicChatIds(),
        }
        if (includeWatermarks) {
          payload.chatWatermarks = db.getChatWatermarks(1000)
        }
        // 停服时放回的请求顺带断开连接，免得 close 等这条连接超时
        sendJson(res, 200, payload, stopping ? { ...cors, Connection: 'close' } : cors)
        return
      }

      // 原图和语音走二进制流，避免 base64 放大及普通 JSON 上报的 16 MB 限制。
      const upload = /^\/bridge\/tasks\/([a-f0-9-]+)\/bytes$/.exec(pathname)
      if (req.method === 'POST' && upload) {
        const task = findTask(upload[1])
        if (task?.type !== 'fetch_attachment' || task.status !== 'dispatched') {
          sendJson(res, 404, { error: 'No pending attachment' }, cors)
          return
        }
        task.status = 'running'
        try {
          await pipeline(req, fs.createWriteStream(task.params.outputPath, { flags: 'wx', mode: 0o600 }))
          task.status = 'done'
          sendJson(res, 200, { ok: true }, cors)
        } catch {
          task.status = 'error'
          task.error = 'Attachment upload failed'
          if (!res.destroyed) sendJson(res, 502, { error: task.error }, cors)
        }
        notifyTaskWaiters(task)
        return
      }

      if (req.method === 'POST' && pathname.startsWith('/bridge/tasks/') && pathname.endsWith('/report')) {
        const taskId = decodeURIComponent(pathname.slice('/bridge/tasks/'.length, -'/report'.length))
        const task = findTask(taskId)
        if (!task) {
          sendJson(res, 404, { error: 'Task not found' }, cors)
          return
        }
        try {
          const body = await readJsonBody(req)
          if (body.status && ['running', 'done', 'error'].includes(body.status)) {
            task.status = body.status
          }
          if (Number.isFinite(Number(body.fetchedMessages))) {
            task.fetchedMessages = Number(body.fetchedMessages)
          }
          if (Number.isFinite(Number(body.fetchedChatters))) {
            task.fetchedChatters = Number(body.fetchedChatters)
          }
          if (typeof body.reachedBeginning === 'boolean') {
            task.reachedBeginning = body.reachedBeginning
          }
          if (body.result !== undefined) {
            task.result = body.result
          }
          if (body.error !== undefined) {
            task.error = body.error ? String(body.error) : null
          }
          task.updatedAt = Date.now()
          notifyTaskWaiters(task)
          sendJson(res, 200, MEDIA_TASKS.has(task.type) ? { ok: true } : { ok: true, task }, cors)
        } catch (err) {
          sendJson(res, 400, { error: String(err?.message || err) }, cors)
        }
        return
      }

      sendJson(res, 404, { error: 'Not found' }, cors)
      return
    }

    // 3. 飞书采集写入端点（需 X-FMS-Ingest-Token）
    if (req.method === 'POST' && pathname === '/ingest') {
      const cors = ingestCorsHeaders(req)
      if (Object.keys(cors).length === 0) {
        sendJson(res, 403, { error: 'Origin not allowed' })
        return
      }
      const token = String(req.headers['x-fms-ingest-token'] || '')
      if (!safeEqual(token, effectiveIngestToken)) {
        sendJson(res, 401, { error: 'Invalid ingest token' }, cors)
        return
      }
      bridgeLastSeenAt = Date.now()
      try {
        const body = await readJsonBody(req)
        const parsed = parseIngestPayload(body)
        const written = db.upsertIngest(parsed)
        if (missingGroups.size && written.messages > 0) {
          for (const m of parsed.messages) {
            if (missingGroups.has(m.chatId) && db.getMessageById(m.messageId, false)?.chatId === m.chatId) {
              missingGroups.delete(m.chatId)
              feedScan.recovered++
            }
          }
        }
        if (written.messages > 0) {
          console.log(`[FMS] ingested messages=${written.messages} chats=${written.chats} chatters=${written.chatters}`)
        }
        sendJson(res, 200, { ok: true, written }, cors)
      } catch (err) {
        sendJson(res, 400, { error: String(err?.message || err) }, cors)
      }
      return
    }

    // 4. 管理端点（无 CORS）。WAL 管理本地服务时统一携带 X-WAL-Service-Token，
    // X-FMS-Admin-Token 供 WAL 1.3.x 和直接管理 FMS 的程序使用
    const isAdmin = ['x-wal-service-token', 'x-fms-admin-token'].some((name) =>
      safeEqual(String(req.headers[name] || ''), effectiveAdminToken)
    )
    if (pathname === '/api/config') {
      if (!isAdmin) {
        sendJson(res, 401, { error: 'Invalid admin token' })
        return
      }
      if (req.method === 'GET') {
        sendJson(res, 200, { defaultCardAppId: getEffectiveDefaultCardAppId() })
        return
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        try {
          const body = await readJsonBody(req)
          const nextAppId = String(body?.defaultCardAppId ?? '').trim()
          db.setMeta('default_card_app_id', nextAppId)
          sendJson(res, 200, { ok: true, defaultCardAppId: getEffectiveDefaultCardAppId() })
        } catch (err) {
          sendJson(res, 400, { error: String(err?.message || err) })
        }
        return
      }
      sendJson(res, 405, { error: 'Method not allowed' })
      return
    }

    if (pathname === '/api/tokens' || pathname.startsWith('/api/tokens/')) {
      if (!isAdmin) {
        sendJson(res, 401, { error: 'Invalid admin token' })
        return
      }
      if (req.method === 'GET' && pathname === '/api/tokens') {
        sendJson(res, 200, { tokens: db.listAccessTokens() })
        return
      }
      if (req.method === 'POST' && pathname === '/api/tokens') {
        try {
          const body = await readJsonBody(req)
          const scope = body?.scope === 'write' ? 'write' : 'read'
          const created = db.createAccessToken(body?.name || 'default', scope)
          console.log(`[FMS] created access token [${created.scope}]`)
          sendJson(res, 201, created)
        } catch (err) {
          sendJson(res, 400, { error: String(err?.message || err) })
        }
        return
      }
      if (req.method === 'DELETE' && pathname.startsWith('/api/tokens/')) {
        const id = decodeURIComponent(pathname.slice('/api/tokens/'.length))
        const revoked = db.revokeAccessToken(id)
        sendJson(res, revoked ? 200 : 404, { ok: revoked })
        return
      }
      sendJson(res, 405, { error: 'Method not allowed' })
      return
    }

    // 事件流按令牌限制并发连接，不占用 REST / MCP 的滑动窗口额度。
    if (req.method === 'GET' && pathname === '/api/events') {
      if (stopping) return sendJson(res, 503, { error: 'FMS is stopping' })
      const verified = db.verifyAccessToken(extractBearerOrHeaderToken(req))
      if (!verified) return sendJson(res, 401, { error: 'Unauthorized: valid Access Token required' })
      try {
        const failure = streams.open(req, res, verified.id, url.searchParams.get('sinceSeq'))
        if (failure) sendJson(res, failure.status, { error: failure.error })
      } catch (err) {
        console.warn('[FMS] 无法建立事件流', err.code || err.name)
        if (res.headersSent) res.destroy()
        else sendJson(res, 500, { error: '无法建立事件流，请稍后重试' })
      }
      return
    }

    // 5. 对外 REST API 与 MCP 共享请求限额，写操作另计额度。
    const isProtectedRead = pathname === '/mcp' || pathname.startsWith('/api/')
    if (isProtectedRead) {
      const accessToken = extractBearerOrHeaderToken(req)
      const rateKey = accessToken
        ? `tok:${crypto.createHash('sha256').update(accessToken, 'utf8').digest('hex').slice(0, 16)}`
        : `ip:${req.socket?.remoteAddress || 'local'}`
      const rate = checkRateLimit(rateKey)
      const rateHeaders = {
        'X-RateLimit-Limit': String(rate.limit),
        'X-RateLimit-Remaining': String(rate.remaining),
        'X-RateLimit-Reset': String(rate.resetEpochSec),
      }
      if (!rate.allowed) {
        const headers = { ...rateHeaders, 'Retry-After': String(rate.retryAfterSec) }
        const message = `Rate limit exceeded: max ${rate.limit} requests per ${Math.round(rateLimitWindowMs / 1000)} seconds`
        if (pathname === '/mcp') {
          sendJson(res, 429, { jsonrpc: '2.0', id: null, error: { code: -32029, message } }, headers)
        } else {
          sendJson(res, 429, { error: message, code: 'rate_limited', retryAfterSec: rate.retryAfterSec }, headers)
        }
        return
      }

      const verified = db.verifyAccessToken(accessToken)
      if (!verified) {
        sendJson(res, 401, { error: 'Unauthorized: valid Access Token required' }, rateHeaders)
        return
      }

      if (pathname === '/mcp') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'MCP endpoint expects POST JSON-RPC 2.0' }, rateHeaders)
          return
        }
        try {
          const body = await readJsonBody(req)
          const result = await handleMcpRequest(db, body, syncController, verified)
          sendJson(res, result.status, result.body, rateHeaders)
        } catch (err) {
          sendJson(
            res,
            400,
            {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: String(err?.message || err) },
            },
            rateHeaders
          )
        }
        return
      }

      if (await media.handle(req, res, url, rateHeaders)) return

      const reactionPath = /^\/api\/messages\/([^/]+)\/reactions(?:\/([^/]+))?$/.exec(pathname)
      if (reactionPath || pathname === '/api/reaction-types') {
        try {
          let result
          if (!reactionPath && req.method === 'GET') {
            result = await reactions.listTypes()
          } else if (reactionPath) {
            const messageId = decodeURIComponent(reactionPath[1])
            if (req.method === 'GET' && !reactionPath[2]) {
              const refresh = url.searchParams.get('refresh')
              if (refresh !== null && !['0', '1'].includes(refresh)) throw new Error('refresh 只能是 0 或 1')
              result = await reactions.run(
                'list',
                { messageId, refresh: refresh === null ? undefined : refresh === '1' },
                verified
              )
            } else if (req.method === 'POST' && !reactionPath[2]) {
              const body = await readJsonBody(req)
              if (!body || Object.keys(body).some((k) => k !== 'type')) throw new Error('创建表情回应只接受 type 字段')
              result = await reactions.run('create', { messageId, type: body.type }, verified)
            } else if (req.method === 'DELETE' && reactionPath[2]) {
              result = await reactions.run('delete', { messageId, type: decodeURIComponent(reactionPath[2]) }, verified)
            }
          }
          if (result) sendJson(res, 200, { ok: true, ...result }, rateHeaders)
          else sendJson(res, 405, { error: '该路径不支持此操作' }, rateHeaders)
        } catch (err) {
          const extra = err.retryAfterSec ? { ...rateHeaders, 'Retry-After': String(err.retryAfterSec) } : rateHeaders
          sendJson(
            res,
            err.status || 400,
            { ...errorBody(err), ...(err.unconfirmed ? { unconfirmed: true } : {}) },
            extra
          )
        }
        return
      }

      if (req.method === 'GET' && pathname === '/api/me') {
        sendJson(
          res,
          200,
          {
            ok: true,
            bridgeOnline: isBridgeOnline(),
            user: db.getCurrentUser(),
          },
          rateHeaders
        )
        return
      }

      if (req.method === 'GET' && pathname === '/api/stats') {
        sendJson(
          res,
          200,
          {
            ...db.getStats(),
            currentUser: db.getCurrentUser(),
            bridgeOnline: isBridgeOnline(),
            bridgeLastSeenAt: bridgeLastSeenAt || null,
            bridgeVersion,
            bridgeCapabilities: bridgeCapabilities || [],
            features: features(),
            bridgeOutdated: isBridgeOutdated(),
            defaultCardAppIdConfigured: Boolean(getEffectiveDefaultCardAppId()),
            tokenScope: verified.scope,
            unnamedSenderCount: db.listUnnamedSenderIds(300).length,
          },
          rateHeaders
        )
        return
      }

      if (req.method === 'GET' && pathname === '/api/audit-logs') {
        const logs = db.listWriteAuditLogs({
          limit: url.searchParams.get('limit') || 50,
          offset: url.searchParams.get('offset') || 0,
        })
        sendJson(res, 200, { logs }, rateHeaders)
        return
      }

      if (req.method === 'GET' && pathname === '/api/sync/tasks') {
        sendJson(
          res,
          200,
          {
            bridgeOnline: isBridgeOnline(),
            bridgeLastSeenAt: bridgeLastSeenAt || null,
            bridgeHeldPolls: heldPolls.size,
            unnamedSenderCount: db.listUnnamedSenderIds(300).length,
            tasks: syncController.listTasks(),
          },
          rateHeaders
        )
        return
      }

      if (req.method === 'GET' && pathname.startsWith('/api/sync/tasks/')) {
        const taskId = decodeURIComponent(pathname.slice('/api/sync/tasks/'.length))
        const task = syncController.getTask(taskId)
        if (!task) {
          sendJson(res, 404, { error: 'Task not found' }, rateHeaders)
          return
        }
        sendJson(res, 200, { bridgeOnline: isBridgeOnline(), task }, rateHeaders)
        return
      }

      if (req.method === 'POST' && pathname === '/api/sync/backfill-chat') {
        try {
          const body = await readJsonBody(req)
          const task = syncController.enqueueBackfillChat(body)
          sendJson(res, 202, { ok: true, bridgeOnline: isBridgeOnline(), task }, rateHeaders)
        } catch (err) {
          sendJson(res, err?.status || 400, errorBody(err), rateHeaders)
        }
        return
      }

      if (req.method === 'POST' && pathname === '/api/sync/chatters') {
        try {
          const body = await readJsonBody(req)
          const task = syncController.enqueueSyncChatters(body)
          sendJson(
            res,
            task ? 202 : 200,
            {
              ok: true,
              bridgeOnline: isBridgeOnline(),
              task,
              message: task ? undefined : '当前没有待补全姓名的发送人',
            },
            rateHeaders
          )
        } catch (err) {
          sendJson(res, err?.status || 400, errorBody(err), rateHeaders)
        }
        return
      }

      if (req.method === 'GET' && pathname === '/api/exclusions') {
        sendJson(res, 200, { exclusions: db.listExclusions() }, rateHeaders)
        return
      }

      if (req.method === 'POST' && pathname === '/api/exclusions') {
        try {
          enforceWritePermission(verified, 'add_exclusion', { countRateLimit: false })
          const body = await readJsonBody(req)
          const result = db.addExclusion({
            matchType: body?.matchType || (body?.chatId ? 'id' : 'name'),
            matchValue: body?.matchValue ?? body?.chatId ?? body?.chatName ?? '',
            chatName: body?.chatName || '',
            purge: Boolean(body?.purge),
          })
          sendJson(res, 201, { ok: true, ...result }, rateHeaders)
        } catch (err) {
          sendJson(res, err?.status || 400, { error: String(err?.message || err) }, rateHeaders)
        }
        return
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/exclusions/')) {
        try {
          enforceWritePermission(verified, 'remove_exclusion', { countRateLimit: false })
          const ruleKey = decodeURIComponent(pathname.slice('/api/exclusions/'.length))
          const ok = db.removeExclusion(ruleKey)
          sendJson(res, ok ? 200 : 404, { ok }, rateHeaders)
        } catch (err) {
          sendJson(res, err?.status || 400, { error: String(err?.message || err) }, rateHeaders)
        }
        return
      }

      if (req.method === 'GET' && pathname === '/api/bots') {
        try {
          const result = await syncController.listBots({
            q: url.searchParams.get('q') || '',
            offset: url.searchParams.get('offset') || 0,
            count: url.searchParams.get('count') || 20,
          })
          sendJson(res, 200, { ok: true, ...result }, rateHeaders)
        } catch (err) {
          sendJson(res, err?.status || 400, { error: String(err?.message || err) }, rateHeaders)
        }
        return
      }

      if (req.method === 'POST' && pathname.startsWith('/api/chats/') && pathname.endsWith('/bots')) {
        const chatId = decodeURIComponent(pathname.slice('/api/chats/'.length, -'/bots'.length))
        try {
          const body = await readJsonBody(req)
          const result = await syncController.inviteBot({
            chatId,
            botId: body?.botId,
            botIds: body?.botIds,
            verifiedToken: verified,
          })
          sendJson(res, 200, { ok: true, ...result }, rateHeaders)
        } catch (err) {
          const extra = err?.retryAfterSec ? { ...rateHeaders, 'Retry-After': String(err.retryAfterSec) } : rateHeaders
          sendJson(res, err?.status || 400, errorBody(err), extra)
        }
        return
      }

      if (req.method === 'POST' && pathname.startsWith('/api/chats/') && pathname.endsWith('/card')) {
        const chatId = decodeURIComponent(pathname.slice('/api/chats/'.length, -'/card'.length))
        try {
          const body = await readJsonBody(req)
          const headerIdem = req.headers['idempotency-key'] || req.headers['x-idempotency-key'] || ''
          const result = await syncController.sendCard({
            chatId,
            threadId: body?.threadId,
            card: body?.card,
            cardContent: body?.cardContent,
            text: body?.text,
            markdown: body?.markdown,
            appId: body?.appId,
            dryRun: Boolean(body?.dryRun),
            idempotencyKey: body?.idempotencyKey || (typeof headerIdem === 'string' ? headerIdem : ''),
            verifiedToken: verified,
          })
          sendJson(res, 200, { ok: true, ...result }, rateHeaders)
        } catch (err) {
          const extra = err?.retryAfterSec ? { ...rateHeaders, 'Retry-After': String(err.retryAfterSec) } : rateHeaders
          // unconfirmed 总是给出，调用方据此判断能否重发，不必解析 error 的文字
          sendJson(res, err?.status || 400, { ...errorBody(err), unconfirmed: Boolean(err?.unconfirmed) }, extra)
        }
        return
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/chats/')) {
        try {
          enforceWritePermission(verified, 'purge_chat', { countRateLimit: false })
          const chatId = decodeURIComponent(pathname.slice('/api/chats/'.length))
          const result = db.purgeChat(chatId)
          sendJson(res, 200, { ok: true, chatId, ...result }, rateHeaders)
        } catch (err) {
          sendJson(res, err?.status || 400, { error: String(err?.message || err) }, rateHeaders)
        }
        return
      }

      if (req.method === 'GET' && pathname === '/api/chats') {
        const chats = db.listChats({
          q: url.searchParams.get('q') || '',
          limit: url.searchParams.get('limit') || 50,
          offset: url.searchParams.get('offset') || 0,
        })
        sendJson(res, 200, { chats }, rateHeaders)
        return
      }

      if (req.method === 'GET' && pathname === '/api/chatters') {
        const chatters = db.listChatters({
          q: url.searchParams.get('q') || '',
          limit: url.searchParams.get('limit') || 50,
          offset: url.searchParams.get('offset') || 0,
        })
        sendJson(res, 200, { chatters }, rateHeaders)
        return
      }

      if (req.method === 'GET' && pathname === '/api/messages') {
        try {
          const sinceSeqRaw = url.searchParams.get('sinceSeq') ?? url.searchParams.get('since_seq')
          const untilSeqRaw = url.searchParams.get('untilSeq') ?? url.searchParams.get('until_seq')
          const messages = db.queryMessages({
            chatId: url.searchParams.get('chatId') || url.searchParams.get('chat_id') || '',
            senderId: url.searchParams.get('senderId') || url.searchParams.get('sender_id') || '',
            q: url.searchParams.get('q') || '',
            regex: url.searchParams.get('regex') || '',
            regexFlags: url.searchParams.get('regexFlags') || 'i',
            msgType: url.searchParams.get('type') || url.searchParams.get('msgType') || '',
            since: url.searchParams.get('since'),
            until: url.searchParams.get('until'),
            sinceSeq: sinceSeqRaw,
            untilSeq: untilSeqRaw,
            limit: url.searchParams.get('limit') || 50,
            offset: url.searchParams.get('offset') || 0,
            order: url.searchParams.get('order') || '',
            includeRaw: url.searchParams.get('includeRaw') === '1',
          })
          const latestSeq = db.getLatestSeq()
          const maxReturnedSeq = messages.reduce((acc, m) => Math.max(acc, Number(m.seq || 0)), 0)
          const nextSeq =
            maxReturnedSeq > 0
              ? maxReturnedSeq
              : sinceSeqRaw !== null && sinceSeqRaw !== '' && Number.isFinite(Number(sinceSeqRaw))
                ? Math.max(0, Math.trunc(Number(sinceSeqRaw)))
                : latestSeq
          sendJson(res, 200, { messages, latestSeq, nextSeq }, rateHeaders)
        } catch (err) {
          sendJson(res, 400, { error: String(err?.message || err) }, rateHeaders)
        }
        return
      }

      if (req.method === 'GET' && pathname.startsWith('/api/messages/')) {
        const rest = pathname.slice('/api/messages/'.length)
        const imageMatch = /^([^/]+)\/images\/([^/]+)$/.exec(rest)
        if (imageMatch) {
          const messageId = decodeURIComponent(imageMatch[1])
          const indexRaw = decodeURIComponent(imageMatch[2])
          if (!/^\d+$/.test(indexRaw)) {
            sendJson(res, 404, { error: 'Image not found' }, rateHeaders)
            return
          }
          const imageIndex = Number(indexRaw)
          const message = db.getMessageById(messageId, true)
          if (!message || message.isRecalled || !message.rawJson) {
            sendJson(res, 404, { error: 'Message not found' }, rateHeaders)
            return
          }
          let rawObj = null
          try {
            rawObj = JSON.parse(message.rawJson)
          } catch {}
          if (!rawObj) {
            sendJson(res, 404, { error: 'Image metadata unavailable' }, rateHeaders)
            return
          }
          const images = extractMessageImages(rawObj)
          const descriptor = images[imageIndex]
          if (!descriptor) {
            sendJson(res, 404, { error: `Image not found at index ${imageIndex}` }, rateHeaders)
            return
          }
          try {
            const fetched = await syncController.fetchImage({
              messageId: descriptor.messageId || message.messageId,
              candidates: descriptor.candidates,
              cacheKey: descriptor.key,
            })
            res.writeHead(200, {
              'Content-Type': fetched.contentType,
              'Content-Length': String(fetched.buffer.length),
              'Cache-Control': 'private, max-age=3600',
              'X-FMS-Image-Cache': fetched.cached ? 'hit' : 'miss',
              ...rateHeaders,
            })
            res.end(fetched.buffer)
          } catch (err) {
            sendJson(res, err?.status || 502, { error: String(err?.message || err) }, rateHeaders)
          }
          return
        }
        if (rest.endsWith('/context')) {
          const messageId = decodeURIComponent(rest.slice(0, -'/context'.length))
          const ctx = db.getMessageContext(
            messageId,
            url.searchParams.get('before') || 5,
            url.searchParams.get('after') || 5
          )
          if (!ctx) {
            sendJson(res, 404, { error: 'Message not found' }, rateHeaders)
            return
          }
          sendJson(res, 200, ctx, rateHeaders)
          return
        }
        const messageId = decodeURIComponent(rest)
        const message = db.getMessageById(messageId, true)
        if (!message) {
          sendJson(res, 404, { error: 'Message not found' }, rateHeaders)
          return
        }
        sendJson(res, 200, { message }, rateHeaders)
        return
      }
    }

    sendJson(res, 404, { error: 'Not found' })
  })

  return {
    server,
    db,
    ingestToken: effectiveIngestToken,
    adminToken: effectiveAdminToken,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          const addr = server.address()
          const actualPort = typeof addr === 'object' && addr ? addr.port : port
          console.log(`[FMS] listening on http://${host}:${actualPort} (db=${resolvedDbPath})`)
          resolve({ host, port: actualPort })
        })
      })
    },
    stop() {
      return new Promise((resolve) => {
        // 先放掉挂起的取任务请求，否则 close 要等它们到时
        stopping = true
        streams.stop()
        wakeHeldPolls()
        server.close(() => {
          media.close()
          db.close()
          resolve()
        })
      })
    },
  }
}

async function runWorker(dataDir) {
  const port = Number(process.env.FMS_PORT || process.env.WAL_SERVICE_PORT || 19533)
  const ingestToken = process.env.FMS_INGEST_TOKEN || process.env.WAL_SERVICE_TOKEN || ''
  const adminToken = process.env.FMS_ADMIN_TOKEN || ingestToken
  const watchdog = { enabled: true, restarts: Number(process.env.FMS_WATCHDOG_RESTARTS || 0) }
  const instance = createFmsServer({ port, dataDir, ingestToken, adminToken, watchdog })
  if (!supportsFrames()) {
    const missing = Object.keys(mediaTools()).filter((tool) => !mediaTools()[tool])
    console.warn(
      `[FMS] 无法调用 ${missing.join('、')}，视频抽帧不可用。安装 FFmpeg 后重启服务即可。仍可读取原视频和封面。`
    )
  }
  let closing = false
  function shutdown() {
    if (closing) return
    closing = true
    setTimeout(() => process.exit(1), 5000).unref()
    instance.stop().finally(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  process.on('disconnect', shutdown)
  process.on('message', (message) => {
    if (message === 'shutdown') shutdown()
  })
  const address = await instance.start()
  if (!process.connected) return shutdown()
  process.send({ type: 'ready', port: address.port })
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const dataDir = process.env.FMS_DATA_DIR || process.env.WAL_SERVICE_DATA_DIR || path.join(process.cwd(), 'data')
  if (process.argv[2] === '--fms-worker' && process.send) {
    runWorker(dataDir).catch((err) => {
      console.error(`[FMS] failed to start: ${err?.message || err}`)
      process.exit(1)
    })
  } else {
    const { runWatchdog } = await import('./watchdog.mjs')
    const controller = new AbortController()
    process.on('SIGINT', () => controller.abort())
    process.on('SIGTERM', () => controller.abort())
    await runWatchdog({ entry: process.argv[1], dataDir, signal: controller.signal })
  }
}
