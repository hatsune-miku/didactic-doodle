const SERVER_INFO = {
  name: 'feishu-message-server',
  version: '0.2.0',
}

const PROTOCOL_VERSION = '2025-03-26'

// 对外 MCP 数据量上限（REST 接口不设此限）
const MCP_LIMITS = {
  chatsDefault: 15,
  chatsMax: 30,
  searchDefault: 15,
  searchMax: 30,
  chatMessagesDefault: 20,
  chatMessagesMax: 40,
  contextDefault: 4,
  contextMax: 8,
  backfillDefault: 40,
  backfillMax: 60,
  maxTextChars: 1200,
  maxQuoteChars: 200,
  maxPreviewChars: 100,
  maxResponseChars: 20000,
}

const TOOLS = [
  {
    name: 'fms_stats',
    description: '获取本地飞书消息库（FMS）的统计概览与飞书采集桥接状态。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'fms_list_chats',
    description: '列出已捕获的飞书会话列表（按最近活跃倒序，单次最多返回 30 条）。',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '按会话名称或 chatId 过滤' },
        limit: { type: 'integer', minimum: 1, maximum: MCP_LIMITS.chatsMax, default: MCP_LIMITS.chatsDefault },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'fms_search_messages',
    description:
      '按关键词、会话 ID、发送者、消息类型或时间范围检索本地保存的飞书消息（单次最多 30 条并受总字符预算限制；文本消息默认省略 type 字段）。',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '关键词（匹配正文、发送者、会话名）' },
        chatId: { type: 'string', description: '限定会话 ID' },
        senderId: { type: 'string', description: '限定发送者 ID' },
        msgType: { type: 'string', description: '限定消息类型，如 TEXT / POST / CARD / FILE / IMAGE' },
        since: { type: 'number', description: '起始时间戳（毫秒或秒）' },
        until: { type: 'number', description: '截止时间戳（毫秒或秒）' },
        limit: { type: 'integer', minimum: 1, maximum: MCP_LIMITS.searchMax, default: MCP_LIMITS.searchDefault },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'fms_get_chat_messages',
    description: '获取指定飞书会话最近的 N 条消息（按时间正序便于阅读，单次最多 40 条并受总字符预算限制）。',
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: '会话 ID' },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MCP_LIMITS.chatMessagesMax,
          default: MCP_LIMITS.chatMessagesDefault,
        },
        since: { type: 'number', description: '起始时间戳（毫秒或秒）' },
        until: { type: 'number', description: '截止时间戳（毫秒或秒）' },
      },
      required: ['chatId'],
      additionalProperties: false,
    },
  },
  {
    name: 'fms_get_message_context',
    description: '根据 messageId 获取该条消息在所属会话中的前后上下文消息（前后各最多 8 条）。',
    inputSchema: {
      type: 'object',
      properties: {
        messageId: { type: 'string', description: '目标消息 ID' },
        before: { type: 'integer', minimum: 0, maximum: MCP_LIMITS.contextMax, default: MCP_LIMITS.contextDefault },
        after: { type: 'integer', minimum: 0, maximum: MCP_LIMITS.contextMax, default: MCP_LIMITS.contextDefault },
      },
      required: ['messageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'fms_backfill_chat',
    description:
      '通过本机在线的飞书客户端主动向前拉取指定会话更早的历史消息入库（只读，受本人权限约束，单次最多拉取 60 条）。拉取完成后可再调用 fms_get_chat_messages 读取。',
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: '要拉取更早历史的会话 ID' },
        count: {
          type: 'integer',
          minimum: 1,
          maximum: MCP_LIMITS.backfillMax,
          default: MCP_LIMITS.backfillDefault,
        },
      },
      required: ['chatId'],
      additionalProperties: false,
    },
  },
]

function clampInt(val, def, min, max) {
  const n = Number(val)
  if (!Number.isFinite(n)) return def
  return Math.min(Math.max(Math.trunc(n), min), max)
}

function truncateText(text, maxChars) {
  const str = String(text || '')
  if (str.length <= maxChars) return str
  return `${str.slice(0, maxChars)}…[truncated]`
}

function formatTime(ts) {
  if (!ts) return null
  const ms = Number(ts) < 1e12 ? Number(ts) * 1000 : Number(ts)
  if (!Number.isFinite(ms) || ms <= 0) return null
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function slimChat(row) {
  const out = {
    chatId: row.chatId,
    name: row.name || row.chatId,
    messageCount: Number(row.messageCount || 0),
  }
  if (row.isP2p) out.isP2p = true
  const lastTime = formatTime(row.lastMessageTime)
  if (lastTime) out.lastTime = lastTime
  if (row.lastMessagePreview) out.lastPreview = truncateText(row.lastMessagePreview, MCP_LIMITS.maxPreviewChars)
  return out
}

function slimMessage(row, { includeChat = true } = {}) {
  const out = {
    id: row.messageId,
    sender: row.senderName || row.senderId || 'unknown',
    time: formatTime(row.createTime),
  }
  if (includeChat) {
    out.chatId = row.chatId
    if (row.chatName) out.chat = row.chatName
  }
  if (row.msgType && row.msgType !== 'TEXT') {
    out.type = row.msgType
  }
  out.text = truncateText(row.textContent, MCP_LIMITS.maxTextChars)
  if (row.parentId) {
    const reply = { id: row.parentId }
    if (row.parentSenderName) reply.sender = row.parentSenderName
    const quoteText = row.parentTextContent || (row.parentMsgType ? `[${row.parentMsgType}]` : '')
    if (quoteText) reply.text = truncateText(quoteText, MCP_LIMITS.maxQuoteChars)
    out.replyTo = reply
  }
  if (row.isRecalled) {
    out.recalled = true
  }
  return out
}

function packMessagesWithinBudget(rows, options) {
  const messages = []
  let usedChars = 0
  let truncated = false
  for (const row of rows) {
    const item = slimMessage(row, options)
    const size = JSON.stringify(item).length
    if (messages.length > 0 && usedChars + size > MCP_LIMITS.maxResponseChars) {
      truncated = true
      break
    }
    messages.push(item)
    usedChars += size
  }
  return { messages, truncated }
}

function jsonRpcOk(id, result) {
  return { jsonrpc: '2.0', id, result }
}

function jsonRpcErr(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}

async function callTool(db, name, args = {}, syncController = null) {
  switch (name) {
    case 'fms_stats': {
      const s = db.getStats()
      const byType = {}
      for (const item of s.byType || []) {
        byType[item.msgType] = item.count
      }
      return {
        messages: s.messages,
        chats: s.chats,
        chatters: s.chatters,
        earliestTime: formatTime(s.earliestMessageTime),
        latestTime: formatTime(s.latestMessageTime),
        byType,
        bridgeOnline: syncController ? syncController.isBridgeOnline() : false,
      }
    }
    case 'fms_list_chats': {
      const limit = clampInt(args.limit, MCP_LIMITS.chatsDefault, 1, MCP_LIMITS.chatsMax)
      const offset = clampInt(args.offset, 0, 0, 10000)
      const rows = db.listChats({ q: args.q, limit, offset })
      return { chats: rows.map(slimChat) }
    }
    case 'fms_search_messages': {
      const limit = clampInt(args.limit, MCP_LIMITS.searchDefault, 1, MCP_LIMITS.searchMax)
      const offset = clampInt(args.offset, 0, 0, 10000)
      const rows = db.queryMessages({
        q: args.q,
        chatId: args.chatId,
        senderId: args.senderId,
        msgType: args.msgType,
        since: args.since,
        until: args.until,
        limit,
        offset,
        order: 'desc',
      })
      const { messages, truncated } = packMessagesWithinBudget(rows, { includeChat: !args.chatId })
      const out = { messages }
      if (args.chatId) out.chatId = args.chatId
      if (truncated) out.truncated = true
      return out
    }
    case 'fms_get_chat_messages': {
      if (!args.chatId) {
        throw new Error('chatId is required')
      }
      const limit = clampInt(args.limit, MCP_LIMITS.chatMessagesDefault, 1, MCP_LIMITS.chatMessagesMax)
      const rows = db
        .queryMessages({
          chatId: args.chatId,
          since: args.since,
          until: args.until,
          limit,
          order: 'desc',
        })
        .reverse()
      const chatName = rows.find((r) => r.chatName)?.chatName || ''
      const { messages, truncated } = packMessagesWithinBudget(rows, { includeChat: false })
      const out = { chatId: args.chatId, messages }
      if (chatName) out.chat = chatName
      if (truncated) out.truncated = true
      return out
    }
    case 'fms_get_message_context': {
      if (!args.messageId) {
        throw new Error('messageId is required')
      }
      const before = clampInt(args.before, MCP_LIMITS.contextDefault, 0, MCP_LIMITS.contextMax)
      const after = clampInt(args.after, MCP_LIMITS.contextDefault, 0, MCP_LIMITS.contextMax)
      const ctx = db.getMessageContext(args.messageId, before, after)
      if (!ctx) {
        throw new Error(`message not found: ${args.messageId}`)
      }
      const out = {
        chatId: ctx.anchor.chatId,
        anchor: slimMessage(ctx.anchor, { includeChat: false }),
        before: ctx.before.map((r) => slimMessage(r, { includeChat: false })),
        after: ctx.after.map((r) => slimMessage(r, { includeChat: false })),
      }
      if (ctx.anchor.chatName) out.chat = ctx.anchor.chatName
      return out
    }
    case 'fms_backfill_chat': {
      if (!syncController) {
        throw new Error('Backfill bridge is not enabled')
      }
      if (!args.chatId) {
        throw new Error('chatId is required')
      }
      if (!syncController.isBridgeOnline()) {
        throw new Error('Feishu client bridge is offline; please ensure Feishu is running with the updated FMS Mod')
      }
      const count = clampInt(args.count, MCP_LIMITS.backfillDefault, 1, MCP_LIMITS.backfillMax)
      const task = syncController.enqueueBackfillChat({ chatId: args.chatId, count })
      const finalTask = await syncController.waitForTask(task.id, 15000)
      return {
        chatId: args.chatId,
        status: finalTask?.status || task.status,
        fetchedMessages: finalTask?.fetchedMessages || 0,
        fetchedChatters: finalTask?.fetchedChatters || 0,
        reachedBeginning: Boolean(finalTask?.reachedBeginning),
        ...(finalTask?.error ? { error: finalTask.error } : {}),
      }
    }
    default:
      throw new Error(`unknown tool: ${name}`)
  }
}

/**
 * 处理单条 MCP JSON-RPC 2.0 请求。
 * @returns {Promise<{ status: number, body: object | null }>}
 */
export async function handleMcpRequest(db, payload, syncController = null) {
  if (!payload || typeof payload !== 'object' || payload.jsonrpc !== '2.0') {
    return { status: 400, body: jsonRpcErr(null, -32600, 'Invalid JSON-RPC 2.0 request') }
  }

  const { id, method, params } = payload
  // Notification（无 id）无需响应体
  if (id === undefined && typeof method === 'string' && method.startsWith('notifications/')) {
    return { status: 202, body: null }
  }

  switch (method) {
    case 'initialize':
      return {
        status: 200,
        body: jsonRpcOk(id, {
          protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        }),
      }
    case 'ping':
      return { status: 200, body: jsonRpcOk(id, {}) }
    case 'tools/list':
      return { status: 200, body: jsonRpcOk(id, { tools: TOOLS }) }
    case 'tools/call': {
      const toolName = params?.name
      const toolArgs = params?.arguments || {}
      try {
        const result = await callTool(db, toolName, toolArgs, syncController)
        return {
          status: 200,
          body: jsonRpcOk(id, {
            content: [{ type: 'text', text: JSON.stringify(result) }],
          }),
        }
      } catch (err) {
        return {
          status: 200,
          body: jsonRpcOk(id, {
            isError: true,
            content: [{ type: 'text', text: String(err?.message || err) }],
          }),
        }
      }
    }
    default:
      return { status: 200, body: jsonRpcErr(id, -32601, `Method not found: ${method}`) }
  }
}
