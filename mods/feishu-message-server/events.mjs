import { reactionSnapshot } from './reactions.mjs'

const MAX_STREAMS_PER_TOKEN = 2
const HEARTBEAT_MS = 15000
const MAX_PENDING = 2000

function parseCursor(value) {
  if (!/^\d+(?:\.\d+)?$/.test(value)) return null
  // Treat the two parts as integers. "12.10" must not compare equal to "12.1".
  const [seq, revision = 0] = value.split('.').map(Number)
  return Number.isSafeInteger(seq) && Number.isSafeInteger(revision) ? { seq, revision } : null
}

function frame(type, data, id) {
  return (id === undefined ? '' : `id: ${id}\n`) + `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`
}

function formatEvent(db, event, excluded) {
  const { type, chatId, messageId } = event
  if (type === 'gap') return frame(type, { fromSeq: event.fromSeq, toSeq: event.toSeq })
  if (excluded.idSet.has(chatId)) return null
  if (type === 'chat') {
    const [chat] = db.listChats({ chatId, limit: 1 })
    if (!chat || excluded.nameSet.has(chat.name.trim())) return null
    return frame(type, chat)
  }

  const message = db.getMessageById(messageId, false)
  if (!message || message.chatId !== chatId || excluded.nameSet.has(message.chatName.trim())) return null
  if (type === 'message') {
    if (message.seq !== event.anchor) return null
    return frame(type, message, message.seq)
  }
  if (type === 'update') {
    if (message.seq !== event.seq || (message.isRecalled && !event.isRecalled)) return null
    const { seq, change, textContent, updateTime, editVersion, editedAt } = event
    return frame(
      type,
      {
        messageId,
        chatId,
        seq,
        change,
        isRecalled: Boolean(event.isRecalled),
        textContent,
        createTime: message.createTime,
        updateTime,
        editVersion,
        editedAt,
      },
      `${event.anchor}.${event.revision}`
    )
  }
  if (type === 'reactions' && !message.isRecalled) {
    const reactions = reactionSnapshot(message.reactions, db.getCurrentUser()?.userId)
    return frame(type, { messageId, chatId, reactions })
  }
  return null
}

export function createEventStreams(db) {
  const clients = new Set()

  function publish(events) {
    // A 5090 push and a message snapshot can touch the same message in one
    // transaction. Only send the final, committed set of reactions once.
    const seen = new Set()
    const changes = events.filter((event) => {
      if (event.type !== 'reactions') return true
      if (seen.has(event.messageId)) return false
      seen.add(event.messageId)
      return true
    })
    for (const client of clients) client.enqueue(changes)
  }

  function revoke(tokenId) {
    for (const client of clients) {
      if (client.tokenId === tokenId) client.close()
    }
  }

  db.onTokenRevoked = revoke

  function open(req, res, tokenId, sinceSeq) {
    const value = req.headers['last-event-id'] ?? sinceSeq
    const cursor = value === null ? null : parseCursor(value)
    if (value !== null && !cursor) return { status: 400, error: '无效的 Last-Event-ID 或 sinceSeq' }
    let count = 0
    for (const client of clients) {
      if (client.tokenId === tokenId) count++
    }
    if (count >= MAX_STREAMS_PER_TOKEN) {
      return { status: 429, error: '每个 Access Token 最多同时打开 2 条事件流，请先关闭已有连接' }
    }

    // Capture and subscribe synchronously so no commit can fall between replay and live delivery.
    const pending = cursor ? db.replayEvents(cursor) : []
    let draining = false
    const client = { tokenId, enqueue, close }
    const heartbeat = setInterval(() => flush(true), HEARTBEAT_MS)
    heartbeat.unref()

    function close() {
      if (!clients.delete(client)) return
      if (!clients.size) db.onEvents = null
      clearInterval(heartbeat)
      pending.length = 0
      res.off('drain', flush)
      if (draining) res.destroy()
      else if (!res.destroyed) res.end()
    }

    function flush(heartbeatDue = false) {
      // An SSE reader must never turn a committed ingest into an HTTP failure.
      try {
        if (res.destroyed || !db.isAccessTokenActive(tokenId)) return close()
        if (heartbeatDue) {
          if (draining) return close()
          draining = !res.write(': ping\n\n')
          return
        }
        draining = false
        const excluded = db.loadExclusionMatcher()
        while (pending.length) {
          const data = formatEvent(db, pending.shift(), excluded)
          if (!data) continue
          heartbeat.refresh()
          if (!res.write(data)) {
            draining = true
            return
          }
        }
      } catch (err) {
        console.warn('[FMS] 事件流中断', err.code || err.name)
        close()
      }
    }

    function enqueue(changes) {
      // Disconnect a reader that falls behind instead of growing an unbounded
      // queue. Its last consumed ID remains valid for replay.
      if (changes.length + pending.length > MAX_PENDING && draining) return close()
      for (const event of changes) pending.push(event)
      if (!draining) flush()
      if (pending.length > MAX_PENDING) close()
    }

    clients.add(client)
    db.onEvents = publish
    res.once('close', close)
    res.once('error', close)
    res.on('drain', flush)
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.flushHeaders()
    if (pending.length) flush()
  }

  function stop() {
    for (const client of clients) client.close()
  }

  return { open, stop }
}
