import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { createEventStreams } from './events.mjs'
import { parseIngestPayload } from './parser.mjs'
import { createFmsServer } from './server.mjs'

async function start(t, options = {}) {
  const server = createFmsServer({ port: 0, dbPath: ':memory:', ingestToken: 'local-test', ...options })
  const { port } = await server.start()
  let stopped = false
  async function stop() {
    if (!stopped) await server.stop()
    stopped = true
  }
  t.after(stop)
  const { db } = server
  const { id, token } = db.createAccessToken('events')
  const base = 'http://127.0.0.1:' + port
  const headers = { Authorization: 'Bearer ' + token }
  async function stream(query = '', extra = {}, status = 200) {
    const res = await fetch(base + '/api/events' + query, {
      headers: { ...headers, Accept: 'text/event-stream', ...extra },
      signal: AbortSignal.timeout(25000),
    })
    assert.equal(res.status, status)
    assert.equal(res.headers.get('x-ratelimit-limit'), null)
    if (status !== 200) return res.json()
    assert.match(res.headers.get('content-type'), /^text\/event-stream/)
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    async function next() {
      while (!buffer.includes('\n\n')) {
        const { value, done } = await reader.read()
        if (done) return null
        buffer += value
      }
      const end = buffer.indexOf('\n\n')
      const block = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      if (block.startsWith(':')) return block
      const fields = {}
      for (const line of block.split('\n')) {
        const i = line.indexOf(': ')
        assert.ok(i > 0, line)
        fields[line.slice(0, i)] = line.slice(i + 2)
      }
      return { ...fields, data: JSON.parse(fields.data) }
    }
    return { next, cancel: () => reader.cancel() }
  }

  async function ingest(payload) {
    const res = await fetch(base + '/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-FMS-Ingest-Token': 'local-test', Origin: 'file://' },
      body: JSON.stringify(payload),
    })
    assert.equal(res.status, 200)
    return res.json()
  }
  async function read(url) {
    const res = await fetch(base + url, { headers })
    assert.equal(res.status, 200)
    return res.json()
  }
  return { db, base, headers, stream, ingest, read, stop, id, token }
}

function message(id, text = id, extra = {}) {
  return { id, chatId: 'c', fromId: 'sender', type: 4, createTime: 1765000000, content: { text }, ...extra }
}

function push(reactions, observedAt) {
  return { cmdValue: 5090, chatId: 'c', observedAt, msgId2reactions: { m: { reactions } } }
}

test('events share token authentication but not HTTP quota, release slots, revoke and stop', async (t) => {
  const { stream, db, base, headers, read, id, stop } = await start(t, { rateLimitMax: 1 })
  assert.ok((await read('/health')).features.includes('events'))
  await stream('', { Authorization: 'Bearer wrong' }, 401)
  await stream('?sinceSeq=-1', {}, 400)
  await stream('', { 'Last-Event-ID': '1.2.3' }, 400)
  const first = await stream('', { Authorization: '', 'X-FMS-Token': headers.Authorization.slice(7) })
  const second = await stream()
  assert.match((await stream('', {}, 429)).error, /2/)
  await read('/api/stats')
  assert.equal((await fetch(base + '/api/stats', { headers })).status, 429)
  await first.cancel()
  await delay(50)
  const third = await stream()
  const writer = db.createAccessToken('writer', 'write')
  const other = await stream('', { Authorization: 'Bearer ' + writer.token })
  const revoked = await fetch(base + '/api/tokens/' + id, {
    method: 'DELETE',
    headers: { 'X-FMS-Admin-Token': 'local-test' },
  })
  assert.equal(revoked.status, 200)
  assert.equal(await second.next(), null)
  assert.equal(await third.next(), null)
  await stream('', {}, 401)
  await stop()
  assert.equal(await other.next(), null)
})

test('committed messages, edits, recalls and chat changes match REST, duplicates do not emit', async (t) => {
  const { stream, ingest, read, db } = await start(t)
  const initial = { entity: { chats: { c: { name: 'before' } }, messages: { a: message('a') } } }
  await ingest(initial)
  const live = await stream()
  await ingest(initial)
  const msg = message('m', '多行\n正文', { parentId: 'a', threadId: 'topic' })
  await ingest({ entity: { messages: { m: msg } } })
  const [expected] = (await read('/api/messages?sinceSeq=1')).messages
  assert.deepEqual(await live.next(), { event: 'message', id: '2', data: expected })
  const edited = message('a', '改后的全文', { updateTime: 1765000010, editVersion: 1, editTimeMs: '1765000010123' })
  await ingest({ entity: { messages: { a: edited } } })
  const edit = await live.next()
  assert.match(edit.id, /^2\.\d+$/)
  assert.equal(edit.event, 'update')
  assert.deepEqual(edit.data, {
    messageId: 'a',
    chatId: 'c',
    seq: 1,
    change: 'edited',
    isRecalled: false,
    textContent: '改后的全文',
    createTime: 1765000000000,
    updateTime: 1765000010000,
    editVersion: 1,
    editedAt: 1765000010123,
  })
  const [listed] = (await read('/api/messages?untilSeq=1')).messages
  assert.deepEqual([listed.editVersion, listed.editedAt], [1, 1765000010123])
  await ingest({ entity: { messages: { a: edited } } })
  await ingest(initial)
  const rename = { entity: { chats: { c: { name: 'after', avatarKey: 'avatar' } } } }
  await ingest(rename)
  assert.deepEqual(await live.next(), { event: 'chat', data: (await read('/api/chats')).chats[0] })
  await ingest(rename)
  await ingest({ entity: { messages: { a: { ...edited, isRecalled: true } } } })
  const recall = await live.next()
  assert.equal(recall.event, 'update')
  assert.equal(recall.data.change, 'recalled')
  assert.equal(recall.data.isRecalled, true)
  assert.equal(recall.data.seq, 1)
  assert.notEqual(edit.id, recall.id)
  await ingest({ messages: initial.entity.messages })
  assert.equal(db.getLatestSeq(), 2)
  assert.equal(db.getMessageById('a').textContent, '[已撤回消息]')
  await ingest({ entity: { messages: { n: message('n') } } })
  assert.equal((await live.next()).id, '3')
  const replay = await stream('?sinceSeq=0')
  const original = await replay.next()
  assert.equal(original.id, '1')
  assert.equal(original.data.textContent, '[已撤回消息]')
  assert.equal((await replay.next()).id, '2')
  assert.deepEqual(await replay.next(), recall)
  assert.equal((await replay.next()).id, '3')
})

test('chat events use the effective avatar of a private conversation', async (t) => {
  const { stream, ingest, read } = await start(t)
  await ingest({ chats: { c: { name: 'private', isP2p: true, chatterId: 'peer', avatarKey: 'old' } } })
  const live = await stream()
  await ingest({ chatters: { peer: { name: 'peer', avatarKey: 'new' } } })
  const [chat] = (await read('/api/chats')).chats
  assert.equal(chat.avatarKey, 'new')
  assert.deepEqual(await live.next(), { event: 'chat', data: chat })
  await ingest({ chats: { c: { name: 'private', isP2p: true, chatterId: 'peer', avatarKey: 'unused' } } })
  await ingest({ messages: [message('n')] })
  assert.equal((await live.next()).event, 'message')
})

test('5090 and verified cache refreshes emit full reaction snapshots without advancing the cursor', async (t) => {
  const { db, ingest, read, stream } = await start(t)
  db.setCurrentUser({ userId: 'me' })
  await ingest({ entity: { messages: { m: message('m') } } })
  const live = await stream()
  const reactions = [
    { type: 'OK', chatterIds: ['me'] },
    { type: 'SOB', chatterIds: ['a'] },
  ]
  await ingest(push(reactions, 21))
  const first = await live.next()
  assert.equal(first.event, 'reactions')
  assert.equal(first.id, undefined)
  assert.deepEqual(first.data, {
    messageId: 'm',
    chatId: 'c',
    reactions: (await read('/api/messages/m/reactions?refresh=0')).reactions,
  })
  assert.equal(first.data.reactions[0].reactedByMe, true)
  await ingest(push([], 20))
  await ingest(push(reactions, 22))
  db.updateReactions({ messageId: 'm', chatId: 'c', reactions: [], observedAt: 23 })
  assert.deepEqual(await live.next(), { event: 'reactions', data: { messageId: 'm', chatId: 'c', reactions: [] } })
  const resumed = await stream('?sinceSeq=1')
  await ingest({ messages: { n: message('n') } })
  assert.equal((await resumed.next()).id, '2')
})

test('an update says whether the sender edited the message or its text only changed', async (t) => {
  const { stream, ingest, read } = await start(t)
  const put = (raw) => ingest({ entity: { messages: { [raw.id]: raw } } })
  await put(message('a', '请看这张图'))
  await put(message('b', '构建中', { fromType: 2 }))
  const live = await stream()
  const changed = async () => {
    const { event, data } = await live.next()
    assert.equal(event, 'update')
    return [data.messageId, data.change, data.textContent, data.editVersion, data.editedAt]
  }

  // 机器人刷新自己的消息：正文变了，但没有人编辑
  await put(message('b', '构建完成', { fromType: 2, updateTime: 1765000003, version: { contentVersion: 2 } }))
  assert.deepEqual(await changed(), ['b', 'content', '构建完成', 0, null])

  // 只换了图片，正文相同，也是一次编辑
  await put(message('a', '请看这张图', { updateTime: 1765000005, editVersion: 1, editTimeMs: '1765000005100' }))
  assert.deepEqual(await changed(), ['a', 'edited', '请看这张图', 1, 1765000005100])
  await put(message('a', '请看这两张图', { updateTime: 1765000005, editVersion: 2, editTimeMs: '1765000005900' }))
  assert.deepEqual(await changed(), ['a', 'edited', '请看这两张图', 2, 1765000005900])

  // 同一秒内晚到的旧版本不会盖掉新版本
  await put(message('a', '请看这张图', { updateTime: 1765000005, editVersion: 1, editTimeMs: '1765000005100' }))
  // 首次收到时已经编辑过：只有 message 事件，次数在消息里
  await put(message('c', '迟到的消息', { editVersion: 3, editTimeMs: '1765000009000' }))
  const late = await live.next()
  assert.deepEqual([late.event, late.data.messageId, late.data.editVersion], ['message', 'c', 3])
  const { messages } = await read('/api/messages?sinceSeq=0')
  assert.equal(messages[0].textContent, '请看这两张图')

  // 补发的事件与实时的相同
  const replay = await stream('?sinceSeq=1')
  const seen = []
  for (let i = 0; i < 5; i++) seen.push((await replay.next()).data)
  assert.deepEqual(
    seen.map((data) => data.change ?? 'message'),
    ['message', 'content', 'edited', 'edited', 'message']
  )
  assert.equal(seen[3].editedAt, 1765000005900)
})

test('durable update cursors resume in commit order and Last-Event-ID takes precedence', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fms-events-'))
  const dbPath = path.join(dir, 'fms.db')
  const one = await start(t, { dbPath })
  try {
    await one.ingest({ messages: { a: message('a'), b: message('b') } })
    const live = await one.stream()
    for (let i = 1; i <= 12; i++) {
      await one.ingest({ messages: { a: message('a', 'edit-' + i, { updateTime: 1765000000 + i }) } })
    }
    const first = await live.next()
    await one.ingest({ messages: { c: message('c') } })
    await one.stop()
    const two = await start(t, { dbPath })
    try {
      const resumed = await two.stream('?sinceSeq=0', { 'Last-Event-ID': first.id })
      const fromSeq = await two.stream('?sinceSeq=2')
      assert.deepEqual(await fromSeq.next(), first)
      for (let i = 2; i <= 12; i++) {
        const update = await resumed.next()
        assert.equal(update.data.seq, 1)
        assert.equal(update.data.textContent, 'edit-' + i)
      }
      assert.equal((await resumed.next()).id, '3')
      await two.ingest({ messages: { d: message('d') } })
      assert.equal((await resumed.next()).id, '4')
    } finally {
      await two.stop()
    }
  } finally {
    await one.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('replay sends a gap then at most 1000 events, handing off to live pushes without loss', async (t) => {
  const { db, stream } = await start(t)
  const messages = Array.from({ length: 1003 }, (_, i) => message('m' + i, 'x'.repeat(250)))
  db.upsertIngest(parseIngestPayload({ messages }))
  const replay = await stream('?sinceSeq=0')
  db.upsertIngest(parseIngestPayload({ messages: [message('next')] }))
  assert.deepEqual(await replay.next(), { event: 'gap', data: { fromSeq: 1, toSeq: 3 } })
  for (let id = 4; id <= 1004; id++) assert.equal((await replay.next()).id, String(id))
  const exact = await stream('?sinceSeq=4')
  assert.equal((await exact.next()).id, '5')
})

test('replay distinguishes more than 1000 edits at the same seq from an exact resume', async (t) => {
  const { db, stream } = await start(t)
  const { messages } = parseIngestPayload({ messages: [message('m')] })
  db.upsertIngest({ messages })
  const edits = Array.from({ length: 1002 }, (_, i) => ({ ...messages[0], textContent: 'edit-' + i }))
  db.upsertIngest({ messages: edits })
  const replay = await stream('?sinceSeq=1')
  assert.deepEqual(await replay.next(), { event: 'gap', data: { fromSeq: 1, toSeq: 1 } })
  const first = await replay.next()
  assert.equal(first.id, '1.3')
  assert.equal(first.data.textContent, 'edit-2')
  const exact = await stream('', { 'Last-Event-ID': '1.2' })
  assert.deepEqual(await exact.next(), first)
})

test('excluded, purged and rolled-back messages never reach a live stream or replay', async (t) => {
  const { db, stream, ingest } = await start(t)
  await ingest({ messages: { m: message('m') } })
  db.addExclusion({ matchType: 'id', matchValue: 'c' })
  db.addExclusion({ matchType: 'name', matchValue: 'noise' })
  const live = await stream('?sinceSeq=0')
  await ingest(push([{ type: 'OK', chatterIds: ['me'] }], 12))
  await ingest({ chats: { b: { name: 'noise' } }, messages: { b: message('b', 'hidden', { chatId: 'b' }) } })
  const visible = message('v', 'visible', { chatId: 'visible' })
  const bad = parseIngestPayload({ messages: [visible, { ...visible, id: 'bad' }] })
  bad.messages[1].textContent = null
  assert.throws(() => db.upsertIngest(bad))
  await ingest({ messages: [visible] })
  assert.equal((await live.next()).data.messageId, 'v')
  bad.messages[0].textContent = 'rolled back'
  assert.throws(() => db.upsertIngest(bad))
  await ingest({ messages: [{ ...visible, content: 'updated' }] })
  const edit = await live.next()
  assert.equal(edit.event, 'update')
  assert.equal(edit.data.textContent, 'updated')
  assert.equal(db.replayEvents({ seq: edit.data.seq, revision: 0 }).length, 1)
  db.purgeChat('visible')
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM message_updates').get().n, 0)
  const replay = await stream('?sinceSeq=0')
  await ingest({ messages: [message('n', 'next', { chatId: 'other' })] })
  assert.equal((await replay.next()).data.messageId, 'n')
})

test('a blocked reader resumes on drain and is disconnected if it falls too far behind', (t) => {
  const db = {
    isAccessTokenActive: () => true,
    loadExclusionMatcher: () => ({ idSet: new Set(), nameSet: new Set() }),
    getMessageById: (id) => ({ chatId: 'c', chatName: 'chat', seq: Number(id) }),
  }
  const streams = createEventStreams(db)
  t.after(streams.stop)
  const frames = []
  const res = Object.assign(new EventEmitter(), {
    writeHead() {},
    flushHeaders() {},
    write(frame) {
      frames.push(frame)
      return false
    },
    destroy() {
      this.destroyed = true
    },
  })
  streams.open({ headers: {} }, res, 1, null)
  const events = Array.from({ length: 2100 }, (_, i) => ({
    type: 'message',
    chatId: 'c',
    messageId: String(i + 1),
    anchor: i + 1,
  }))
  db.onEvents(events.slice(0, 2))
  assert.equal(frames.length, 1)
  res.emit('drain')
  assert.match(frames[1], /^id: 2\n/)
  db.onEvents(events.slice(2))
  assert.ok(res.destroyed)
  assert.equal(db.onEvents, null)
})
