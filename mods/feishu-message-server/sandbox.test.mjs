import assert from 'node:assert/strict'
import { it } from 'node:test'

import { startSandbox } from './sandbox.mjs'

const PNG = Buffer.from('89504e470d0a1a0a0000000d', 'hex')

it('serves what the played client received, through the documented endpoints only', async (t) => {
  const sandbox = await startSandbox({ me: { userId: '7000', name: '我' } })
  t.after(() => sandbox.stop())
  async function api(path, { method = 'GET', body, token = sandbox.readToken } = {}) {
    const res = await fetch(sandbox.url + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    return { status: res.status, res, json: () => res.json() }
  }

  const health = await (await fetch(sandbox.url + '/health')).json()
  assert.equal(health.bridgeOnline, true)
  assert.equal(health.bridgeOutdated, false)
  assert.equal(health.currentUserId, '7000')

  await sandbox.receive({
    chats: [
      { chatId: '71001', name: '测试群', avatar: PNG },
      { chatId: '71002', name: '张三', p2p: '7001' },
      { chatId: '71003', name: '话题群', topic: true },
    ],
    people: [{ userId: '7001', name: '张三' }],
    messages: [
      { messageId: '901', chatId: '71001', senderId: '7001', text: '看一下', mentions: ['7000'], images: [PNG] },
      { messageId: '902', chatId: '71001', senderId: '7001', file: { name: '日志.txt', data: Buffer.from('一行') } },
      { messageId: '903', chatId: '71001', senderId: '7001', sticker: { key: 'v3_sticker_0001', data: PNG } },
      { messageId: '904', chatId: '71002', senderId: '7001', text: '在吗', recalled: true },
      { messageId: '905', chatId: '71003', senderId: '7001', text: '话题', threadId: '905' },
      { messageId: '906', chatId: '71001', senderId: '7001', video: { name: '录屏.mp4', data: Buffer.from('mp4') } },
      { messageId: '907', chatId: '71001', senderId: '7001', text: '点一下', videos: [{ name: 'a.mp4', data: PNG }] },
    ],
  })
  const { messages } = await (await api('/api/messages?sinceSeq=0')).json()
  assert.deepEqual(
    messages.map((m) => m.textContent),
    ['看一下@我[图片]', '[文件] 日志.txt', '[表情]', '[已撤回消息]', '话题', '[视频] 录屏.mp4', '点一下[视频: a.mp4]']
  )
  assert.deepEqual(messages[0].mentions, [{ userId: '7000', name: '我' }])
  assert.equal(messages[0].senderName, '张三')
  assert.equal(messages[4].threadId, '905')
  const { chats } = await (await api('/api/chats')).json()
  assert.deepEqual(chats.map((c) => [c.name, Boolean(c.isP2p), c.isTopicGroup]).sort(), [
    ['张三', true, false],
    ['测试群', false, false],
    ['话题群', false, true],
  ])

  for (const path of [
    '/api/messages/901/images/0',
    '/api/messages/901/attachments/0',
    '/api/messages/907/attachments/0',
    '/api/stickers/v3_sticker_0001',
    '/api/chats/71001/avatar',
  ]) {
    const { res } = await api(path)
    assert.equal(res.status, 200, path)
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG, path)
  }
  assert.equal(await (await api('/api/messages/902/attachments/0')).res.text(), '一行')
  assert.equal(await (await api('/api/messages/906/attachments/0')).res.text(), 'mp4')

  const write = { method: 'POST', token: sandbox.writeToken }
  assert.equal((await api('/api/messages/901/reactions', { ...write, body: { type: 'SMILE' } })).status, 200)
  const { reactions } = await (await api('/api/messages/901/reactions?refresh=1')).json()
  assert.deepEqual(reactions, [{ type: 'SMILE', chatterIds: ['7000'], chatterCount: 1, reactedByMe: true }])
  await api('/api/messages/901/reactions/SMILE', { ...write, method: 'DELETE' })
  assert.deepEqual((await (await api('/api/messages/901/reactions?refresh=1')).json()).reactions, [])

  const card = { elements: [{ tag: 'markdown', content: '好了' }] }
  async function send(idempotencyKey, extra = {}) {
    const sent = await api('/api/chats/71001/card', { ...write, body: { card, idempotencyKey, ...extra } })
    return { status: sent.status, body: await sent.json() }
  }
  assert.equal((await send('sent-one')).body.openChatId, 'oc_sandbox71001')
  sandbox.client.cards = 'refused'
  assert.equal((await send('refused')).body.unconfirmed, false)
  sandbox.client.cards = 'lost'
  assert.equal((await send('lost')).body.unconfirmed, true)
  sandbox.client.cards = 'sent'
  assert.equal((await send('lost')).body.unconfirmed, true)
  assert.deepEqual(
    sandbox.client.sent.map((s) => s.card),
    [card, card]
  )
})

it('is an FMS without its client when asked', async (t) => {
  const sandbox = await startSandbox({ online: false })
  t.after(() => sandbox.stop())
  const health = await (await fetch(sandbox.url + '/health')).json()
  assert.equal(health.ok, true)
  assert.equal(health.bridgeOnline, false)
})
