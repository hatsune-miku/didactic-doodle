// 给接入方写测试用的 FMS：服务是真的，飞书客户端由这里扮演，数据只在内存里。
//
// 接入方只使用 README「在测试里使用」写明的参数和返回值。飞书推送的结构和桥接协议都留在本文件，
// 随 FMS 一起改，接入方的测试不必跟着改。
import { setTimeout as sleep } from 'node:timers/promises'

import { EXPECTED_BRIDGE_CAPABILITIES, createFmsServer } from './server.mjs'

const INGEST_TOKEN = 'sandbox'
const HEADERS = { 'Content-Type': 'application/json', 'X-FMS-Ingest-Token': INGEST_TOKEN }
// 「没有回音」的写操作要等这么久才算结果未知，正式服务是 15 秒
const ACTION_TIMEOUT_MS = 1000

function text(content) {
  return { tag: 1, property: { text: { content } } }
}

function richText(parts) {
  const elements = Object.fromEntries(parts.map((part, index) => [String(index + 1), part]))
  return { elementIds: Object.keys(elements), elements }
}

// 按飞书客户端推送的样子写一条消息。keep 记下附件的内容，等 FMS 来取。
function pushed(message, people, keep) {
  const { messageId, chatId, senderId, at = Date.now() } = message
  const raw = {
    id: messageId,
    chatId,
    fromId: senderId,
    createTime: at,
    isRecalled: Boolean(message.recalled),
    ...(message.edited ? { editVersion: message.edited, editTimeMs: String(message.editedAt ?? Date.now()) } : {}),
    ...(message.threadId ? { threadId: message.threadId } : {}),
    ...(message.reactions ? { reactions: message.reactions } : {}),
  }
  if (message.file) {
    const key = keep(`file_${messageId}`, message.file.data)
    const { name, mime = '', data } = message.file
    return { ...raw, type: 3, content: { name, mime, size: data.length, key } }
  }
  if (message.video) {
    const key = keep(`video_${messageId}`, message.video.data)
    return {
      ...raw,
      type: 15,
      content: { name: message.video.name, mime: 'video/mp4', size: message.video.data.length, key },
    }
  }
  if (message.sticker) {
    return { ...raw, type: 10, content: { key: keep(message.sticker.key, message.sticker.data) } }
  }
  const parts = [text(message.text ?? '')]
  for (const userId of message.mentions ?? []) {
    const content = userId === 'all' ? '所有人' : (people.get(userId) ?? userId)
    parts.push({ tag: 5, property: { at: { userId, content } } })
  }
  for (const [index, image] of (message.images ?? []).entries()) {
    const key = keep(`img_${messageId}_${index}`, image)
    parts.push({ tag: 2, property: { image: { origin: { key, size: image.length } } } })
  }
  for (const [index, { name, data }] of (message.videos ?? []).entries()) {
    const key = keep(`media_${messageId}_${index}`, data)
    parts.push({ tag: 18, property: { media: { key, name, mime: 'video/mp4', size: String(data.length) } } })
  }
  return { ...raw, type: message.images || message.videos ? 2 : 4, content: { richText: richText(parts) } }
}

export async function startSandbox({ me = { userId: '7000', name: '我' }, online = true } = {}) {
  const fms = createFmsServer({
    port: 0,
    dbPath: ':memory:',
    ingestToken: INGEST_TOKEN,
    bridgeTimeoutMs: ACTION_TIMEOUT_MS,
  })
  const { host, port } = await fms.start()
  const url = `http://${host}:${port}`
  const people = new Map([[me.userId, me.name]])
  const resources = new Map()
  const reactions = new Map()
  const client = { cards: 'sent', delayMs: 0, sent: [], backfilled: [], reactionTypes: ['THUMBSUP', 'SMILE', 'SOB'] }
  let stopped = false

  function keep(key, data) {
    resources.set(key, data)
    return key
  }

  async function post(path, body) {
    const res = await fetch(url + path, { method: 'POST', headers: HEADERS, body: JSON.stringify(body) })
    if (!res.ok) throw new Error(`沙箱写入失败：HTTP ${res.status} ${await res.text()}`)
  }

  async function receive({ chats = [], people: chatters = [], messages = [] }) {
    for (const person of chatters) people.set(person.userId, person.name)
    for (const chat of chats) if (chat.avatar) keep(`avatar_${chat.chatId}`, chat.avatar)
    for (const message of messages) if (message.reactions) reactions.set(message.messageId, message.reactions)
    await post('/ingest', {
      entity: {
        chats: Object.fromEntries(
          chats.map((chat) => [
            chat.chatId,
            {
              id: chat.chatId,
              name: chat.name,
              type: chat.p2p ? 1 : 2,
              chatMode: chat.topic ? 3 : 1,
              ...(chat.p2p ? { chatterId: chat.p2p } : {}),
              ...(chat.avatar ? { avatarKey: `avatar_${chat.chatId}` } : {}),
            },
          ])
        ),
        chatters: Object.fromEntries([...people].map(([id, name]) => [id, { id, name }])),
        messages: Object.fromEntries(messages.map((m) => [m.messageId, pushed(m, people, keep)])),
      },
    })
  }

  function react({ operation, messageId, chatId, type, userId }) {
    if (operation === 'types') return { types: client.reactionTypes }
    const now = structuredClone(reactions.get(messageId) ?? [])
    const row = now.find((item) => item.type === type)
    const had = Boolean(row?.chatterIds.includes(userId))
    const changed = operation === 'create' ? !had : operation === 'delete' ? had : undefined
    if (changed && operation === 'create') {
      if (row) row.chatterIds.push(userId)
      else now.push({ type, chatterIds: [userId], chatterCount: 0 })
    }
    if (changed && operation === 'delete') row.chatterIds = row.chatterIds.filter((id) => id !== userId)
    for (const item of now) item.chatterCount = item.chatterIds.length
    reactions.set(messageId, now)
    return { operation, messageId, chatId, type, userId, changed, observedAt: Date.now(), reactions: now }
  }

  // 返回要上报的结果；返回 null 表示飞书收下了请求但没有回音
  function answer({ type, params }) {
    if (type === 'backfill_chat') {
      client.backfilled.push(params.chatId)
      return { status: 'done', fetchedMessages: params.count, reachedBeginning: false }
    }
    if (type === 'send_card' || type === 'send_card_topic') {
      if (client.cards === 'refused') return { status: 'error', error: '飞书拒绝了这张卡片' }
      const { chatId, threadId, dryRun } = params
      if (!dryRun)
        client.sent.push({ chatId, ...(threadId ? { threadId } : {}), card: JSON.parse(params.cardJson).card })
      if (client.cards === 'lost') return null
      const messageId = String(8000 + client.sent.length)
      const topic = threadId
        ? { threadId }
        : { openMessageId: `om_sandbox${messageId}`, openChatId: `oc_sandbox${chatId}` }
      return { status: 'done', result: dryRun ? { chatId, dryRun, ...topic } : { chatId, dryRun, messageId, ...topic } }
    }
    if (type === 'reactions') return { status: 'done', result: react(params) }
    const key = type === 'avatars' ? params.key : params.candidates?.[0]?.key
    const data = resources.get(key)
    if (!data) return { status: 'error', error: `沙箱没有 ${type} 要的内容` }
    return { status: 'done', result: { key, base64: data.toString('base64') } }
  }

  async function perform(task) {
    if (client.delayMs) await sleep(client.delayMs)
    if (task.type === 'fetch_attachment') {
      const data = resources.get(task.params.resource.key)
      if (data) return fetch(`${url}/bridge/tasks/${task.id}/bytes`, { method: 'POST', headers: HEADERS, body: data })
    }
    const report = answer(task)
    if (report) await post(`/bridge/tasks/${task.id}/report`, report)
  }

  const poll = `${url}/bridge/tasks?bridgeVersion=sandbox&capabilities=${EXPECTED_BRIDGE_CAPABILITIES.join(',')}`
  async function play() {
    while (!stopped) {
      const { tasks } = await (await fetch(poll + '&wait=5000', { headers: HEADERS })).json()
      for (const task of tasks) await perform(task)
    }
  }

  if (online) {
    await post('/bridge/identity', me)
    // 先报到一次，返回时 bridgeOnline 和 bridgeCapabilities 已经就绪
    await fetch(poll, { headers: HEADERS })
  }
  const playing = online ? play().catch((err) => !stopped && Promise.reject(err)) : null
  playing?.catch((err) => console.error('[FMS sandbox] 模拟的飞书客户端出错', err))

  return {
    url,
    readToken: fms.db.createAccessToken('sandbox-read', 'read').token,
    writeToken: fms.db.createAccessToken('sandbox-write', 'write').token,
    client,
    receive,
    async stop() {
      stopped = true
      await fms.stop()
      await playing?.catch(() => {})
    },
  }
}
