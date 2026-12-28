const TYPE = /^[A-Za-z0-9_-]{1,100}$/

// 缺少字段表示没有快照，空数组才表示所有回应都已撤销。
export function normalizeReactions(items) {
  if (!Array.isArray(items)) return null
  const reactions = []
  for (const item of items) {
    if (typeof item?.type !== 'string' || !TYPE.test(item.type)) return null
    const ids = Array.isArray(item.chatterIds) ? item.chatterIds : []
    const chatterIds = [...new Set(ids.filter((id) => typeof id === 'string' && id))]
    const count = Number(item.chatterCount)
    const chatterCount = Math.max(chatterIds.length, Number.isSafeInteger(count) ? count : 0)
    if (chatterCount) reactions.push({ type: item.type, chatterIds, chatterCount })
  }
  return reactions
}

function fail(status, message, unconfirmed = false) {
  const error = new Error(message)
  error.status = status
  error.unconfirmed = unconfirmed
  throw error
}

function membership(reactions, type, userId) {
  if (!userId) return null
  const row = reactions.find((item) => item.type === type)
  if (!row) return false
  if (row.chatterIds.includes(userId)) return true
  return row.chatterCount > row.chatterIds.length ? null : false
}

export function reactionSnapshot(reactions, userId) {
  return reactions.map((item) => ({ ...item, reactedByMe: membership(reactions, item.type, userId) }))
}

function present(db, message, reactions, source, userId, observedAt, names = {}) {
  const ids = new Set(reactions.flatMap((item) => item.chatterIds))
  const chatters = [...ids].map((chatterId) => ({
    chatterId,
    name: db.getChatterDisplayName(chatterId) || (typeof names[chatterId] === 'string' ? names[chatterId] : ''),
  }))
  return {
    messageId: message.messageId,
    chatId: message.chatId,
    source,
    observedAt,
    currentUserId: userId || null,
    reactions: reactionSnapshot(reactions, userId),
    chatters,
  }
}

export function createReactions({ db, executeBridgeAction, enforceWritePermission, getBridgeInfo }) {
  const writing = new Set()

  async function listTypes() {
    const result = await executeBridgeAction('reactions', { operation: 'types' })
    const types = Array.isArray(result.types) ? result.types.filter((t) => typeof t === 'string' && TYPE.test(t)) : []
    if (!types.length) fail(502, '飞书没有返回可用的表情类型')
    return { types: [...new Set(types)] }
  }

  async function run(operation, args, token) {
    const write = operation === 'create' || operation === 'delete'
    const action = operation + '_reaction'
    if (write) enforceWritePermission(token, action, { countRateLimit: false })
    if (typeof args.messageId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(args.messageId))
      fail(400, '请提供单条消息的字符串 ID')
    if (write && (typeof args.type !== 'string' || !TYPE.test(args.type))) fail(400, '请使用飞书表情 key，如 THUMBSUP')
    if (args.refresh !== undefined && typeof args.refresh !== 'boolean') fail(400, 'refresh 应为布尔值')
    const message = db.getMessageById(args.messageId, false)
    if (!message) fail(404, '找不到该消息，请先同步消息')
    if (message.isRecalled) fail(410, '该消息已撤回')
    const { messageId, chatId } = message
    const userId = db.getCurrentUser()?.userId || ''
    const bridge = getBridgeInfo()
    const live = args.refresh ?? (bridge.online && bridge.capabilities?.includes('reactions'))
    if (!write && !live) return present(db, message, message.reactions, 'cache', userId, message.reactionsAt)
    if (write) {
      if (!userId) fail(503, '无法确认当前飞书账号，请等待客户端上报身份')
      if (writing.has(messageId)) fail(409, '该消息的表情回应正在变更，请稍后查询')
      enforceWritePermission(token, action)
      writing.add(messageId)
    }
    const audit = {
      action,
      targetChatId: chatId,
      tokenId: token?.id,
      tokenName: token?.name,
      tokenPrefix: token?.tokenPrefix,
      summary: `messageId=${messageId} type=${args.type} actorId=${userId}`,
    }
    let unconfirmed = false
    try {
      const params = { operation, messageId, chatId }
      if (write) Object.assign(params, { type: args.type, userId, expiresAt: Date.now() + 15000 })
      const result = await executeBridgeAction('reactions', params)
      unconfirmed = write
      const reactions = normalizeReactions(result.reactions)
      if (!reactions || result.messageId !== messageId || result.chatId !== chatId || result.operation !== operation) {
        fail(502, '飞书未返回目标消息的有效回应列表', write)
      }
      if (
        write &&
        (result.userId !== userId ||
          result.type !== args.type ||
          typeof result.changed !== 'boolean' ||
          membership(reactions, args.type, userId) !== (operation === 'create'))
      ) {
        fail(502, '无法确认当前账号的表情回应，请先刷新查询', true)
      }
      const observedAt = Number(result.observedAt) || Date.now()
      db.updateReactions({ messageId, chatId, reactions, observedAt })
      const output = present(db, message, reactions, 'live', result.userId || userId, observedAt, result.names)
      if (write) {
        output.changed = result.changed
        output.type = args.type
        db.recordWriteAudit({ ...audit, status: 'ok', summary: audit.summary + ' changed=' + result.changed })
      }
      return output
    } catch (err) {
      if (write) {
        err.unconfirmed = Boolean(unconfirmed || err.unconfirmed || err.taskResult?.unconfirmed)
        db.recordWriteAudit({ ...audit, status: err.unconfirmed ? 'unconfirmed' : 'error', error: err.message })
      }
      if (err.taskResult?.gone) err.status = 410
      throw err
    } finally {
      if (write) writing.delete(messageId)
    }
  }

  return { run, listTypes }
}
