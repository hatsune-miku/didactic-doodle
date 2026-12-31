import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { after, before, describe, it } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import vm from 'node:vm'

import { FmsDatabase } from './db.mjs'
import { createMediaCache } from './media-cache.mjs'
import { parseIngestPayload } from './parser.mjs'
import { compileSearchRegex } from './regex-index.mjs'
import { createFmsServer } from './server.mjs'

function readBridgeScript() {
  const yaml = readFileSync(new URL('./wal-mod-fms.yaml', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
  const marker = '      customScript: |\n'
  const start = yaml.indexOf(marker)
  assert.ok(start > 0, 'customScript block should exist in wal-mod-fms.yaml')
  return yaml
    .slice(start + marker.length)
    .replace(/^ {8}/gm, '')
    .replace('{{WAL_SERVICE_PORT}}', '19533')
    .replace('{{WAL_SERVICE_TOKEN}}', 'sim-token')
}

it('discovers previously read, muted and boxed groups on startup and recovers only missing history', async (t) => {
  const fms = createFmsServer({ port: 0, dbPath: ':memory:', ingestToken: 'sim-token' })
  const { port } = await fms.start()
  t.after(() => fms.stop())
  const base = 'http://127.0.0.1:' + port
  const { db } = fms
  function card(id) {
    return { id: 'msg-' + id, chatId: id, type: 13, createTime: 1700000000, content: { title: 'test' } }
  }
  db.upsertIngest(parseIngestPayload({ chats: { box: { name: 'metadata only' } }, messages: [card('known')] }))
  db.addExclusion({ matchType: 'id', matchValue: 'blocked' })
  db.addExclusion({ matchType: 'name', matchValue: 'noise' })
  const feedCalls = []
  const reads = []
  const errors = []
  const cursor = { id: '551', rankTime: '8900000000000000001' }
  function group(feedId, extra = {}) {
    return { feedId, chatData: { name: feedId, chatType: 2, unreadCount: 0, ...extra } }
  }
  async function callSdkApi(cmd, args) {
    const code = Number(cmd.split('|')[0])
    if (code === 2480) {
      feedCalls.push([args.filter, args.feedCursor.rankTime, args.boxId])
      if (args.boxId === 'inbox') return { previews: [group('box')] }
      if (args.filter === 7) return { previews: [group('read'), group('muted', { isRemind: false })] }
      if (args.feedCursor.id === '551') return { previews: [group('second')], feedCursor: cursor }
      return {
        data: {
          previews: [
            group('read'),
            group('known'),
            group('blocked'),
            group('noise'),
            group('p2p', { chatType: 1 }),
            group('private', { isCrypto: true }),
            { feedId: 'doc', docData: {} },
            { feedId: 'inbox', boxData: {} },
          ],
          feedCursor: cursor,
        },
      }
    }
    if (code === 1020) {
      reads.push([args.chatId, args.strategy, args.subscribChatEvent])
      if (args.chatId === 'read' && args.strategy === 2) return { entity: {} }
      return { entity: { messages: { m: card(args.chatId) } } }
    }
    errors.push(code)
  }
  const scanUrl = base + '/bridge/feed-scan'
  assert.equal((await fetch(scanUrl, { method: 'POST' })).status, 401)
  let nextPoll
  let epoch
  const sandbox = {
    window: {},
    console,
    LarkAPI: { transport: { onSdkPush() {}, callSdkApi } },
    clearTimeout,
    setTimeout: (fn) => setTimeout(fn, 1),
    setInterval: () => 0,
    fetch: async (url, opts) => {
      if (url.includes('/bridge/tasks') && !url.includes('includeWatermarks=1')) {
        return new Promise((resolve) => {
          nextPoll = (id) => resolve({ ok: true, json: async () => ({ wait: 20000, feedScanEpoch: id, tasks: [] }) })
        })
      }
      const response = await fetch(url.replace('127.0.0.1:19533', '127.0.0.1:' + port), opts)
      if (url.includes('/bridge/tasks')) epoch = (await response.clone().json()).feedScanEpoch
      return response
    },
  }
  vm.runInNewContext(readBridgeScript(), sandbox)
  async function waitForScan(recovered) {
    for (let n = 0; n < 100; n++) {
      const health = await (await fetch(base + '/health')).json()
      if (health.feedScan?.recovered === recovered) return health.feedScan
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.fail('missing scan report')
  }
  const info = await waitForScan(4)
  assert.equal(info.groups, 6)
  assert.equal(info.missing, 4)
  assert.deepEqual(feedCalls, [
    [1, '9223372036854775807', undefined],
    [1, cursor.rankTime, undefined],
    [7, '9223372036854775807', undefined],
    [1, '9223372036854775807', 'inbox'],
  ])
  assert.deepEqual(reads, [
    ['read', 2, false],
    ['read', 3, false],
    ['second', 2, false],
    ['muted', 2, false],
    ['box', 2, false],
  ])
  assert.equal(db.getMessageById('msg-read').chatName, 'read')
  assert.equal(db.getLatestSeq(), 5)
  const firstPoll = nextPoll
  firstPoll(epoch)
  for (let n = 0; n < 100 && firstPoll === nextPoll; n++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.notEqual(nextPoll, firstPoll)
  assert.equal(feedCalls.length, 4)
  nextPoll(epoch + 1)
  const again = await waitForScan(0)
  assert.equal(again.missing, 0)
  assert.equal(reads.length, 5)
  assert.deepEqual(errors, [])
})

describe('Feishu Message Server (FMS)', () => {
  let instance
  let baseUrl
  let accessToken
  let accessTokenId

  before(async () => {
    instance = createFmsServer({
      port: 0,
      dbPath: ':memory:',
      ingestToken: 'test-ingest-secret',
      adminToken: 'test-admin-secret',
    })
    const { host, port } = await instance.start()
    baseUrl = `http://${host}:${port}`
  })

  after(async () => {
    await instance.stop()
  })

  it('serves the built-in WebUI HTML at / without exposing message data', async () => {
    const res = await fetch(`${baseUrl}/`)
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') || '', /text\/html/i)
    const html = await res.text()
    assert.ok(html.includes('FMS 数据检视'))
    assert.ok(!html.includes('今晚发布'))
  })

  it('exposes /health without exposing message data', async () => {
    const res = await fetch(`${baseUrl}/health`)
    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.ok, true)
    assert.equal(data.service, 'feishu-message-server')
    assert.equal(data.runtime.platform, process.platform)
    assert.equal(data.runtime.arch, process.arch)
    assert.equal(data.runtime.node, process.versions.node)
    assert.equal(data.features.includes('attachment_frames'), data.runtime.ffmpeg && data.runtime.ffprobe)
    for (const feature of ['attachments', 'events', 'edits', 'stickers', 'backfill_latest']) {
      assert.ok(data.features.includes(feature), feature)
    }
    assert.deepEqual(data.notices, [])
    assert.equal(data.stats.messages, 0)
  })

  it('rejects /ingest without valid ingest token and accepts valid PUSH_MESSAGES_V2 payload', async () => {
    const bad = await fetch(`${baseUrl}/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-FMS-Ingest-Token': 'wrong' },
      body: JSON.stringify({}),
    })
    assert.equal(bad.status, 401)

    const payload = {
      events: [
        {
          cmdValue: 5065,
          entity: {
            chats: {
              c1: { id: 'c1', name: '项目研发群', type: 2, chatterCount: 12 },
            },
            chatters: {
              u1: { id: 'u1', name: '张三', enName: 'Zhang San', type: 1 },
              u2: { id: 'u2', name: 'Jira Agent', type: 2 },
            },
            messages: {
              m1: {
                id: 'm1',
                chatId: 'c1',
                fromId: 'u1',
                type: 4,
                createTime: '1765000000',
                content: {
                  richText: {
                    elementIds: ['e1', 'e2'],
                    elements: {
                      e1: { tag: 'TEXT', property: { content: '今晚发布 ' } },
                      e2: { tag: 'TEXT', property: { content: 'FMS v0.1' } },
                    },
                  },
                },
              },
              m2: {
                id: 'm2',
                chatId: 'c1',
                fromId: 'u2',
                type: 14,
                createTime: '1765000060',
                content: {
                  header: { title: 'RAPID-1001 缺陷通知' },
                  previewText: 'P1 故障已修复',
                },
              },
            },
          },
        },
      ],
    }

    const ok = await fetch(`${baseUrl}/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-FMS-Ingest-Token': 'test-ingest-secret',
        Origin: 'file://',
      },
      body: JSON.stringify(payload),
    })
    assert.equal(ok.status, 200)
    const body = await ok.json()
    assert.deepEqual(body.written, { chats: 1, chatters: 2, messages: 2, skippedExcluded: 0 })
  })

  // README「正文里的标记」是对外约定，改动要同时改文档和版本说明。
  it('writes what is not text into textContent as documented', () => {
    function text(type, content) {
      const { messages } = parseIngestPayload({ messages: [{ id: 'm', chatId: 'c', type, content }] })
      return messages[0].textContent
    }
    function rich(tag, property) {
      return text(4, { richText: { elementIds: ['1'], elements: { 1: { tag, property } } } })
    }
    assert.equal(rich(2, { image: {} }), '[图片]')
    assert.equal(rich(2, { image: { alt: '登录页' } }), '[图片: 登录页]')
    assert.equal(rich(18, { media: { name: 'a.mp4', mime: 'video/mp4' } }), '[视频: a.mp4]')
    assert.equal(rich(10, { emotion: { key: 'SMILE' } }), '[表情:SMILE]')
    assert.equal(rich(10, { emotion: {} }), '[表情]')
    assert.equal(text(5, {}), '[图片]')
    assert.equal(text(3, { name: 'a.log' }), '[文件] a.log')
    assert.equal(text(3, {}), '[文件]')
  })

  it('blocks unauthorized reads on REST and MCP endpoints', async () => {
    const r1 = await fetch(`${baseUrl}/api/messages`)
    assert.equal(r1.status, 401)

    const r2 = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    assert.equal(r2.status, 401)
  })

  it('issues Access Token via admin API and serves REST queries & MCP tools', async () => {
    const createRes = await fetch(`${baseUrl}/api/tokens`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-FMS-Admin-Token': 'test-admin-secret',
      },
      body: JSON.stringify({ name: 'test-client' }),
    })
    assert.equal(createRes.status, 201)
    const created = await createRes.json()
    assert.ok(created.token.startsWith('fms_'))
    accessToken = created.token
    accessTokenId = created.id

    // Stats with byType breakdown & chatters with messageCount
    const statsRes = await fetch(`${baseUrl}/api/stats`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    assert.equal(statsRes.status, 200)
    const statsData = await statsRes.json()
    assert.equal(statsData.messages, 2)
    assert.ok(Array.isArray(statsData.byType) && statsData.byType.length === 2)

    const chattersRes = await fetch(`${baseUrl}/api/chatters?limit=10&offset=0`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    assert.equal(chattersRes.status, 200)
    const chattersData = await chattersRes.json()
    assert.equal(chattersData.chatters.length, 2)
    assert.equal(chattersData.chatters[0].messageCount, 1)

    // REST search (Chinese substring)
    const searchRes = await fetch(`${baseUrl}/api/messages?q=${encodeURIComponent('发布')}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    assert.equal(searchRes.status, 200)
    const searchData = await searchRes.json()
    assert.equal(searchData.messages.length, 1)
    assert.equal(searchData.messages[0].messageId, 'm1')
    assert.equal(searchData.messages[0].senderName, '张三')
    assert.equal(searchData.messages[0].chatName, '项目研发群')
    assert.equal(searchData.messages[0].textContent, '今晚发布 FMS v0.1')

    // MCP initialize + tools/list + tools/call
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    assert.equal(initRes.status, 200)
    const initJson = await initRes.json()
    assert.equal(initJson.result.serverInfo.name, 'feishu-message-server')

    const callRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'fms_search_messages', arguments: { q: 'RAPID-1001' } },
      }),
    })
    assert.equal(callRes.status, 200)
    const callJson = await callRes.json()
    const parsedToolResult = JSON.parse(callJson.result.content[0].text)
    assert.equal(parsedToolResult.messages.length, 1)
    assert.equal(parsedToolResult.messages[0].id, 'm2')
    assert.equal(parsedToolResult.messages[0].type, 'CARD')
    assert.equal(parsedToolResult.messages[0].sender, 'Jira Agent')
    assert.equal(parsedToolResult.messages[0].chat, '项目研发群')
    // 确认已剔除无关字段
    assert.equal('rawJson' in parsedToolResult.messages[0], false)
    assert.equal('updateTime' in parsedToolResult.messages[0], false)
    assert.equal('rootId' in parsedToolResult.messages[0], false)
    assert.equal('threadId' in parsedToolResult.messages[0], false)
    assert.equal('isRecalled' in parsedToolResult.messages[0], false)
  })

  it('parses Feishu PC nested Protobuf-JSON richText (reply + @mention + text + POST tree + mergeForward)', async () => {
    const payload = {
      events: [
        {
          cmdValue: 5065,
          entity: {
            chats: { c2: { id: 'c2', name: 'CRM 优化群', type: 2 } },
            chatters: {},
            messages: {
              img1: {
                id: 'img1',
                chatId: 'c2',
                fromId: 'u_shawn',
                type: 5,
                createTime: '1765000100',
                content: { image: { key: 'img_v3_xxx' } },
              },
              reply1: {
                id: 'reply1',
                chatId: 'c2',
                fromId: 'u_hao',
                parentId: 'img1',
                rootId: 'img1',
                type: 4,
                createTime: '1765000120',
                content: {
                  richText: {
                    elementIds: ['3', '4'],
                    innerText: '',
                    elements: {
                      3: {
                        tag: 5,
                        property: { at: { userId: 'u_shawn', content: '董小龙（Shawn）' } },
                        childIds: [],
                      },
                      4: {
                        tag: 1,
                        property: { text: { content: ' 这个没法内测老师，直接全量吧，我们观察一下' } },
                        childIds: [],
                      },
                    },
                  },
                },
              },
              post1: {
                id: 'post1',
                chatId: 'c2',
                fromId: 'u_hao',
                type: 2,
                createTime: '1765000130',
                content: {
                  title: '',
                  richText: {
                    elementIds: ['1'],
                    elements: {
                      1: { tag: 22, property: { docs: {} }, childIds: ['2', '4', '6'] },
                      2: { tag: 3, property: { paragraph: {} }, childIds: ['3'] },
                      3: { tag: 1, property: { text: { content: '第一行说明' } }, childIds: [] },
                      4: { tag: 4, property: { figure: {} }, childIds: ['5'] },
                      5: { tag: 2, property: { image: { alt: '' } }, childIds: [] },
                      6: { tag: 4, property: { figure: {} }, childIds: ['7'] },
                      7: { tag: 18, property: { media: { name: 'demo.mp4', mime: 'video/mp4' } }, childIds: [] },
                    },
                  },
                },
              },
            },
          },
        },
      ],
    }

    const res = await fetch(`${baseUrl}/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-FMS-Ingest-Token': 'test-ingest-secret',
        Origin: 'file://',
      },
      body: JSON.stringify(payload),
    })
    assert.equal(res.status, 200)

    const msgRes = await fetch(`${baseUrl}/api/messages/reply1`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    assert.equal(msgRes.status, 200)
    const { message: replyMsg } = await msgRes.json()
    assert.equal(replyMsg.textContent, '@董小龙（Shawn） 这个没法内测老师，直接全量吧，我们观察一下')
    assert.equal(replyMsg.parentSenderName, '董小龙（Shawn）')
    assert.equal(replyMsg.parentMsgType, 'IMAGE')
    assert.equal(replyMsg.parentTextContent, '[图片]')

    const postRes = await fetch(`${baseUrl}/api/messages/post1`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    assert.equal(postRes.status, 200)
    const { message: postMsg } = await postRes.json()
    assert.equal(postMsg.textContent, '第一行说明\n[图片]\n[视频: demo.mp4]')

    // Type 13 bot interactive card (cardContent.jsonBody v2)
    const cardPayload = {
      events: [
        {
          cmdValue: 5065,
          entity: {
            chats: { c_bot: { id: 'c_bot', name: '项目告警通知', type: 2 } },
            messages: {
              card13: {
                id: 'card13',
                chatId: 'c_bot',
                fromId: 'bot_ticket',
                type: 13,
                createTime: '1765000200',
                content: {
                  cardContent: {
                    cardVersion: 2,
                    type: 2,
                    jsonBody: JSON.stringify({
                      body: {
                        elements: [
                          {
                            tag: 'div',
                            property: {
                              text: {
                                tag: 'markdown',
                                property: {
                                  elements: [
                                    { tag: 'link', property: { content: 'TICKET-249286' } },
                                    { tag: 'plain_text', property: { content: ' P1 语音问题' } },
                                  ],
                                },
                              },
                            },
                          },
                          {
                            tag: 'div',
                            property: {
                              text: {
                                tag: 'markdown',
                                property: {
                                  elements: [{ tag: 'plain_text', property: { content: '待处理 -> 处理中' } }],
                                },
                              },
                            },
                          },
                        ],
                      },
                    }),
                  },
                },
              },
            },
          },
        },
      ],
    }

    const cardIngest = await fetch(`${baseUrl}/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-FMS-Ingest-Token': 'test-ingest-secret',
        Origin: 'file://',
      },
      body: JSON.stringify(cardPayload),
    })
    assert.equal(cardIngest.status, 200)

    const cardRes = await fetch(`${baseUrl}/api/messages/card13`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    assert.equal(cardRes.status, 200)
    const { message: cardMsg } = await cardRes.json()
    assert.equal(cardMsg.msgType, 'CARD')
    assert.equal(cardMsg.textContent, 'TICKET-249286 P1 语音问题\n待处理 -> 处理中')
    // Verify rawJson transparently round-tripped via compressed cold store
    assert.ok(typeof cardMsg.rawJson === 'string' && cardMsg.rawJson.includes('TICKET-249286'))

    // Verify FTS5 trigram regex soundness (100% recall differential check against brute-force JS RegExp)
    const compiled1 = compileSearchRegex('TICKET-\\d+.*语音问题', 'i')
    assert.ok(compiled1.ftsQuery && compiled1.ftsQuery.includes('"TICKET-"'))
    const compiled2 = compileSearchRegex('\\d{4}', 'i')
    assert.equal(compiled2.ftsQuery, null)
    // Edge case 1: repeatable quantifier ab+c must NOT require "abc" (would miss "abbc")
    assert.equal(compileSearchRegex('ab+c', 'i').ftsQuery, null)
    // Edge case 2: repeatable group x(abc)+y must NOT require "xabcy" (only "abc")
    const compiledGroup = compileSearchRegex('x(abc)+y', 'i')
    assert.equal(compiledGroup.ftsQuery, '("abc")')
    // Edge case 3: surrogate-pair emoji has length 3 in UTF-16 but only 2 codepoints -> must fallback to null
    assert.equal(compileSearchRegex('😀a', 'i').ftsQuery, null)
    assert.ok(compileSearchRegex('😀ab', 'i').ftsQuery?.includes('"😀ab"'))
    // Edge case 4: /iu conservative fallback
    assert.equal(compileSearchRegex('status', 'iu').ftsQuery, null)

    const rxRest = await fetch(`${baseUrl}/api/messages?regex=${encodeURIComponent('TICKET-\\d+.*语音问题|全量吧')}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    assert.equal(rxRest.status, 200)
    const rxRestData = await rxRest.json()
    assert.equal(rxRestData.messages.length, 2)

    const rxBad = await fetch(`${baseUrl}/api/messages?regex=${encodeURIComponent('[unclosed')}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    assert.equal(rxBad.status, 400)

    const rxMcp = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: { name: 'fms_search_messages', arguments: { regex: '全量吧|RAPID-\\d+' } },
      }),
    })
    assert.equal(rxMcp.status, 200)
    const rxMcpData = JSON.parse((await rxMcp.json()).result.content[0].text)
    assert.equal(rxMcpData.messages.length, 2)

    // Verify default noisy chats (工单-TASK通知 / 机器人测试 / 邮箱助手) are dropped at /ingest and auto-locked by chat_id
    const noisyRes = await fetch(`${baseUrl}/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-FMS-Ingest-Token': 'test-ingest-secret',
        Origin: 'file://',
      },
      body: JSON.stringify({
        events: [
          {
            cmdValue: 5065,
            entity: {
              chats: { c_noisy: { id: 'c_noisy', name: '工单-TASK通知', type: 2 } },
              messages: {
                m_noisy: {
                  id: 'm_noisy',
                  chatId: 'c_noisy',
                  fromId: 'bot_1',
                  type: 4,
                  createTime: '1765000250',
                  content: { text: 'noisy spam' },
                },
              },
            },
          },
        ],
      }),
    })
    assert.equal(noisyRes.status, 200)
    const noisyBody = await noisyRes.json()
    assert.equal(noisyBody.written.messages, 0)
    assert.equal(noisyBody.written.skippedExcluded, 1)

    // Verify bridge receives auto-locked excludedChatIds
    const bridgePoll = await fetch(`${baseUrl}/bridge/tasks`, {
      headers: { 'X-FMS-Ingest-Token': 'test-ingest-secret', Origin: 'file://' },
    })
    const bridgeData = await bridgePoll.json()
    assert.ok(bridgeData.excludedChatIds.includes('c_noisy'))

    // MCP single-chat query omits redundant chatId/chat per message & preserves replyTo
    const mcpChatRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'fms_get_chat_messages', arguments: { chatId: 'c2', limit: 999 } },
      }),
    })
    assert.equal(mcpChatRes.status, 200)
    const mcpChatJson = JSON.parse((await mcpChatRes.json()).result.content[0].text)
    assert.equal(mcpChatJson.chatId, 'c2')
    assert.equal(mcpChatJson.chat, 'CRM 优化群')
    const mcpReply = mcpChatJson.messages.find((x) => x.id === 'reply1')
    assert.ok(mcpReply)
    assert.equal('chatId' in mcpReply, false)
    assert.equal('type' in mcpReply, false) // TEXT omits type in slim MCP
    assert.equal(mcpReply.replyTo.id, 'img1')
    assert.equal(mcpReply.replyTo.sender, '董小龙（Shawn）')
    assert.equal(mcpReply.replyTo.text, '[图片]')
  })

  it('supports bridge task queue for backfill_chat, chatChatters parsing, and MCP fms_backfill_chat', async () => {
    // 1. Bridge heartbeat makes bridgeOnline = true
    const hb = await fetch(`${baseUrl}/bridge/tasks`, {
      headers: { 'X-FMS-Ingest-Token': 'test-ingest-secret', Origin: 'file://' },
    })
    assert.equal(hb.status, 200)
    assert.deepEqual((await hb.json()).tasks, [])

    // 2. REST triggers backfill_chat
    const enqueueRes = await fetch(`${baseUrl}/api/sync/backfill-chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ chatId: 'c2', count: 50 }),
    })
    assert.equal(enqueueRes.status, 202)
    const { task } = await enqueueRes.json()
    assert.equal(task.type, 'backfill_chat')
    assert.equal(task.params.chatId, 'c2')

    // 3. Bridge pulls the queued task and simulates GetChatMessagesResponse with chatChatters
    const pollRes = await fetch(`${baseUrl}/bridge/tasks`, {
      headers: { 'X-FMS-Ingest-Token': 'test-ingest-secret', Origin: 'file://' },
    })
    assert.equal(pollRes.status, 200)
    const polled = await pollRes.json()
    assert.equal(polled.tasks.length, 1)
    assert.equal(polled.tasks[0].id, task.id)

    const ingestOlder = await fetch(`${baseUrl}/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-FMS-Ingest-Token': 'test-ingest-secret',
        Origin: 'file://',
      },
      body: JSON.stringify({
        events: [
          {
            cmdValue: 1020,
            entity: {
              chatChatters: {
                c2: {
                  chatters: {
                    u_hao: { id: 'u_hao', name: '张浩', type: 1 },
                  },
                },
              },
              messages: {
                old1: {
                  id: 'old1',
                  chatId: 'c2',
                  fromId: 'u_hao',
                  type: 4,
                  position: 10,
                  createTime: '1765000050',
                  content: {
                    richText: {
                      elementIds: ['1'],
                      elements: { 1: { tag: 1, property: { text: { content: '产品口头补充：灰度比例先 10%' } } } },
                    },
                  },
                },
              },
            },
          },
        ],
      }),
    })
    assert.equal(ingestOlder.status, 200)

    const repRes = await fetch(`${baseUrl}/bridge/tasks/${task.id}/report`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-FMS-Ingest-Token': 'test-ingest-secret',
        Origin: 'file://',
      },
      body: JSON.stringify({ status: 'done', fetchedMessages: 1, fetchedChatters: 1, reachedBeginning: false }),
    })
    assert.equal(repRes.status, 200)

    // Verify task done + senderName backfilled on earlier message reply1 too!
    const statusRes = await fetch(`${baseUrl}/api/sync/tasks/${task.id}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    const statusJson = await statusRes.json()
    assert.equal(statusJson.task.status, 'done')
    assert.equal(statusJson.task.fetchedMessages, 1)

    const replyCheck = await fetch(`${baseUrl}/api/messages/reply1`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    const { message: replyAfter } = await replyCheck.json()
    assert.equal(replyAfter.senderName, '张浩')
  })

  it('restricts backfill to a single chat and rejects concurrent sync tasks', async () => {
    const multiBad = await fetch(`${baseUrl}/api/sync/backfill-chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ chatId: 'c1,c2', count: 10 }),
    })
    assert.equal(multiBad.status, 400)

    const firstTaskRes = await fetch(`${baseUrl}/api/sync/backfill-chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ chatId: 'c2', count: 10 }),
    })
    assert.equal(firstTaskRes.status, 202)
    const { task: activeTask } = await firstTaskRes.json()

    const concurrentRes = await fetch(`${baseUrl}/api/sync/backfill-chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ chatId: 'c1', count: 10 }),
    })
    assert.equal(concurrentRes.status, 429)
    const busy = await concurrentRes.json()
    assert.equal(busy.code, 'sync_busy')
    assert.equal(busy.retryAfterSec, undefined)

    // Complete activeTask so queue is clean
    await fetch(`${baseUrl}/bridge/tasks`, {
      headers: { 'X-FMS-Ingest-Token': 'test-ingest-secret', Origin: 'file://' },
    })
    await fetch(`${baseUrl}/bridge/tasks/${activeTask.id}/report`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-FMS-Ingest-Token': 'test-ingest-secret',
        Origin: 'file://',
      },
      body: JSON.stringify({ status: 'done', fetchedMessages: 0, fetchedChatters: 0 }),
    })
  })

  it('reads the latest messages of a chat over REST and MCP, whatever is already stored', async (t) => {
    const fms = createFmsServer({ port: 0, dbPath: ':memory:', ingestToken: 'sim-token' })
    const { port } = await fms.start()
    t.after(() => fms.stop())
    const base = 'http://127.0.0.1:' + port
    fms.db.upsertIngest(
      parseIngestPayload({ messages: [{ id: 'm1', chatId: 'c1', type: 4, position: 40, content: { text: 'stored' } }] })
    )
    const { token } = fms.db.createAccessToken('reader')
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }
    const bridgeHeaders = { 'X-FMS-Ingest-Token': 'sim-token', 'Content-Type': 'application/json' }
    async function backfill(body) {
      const res = await fetch(base + '/api/sync/backfill-chat', { method: 'POST', headers, body: JSON.stringify(body) })
      return (await res.json()).task
    }
    async function finish(fetchedMessages) {
      const { tasks } = await (await fetch(base + '/bridge/tasks', { headers: bridgeHeaders })).json()
      assert.equal(tasks.length, 1)
      await fetch(`${base}/bridge/tasks/${tasks[0].id}/report`, {
        method: 'POST',
        headers: bridgeHeaders,
        body: JSON.stringify({ status: 'done', fetchedMessages }),
      })
      return tasks[0].params
    }
    const older = await backfill({ chatId: 'c1' })
    assert.equal(older.params.beforePosition, 40)
    await finish(1)
    const latest = await backfill({ chatId: 'c1', latest: true })
    assert.ok((await finish(7)).beforePosition <= 1)
    const seen = await (await fetch(base + '/api/sync/tasks/' + latest.id, { headers })).json()
    assert.equal(seen.task.status, 'done')
    assert.equal(seen.task.fetchedMessages, 7)

    const mcp = fetch(base + '/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'fms_backfill_chat', arguments: { chatId: 'c1', latest: true } },
      }),
    })
    while (
      !(await (await fetch(base + '/api/sync/tasks', { headers })).json()).tasks.some((x) => x.status === 'queued')
    );
    assert.ok((await finish(3)).beforePosition <= 1)
    assert.equal(JSON.parse((await (await mcp).json()).result.content[0].text).fetchedMessages, 3)
  })

  it('says whether a failed card may have been sent, and never sends it later or twice', async (t) => {
    const fms = createFmsServer({ port: 0, dbPath: ':memory:', ingestToken: 'sim-token', bridgeTimeoutMs: 150 })
    const { port } = await fms.start()
    t.after(() => fms.stop())
    const base = 'http://127.0.0.1:' + port
    const { token } = fms.db.createAccessToken('writer', 'write')
    const poll = base + '/bridge/tasks?bridgeVersion=0.14.0&capabilities=send_card'
    async function poke() {
      const res = await fetch(poll, { headers: { 'X-FMS-Ingest-Token': 'sim-token' } })
      return (await res.json()).tasks
    }
    async function send(idempotencyKey) {
      const res = await fetch(base + '/api/chats/71001/card', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'hello', idempotencyKey }),
      })
      return { status: res.status, ...(await res.json()) }
    }
    const offline = await send('k0')
    assert.equal(offline.status, 503)
    assert.equal(offline.unconfirmed, false)
    await poke()

    // Never taken by the client: not sent, and no longer there for it to take.
    const waited = await send('k1')
    assert.equal(waited.status, 504)
    assert.equal(waited.unconfirmed, false)
    assert.deepEqual(await poke(), [])

    // Taken and not heard of again: it may be in the chat, so the same key only gives that answer again.
    const pending = send('k2')
    let taken = []
    while (taken.length === 0) taken = await poke()
    const lost = await pending
    assert.equal(lost.status, 504)
    assert.equal(lost.unconfirmed, true)
    const again = await send('k2')
    assert.equal(again.status, 504)
    assert.equal(again.unconfirmed, true)
    assert.equal(again.error, lost.error)
    assert.deepEqual(await poke(), [])
  })

  it('shares the default 600 requests per 30 seconds between REST and MCP', async () => {
    const rlInstance = createFmsServer({
      port: 0,
      dbPath: ':memory:',
      ingestToken: 'rl-ingest',
      adminToken: 'rl-admin',
    })
    const { host, port } = await rlInstance.start()
    const rlBase = `http://${host}:${port}`
    try {
      const tokRes = await fetch(`${rlBase}/api/tokens`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-FMS-Admin-Token': 'rl-admin' },
        body: JSON.stringify({ name: 'rl-test' }),
      })
      const { token } = await tokRes.json()

      for (let i = 0; i < 599; i++) {
        const r = await fetch(`${rlBase}/api/stats`, {
          headers: { Authorization: `Bearer ${token}` },
        })
        assert.equal(r.status, 200)
        assert.equal(r.headers.get('x-ratelimit-limit'), '600')
        await r.arrayBuffer()
      }
      const lastAllowed = await fetch(`${rlBase}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      })
      assert.equal(lastAllowed.status, 200)
      assert.equal(lastAllowed.headers.get('x-ratelimit-remaining'), '0')

      const blockedRest = await fetch(`${rlBase}/api/stats`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      assert.equal(blockedRest.status, 429)
      assert.ok(Number(blockedRest.headers.get('retry-after')) >= 1)
      const limited = await blockedRest.json()
      assert.match(limited.error, /600 requests per 30 seconds/)
      assert.equal(limited.code, 'rate_limited')

      const blockedMcp = await fetch(`${rlBase}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      })
      assert.equal(blockedMcp.status, 429)
      const mcpErr = await blockedMcp.json()
      assert.equal(mcpErr.error.code, -32029)
    } finally {
      await rlInstance.stop()
    }
  })

  it('allows 100 write attempts per minute by default without blocking subsequent reads', async (t) => {
    const fms = createFmsServer({ port: 0, dbPath: ':memory:' })
    const { port } = await fms.start()
    t.after(() => fms.stop())
    const base = 'http://127.0.0.1:' + port
    const { token } = fms.db.createAccessToken('writer', 'write')
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }
    const invite = () => fetch(base + '/api/chats/71001/bots', { method: 'POST', headers, body: '{"botId":"123"}' })
    // No bridge is attached. Permitted attempts reach the offline check, never a real client.
    for (let i = 0; i < 100; i++) {
      const res = await invite()
      assert.equal(res.status, 503)
      await res.arrayBuffer()
    }
    const blocked = await invite()
    assert.equal(blocked.status, 429)
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1)
    const limited = await blocked.json()
    assert.match(limited.error, /100 write actions per 60 seconds/)
    assert.equal(limited.code, 'rate_limited')
    assert.ok(limited.retryAfterSec >= 1)
    const read = await fetch(base + '/api/stats', { headers })
    assert.equal(read.status, 200)
    assert.equal(read.headers.get('x-ratelimit-remaining'), '498')
  })

  it('parses Card Schema 2.0 newBody & summary fallback instead of downgrade placeholder', async () => {
    const schema2CardPayload = {
      events: [
        {
          cmdValue: 5065,
          entity: {
            chats: { c_v2: { id: 'c_v2', name: 'Miku 单聊', type: 1 } },
            messages: {
              card_schema2: {
                id: 'card_schema2',
                chatId: 'c_v2',
                fromId: 'bot_miku',
                type: 13,
                createTime: '1765000210',
                content: {
                  cardContent: {
                    cardVersion: 2,
                    jsonBody: JSON.stringify({
                      schema: '2.0',
                      body: {
                        elements: [
                          {
                            tag: 'markdown',
                            property: {
                              elements: [
                                { tag: 'plain_text', property: { content: '请升级至最新版本客户端，以查看内容' } },
                              ],
                            },
                          },
                        ],
                      },
                      newBody: {
                        tag: 'body',
                        property: {
                          elements: [
                            {
                              tag: 'div',
                              property: {
                                text: {
                                  tag: 'plain_text',
                                  property: { content: '【代发抄送】请确认 RAPID-4367 双打埋点方案' },
                                },
                              },
                            },
                          ],
                        },
                      },
                    }),
                  },
                },
              },
              card_footer_only: {
                id: 'card_footer_only',
                chatId: 'c_v2',
                fromId: 'u1',
                type: 13,
                createTime: '1765000220',
                content: {
                  cardContent: {
                    cardVersion: 2,
                    jsonBody: JSON.stringify({
                      body: {
                        elements: [
                          {
                            tag: 'note',
                            property: {
                              isFooter: true,
                              elements: [
                                { tag: 'img', property: {} },
                                { tag: 'plain_text', property: { content: 'Miku' } },
                              ],
                            },
                          },
                        ],
                      },
                    }),
                    jsonAttachment: {
                      summary: { items: [{ text: '卡片摘要：今晚 20:00 发布 v1.3.2' }] },
                    },
                  },
                },
              },
            },
          },
        },
      ],
    }

    const ingRes = await fetch(`${baseUrl}/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-FMS-Ingest-Token': 'test-ingest-secret', Origin: 'file://' },
      body: JSON.stringify(schema2CardPayload),
    })
    assert.equal(ingRes.status, 200)

    const m1Res = await fetch(`${baseUrl}/api/messages/card_schema2`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    const m1 = (await m1Res.json()).message
    assert.equal(m1.textContent, '【代发抄送】请确认 RAPID-4367 双打埋点方案')

    const m2Res = await fetch(`${baseUrl}/api/messages/card_footer_only`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    const m2 = (await m2Res.json()).message
    assert.equal(m2.textContent, '卡片摘要：今晚 20:00 发布 v1.3.2')
  })

  it('enforces bridge version check, token read/write scopes, required appId, openChatId persistence, and write audit logs', async () => {
    const actInstance = createFmsServer({
      port: 0,
      dbPath: ':memory:',
      ingestToken: 'act-ingest',
      adminToken: 'act-admin',
      writeRateLimitWindowMs: 60000,
      writeRateLimitMax: 5,
    })
    const { host, port } = await actInstance.start()
    const actBase = `http://${host}:${port}`
    try {
      // Issue read-only token (default) and write token
      const roTokRes = await fetch(`${actBase}/api/tokens`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-FMS-Admin-Token': 'act-admin' },
        body: JSON.stringify({ name: 'agent-reader' }),
      })
      const roCreated = await roTokRes.json()
      assert.equal(roCreated.scope, 'read')
      const roHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${roCreated.token}` }

      const rwTokRes = await fetch(`${actBase}/api/tokens`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-FMS-Admin-Token': 'act-admin' },
        body: JSON.stringify({ name: 'agent-writer', scope: 'write' }),
      })
      const rwCreated = await rwTokRes.json()
      assert.equal(rwCreated.scope, 'write')
      const rwHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${rwCreated.token}` }

      const bridgeHeaders = {
        'Content-Type': 'application/json',
        'X-FMS-Ingest-Token': 'act-ingest',
        Origin: 'file://',
      }
      const newBridgePollUrl = `${actBase}/bridge/tasks?bridgeVersion=0.14.0&capabilities=feed_scan,backfill_chat,sync_chatters,list_bots,invite_bot,send_card,send_card_topic,fetch_image,avatars,fetch_attachment,reactions`

      // 1. Offline bridge returns 503
      const offRes = await fetch(`${actBase}/api/bots`, { headers: roHeaders })
      assert.equal(offRes.status, 503)

      // 2. Legacy bridge poll (without bridgeVersion/capabilities) is flagged in /health and returns 426 on list_bots
      const legacyHb = await fetch(`${actBase}/bridge/tasks`, { headers: bridgeHeaders })
      assert.equal(legacyHb.status, 200)
      const legacyHealth = await (await fetch(`${actBase}/health`)).json()
      assert.equal(legacyHealth.bridgeOutdated, true)
      assert.equal(legacyHealth.bridgeVersion, 'legacy (<0.5.0)')
      assert.equal(legacyHealth.notices.length, 1)
      assert.equal(legacyHealth.notices[0].tone, 'warning')
      assert.match(legacyHealth.notices[0].text, /旧版/)

      const legacyBotsRes = await fetch(`${actBase}/api/bots`, { headers: roHeaders })
      assert.equal(legacyBotsRes.status, 426)
      assert.match((await legacyBotsRes.json()).error, /旧版/)

      // 3. Updated bridge poll clears bridgeOutdated
      const hb = await fetch(newBridgePollUrl, { headers: bridgeHeaders })
      assert.equal(hb.status, 200)
      const freshHealth = await (await fetch(`${actBase}/health`)).json()
      assert.equal(freshHealth.bridgeOutdated, false)
      assert.equal(freshHealth.bridgeVersion, '0.14.0')
      assert.deepEqual(freshHealth.notices, [])

      // 4. Read-only token is blocked with 403 on write endpoints & MCP write tools
      const roInvite = await fetch(`${actBase}/api/chats/71001/bots`, {
        method: 'POST',
        headers: roHeaders,
        body: JSON.stringify({ botId: '7001' }),
      })
      assert.equal(roInvite.status, 403)

      const roMcpCard = await fetch(`${actBase}/mcp`, {
        method: 'POST',
        headers: roHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: { name: 'fms_send_card', arguments: { chatId: '71001', text: 'hello' } },
        }),
      })
      const roMcpJson = await roMcpCard.json()
      assert.equal(roMcpJson.result.isError, true)
      assert.match(roMcpJson.result.content[0].text, /只读令牌/)

      // 5. Missing card & text returns 400; default appId falls back to Miku (cli_a7451669221f100d)
      const emptyRes = await fetch(`${actBase}/api/chats/71001/card`, {
        method: 'POST',
        headers: rwHeaders,
        body: JSON.stringify({}),
      })
      assert.equal(emptyRes.status, 400)

      // Both the header WAL gives every service and the one before it.
      for (const header of ['X-WAL-Service-Token', 'X-FMS-Admin-Token']) {
        const cfgBefore = await fetch(`${actBase}/api/config`, { headers: { [header]: 'act-admin' } })
        assert.equal((await cfgBefore.json()).defaultCardAppId, 'cli_a7451669221f100d')
        for (const url of ['/api/config', '/api/tokens']) {
          assert.equal((await fetch(actBase + url, { headers: { [header]: 'wrong' } })).status, 401)
        }
      }

      // 6. Admin PUT /api/config overrides defaultCardAppId dynamically
      const setCfgRes = await fetch(`${actBase}/api/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-FMS-Admin-Token': 'act-admin' },
        body: JSON.stringify({ defaultCardAppId: 'cli_default_app' }),
      })
      assert.equal(setCfgRes.status, 200)
      assert.equal((await setCfgRes.json()).defaultCardAppId, 'cli_default_app')

      // Helper: simulate updated Feishu bridge polling & completing next queued task
      const fulfillNextTask = async (handler) => {
        for (let i = 0; i < 30; i++) {
          const poll = await fetch(newBridgePollUrl, { headers: bridgeHeaders })
          const data = await poll.json()
          if (data.tasks.length > 0) {
            const t = data.tasks[0]
            const report = handler(t)
            await fetch(`${actBase}/bridge/tasks/${t.id}/report`, {
              method: 'POST',
              headers: bridgeHeaders,
              body: JSON.stringify(report),
            })
            return t
          }
          await new Promise((r) => setTimeout(r, 15))
        }
        throw new Error('Bridge simulator did not observe queued task')
      }

      // 7. GET /api/bots?q=Miku works with read-only token, passes q, returns text description & appId
      const listPromise = fetch(`${actBase}/api/bots?q=Miku&count=10`, { headers: roHeaders })
      await fulfillNextTask((t) => {
        assert.equal(t.type, 'list_bots')
        assert.deepEqual(t.params, { q: 'Miku', offset: 0, count: 10 })
        return {
          status: 'done',
          result: {
            bots: [{ botId: '7001', name: 'Miku', description: '嘟', appId: 'cli_miku', canJoinGroup: true }],
            q: 'Miku',
            offset: 0,
            count: 10,
            hasMore: false,
          },
        }
      })
      const listRes = await listPromise
      assert.equal(listRes.status, 200)
      const listData = await listRes.json()
      assert.equal(listData.bots[0].appId, 'cli_miku')
      assert.equal(listData.bots[0].description, '嘟')

      // 8. POST /api/chats/:chatId/bots returns alreadyInChat, newlyAdded, verifiedInChat, chatterCount
      const invitePromise = fetch(`${actBase}/api/chats/71001/bots`, {
        method: 'POST',
        headers: rwHeaders,
        body: JSON.stringify({ botIds: ['7001', '7002'] }),
      })
      await fulfillNextTask((t) => {
        assert.equal(t.type, 'invite_bot')
        return {
          status: 'done',
          result: {
            chatId: '71001',
            botIds: ['7001', '7002'],
            alreadyInChat: ['7002'],
            newlyAdded: ['7001'],
            verifiedInChat: ['7001', '7002'],
            chatterCount: 15,
            chat: { id: '71001', name: '测试群', chatterCount: 15 },
          },
        }
      })
      const inviteRes = await invitePromise
      assert.equal(inviteRes.status, 200)
      const inviteData = await inviteRes.json()
      assert.deepEqual(inviteData.alreadyInChat, ['7002'])
      assert.deepEqual(inviteData.newlyAdded, ['7001'])
      assert.equal(inviteData.chatterCount, 15)

      // 9. POST /api/chats/:chatId/card auto-wraps bare card JSON into { msg_type: "interactive", card } envelope without adding header
      const cardObj = {
        elements: [{ tag: 'div', text: { tag: 'lark_md', content: '素净测试卡片正文' } }],
      }
      const cardPromise = fetch(`${actBase}/api/chats/71001/card`, {
        method: 'POST',
        headers: rwHeaders,
        body: JSON.stringify({ card: cardObj }),
      })
      await fulfillNextTask((t) => {
        assert.equal(t.type, 'send_card')
        assert.equal(t.params.appId, 'cli_default_app')
        const sentEnvelope = JSON.parse(t.params.cardJson)
        assert.equal(sentEnvelope.msg_type, 'interactive')
        assert.equal(sentEnvelope.card.header, undefined)
        assert.equal(sentEnvelope.card.elements[0].text.content, '素净测试卡片正文')
        return {
          status: 'done',
          result: {
            dryRun: false,
            chatId: '71001',
            openChatId: 'oc_abc123def456',
            openMessageId: 'om_msg999',
            messageId: 'm_sent_1',
            appId: 'cli_default_app',
            cardKey: 'ck_123',
            status: 0,
          },
        }
      })
      const cardRes = await cardPromise
      assert.equal(cardRes.status, 200)
      const cardData = await cardRes.json()
      assert.equal(cardData.openChatId, 'oc_abc123def456')
      assert.equal(cardData.openMessageId, 'om_msg999')

      // Verify openChatId persisted into /api/chats and searchable by oc_ ID
      const chatsRes = await fetch(`${actBase}/api/chats?q=oc_abc123def456`, { headers: roHeaders })
      const chatsData = await chatsRes.json()
      assert.equal(chatsData.chats.length, 1)
      assert.equal(chatsData.chats[0].chatId, '71001')
      assert.equal(chatsData.chats[0].openChatId, 'oc_abc123def456')

      // 10. Non-zero sendCardInfos status returns 502 (never ok: true) AND writes audit log
      const failCardPromise = fetch(`${actBase}/api/chats/71002/card`, {
        method: 'POST',
        headers: rwHeaders,
        body: JSON.stringify({ text: '快捷文本素净卡片', appId: 'cli_explicit' }),
      })
      await fulfillNextTask((t) => {
        assert.equal(t.params.appId, 'cli_explicit')
        const env = JSON.parse(t.params.cardJson)
        assert.equal(env.msg_type, 'interactive')
        assert.equal(env.card.header, undefined)
        assert.equal(env.card.elements[0].text.content, '快捷文本素净卡片')
        return {
          status: 'error',
          result: { chatId: '71002', openChatId: 'oc_fail_chat' },
          error: '[step=7005 SEND_PREVIEW_CARD] chatId=71002 status=230002: Bot not in chat',
        }
      })
      const failCardRes = await failCardPromise
      assert.equal(failCardRes.status, 502)
      const failCard = await failCardRes.json()
      assert.match(failCard.error, /7005 SEND_PREVIEW_CARD/)
      assert.equal(failCard.unconfirmed, false)

      // Verify audit logs recorded both success and error with token identity
      const auditRes = await fetch(`${actBase}/api/audit-logs?limit=10`, { headers: roHeaders })
      assert.equal(auditRes.status, 200)
      const auditData = await auditRes.json()
      assert.equal(auditData.logs.length, 3)
      assert.equal(auditData.logs[0].tokenName, 'agent-writer')
      assert.equal(auditData.logs[0].status, 'error')
      assert.equal(auditData.logs[1].action, 'send_card')
      assert.equal(auditData.logs[1].status, 'ok')
    } finally {
      await actInstance.stop()
    }
  })

  it('routes REST and MCP topic cards through the real bridge script without falling back to 7005', async (t) => {
    const fms = createFmsServer({ port: 0, dbPath: ':memory:', ingestToken: 'sim-token', writeRateLimitMax: 20 })
    const { port } = await fms.start()
    const base = `http://127.0.0.1:${port}`
    const writer = fms.db.createAccessToken('test', 'write')
    const reader = fms.db.createAccessToken('read')
    const chatId = '123'
    const threadId = '7719492010125610170'
    const messageId = '7719492010125610171'
    const path = '/api/chats/' + chatId + '/card'
    const input = { text: 'topic card', threadId, idempotencyKey: 'patrol' }
    const bridgeHeaders = { 'X-FMS-Ingest-Token': 'sim-token' }
    async function api(url, body, token = writer.token) {
      const res = await fetch(base + url, {
        method: body ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: body ? JSON.stringify(body) : undefined,
      })
      return { status: res.status, data: await res.json() }
    }
    const stop = new AbortController()
    t.after(async () => {
      stop.abort()
      await fms.stop()
    })
    const oldPoll = base + '/bridge/tasks?bridgeVersion=0.9.2&capabilities=send_card'
    await fetch(oldPoll, { headers: bridgeHeaders })
    const legacy = await api(path, input)
    assert.equal(legacy.status, 502)
    assert.match(legacy.data.error, /send_card_topic/)
    assert.equal((await (await fetch(oldPoll, { headers: bridgeHeaders })).json()).tasks.length, 0)
    assert.equal((await api(path, input, reader.token)).status, 403)
    for (const value of [null, 123, '', ' ', '0', '1,2', ['123']]) {
      assert.equal((await api(path, { ...input, threadId: value })).status, 400)
    }
    // Leave an older renderer waiting before the capable renderer connects.
    const waiting = fetch(oldPoll + '&wait=5000', { headers: bridgeHeaders, signal: stop.signal })
    for (let i = 0; i < 30; i++) {
      const current = await api('/api/sync/tasks')
      if (current.data.bridgeHeldPolls === 1) break
      assert.ok(i < 29, 'legacy renderer should have started its long poll')
    }

    let scenario = ''
    const calls = []
    const cardContent = { type: 4, cardVersion: 2, jsonBody: '{}' }
    const reply = {
      id: messageId,
      chatId,
      type: 13,
      threadId,
      rootId: threadId,
      parentId: threadId,
      content: { cardContent },
    }
    async function callSdkApi(cmd, args) {
      const code = Number(cmd.split('|')[0])
      if (code === 2480) return { previews: [] }
      calls.push(code)
      if (code === 2221) {
        const thread = { id: threadId, rootMessageId: threadId, channel: { id: chatId, type: 1 } }
        if (scenario === 'wrong chat') thread.channel.id = '456'
        if (scenario === 'closed') thread.stateInfo = { state: 2 }
        if (scenario === 'missing') return {}
        const chat = { id: chatId, chatMode: scenario === 'regular' ? 1 : 3 }
        return { entity: { threads: { [threadId]: thread }, chats: { [chatId]: chat } } }
      }
      if (code === 7004) return { status: 0, cardKey: 'converted', cardContent }
      if (code === 1001) {
        assert.equal(args.type, 13)
        assert.equal(args.content.cardContent.cardVersion, 1)
        assert.equal(args.content.cardContent.richtext.innerText, 'topic card')
        reply.content = { cardContent: args.content.cardContent }
        assert.equal(args.channel.id, chatId)
        assert.equal(args.threadId, threadId)
        assert.equal(args.parentId, threadId)
        assert.equal(args.rootId, threadId)
        assert.ok(!args.isReplyInThread)
        const q = { ...reply, cid: 'draft', isNewTopic: scenario === 'new topic' }
        if (scenario === 'empty draft') q.content = { cardContent: { richtext: {} } }
        return { cid: 'draft', entity: { quasiMessages: { draft: q } } }
      }
      if (code === 2103) return {}
      if (code === 2003) {
        assert.equal(args.cid, 'draft')
        return { messageId }
      }
      if (code === 1) {
        if (scenario === 'unconfirmed') return {}
        if (scenario === 'empty reply') reply.content = { cardContent: { richtext: { innerText: '', elementIds: [] } } }
        return { entity: { messages: { [messageId]: reply } } }
      }
      if (code === 7005) {
        if (scenario === 'lost response') throw new Error('disconnected')
        const status = scenario === 'rejected' ? 230002 : 0
        return { sendCardInfos: [{ chatId, status, openMessageId: 'om_normal' }] }
      }
      throw new Error('Unexpected SDK command: ' + code)
    }
    const ready = Promise.withResolvers()
    vm.runInNewContext(readBridgeScript(), {
      window: {},
      console,
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => 0,
      LarkAPI: { transport: { onSdkPush: () => {}, callSdkApi } },
      fetch: async (url, options) => {
        const res = await fetch(url.replace('http://127.0.0.1:19533', base), { ...options, signal: stop.signal })
        if (url.includes('includeWatermarks=1')) ready.resolve()
        return res
      },
    })
    await ready.promise
    for (const url of ['/health', '/api/stats']) {
      assert.ok((await api(url)).data.bridgeCapabilities.includes('send_card_topic'))
    }
    const dry = await api('/mcp', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'fms_send_card', arguments: { chatId, threadId, text: 'test', dryRun: true } },
    })
    assert.equal(JSON.parse(dry.data.result.content[0].text).threadId, threadId)
    assert.deepEqual((await (await waiting).json()).tasks, [])
    assert.deepEqual(calls.splice(0), [2221, 7004])
    // A partial push may precede the canonical read-back.
    fms.db.upsertIngest(
      parseIngestPayload({ entity: { messages: { [messageId]: { id: messageId, chatId, type: 13 } } } })
    )
    const card = { body: { elements: [{ tag: 'markdown', content: '**topic card**' }] } }
    const request = { card, threadId, idempotencyKey: input.idempotencyKey }
    const delivered = await api(path, request)
    assert.equal(delivered.status, 200, delivered.data.error)
    assert.equal(delivered.data.threadId, threadId)
    assert.equal(delivered.data.messageId, messageId)
    assert.deepEqual(calls.splice(0), [2221, 7004, 1001, 2003, 1])
    const stored = (await api('/api/messages/' + messageId)).data.message
    assert.equal(stored.threadId, threadId)
    assert.equal(stored.rootId, threadId)
    assert.equal(stored.msgType, 'CARD')
    assert.equal(stored.textContent, 'topic card')
    assert.equal((await api(path, request)).data.idempotentReplay, true)
    for (const value of ['987', undefined]) {
      assert.equal((await api(path, { ...request, threadId: value })).status, 409)
    }
    assert.equal(calls.length, 0)
    const unsupported = await api(path, { threadId, card: { elements: [{ tag: 'button' }] } })
    assert.equal(unsupported.status, 400)
    for (scenario of [
      'wrong chat',
      'missing',
      'closed',
      'regular',
      'new topic',
      'empty draft',
      'empty reply',
      'unconfirmed',
    ]) {
      const body = { ...input, idempotencyKey: scenario }
      const failed = await api(path, body)
      assert.equal(failed.status, 502, failed.data.error)
      assert.ok(failed.data.error)
      const unconfirmed = scenario === 'unconfirmed' || scenario === 'empty reply'
      assert.equal(failed.data.unconfirmed, unconfirmed)
      if (unconfirmed) {
        const replay = await api(path, body)
        assert.equal(replay.status, 502)
        assert.equal(replay.data.unconfirmed, true)
        assert.deepEqual(calls.splice(0), [2221, 7004, 1001, 2003, 1])
      } else {
        const created = scenario === 'new topic' || scenario === 'empty draft'
        assert.deepEqual(calls.splice(0), created ? [2221, 7004, 1001, 2103] : [2221])
      }
    }
    const ordinary = await api(path, { text: 'normal' })
    assert.equal(ordinary.data.openMessageId, 'om_normal')
    assert.deepEqual(calls.splice(0), [7004, 7005])
    for (scenario of ['rejected', 'lost response']) {
      const failed = await api(path, { text: 'normal', idempotencyKey: scenario })
      assert.equal(failed.status, 502)
      assert.equal(failed.data.unconfirmed, scenario === 'lost response')
      assert.deepEqual(calls.splice(0), [7004, 7005])
      await api(path, { text: 'normal', idempotencyKey: scenario })
      assert.deepEqual(calls.splice(0), scenario === 'rejected' ? [7004, 7005] : [])
    }
  })

  it('supports bridge identity (/api/me), mentions/isAtAll/senderType, cross-chat monotonic seq, and send_card idempotencyKey', async () => {
    const v6 = createFmsServer({
      port: 0,
      dbPath: ':memory:',
      ingestToken: 'v6-ingest',
      adminToken: 'v6-admin',
      writeRateLimitWindowMs: 60000,
      writeRateLimitMax: 5,
    })
    const { host, port } = await v6.start()
    const v6Base = `http://${host}:${port}`
    try {
      const rwTok = await (
        await fetch(`${v6Base}/api/tokens`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-FMS-Admin-Token': 'v6-admin' },
          body: JSON.stringify({ name: 'patrol-bot', scope: 'write' }),
        })
      ).json()
      const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${rwTok.token}` }
      const bridgeHeaders = {
        'Content-Type': 'application/json',
        'X-FMS-Ingest-Token': 'v6-ingest',
        Origin: 'file://',
      }

      // 1. Bridge reports current logged-in Feishu user
      const idRes = await fetch(`${v6Base}/bridge/identity`, {
        method: 'POST',
        headers: bridgeHeaders,
        body: JSON.stringify({
          userId: '7369048451516825603',
          name: '关镇（cake）',
          enName: 'Guan Zhen',
          tenantId: '6789045875625689089',
        }),
      })
      assert.equal(idRes.status, 200)

      const meRes = await fetch(`${v6Base}/api/me`, { headers: authHeaders })
      assert.equal(meRes.status, 200)
      const meData = await meRes.json()
      assert.equal(meData.user.userId, '7369048451516825603')
      assert.equal(meData.user.name, '关镇（cake）')
      assert.equal(meData.user.tenantId, '6789045875625689089')

      const health = await (await fetch(`${v6Base}/health`)).json()
      assert.equal(health.currentUserId, '7369048451516825603')
      assert.equal(health.latestSeq, 0)

      // 2. Ingest messages across two chats (user + bot senders, @mentions, @all, card jsonAttachment.atUsers)
      const ing1 = await fetch(`${v6Base}/ingest`, {
        method: 'POST',
        headers: bridgeHeaders,
        body: JSON.stringify({
          events: [
            {
              cmdValue: 5065,
              entity: {
                chats: {
                  chat_a: { id: 'chat_a', name: '前端群', type: 2 },
                  chat_b: { id: 'chat_b', name: '告警群', type: 2 },
                },
                chatters: {
                  u_alice: { id: 'u_alice', name: 'Alice', type: 1 },
                  b_jira: { id: 'b_jira', name: 'Jira Agent', type: 2 },
                },
                messages: {
                  seq_m1: {
                    id: 'seq_m1',
                    chatId: 'chat_a',
                    fromId: 'u_alice',
                    type: 4,
                    createTime: '1765001000',
                    content: {
                      richText: {
                        elementIds: ['e1', 'e2'],
                        elements: {
                          e1: { tag: 5, property: { at: { userId: '7369048451516825603', content: '@关镇（cake）' } } },
                          e2: { tag: 1, property: { text: { content: ' 请看一下巡检告警' } } },
                        },
                      },
                    },
                  },
                  seq_m2: {
                    id: 'seq_m2',
                    chatId: 'chat_b',
                    fromId: 'b_jira',
                    type: 13,
                    isAtAll: true,
                    createTime: '1765001010',
                    content: {
                      cardContent: {
                        cardVersion: 2,
                        jsonBody: JSON.stringify({
                          body: {
                            elements: [
                              {
                                tag: 'div',
                                property: { text: { tag: 'plain_text', property: { content: 'Jira 变更通知' } } },
                              },
                            ],
                          },
                        }),
                        jsonAttachment: {
                          atUsers: {
                            ou_cake_123: { userId: '7369048451516825603', content: '关镇（cake）' },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          ],
        }),
      })
      assert.equal(ing1.status, 200)

      // Duplicate re-ingest of seq_m1 must NOT change its seq or advance latestSeq
      await fetch(`${v6Base}/ingest`, {
        method: 'POST',
        headers: bridgeHeaders,
        body: JSON.stringify({
          events: [
            {
              cmdValue: 5065,
              entity: {
                messages: {
                  seq_m1: {
                    id: 'seq_m1',
                    chatId: 'chat_a',
                    fromId: 'u_alice',
                    type: 4,
                    createTime: '1765001000',
                    content: { text: '@关镇（cake） 请看一下巡检告警' },
                  },
                },
              },
            },
          ],
        }),
      })

      const page1 = await (await fetch(`${v6Base}/api/messages?sinceSeq=0`, { headers: authHeaders })).json()
      assert.equal(page1.latestSeq, 2)
      assert.equal(page1.nextSeq, 2)
      assert.equal(page1.messages.length, 2)
      assert.equal(page1.messages[0].messageId, 'seq_m1')
      assert.equal(page1.messages[0].seq, 1)
      assert.equal(page1.messages[0].senderType, 'user')
      assert.deepEqual(page1.messages[0].mentions, [{ userId: '7369048451516825603', name: '关镇（cake）' }])
      assert.equal(page1.messages[0].isAtAll, false)

      assert.equal(page1.messages[1].messageId, 'seq_m2')
      assert.equal(page1.messages[1].seq, 2)
      assert.equal(page1.messages[1].senderType, 'bot')
      assert.deepEqual(page1.messages[1].mentions, [{ userId: '7369048451516825603', name: '关镇（cake）' }])
      assert.equal(page1.messages[1].isAtAll, true)

      // Ingest a 3rd message and verify incremental polling sinceSeq=2 returns only seq=3
      await fetch(`${v6Base}/ingest`, {
        method: 'POST',
        headers: bridgeHeaders,
        body: JSON.stringify({
          events: [
            {
              cmdValue: 5065,
              entity: {
                messages: {
                  seq_m3: {
                    id: 'seq_m3',
                    chatId: 'chat_a',
                    fromId: 'u_alice',
                    type: 4,
                    createTime: '1765001020',
                    content: { text: '已恢复' },
                  },
                },
              },
            },
          ],
        }),
      })
      const page2 = await (await fetch(`${v6Base}/api/messages?sinceSeq=2`, { headers: authHeaders })).json()
      assert.equal(page2.latestSeq, 3)
      assert.equal(page2.nextSeq, 3)
      assert.equal(page2.messages.length, 1)
      assert.equal(page2.messages[0].messageId, 'seq_m3')
      assert.equal(page2.messages[0].seq, 3)

      // Context endpoint also hydrates seq / senderType / mentions / isAtAll
      const ctx = await (await fetch(`${v6Base}/api/messages/seq_m3/context`, { headers: authHeaders })).json()
      assert.equal(ctx.anchor.seq, 3)
      assert.equal(ctx.before[0].senderType, 'user')
      assert.equal(ctx.before[0].mentions[0].userId, '7369048451516825603')

      // MCP fms_stats and fms_search_messages expose currentUser, latestSeq, sinceSeq, nextSeq, mentions, senderType
      const mcpStats = await (
        await fetch(`${v6Base}/mcp`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 101,
            method: 'tools/call',
            params: { name: 'fms_stats', arguments: {} },
          }),
        })
      ).json()
      const mcpStatsData = JSON.parse(mcpStats.result.content[0].text)
      assert.equal(mcpStatsData.currentUser.userId, '7369048451516825603')
      assert.equal(mcpStatsData.latestSeq, 3)

      const mcpSearch = await (
        await fetch(`${v6Base}/mcp`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 102,
            method: 'tools/call',
            params: { name: 'fms_search_messages', arguments: { sinceSeq: 1 } },
          }),
        })
      ).json()
      const mcpSearchData = JSON.parse(mcpSearch.result.content[0].text)
      assert.equal(mcpSearchData.latestSeq, 3)
      assert.equal(mcpSearchData.nextSeq, 3)
      assert.equal(mcpSearchData.messages.length, 2)
      assert.equal(mcpSearchData.messages[0].seq, 2)
      assert.equal(mcpSearchData.messages[0].senderType, 'bot')
      assert.equal(mcpSearchData.messages[0].isAtAll, true)

      // 3. send_card (7004/7005 with Miku default appId + auto-envelope) idempotencyKey + topic group PUSH_THREADS (5028) + chatMode/isTopicGroup + card @name hydration
      const pollUrl = `${v6Base}/bridge/tasks?bridgeVersion=0.8.0&capabilities=backfill_chat,sync_chatters,list_bots,invite_bot,send_card`
      await fetch(pollUrl, { headers: bridgeHeaders })

      // Ingest a PUSH_THREADS (5028) payload for a topic group (chatMode: 3) + card with atUsers-only @ name
      const threadPushRes = await fetch(`${v6Base}/ingest`, {
        method: 'POST',
        headers: bridgeHeaders,
        body: JSON.stringify({
          events: [
            {
              cmdValue: 5028,
              entity: {
                chats: {
                  topic_chat_1: { id: 'topic_chat_1', name: 'mikugrouptest22', type: 2, chatMode: 3 },
                },
                threads: {
                  th_root_1: {
                    id: 'th_root_1',
                    channel: { id: 'topic_chat_1', type: 1 },
                    message: {
                      id: 'th_msg_1',
                      chatId: 'topic_chat_1',
                      threadId: 'th_root_1',
                      fromId: '7369048451516825603',
                      type: 13,
                      createTime: '1765001050',
                      content: {
                        cardContent: {
                          cardVersion: 2,
                          jsonBody: JSON.stringify({
                            body: {
                              elements: [
                                {
                                  tag: 'markdown',
                                  property: {
                                    elements: [
                                      { tag: 'plain_text', property: { content: '你好 ' } },
                                      { tag: 'at', property: { userID: 'ou_cake_only_in_att' } },
                                      { tag: 'plain_text', property: { content: ' 请查收' } },
                                    ],
                                  },
                                },
                              ],
                            },
                          }),
                          jsonAttachment: {
                            atUsers: {
                              ou_cake_only_in_att: { userId: '7369048451516825603', content: '关镇（cake）' },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          ],
        }),
      })
      assert.equal(threadPushRes.status, 200)

      const topicChats = await (await fetch(`${v6Base}/api/chats?q=mikugrouptest22`, { headers: authHeaders })).json()
      assert.equal(topicChats.chats.length, 1)
      assert.equal(topicChats.chats[0].chatMode, 3)
      assert.equal(topicChats.chats[0].isTopicGroup, true)

      const thMsg = await (await fetch(`${v6Base}/api/messages/th_msg_1`, { headers: authHeaders })).json()
      assert.equal(thMsg.message.textContent, '你好 @关镇（cake） 请查收')
      assert.deepEqual(thMsg.message.mentions, [{ userId: '7369048451516825603', name: '关镇（cake）' }])

      let bridgeDispatches = 0
      const fulfillOne = async () => {
        for (let i = 0; i < 30; i++) {
          const poll = await (await fetch(pollUrl, { headers: bridgeHeaders })).json()
          if (poll.tasks.length > 0) {
            bridgeDispatches++
            const t = poll.tasks[0]
            assert.equal(t.params.appId, 'cli_a7451669221f100d')
            await fetch(`${v6Base}/bridge/tasks/${t.id}/report`, {
              method: 'POST',
              headers: bridgeHeaders,
              body: JSON.stringify({
                status: 'done',
                result: {
                  dryRun: false,
                  chatId: 'chat_a',
                  openChatId: 'oc_chat_a',
                  openMessageId: 'om_idem_1',
                  messageId: 'm_idem_1',
                  appId: t.params.appId,
                  cardKey: 'ck_idem',
                  status: 0,
                },
              }),
            })
            return
          }
          await new Promise((r) => setTimeout(r, 15))
        }
        throw new Error('Bridge did not receive task')
      }

      const cardBody = { elements: [{ tag: 'div', text: { tag: 'lark_md', content: '巡检提醒内容' } }] }
      const send1Promise = fetch(`${v6Base}/api/chats/chat_a/card`, {
        method: 'POST',
        headers: { ...authHeaders, 'Idempotency-Key': 'patrol-alert-001' },
        body: JSON.stringify({ card: cardBody }),
      })
      await fulfillOne()
      const send1 = await send1Promise
      assert.equal(send1.status, 200)
      const send1Data = await send1.json()
      assert.equal(send1Data.openMessageId, 'om_idem_1')
      assert.equal(send1Data.idempotentReplay, undefined)
      assert.equal(bridgeDispatches, 1)

      // Identical replay (using body idempotencyKey this time) returns cached result immediately without bridge task
      const send2 = await fetch(`${v6Base}/api/chats/chat_a/card`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ card: cardBody, idempotencyKey: 'patrol-alert-001' }),
      })
      assert.equal(send2.status, 200)
      const send2Data = await send2.json()
      assert.equal(send2Data.idempotentReplay, true)
      assert.equal(send2Data.openMessageId, 'om_idem_1')
      assert.equal(bridgeDispatches, 1)

      // Same idempotencyKey with different content returns 409 Conflict
      const send3 = await fetch(`${v6Base}/api/chats/chat_a/card`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          card: { elements: [{ tag: 'div', text: { tag: 'lark_md', content: '不同内容' } }] },
          idempotencyKey: 'patrol-alert-001',
        }),
      })
      assert.equal(send3.status, 409)
      assert.equal(bridgeDispatches, 1)
    } finally {
      await v6.stop()
    }
  })

  it('migrates a legacy v0.4.0 SQLite database cleanly without failing on missing seq/chat_mode/scope columns', async () => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const { DatabaseSync } = await import('node:sqlite')
    const { FmsDatabase } = await import('./db.mjs')

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fms-legacy-mig-'))
    const dbFile = path.join(tmpDir, 'fms.db')
    try {
      // Seed exact v0.4.0 schema (no seq, open_chat_id, chat_mode, open_message_id, mentions_json, is_at_all, scope)
      const legacy = new DatabaseSync(dbFile)
      legacy.exec(`
        CREATE TABLE fms_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE chats (
          chat_id TEXT PRIMARY KEY,
          name TEXT NOT NULL DEFAULT '',
          chat_type TEXT NOT NULL DEFAULT 'group',
          is_p2p INTEGER NOT NULL DEFAULT 0,
          chatter_count INTEGER NOT NULL DEFAULT 0,
          last_message_time INTEGER,
          raw_json TEXT,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE chatters (
          chatter_id TEXT PRIMARY KEY,
          name TEXT NOT NULL DEFAULT '',
          en_name TEXT NOT NULL DEFAULT '',
          alias TEXT NOT NULL DEFAULT '',
          chatter_type TEXT NOT NULL DEFAULT 'user',
          avatar_key TEXT NOT NULL DEFAULT '',
          raw_json TEXT,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE messages (
          message_id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL,
          sender_id TEXT NOT NULL DEFAULT '',
          sender_name TEXT NOT NULL DEFAULT '',
          chat_name TEXT NOT NULL DEFAULT '',
          msg_type TEXT NOT NULL DEFAULT 'UNKNOWN',
          text_content TEXT NOT NULL DEFAULT '',
          root_id TEXT NOT NULL DEFAULT '',
          parent_id TEXT NOT NULL DEFAULT '',
          thread_id TEXT NOT NULL DEFAULT '',
          position INTEGER NOT NULL DEFAULT 0,
          is_recalled INTEGER NOT NULL DEFAULT 0,
          create_time INTEGER NOT NULL,
          update_time INTEGER NOT NULL,
          ingested_at INTEGER NOT NULL
        );
        CREATE TABLE excluded_chats (
          rule_key TEXT PRIMARY KEY,
          match_type TEXT NOT NULL,
          match_value TEXT NOT NULL,
          chat_name TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL
        );
        CREATE TABLE access_tokens (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          token_hash TEXT NOT NULL UNIQUE,
          token_prefix TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          last_used_at INTEGER,
          revoked_at INTEGER
        );
        INSERT INTO chats VALUES ('c_topic', 'mikugrouptest22', '2', 0, 2, 1765000000000, '{"id":"c_topic","chatMode":3,"avatarKey":"migrated"}', 1765000000000);
        INSERT INTO messages VALUES ('m_old_1', 'c_topic', 'u1', '关镇', 'mikugrouptest22', 'POST', '旧消息1', '', '', 'm_old_1', 1, 0, 1765000001000, 1765000001000, 1765000001000);
        INSERT INTO messages VALUES ('m_old_2', 'c_topic', 'u1', '关镇', 'mikugrouptest22', 'POST', '旧消息2', '', '', 'm_old_2', 2, 0, 1765000002000, 1765000002000, 1765000002000);
      `)
      legacy.close()

      const upgraded = new FmsDatabase(dbFile, { seedDefaultExclusions: false })
      try {
        assert.equal(upgraded.getLatestSeq(), 2)
        const chats = upgraded.listChats()
        assert.equal(chats[0].avatarKey, 'migrated')
        assert.equal(chats[0].chatMode, 3)
        assert.equal(chats[0].isTopicGroup, true)
        const msgs = upgraded.queryMessages({ sinceSeq: 0 })
        assert.equal(msgs.length, 2)
        assert.equal(msgs[0].seq, 1)
        assert.equal(msgs[1].seq, 2)
      } finally {
        upgraded.close()
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('returns chatWatermarks on /bridge/tasks?includeWatermarks=1 and runs universal regular-group red-dot catchup in wal-mod-fms.yaml', async () => {
    const bridgeHeaders = {
      'Content-Type': 'application/json',
      'X-FMS-Ingest-Token': 'test-ingest-secret',
      Origin: 'file://',
    }
    const plainPoll = await (await fetch(`${baseUrl}/bridge/tasks`, { headers: bridgeHeaders })).json()
    assert.equal(plainPoll.chatWatermarks, undefined)

    const wmPoll = await (await fetch(`${baseUrl}/bridge/tasks?includeWatermarks=1`, { headers: bridgeHeaders })).json()
    assert.equal(typeof wmPoll.chatWatermarks, 'object')
    assert.ok(wmPoll.chatWatermarks.c1, 'expected watermark for ingested chat c1')
    assert.ok(wmPoll.chatWatermarks.c1.lastTime > 0)

    const listeners = new Map()
    const sdkCalls = []
    const postedEvents = []
    const activeTimers = []
    const bridgePolls = []

    const sandbox = {
      window: {},
      console,
      Date,
      Math,
      Number,
      String,
      Boolean,
      Object,
      Array,
      Set,
      Map,
      Promise,
      JSON,
      encodeURIComponent,
      setTimeout: (fn, ms) => {
        const id = setTimeout(fn, Math.min(ms, 40))
        activeTimers.push(id)
        return id
      },
      clearTimeout: (id) => clearTimeout(id),
      setInterval: () => 0,
      fetch: async (url, opts) => {
        const u = String(url)
        if (u.includes('/bridge/tasks')) {
          bridgePolls.push(u)
          // Like FMS: a poll asking for watermarks is answered at once; a later poll with nothing queued is held
          if (!u.includes('includeWatermarks=1')) {
            return new Promise(() => {})
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              tasks: [],
              wait: 20000,
              excludedChatIds: ['excluded_grp'],
              topicChatIds: [],
              chatWatermarks: {
                normal_grp_1: { maxPos: 10, lastTime: 1796790000000 },
                normal_grp_2: { maxPos: 20, lastTime: 1796790000000 },
                read_only_grp: { maxPos: 5, lastTime: 1796790000000 },
              },
            }),
          }
        }
        if (u.includes('/ingest')) {
          const parsed = JSON.parse(opts.body)
          postedEvents.push(...(parsed.events || []))
          return { ok: true, status: 200, json: async () => ({ ok: true }) }
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) }
      },
    }
    sandbox.globalThis = sandbox
    sandbox.LarkAPI = {
      transport: {
        onSdkPush: (cmd, cb) => {
          const num = Number(String(cmd).split('|')[0])
          listeners.set(num, cb)
        },
        callSdkApi: async (cmd, payload) => {
          const num = Number(String(cmd).split('|')[0])
          sdkCalls.push({ num, payload })
          if (num === 1020 && payload.chatId === 'normal_grp_1') {
            if (payload.strategy === 2) {
              // Simulate stale local cache still stuck at pos 10
              return {
                data: {
                  entity: {
                    messages: {
                      m_old: { id: 'm_old', chatId: 'normal_grp_1', position: 10, createTime: '1796790000' },
                    },
                  },
                },
              }
            }
            // strategy 3 returns fresh server message pos 11
            return {
              data: {
                entity: {
                  messages: {
                    m_new: { id: 'm_new', chatId: 'normal_grp_1', position: 11, createTime: '1796790120' },
                  },
                },
              },
            }
          }
          return { data: { entity: {} } }
        },
      },
    }

    try {
      vm.runInNewContext(readBridgeScript(), sandbox)
      // Wait for initial pollBridgeTasks watermark seeding
      await new Promise((r) => setTimeout(r, 30))

      assert.ok(listeners.has(2542), 'should subscribe to 2542 PUSH_FEED_ENTITY')
      assert.ok(listeners.has(5130), 'should subscribe to 5130 PUSH_FEED_ENTITY_PREVIEWS')
      assert.ok(listeners.has(5066), 'should subscribe to 5066 PUSH_OFFLINE_UPDATED_CHATS')

      // 1. Regular group red dot via 2542 (NO 5065 push!) -> triggers strategy 2 then strategy 3 fallback
      listeners.get(2542)({
        data: {
          content: {
            entity: {
              previews: [
                {
                  feedId: 'normal_grp_1',
                  updateTime: '1796790120',
                  chatData: { chatMode: 1, displayTime: '1796790120', unreadCount: 1 },
                },
                {
                  // Non-chat doc feed item -> must be ignored
                  feedId: 'doc_123',
                  updateTime: '1796790125',
                  docData: { displayTime: '1796790125', unreadCount: 2 },
                },
                {
                  // Excluded chat -> must be ignored
                  feedId: 'excluded_grp',
                  updateTime: '1796790125',
                  chatData: { chatMode: 1, displayTime: '1796790125', unreadCount: 3 },
                },
                {
                  // Marking read (unreadCount: 0, displayTime unchanged) -> must be ignored
                  feedId: 'read_only_grp',
                  updateTime: '1796790125',
                  chatData: { chatMode: 1, displayTime: '1796790000', unreadCount: 0 },
                },
              ],
            },
          },
        },
      })

      // 2. Regular group red dot via 5130 updatedFeeds, followed IMMEDIATELY by 5065 -> 1020 must be skipped
      listeners.get(5130)({
        data: {
          updatedFeeds: {
            normal_grp_2: {
              preview: {
                feedId: 'normal_grp_2',
                updateTime: '1796790130',
                chatData: { chatMode: 1, displayTime: '1796790130', unreadCount: 1 },
              },
            },
          },
        },
      })
      listeners.get(5065)({
        cmdValue: 5065,
        data: {
          entity: {
            messages: {
              m_direct: { id: 'm_direct', chatId: 'normal_grp_2', position: 21, createTime: '1796790130' },
            },
          },
        },
      })

      await new Promise((r) => setTimeout(r, 150))

      const grp1Calls = sdkCalls.filter((c) => c.num === 1020 && c.payload.chatId === 'normal_grp_1')
      assert.deepEqual(
        grp1Calls.map((c) => c.payload.strategy),
        [2, 3],
        'stale strategy 2 local cache should fall back once to strategy 3'
      )
      assert.equal(
        sdkCalls.filter((c) => c.payload.chatId === 'normal_grp_2').length,
        0,
        '5065 direct push should cancel pending 1020 catchup'
      )
      assert.equal(
        sdkCalls.filter((c) => c.payload.chatId === 'doc_123').length,
        0,
        'non-chat docData feed items must not trigger 1020'
      )
      assert.equal(
        sdkCalls.filter((c) => c.payload.chatId === 'excluded_grp').length,
        0,
        'excluded chats must not trigger 1020'
      )
      assert.equal(
        sdkCalls.filter((c) => c.payload.chatId === 'read_only_grp').length,
        0,
        'marking a chat read must not trigger 1020'
      )
      assert.ok(
        postedEvents.some((e) => e.cmdValue === 1020 && e.entity?.messages?.m_new),
        'caught-up regular group message m_new should be posted to /ingest'
      )
      // The bridge polls in a loop rather than on a timer: the first poll (with watermarks) came back,
      // the next one asks to be held, and nothing spins while it is held
      assert.equal(bridgePolls.length, 2)
      assert.match(bridgePolls[0], /&wait=20000&includeWatermarks=1$/)
      assert.match(bridgePolls[1], /&wait=20000$/)
    } finally {
      for (const id of activeTimers) clearTimeout(id)
    }
  })

  it('reconnects a stalled poll after wake without duplicating push listeners', async () => {
    let now = Date.now()
    let registrations = 0
    const polls = []
    const reports = []
    const listeners = {}
    vm.runInNewContext(readBridgeScript(), {
      window: { addEventListener: (name, callback) => (listeners[name] = callback) },
      AbortController,
      Date: { now: () => now },
      console,
      setInterval: () => {},
      LarkAPI: {
        transport: {
          onSdkPush: () => {
            registrations++
          },
        },
      },
      fetch: async (url, { signal }) => {
        if (url.includes('/bridge/tasks')) {
          polls.push({ url, signal })
          if (polls.length === 1) {
            return { ok: true, json: async () => ({ wait: 20000, chatWatermarks: {} }) }
          }
        } else {
          assert.ok(url.endsWith('/bridge/subscriptions'))
          reports.push(signal)
        }
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
      },
    })
    await nextTurn()
    const original = registrations
    assert.ok(original > 0)
    assert.equal(polls.length, 2)
    assert.doesNotMatch(polls[1].url, /includeWatermarks/)
    now += 21000
    listeners.focus()
    assert.equal(polls[1].signal.aborted, false)
    now += 60000
    listeners.online()
    await nextTurn()
    assert.equal(reports[0].aborted, true)
    assert.equal(polls[1].signal.aborted, true)
    assert.equal(polls.length, 3)
    assert.match(polls[2].url, /includeWatermarks=1/)
    assert.equal(registrations, original)
  })

  it('reports individual listener failures, retries only failed subscriptions and retires stale callbacks', async (t) => {
    const app = createFmsServer({ port: 0, dbPath: ':memory:', ingestToken: 'sim-token' })
    t.after(() => app.stop())
    const { port } = await app.start()
    const base = 'http://127.0.0.1:' + port
    const headers = { Origin: 'file://', 'X-FMS-Ingest-Token': 'sim-token' }
    async function health() {
      return (await fetch(base + '/health')).json()
    }
    const endpoint = base + '/bridge/subscriptions'
    assert.equal((await health()).subscriptions.status, 'unknown')
    assert.equal((await fetch(endpoint, { method: 'POST', body: '{}' })).status, 401)
    assert.equal((await fetch(endpoint, { method: 'POST', headers, body: '{}' })).status, 400)
    const extra = { startedAt: 1, events: { 5028: { status: 'failed', lastFailure: 'private error', text: 'secret' } } }
    await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(extra) })
    const offline = await health()
    assert.equal(offline.bridgeOnline, false, 'diagnostics must not create a heartbeat')
    assert.doesNotMatch(JSON.stringify(offline), /private error|secret/)
    await fetch(base + '/bridge/tasks?bridgeVersion=0.9.2', { headers })

    let now = Date.now()
    let check
    let report
    let resolveLate
    let released = 0
    const attempts = new Map()
    const callbacks = new Map()
    function onSdkPush(cmd, callback) {
      const id = Number(cmd.split('|')[0])
      const count = (attempts.get(id) || 0) + 1
      attempts.set(id, count)
      callbacks.set(id, callback)
      if (count === 1) {
        if (id === 5028) throw new Error('listener failed')
        if (id === 5069) return Promise.reject(new Error('async failure'))
        if (id === 5003)
          return new Promise((resolve) => {
            resolveLate = resolve
          })
        if (id === 5085) return false
      }
      return () => {
        released++
      }
    }
    const sandbox = {
      window: {},
      console: { warn: () => {} },
      Date: { now: () => now },
      setInterval: (fn, ms) => {
        if (ms === 5000) check = fn
      },
      LarkAPI: { transport: { onSdkPush } },
      fetch: (url, opts) => {
        if (url.includes('/bridge/tasks')) return new Promise(() => {})
        assert.ok(url.endsWith('/bridge/subscriptions'))
        report = fetch(endpoint, { ...opts, headers: { ...opts.headers, Origin: 'file://' } })
        return report
      },
    }
    async function advance(seconds) {
      now += seconds * 1000
      check()
      await report
      await nextTurn()
      return (await health()).subscriptions
    }
    vm.runInNewContext(readBridgeScript(), sandbox)
    const initial = await advance(0)
    assert.equal(initial.status, 'degraded')
    assert.equal(initial.registered, 10)
    assert.equal(initial.events[5028].lastFailure, 'exception')
    assert.equal(initial.events[5085].lastFailure, 'refused')
    assert.equal(initial.events[5003].status, 'pending')
    const oldCallback = callbacks.get(5028)
    await advance(4)
    assert.equal(attempts.get(5028), 1)
    const recovered = await advance(1)
    assert.equal(recovered.registered, 13)
    assert.equal(recovered.events[5069].lastFailure, 'rejected')
    assert.equal(recovered.events[5028].attempts, 2)
    assert.equal(recovered.events[5028].failures, 1)
    assert.equal(recovered.events[5028].nextRetryAt, null)
    oldCallback({})
    callbacks.get(5028)({})
    const eventTime = now
    const timedOut = await advance(10)
    assert.equal(timedOut.events[5003].lastFailure, 'timeout')
    assert.equal(timedOut.events[5028].received, 1)
    assert.equal(timedOut.events[5028].lastEventAt, eventTime)
    const ready = await advance(5)
    assert.equal(ready.status, 'ok')
    assert.equal(ready.registered, 14)
    assert.equal(attempts.get(5065), 1)
    resolveLate(() => {
      released++
    })
    await nextTurn()
    assert.equal(released, 1)

    const previous = callbacks.get(5028)
    sandbox.LarkAPI.transport = { onSdkPush }
    await advance(5)
    assert.equal(released, 15)
    previous({})
    callbacks.get(5028)({})
    const rebound = await advance(5)
    assert.equal(rebound.events[5028].received, 2)
    assert.equal(rebound.events[5065].attempts, 2)
    assert.equal(rebound.status, 'ok')
    sandbox.LarkAPI.transport = null
    assert.equal((await advance(5)).events[5028].status, 'waiting')
    sandbox.LarkAPI.transport = { onSdkPush }
    assert.equal((await advance(5)).status, 'ok')
    // Electron may return a fresh transport proxy and a fresh method wrapper on every read.
    sandbox.LarkAPI = {
      get transport() {
        return { onSdkPush: (cmd, cb) => onSdkPush(cmd, cb) }
      },
    }
    const proxied = await advance(5)
    const checked = await advance(20)
    assert.equal(checked.events[5028].attempts, proxied.events[5028].attempts)
    assert.equal(checked.status, 'ok')
  })

  it('catches silent topic chats, thread-only hints and out-of-order replies without refreshing first arrival', async (t) => {
    const db = new FmsDatabase(':memory:', { seedDefaultExclusions: false })
    t.after(() => db.close())
    const root = { id: 'root', chatId: 'topic', type: 4, position: 3924, createTime: '1796790120' }
    const reply = { ...root, id: 'reply', threadId: 'root', rootId: 'root', position: 3925 }
    const latest = { ...root, id: 'latest', position: 3926 }
    db.upsertIngest(
      parseIngestPayload({
        entity: { chats: { topic: { chatMode: 3 }, blocked: { chatMode: 3 }, regular: { chatMode: 1 } } },
      })
    )
    const listeners = new Map()
    const timers = new Set()
    const calls = []
    let now = Date.now()
    let finishPoll
    let page = { messages: { root } }
    let pagesPosted = 0
    const sandbox = {
      window: {},
      console,
      Date: { now: () => now },
      setInterval: () => 0,
      setTimeout: (fn) => {
        timers.add(fn)
        return fn
      },
      clearTimeout: (fn) => timers.delete(fn),
      LarkAPI: {
        transport: {
          onSdkPush: (cmd, cb) => listeners.set(Number(cmd.split('|')[0]), cb),
          callSdkApi: async (cmd, args) => {
            const cid = args.channel?.id || args.chatId
            const cmdValue = Number(cmd.split('|')[0])
            calls.push([cmdValue, cid, args.strategy, args.channel?.type])
            listeners.get(5028)({ data: { threads: { echo: { channel: { id: cid } } } } })
            if (cid === 'a' || cid === 'b') {
              if (cmdValue === 2226) return { data: { entity: { threads: { empty: { position: 1 } } } } }
              return { data: { entity: { messages: { [cid]: { ...root, id: cid, chatId: cid } } } } }
            }
            if (cmdValue === 1020) return { data: { entity: {} } }
            return { data: { entity: page } }
          },
        },
      },
      fetch: async (url, options) => {
        if (url.includes('/bridge/tasks')) {
          return new Promise((resolve) => {
            finishPoll = resolve
          })
        }
        if (url.endsWith('/ingest')) {
          const body = JSON.parse(options.body)
          if (body.events[0].cmdValue === 2226) pagesPosted++
          db.upsertIngest(parseIngestPayload(body))
        }
        return { ok: true, json: async () => ({}) }
      },
    }
    async function pollAfter(seconds) {
      now += seconds * 1000
      const response = { wait: 20000, tasks: [], excludedChatIds: ['blocked'], topicChatIds: db.getTopicChatIds() }
      finishPoll({ ok: true, json: async () => response })
      await nextTurn()
    }
    async function flushDebounce() {
      assert.equal(timers.size, 1)
      now += 3000
      const [run] = timers
      timers.clear()
      run()
      await nextTurn()
    }

    vm.runInNewContext(readBridgeScript(), sandbox)
    await pollAfter(20)
    assert.deepEqual(calls, [[2226, 'topic', 3, 1]])
    assert.equal(timers.size, 0, 'an SDK echo during sync must not schedule itself')
    assert.equal(db.getLatestSeq(), 1)
    await pollAfter(20)
    assert.equal(calls.length, 1)
    await pollAfter(100)
    assert.equal(calls.length, 2)
    assert.equal(pagesPosted, 1, 'unchanged page should not be sent twice')

    // A newer direct push cannot prove that earlier thread replies have arrived.
    db.db.prepare('UPDATE messages SET ingested_at = 123 WHERE message_id = ?').run('root')
    page = { messages: { root }, threads: { root: { latestReplyMessage: reply } } }
    listeners.get(5003)({ data: { chats: { topic: { lastThreadPosition: 437, lastMessagePosition: 3924 } } } })
    listeners.get(5065)({ data: { entity: { messages: { latest } } } })
    await flushDebounce()
    assert.equal(db.getLatestSeq(), 3)
    assert.equal(db.db.prepare('SELECT ingested_at FROM messages WHERE message_id = ?').get('root').ingested_at, 123)
    assert.equal(db.queryMessages({ sinceSeq: 2 })[0].messageId, 'reply')
    listeners.get(2542)({ data: { previews: [{ feedId: 'topic', chatData: { lastThreadPosition: 437 } }] } })
    assert.equal(timers.size, 0)
    listeners.get(2542)({ data: { previews: [{ feedId: 'topic', chatData: { lastThreadPosition: 438 } }] } })
    await flushDebounce()
    assert.equal(calls.length, 4)

    listeners.get(5028)({ data: { threads: { root: { channel: { id: 'topic' } } } } })
    listeners.get(5069)({ data: { content: { chatId: 'topic' } } })
    listeners.get(5028)({ data: { threads: { ignored: { chatId: 'blocked' } } } })
    await flushDebounce()
    assert.equal(calls.length, 5)
    assert.ok(calls.every(([cmd, id, strategy]) => cmd === 2226 && id === 'topic' && strategy === 3))

    // No push, no unread badge and no renderer timer: a completed poll must still pick up a reply.
    page = { messages: { silent: { ...reply, id: 'silent', position: 3927 } } }
    await pollAfter(120)
    assert.equal(db.queryMessages({ sinceSeq: 3 })[0].messageId, 'silent')
    db.purgeChat('topic')
    await pollAfter(120)
    assert.equal(calls.length, 6, 'purged and excluded chats should not be queried')

    db.upsertIngest(parseIngestPayload({ entity: { chats: { a: { chatMode: 3 }, b: { chatMode: 3 } } } }))
    page = {}
    await pollAfter(20)
    await pollAfter(20)
    assert.deepEqual(
      calls.slice(6).map(([cmd]) => cmd),
      [2226, 1020, 2226, 1020]
    )
    assert.deepEqual(
      calls
        .slice(6)
        .map(([, id]) => id)
        .sort(),
      ['a', 'a', 'b', 'b']
    )
    assert.equal(db.queryMessages({}).length, 2, 'empty topic previews fall back to the chat message list')
  })

  it('serves GET /api/messages/:messageId/images/:index with read-only token, exact 0-based ordering, and 404 on missing index', async () => {
    const imgInstance = createFmsServer({
      port: 0,
      dbPath: ':memory:',
      ingestToken: 'img-ingest',
      adminToken: 'img-admin',
    })
    const { host, port } = await imgInstance.start()
    const imgBase = `http://${host}:${port}`
    try {
      const roTok = await (
        await fetch(`${imgBase}/api/tokens`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-FMS-Admin-Token': 'img-admin' },
          body: JSON.stringify({ name: 'reader', scope: 'read' }),
        })
      ).json()
      assert.equal(roTok.scope, 'read')
      const roHeaders = { Authorization: `Bearer ${roTok.token}` }
      const bridgeHeaders = {
        'Content-Type': 'application/json',
        'X-FMS-Ingest-Token': 'img-ingest',
        Origin: 'file://',
      }
      const pollUrl = `${imgBase}/bridge/tasks?bridgeVersion=0.9.0&capabilities=backfill_chat,sync_chatters,list_bots,invite_bot,send_card,fetch_image`

      // Ingest a POST message with 2 embedded images and a standalone IMAGE message
      const ingRes = await fetch(`${imgBase}/ingest`, {
        method: 'POST',
        headers: bridgeHeaders,
        body: JSON.stringify({
          events: [
            {
              cmdValue: 5065,
              entity: {
                chats: { c_img: { id: 'c_img', name: '图片测试群', type: 2 } },
                messages: {
                  m_post_2img: {
                    id: 'm_post_2img',
                    chatId: 'c_img',
                    fromId: 'u1',
                    type: 2,
                    createTime: '1765001000',
                    content: {
                      richText: {
                        elementIds: ['1'],
                        elements: {
                          1: { tag: 22, property: { docs: {} }, childIds: ['2', '4', '5'] },
                          2: { tag: 4, property: { figure: {} }, childIds: ['3'] },
                          3: {
                            tag: 2,
                            property: {
                              image: {
                                originKey: 'img_v3_first_key',
                                middleKey: 'img_v3_first_key_MIDDLE',
                                fsUnit: '',
                                middleWebp: {
                                  key: 'img_v3_first_key_MIDDLE_WEBP',
                                  fsUnit: 'eu_nc-cdn',
                                  crypto: 'CRYPTO_FIRST==',
                                },
                              },
                            },
                            childIds: [],
                          },
                          4: {
                            tag: 3,
                            property: { paragraph: {} },
                            childIds: ['4a'],
                          },
                          '4a': { tag: 1, property: { text: { content: '中间文字' } }, childIds: [] },
                          5: { tag: 4, property: { figure: {} }, childIds: ['6'] },
                          6: {
                            tag: 2,
                            property: {
                              image: {
                                originKey: 'img_v3_second_key',
                                origin: { key: 'img_v3_second_key', fsUnit: 'eu_nc-cdn', crypto: 'CRYPTO_SECOND==' },
                              },
                            },
                            childIds: [],
                          },
                        },
                      },
                    },
                  },
                  m_text_only: {
                    id: 'm_text_only',
                    chatId: 'c_img',
                    fromId: 'u1',
                    type: 4,
                    createTime: '1765001010',
                    content: { text: '纯文字消息' },
                  },
                },
              },
            },
          ],
        }),
      })
      assert.equal(ingRes.status, 200)

      // Unauthorized request is rejected with 401
      const unauth = await fetch(`${imgBase}/api/messages/m_post_2img/images/0`)
      assert.equal(unauth.status, 401)

      // Missing message, text-only message, out-of-range index, invalid index all return 404
      assert.equal((await fetch(`${imgBase}/api/messages/no_such_msg/images/0`, { headers: roHeaders })).status, 404)
      assert.equal((await fetch(`${imgBase}/api/messages/m_text_only/images/0`, { headers: roHeaders })).status, 404)
      assert.equal((await fetch(`${imgBase}/api/messages/m_post_2img/images/2`, { headers: roHeaders })).status, 404)
      assert.equal((await fetch(`${imgBase}/api/messages/m_post_2img/images/-1`, { headers: roHeaders })).status, 404)
      assert.equal((await fetch(`${imgBase}/api/messages/m_post_2img/images/abc`, { headers: roHeaders })).status, 404)

      // Register online bridge
      await fetch(pollUrl, { headers: bridgeHeaders })

      const fulfillFetchImage = async (handler) => {
        for (let i = 0; i < 30; i++) {
          const poll = await (await fetch(pollUrl, { headers: bridgeHeaders })).json()
          if (poll.tasks.length > 0) {
            const t = poll.tasks[0]
            const report = handler(t)
            await fetch(`${imgBase}/bridge/tasks/${t.id}/report`, {
              method: 'POST',
              headers: bridgeHeaders,
              body: JSON.stringify(report),
            })
            return t
          }
          await new Promise((r) => setTimeout(r, 15))
        }
        throw new Error('Bridge did not observe fetch_image task')
      }

      // Fetch index 0 (PNG) with read-only token
      const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
      const p0 = fetch(`${imgBase}/api/messages/m_post_2img/images/0`, { headers: roHeaders })
      await fulfillFetchImage((t) => {
        assert.equal(t.type, 'fetch_image')
        assert.equal(t.params.messageId, 'm_post_2img')
        assert.equal(t.params.candidates[0].key, 'img_v3_first_key')
        assert.equal(t.params.candidates[0].fsUnit, 'eu_nc-cdn')
        assert.equal(t.params.candidates[0].crypto, 'CRYPTO_FIRST==')
        return {
          status: 'done',
          result: { key: 'img_v3_first_key', contentType: 'image/png', base64: fakePng.toString('base64') },
        }
      })
      const r0 = await p0
      assert.equal(r0.status, 200)
      assert.equal(r0.headers.get('content-type'), 'image/png')
      assert.deepEqual(Buffer.from(await r0.arrayBuffer()), fakePng)

      // Fetch index 1 (JPEG) with read-only token
      const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
      const p1 = fetch(`${imgBase}/api/messages/m_post_2img/images/1`, { headers: roHeaders })
      await fulfillFetchImage((t) => {
        assert.equal(t.type, 'fetch_image')
        assert.equal(t.params.candidates[0].key, 'img_v3_second_key')
        assert.equal(t.params.candidates[0].crypto, 'CRYPTO_SECOND==')
        return {
          status: 'done',
          result: { key: 'img_v3_second_key', contentType: 'image/jpeg', base64: fakeJpg.toString('base64') },
        }
      })
      const r1 = await p1
      assert.equal(r1.status, 200)
      assert.equal(r1.headers.get('content-type'), 'image/jpeg')
      assert.deepEqual(Buffer.from(await r1.arrayBuffer()), fakeJpg)
    } finally {
      await imgInstance.stop()
    }
  })

  it('holds a bridge poll until a task arrives, counts a held poll as online, and lets it go on stop', async () => {
    const lpInstance = createFmsServer({
      port: 0,
      dbPath: ':memory:',
      ingestToken: 'lp-ingest',
      adminToken: 'lp-admin',
    })
    const { host, port } = await lpInstance.start()
    const lpBase = `http://${host}:${port}`
    let stopped = false
    try {
      const tokRes = await fetch(`${lpBase}/api/tokens`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-FMS-Admin-Token': 'lp-admin' },
        body: JSON.stringify({ name: 'lp-reader' }),
      })
      const readerHeaders = { Authorization: `Bearer ${(await tokRes.json()).token}` }
      const bridgeHeaders = {
        'Content-Type': 'application/json',
        'X-FMS-Ingest-Token': 'lp-ingest',
        Origin: 'file://',
      }
      const pollUrl = (wait, extra = '') =>
        `${lpBase}/bridge/tasks?bridgeVersion=0.9.1&capabilities=backfill_chat,sync_chatters,list_bots,invite_bot,send_card,fetch_image&wait=${wait}${extra}`
      async function heldPolls() {
        const res = await fetch(`${lpBase}/api/sync/tasks`, { headers: readerHeaders })
        return (await res.json()).bridgeHeldPolls
      }
      async function waitForHeldPolls(count) {
        for (let i = 0; i < 100; i++) {
          if ((await heldPolls()) === count) return
          await new Promise((r) => setTimeout(r, 10))
        }
        throw new Error(`expected ${count} held polls`)
      }

      // 1. With nothing queued, a poll is held for the wait it asked for and comes back empty
      let startedAt = Date.now()
      const empty = await (await fetch(pollUrl(300), { headers: bridgeHeaders })).json()
      assert.deepEqual(empty.tasks, [])
      assert.equal(empty.wait, 300)
      assert.ok(Date.now() - startedAt >= 250, 'an empty poll should be held')

      // 2. A poll asking for watermarks is answered at once, as is one without a wait (older bridges)
      startedAt = Date.now()
      const withMarks = await (await fetch(pollUrl(5000, '&includeWatermarks=1'), { headers: bridgeHeaders })).json()
      assert.equal(typeof withMarks.chatWatermarks, 'object')
      const legacy = await (
        await fetch(`${lpBase}/bridge/tasks?bridgeVersion=0.9.0`, { headers: bridgeHeaders })
      ).json()
      assert.equal(legacy.wait, 0)
      assert.ok(Date.now() - startedAt < 2000, 'watermark and legacy polls should not be held')

      // 3. A held poll counts as online and is woken at once by a new task
      const held = fetch(pollUrl(10000), { headers: bridgeHeaders })
      await waitForHeldPolls(1)
      const health = await (await fetch(`${lpBase}/health`)).json()
      assert.equal(health.bridgeOnline, true)
      startedAt = Date.now()
      const botsPromise = fetch(`${lpBase}/api/bots?q=Miku`, { headers: readerHeaders })
      const woke = await (await held).json()
      assert.ok(Date.now() - startedAt < 2000, 'a new task should wake the held poll')
      assert.equal(woke.tasks.length, 1)
      assert.equal(woke.tasks[0].type, 'list_bots')
      assert.equal(await heldPolls(), 0)
      const report = await fetch(`${lpBase}/bridge/tasks/${woke.tasks[0].id}/report`, {
        method: 'POST',
        headers: bridgeHeaders,
        body: JSON.stringify({
          status: 'done',
          result: { bots: [], q: 'Miku', offset: 0, count: 20, hasMore: false },
        }),
      })
      assert.equal(report.status, 200)
      assert.equal((await botsPromise).status, 200)

      // 4. A task queued before the poll arrives is handed over without holding
      const queuedBots = fetch(`${lpBase}/api/bots?q=Kook`, { headers: readerHeaders })
      for (let i = 0; i < 100; i++) {
        const listed = await (await fetch(`${lpBase}/api/sync/tasks`, { headers: readerHeaders })).json()
        if (listed.tasks.some((t) => t.type === 'list_bots' && t.status === 'queued')) break
        await new Promise((r) => setTimeout(r, 10))
      }
      startedAt = Date.now()
      const handed = await (await fetch(pollUrl(10000), { headers: bridgeHeaders })).json()
      assert.ok(Date.now() - startedAt < 2000, 'a queued task should be handed over without holding')
      assert.equal(handed.tasks.length, 1)
      assert.deepEqual(handed.tasks[0].params, { q: 'Kook', offset: 0, count: 20 })
      await fetch(`${lpBase}/bridge/tasks/${handed.tasks[0].id}/report`, {
        method: 'POST',
        headers: bridgeHeaders,
        body: JSON.stringify({
          status: 'done',
          result: { bots: [], q: 'Kook', offset: 0, count: 20, hasMore: false },
        }),
      })
      assert.equal((await queuedBots).status, 200)

      // 5. A poll whose Feishu side goes away stops counting
      const abort = new AbortController()
      const gone = fetch(pollUrl(10000), { headers: bridgeHeaders, signal: abort.signal }).catch(() => null)
      await waitForHeldPolls(1)
      abort.abort()
      await gone
      await waitForHeldPolls(0)

      // 6. Stopping lets a held poll go instead of waiting it out
      const last = fetch(pollUrl(20000), { headers: bridgeHeaders })
        .then((res) => res.json())
        .catch(() => null)
      await waitForHeldPolls(1)
      startedAt = Date.now()
      await lpInstance.stop()
      stopped = true
      assert.ok(Date.now() - startedAt < 3000, 'stop should not wait for a held poll')
      const lastBody = await last
      assert.deepEqual(lastBody?.tasks ?? [], [])
    } finally {
      if (!stopped) await lpInstance.stop()
    }
  })

  it('backfills attachment metadata and sticker hashes once without changing message order or reading cold data on lists', () => {
    const db = new FmsDatabase(':memory:')
    try {
      const sticker = {
        id: 'old_sticker',
        chatId: 'c',
        type: 10,
        content: { key: 'stickerkey' },
        createTime: '1765001000',
      }
      db.upsertIngest(parseIngestPayload({ entity: { messages: { old_sticker: sticker } } }))
      const before = db.queryMessages({})
      db.db.exec(
        'DROP INDEX idx_messages_sticker; ALTER TABLE messages DROP COLUMN sticker_hash; ALTER TABLE messages DROP COLUMN attachments_json'
      )
      db.migrateAdditionalColumnsIfNeeded()
      db.migrateAdditionalColumnsIfNeeded()
      db.getRawJson = () => {
        throw new Error('unexpected cold read')
      }
      assert.deepEqual(db.queryMessages({}), before)
      assert.equal(before[0].attachments[0].kind, 'sticker')
      assert.equal(db.findStickerMessage('stickerkey'), 'old_sticker')
      assert.equal(db.findStickerMessage('otherkey'), undefined)
    } finally {
      db.close()
    }
  })

  it('lists videos in rich text received before 0.17.0 once, leaving their text and order alone', () => {
    const db = new FmsDatabase(':memory:')
    try {
      const elements = { 1: { tag: 18, property: { media: { key: 'k', name: 'a.mp4', mime: 'video/mp4' } } } }
      const old = { id: 'old', chatId: 'c', type: 2, content: { richText: { elements } }, createTime: '1765001000' }
      db.upsertIngest(parseIngestPayload({ entity: { messages: { old } } }))
      const before = db.queryMessages({})
      assert.equal(before[0].attachments[0].kind, 'video')
      db.db.exec("UPDATE messages SET attachments_json = '[]'; DELETE FROM fms_meta WHERE key = 'rich_text_videos'")
      db.migrateAdditionalColumnsIfNeeded()
      assert.deepEqual(db.queryMessages({}), before)
      db.getRawJson = () => {
        throw new Error('unexpected cold read')
      }
      db.migrateAdditionalColumnsIfNeeded()
    } finally {
      db.close()
    }
  })

  it('evicts least recently used attachments, protects active readers and discards failed downloads', async (t) => {
    const cache = createMediaCache(':memory:', 8)
    t.after(() => cache.close())
    async function fill(key) {
      return cache.read(
        key,
        async (file) => writeFileSync(file, '1234'),
        async (entry, hit) => hit
      )
    }
    assert.equal(await fill('a'), false)
    assert.equal(await fill('b'), false)
    await cache.read('a', null, async (entry) => {
      await fill('c')
      assert.equal(readFileSync(entry.file, 'utf8'), '1234')
    })
    assert.equal(await fill('a'), true)
    assert.equal(await fill('b'), false)
    await assert.rejects(
      cache.read(
        'img',
        async (file) => writeFileSync(file, 'oops'),
        () => {},
        true
      ),
      /Invalid image/
    )
    assert.equal(await fill('img'), false)
  })

  it('reads old and new attachment metadata with no bridge and applies v1 errors before dispatch', async (t) => {
    const fms = createFmsServer({ port: 0, dbPath: ':memory:' })
    const { port } = await fms.start()
    t.after(() => fms.stop())
    const base = `http://127.0.0.1:${port}`
    const headers = { Authorization: 'Bearer ' + fms.db.createAccessToken('read').token }
    const messages = {}
    function add(id, type, content, isRecalled = false) {
      messages[id] = { id, chatId: 'test', type, content, isRecalled, createTime: '1765001000' }
    }
    add('large', 3, { key: 'secret', mime: 'text/plain', name: '笔记.txt', size: '3000000' })
    add('removed', 3, { key: 'removed' }, true)
    add('deleted', 15, { mediaContent: { key: 'removed', isDestroyed: true } })
    add('merge', 11, { mergeForwardContent: { messages: [{ type: 5, content: { image: { key: 'hidden' } } }] } })
    add('audio', 7, { key: 'voice', duration: 3000, size: '122' })
    add('picture', 5, { image: { origin: { key: 'secret', width: 200, height: 100 } }, originSize: '123' })
    add('movie', 15, {
      mediaContent: {
        key: 'movie',
        size: '999',
        duration: 5000,
        mime: 'video/mp4',
        image: { origin: { key: 'secret', width: 320, height: 120 } },
      },
    })
    const media = { key: 'secret', name: '录屏.mp4', size: '777', mime: 'video/mp4', duration: 6335 }
    media.image = { origin: { key: 'secret', width: 288, height: 640 } }
    const elements = {
      1: { tag: 2, property: { image: { origin: { key: 'secret', width: 20, height: 10 } } } },
      2: { tag: 18, property: { media } },
      3: { tag: 1, property: { text: { content: '点一下就这样' } } },
    }
    add('rich', 2, { richText: { elementIds: ['3', '2', '1'], elements } })
    add('clip', 3, { key: 'secret', mime: 'video/mp4', name: 'video (55).mp4', size: '100' })
    add('source', 3, { key: 'secret', name: 'index.ts', size: '100' })
    fms.db.upsertIngest(parseIngestPayload({ entity: { messages } }))
    const result = await (await fetch(base + '/api/messages', { headers })).json()
    const byId = Object.fromEntries(result.messages.map((m) => [m.messageId, m.attachments]))
    assert.ok(!JSON.stringify(result.messages).includes('secret'))
    assert.deepEqual(byId.removed, [])
    assert.deepEqual(byId.merge, [])
    assert.equal(byId.audio[0].durationMs, 3000)
    assert.deepEqual(byId.movie[0], {
      index: 0,
      kind: 'video',
      name: '',
      mime: 'video/mp4',
      size: 999,
      width: 320,
      height: 120,
      durationMs: 5000,
      hasCover: true,
    })
    assert.deepEqual(
      byId.rich.map((a) => [a.index, a.kind, a.name, a.size, a.durationMs, a.width, a.hasCover]),
      [
        [0, 'video', '录屏.mp4', 777, 6335, 288, true],
        [1, 'image', '', null, null, 20, false],
      ]
    )
    assert.equal(byId.clip[0].kind, 'file')
    const detail = await (await fetch(base + '/api/messages/picture', { headers })).json()
    assert.deepEqual(detail.message.attachments, byId.picture)
    assert.equal(byId.picture[0].size, 123)
    const head = await fetch(base + '/api/messages/large/attachments/0', { method: 'HEAD', headers })
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('content-length'), '3000000')
    assert.equal(head.headers.get('content-type'), 'text/plain')
    assert.match(head.headers.get('content-disposition'), /filename\*=UTF-8''%/)
    assert.equal(await head.text(), '')
    for (const [path, status, code] of [
      ['unknown/attachments/0', 404, 'message_not_found'],
      ['picture/attachments/1', 404, 'attachment_not_found'],
      ['removed/attachments/0', 410, 'expired'],
      ['deleted/attachments/0', 410, 'expired'],
      ['large/files/0', 413, 'too_large'],
      ['large/attachments/0?maxBytes=2999999', 413, 'too_large'],
      ['large/attachments/0?variant=cover', 415, 'no_variant'],
      ['picture/attachments/0/frames', 415, 'no_variant'],
      ['movie/attachments/0/frames?count=13', 400, 'invalid_parameter'],
      ['movie/attachments/0/frames?maxEdge=200', 400, 'invalid_parameter'],
      ['rich/attachments/1/frames', 415, 'no_variant'],
      ['source/attachments/0/frames', 415, 'no_variant'],
      ['audio/attachments/0', 503, 'client_unavailable'],
    ]) {
      const res = await fetch(base + '/api/messages/' + path, { headers })
      assert.equal(res.status, status, path)
      assert.equal((await res.json()).code, code, path)
    }
    for (const path of [
      '/api/chats/test/avatar',
      '/api/chatters/test/avatar',
      '/api/messages/picture/attachments/0',
      '/api/stickers/secretkey',
    ]) {
      assert.equal((await fetch(base + path)).status, 401)
      assert.equal((await fetch(base + path, { headers })).status, path.includes('picture') ? 503 : 404)
    }
  })

  it('uses the real YAML bridge to read avatars, image variants, text and video over REST and MCP', async (t) => {
    const fms = createFmsServer({ port: 0, dbPath: ':memory:', ingestToken: 'sim-token' })
    const { port } = await fms.start()
    const base = `http://127.0.0.1:${port}`
    const stop = new AbortController()
    t.after(async () => {
      stop.abort()
      await fms.stop()
    })
    const headers = { Authorization: 'Bearer ' + fms.db.createAccessToken('reader').token }
    function api(url, options = {}) {
      return fetch(base + url, { headers, ...options })
    }
    async function tool(name, args) {
      const res = await api('/mcp', {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      })
      const body = await res.json()
      assert.ok(!body.result.isError, body.result.content[0].text)
      return body.result.content
    }
    const png = Buffer.from('89504e470d0a1a0a010203', 'hex')
    const urls = []
    const downloads = []
    let downloadEvent
    const ready = Promise.withResolvers()
    const messages = {}
    function add(id, type, content) {
      messages[id] = { id, chatId: 'topic', fromId: 'peer', type, content, createTime: '1765001000' }
    }
    add('img', 5, {
      image: { origin: { key: 'original', crypto: 'secret' }, middle: { key: 'medium' }, thumbnail: { key: 'tiny' } },
    })
    add('file', 3, { key: 'file', name: 'test.md', size: '5', mime: 'text/markdown', filePath: 'ignored' })
    add('video', 15, { mediaContent: { key: 'video', image: { key: 'poster' }, mime: 'video/mp4' } })
    add('broken', 15, { mediaContent: { key: 'broken' } })
    add('voice', 7, { key: 'voice' })
    add('sticker', 10, { key: 'stickerkey' })
    add('expired', 3, { key: 'expired' })
    add('error', 3, { key: 'error' })
    add('missing', 3, { key: 'missing' })
    add('timeout', 3, { key: 'timeout' })
    add('historical', 3, { key: 'historical', name: 'history.md', size: '5' })
    add('gone', 3, { key: 'gone' })
    add('clip', 3, { key: 'clip', name: 'video (55).mp4', mime: 'video/mp4' })
    const media = ['first', 'second'].map((key) => ({ property: { media: { key, mime: 'video/mp4', size: '5' } } }))
    add('rich', 2, { richText: { elements: { ...media } } })
    const chats = {
      topic: { id: 'topic', type: 2, chatMode: 3, avatarKey: 'group' },
      p2p: { id: 'p2p', type: 1, chatterId: 'peer', avatarKey: 'fallback' },
    }
    const chatters = { peer: { id: 'peer', avatarKey: 'person' } }
    fms.db.upsertIngest(parseIngestPayload({ entity: { messages, chats, chatters } }))
    async function callSdkApi(cmd, params) {
      if (cmd.startsWith('1|')) return { entity: { messages } }
      if (cmd.startsWith('2169|')) return { state: params.messageId === 'gone' ? 4 : 1 }
      if (!cmd.startsWith('1033|')) return {}
      downloads.push(params)
      assert.equal(params.channelId, 'topic')
      assert.equal(params.messageId, ['first', 'second'].includes(params.key) ? 'rich' : params.key)
      assert.match(params.path, /\.part$/)
      if (
        params.key === 'gone' ||
        (['historical', 'first'].includes(params.key) && downloads.filter((x) => x.key === params.key).length === 1)
      )
        throw { code: 100000, message: 'SDK failure' }
      if (params.key === 'missing') throw { code: 100015, message: 'Gone' }
      if (['expired', 'error', 'timeout'].includes(params.key)) throw new Error(params.key)
      if (params.key === 'second') {
        // 同一条消息的另一个视频先完成，不能算作这一个完成。
        downloadEvent({ data: { ...params, key: 'first', path: 'elsewhere', state: 11 } })
      }
      if (params.key === 'file') {
        setTimeout(() => {
          writeFileSync(params.path, 'hello')
          downloadEvent({ data: { ...params, state: 11 } })
        }, 50)
        return { path: params.path }
      }
      if (['video', 'clip'].includes(params.key)) {
        execFileSync(
          'ffmpeg',
          [
            '-v',
            'error',
            '-f',
            'lavfi',
            '-i',
            'testsrc=size=640x360:duration=3:rate=10',
            '-c:v',
            'mpeg4',
            '-f',
            'mp4',
            params.path,
          ],
          { windowsHide: true }
        )
      } else writeFileSync(params.path, 'hello')
      downloadEvent({ data: { ...params, state: 11 } })
      return { path: params.path }
    }
    vm.runInNewContext(readBridgeScript(), {
      window: {},
      console,
      URLSearchParams,
      btoa,
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => 0,
      LarkAPI: {
        transport: {
          onSdkPush: (cmd, callback) => {
            if (cmd.startsWith('5011|')) downloadEvent = callback
          },
          callSdkApi,
        },
      },
      fetch: async (url, options) => {
        if (url.startsWith('native-resource:')) {
          urls.push(new URL(url))
          return new Response(png)
        }
        const res = await fetch(url.replace('http://127.0.0.1:19533', base), { ...options, signal: stop.signal })
        if (url.includes('includeWatermarks=1')) ready.resolve()
        return res
      },
    })
    await ready.promise
    for (const path of ['/health', '/api/stats']) {
      const info = await (await api(path)).json()
      assert.ok(info.bridgeCapabilities.includes('avatars'))
      assert.ok(info.features.includes('attachments'))
    }
    const list = await (await api('/api/chats')).json()
    assert.equal(list.chats.find((c) => c.chatId === 'p2p').avatarKey, 'person')
    assert.equal(list.chats.find((c) => c.chatId === 'topic').avatarKey, 'group')
    const avatar = await api('/api/chats/p2p/avatar?size=96')
    assert.equal(avatar.headers.get('content-type'), 'image/png')
    assert.equal(avatar.headers.get('etag'), '"person"')
    assert.deepEqual(Buffer.from(await avatar.arrayBuffer()), png)
    assert.equal(urls[0].searchParams.get('entityId'), 'peer')
    assert.equal(urls[0].searchParams.get('dpSize'), '96')
    const match = { headers: { ...headers, 'If-None-Match': 'W/"person"' } }
    assert.equal((await api('/api/chatters/peer/avatar', match)).status, 304)
    assert.equal(urls.length, 1)
    chatters.peer.avatarKey = 'changed'
    fms.db.upsertIngest(parseIngestPayload({ entity: { chatters } }))
    assert.equal((await api('/api/chats/p2p/avatar', match)).headers.get('etag'), '"changed"')
    for (const [path, key] of [
      ['img/attachments/0', 'original'],
      ['img/attachments/0?variant=preview', 'medium'],
      ['img/attachments/0?variant=cover', 'tiny'],
      ['video/attachments/0?variant=cover', 'poster'],
      ['voice/attachments/0', 'voice'],
    ]) {
      const res = await api('/api/messages/' + path)
      assert.equal(res.status, 200, path)
      assert.equal(res.headers.get('x-fms-cache'), 'miss')
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), png)
      assert.equal(urls.at(-1).searchParams.get('key'), key)
    }
    const sticker = await api('/api/stickers/stickerkey')
    assert.equal(sticker.headers.get('x-fms-attachment-kind'), 'sticker')
    assert.equal((await api('/api/messages/img/attachments/0?maxBytes=2')).status, 413)
    const [legacy, file] = await Promise.all(
      ['/api/messages/file/files/0', '/api/messages/file/attachments/0'].map((p) => api(p))
    )
    assert.equal(await legacy.text(), 'hello')
    assert.equal(await file.text(), 'hello')
    assert.equal(downloads.length, 1)
    assert.equal((await api('/api/messages/file/attachments/0')).headers.get('x-fms-cache'), 'hit')
    for (const [key, status] of [
      ['expired', 410],
      ['error', 502],
      ['missing', 410],
      ['timeout', 504],
      ['historical', 200],
      ['gone', 410],
    ]) {
      assert.equal((await api('/api/messages/' + key + '/attachments/0')).status, status, key)
    }
    // 富文本里的两个视频同时下载，其中较早的一个先失败，核对原消息后重试。
    const inText = await Promise.all([0, 1].map((index) => api(`/api/messages/rich/attachments/${index}`)))
    assert.deepEqual(
      inText.map((res) => [res.status, res.headers.get('x-fms-attachment-kind')]),
      [
        [200, 'video'],
        [200, 'video'],
      ]
    )
    const history = JSON.parse((await tool('fms_get_chat_messages', { chatId: 'topic' }))[0].text)
    assert.equal(history.messages.find((m) => m.id === 'img').attachments[0].kind, 'image')
    const image = await tool('fms_get_attachment', { messageId: 'img' })
    assert.deepEqual(image[1], { type: 'image', mimeType: 'image/png', data: png.toString('base64') })
    const text = await tool('fms_get_attachment', { messageId: 'file' })
    assert.equal(JSON.parse(text[1].text).text, 'hello')
    assert.equal((await (await api('/api/sync/tasks')).json()).tasks.length, 0)
    messages.img.isRecalled = true
    fms.db.upsertIngest(parseIngestPayload({ entity: { messages: { img: messages.img } } }))
    assert.equal((await api('/api/messages/img/attachments/0')).status, 410)
    if ((await (await api('/health')).json()).features.includes('attachment_frames')) {
      const frames = await (await api('/api/messages/video/attachments/0/frames?count=3&maxEdge=320')).json()
      assert.equal(frames.durationMs, 3000, JSON.stringify(frames.error))
      assert.deepEqual(
        frames.frames.map((f) => f.atMs),
        [500, 1500, 2500]
      )
      assert.ok(frames.frames.every((f) => f.mime === 'image/jpeg' && f.dataBase64.startsWith('/9j/')))
      const part = '/api/messages/clip/attachments/0/frames?maxEdge=320&count=3&fromMs='
      const near = await (await api(part + '1000&toMs=1400')).json()
      assert.deepEqual(
        near.frames.map((f) => f.atMs),
        [1000, 1200, 1400],
        JSON.stringify(near.error)
      )
      assert.equal(new Set(near.frames.map((f) => f.dataBase64)).size, 3)
      // 结尾处没有画面可取，少给一张。
      const end = await (await api(part + '2800&toMs=9000')).json()
      assert.deepEqual(
        end.frames.map((f) => f.atMs),
        [2800, 2900]
      )
      for (const range of ['3000', '1400&toMs=1000', '-1']) {
        const refused = await api(part + range)
        assert.equal(refused.status, 400, range)
        assert.equal((await refused.json()).code, 'invalid_parameter')
      }
      const clip = await tool('fms_get_attachment', { messageId: 'clip', count: 1, fromMs: 2000 })
      assert.deepEqual([clip[1].text, clip[2].mimeType], ['2000 ms', 'image/jpeg'])
      assert.equal((await api('/api/messages/broken/attachments/0/frames')).status, 422)
      const video = await tool('fms_get_attachment', { messageId: 'video', count: 1 })
      assert.equal(video.at(-1).mimeType, 'image/jpeg')
    }
  })

  it('indexes reaction snapshots and applies 5090 replacements without rewriting message history', () => {
    const db = new FmsDatabase(':memory:')
    try {
      const reaction = { type: 'SOB', chatterIds: ['a'], chatterCount: 1 }
      const message = { id: 'm', chatId: 'c', type: 4, content: { text: 'body' }, reactions: [reaction] }
      function ingest(event) {
        db.upsertIngest(parseIngestPayload(event))
      }
      ingest({ entity: { messages: { m: message } } })
      const before = db.getMessageById('m')
      db.db.exec('ALTER TABLE messages DROP COLUMN reactions_json; ALTER TABLE messages DROP COLUMN reactions_at')
      db.migrateAdditionalColumnsIfNeeded()
      assert.deepEqual(db.queryMessages({})[0].reactions, [reaction])
      function push(at, reactions, chatId = 'c') {
        ingest({
          cmdValue: 5090,
          observedAt: at,
          data: {
            chatId,
            msgId2reactions: { m: { reactions }, unknown: { reactions } },
            entity: { messages: { m: { id: 'm', chatId, type: 1 } } },
          },
        })
      }
      push(20, [])
      push(19, [reaction])
      push(21, [reaction], 'other')
      assert.deepEqual(db.getMessageById('m'), { ...before, reactions: [], reactionsAt: 20 })
      ingest({ entity: { messages: { m: message } } })
      assert.deepEqual(db.getMessageById('m').reactions, [])
      push(22, [reaction])
      assert.deepEqual(db.getMessageContext('m').anchor.reactions, [reaction])
      assert.equal(db.getLatestSeq(), before.seq)
      assert.equal(db.getMessageById('unknown'), null)
      ingest({ entity: { messages: { m: { ...message, isRecalled: true } } } })
      push(23, [reaction])
      assert.deepEqual(db.getMessageById('m').reactions, [])
    } finally {
      db.close()
    }
  })

  it('protects reaction writes and distinguishes cached, unavailable and outdated clients', async (t) => {
    const fms = createFmsServer({ port: 0, dbPath: ':memory:', ingestToken: 'sim-token', writeRateLimitMax: 1 })
    const { port } = await fms.start()
    t.after(() => fms.stop())
    const base = `http://127.0.0.1:${port}`
    const reader = fms.db.createAccessToken('reader')
    const writer = fms.db.createAccessToken('writer', 'write')
    const message = {
      id: 'm',
      chatId: 'c',
      type: 4,
      reactions: [{ type: 'OK', chatterCount: 2, chatterIds: ['other'] }],
    }
    fms.db.upsertIngest(parseIngestPayload({ entity: { messages: { m: message } } }))
    fms.db.setCurrentUser({ userId: 'me' })
    const path = base + '/api/messages/m/reactions'
    const read = { headers: { Authorization: 'Bearer ' + reader.token } }
    const add = {
      method: 'POST',
      body: JSON.stringify({ type: 'OK' }),
      headers: { Authorization: 'Bearer ' + writer.token },
    }
    assert.equal((await fetch(path)).status, 401)
    const cached = await (await fetch(path, read)).json()
    assert.equal(cached.source, 'cache')
    assert.equal(cached.reactions[0].reactedByMe, null)
    assert.equal((await fetch(path + '?refresh=1', read)).status, 503)
    assert.equal((await fetch(path, { ...add, ...read })).status, 403)
    assert.equal((await fetch(path + '/OK', { ...read, method: 'DELETE' })).status, 403)
    assert.equal((await fetch(path, { ...add, body: '{"type":"A B"}' })).status, 400)
    assert.equal((await fetch(path, { ...add, body: '{"type":"OK","userId":"other"}' })).status, 400)
    assert.equal((await fetch(base + '/api/messages/unknown/reactions', read)).status, 404)
    await fetch(base + '/bridge/tasks?capabilities=send_card', { headers: { 'X-FMS-Ingest-Token': 'sim-token' } })
    assert.equal((await fetch(path, add)).status, 426)
    assert.equal((await fetch(path, add)).status, 429)
    assert.equal((await fetch(path + '?refresh=1', read)).status, 426)
    assert.deepEqual((await (await fetch(base + '/api/sync/tasks', read)).json()).tasks, [])
  })

  it('runs reaction REST, MCP and push handling through the YAML bridge with verified, idempotent writes', async (t) => {
    const fms = createFmsServer({ port: 0, dbPath: ':memory:', ingestToken: 'sim-token', writeRateLimitMax: 30 })
    const { port } = await fms.start()
    const base = `http://127.0.0.1:${port}`
    const stop = new AbortController()
    t.after(async () => {
      stop.abort()
      await fms.stop()
    })
    const reader = fms.db.createAccessToken('reader')
    const writer = fms.db.createAccessToken('writer', 'write')
    async function request(path, method = 'GET', body, token = reader) {
      const res = await fetch(base + path, {
        method,
        headers: { Authorization: 'Bearer ' + token.token, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
      })
      return { status: res.status, ...(await res.json()) }
    }
    async function tool(name, args, token = reader) {
      const { result } = await request(
        '/mcp',
        'POST',
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
        token
      )
      return result.isError ? result : JSON.parse(result.content[0].text)
    }
    const messageId = '7710000000000000001'
    const chatId = '8000'
    const path = '/api/messages/' + messageId + '/reactions'
    const type = 'Get'
    const row = { id: messageId, channel: { id: chatId }, type: 4, content: { text: 'sample' }, reactions: [] }
    fms.db.upsertIngest(parseIngestPayload({ entity: { messages: { [messageId]: row } } }))
    fms.db.setMessageOpenId(messageId, 'om_test')
    fms.db.setCurrentUser({ userId: 'me' })
    const ready = Promise.withResolvers()
    const pushed = Promise.withResolvers()
    const listeners = new Map()
    const writes = []
    let scenario = ''
    let actor = 'me'
    let ids = ['peer']
    let hold
    const entered = Promise.withResolvers()
    async function callSdkApi(cmd, params) {
      const code = Number(cmd.split('|')[0])
      if (code === 5121)
        return {
          emojiPanel: {
            emojisOrder: [{ keys: [{ key: 'Get' }, { key: 'THUMBSUP', selectedSkinKey: 'LightThumbsup' }] }],
          },
        }
      if (code === 1) {
        assert.equal(params.messageIds[0], messageId)
        assert.equal(params.syncDataStrategy, 3)
        if (hold) {
          entered.resolve()
          await hold.promise
        }
        const reactions = [{ type, chatterIds: [...ids], chatterCount: scenario === 'partial' ? 99 : ids.length }]
        const message = {
          ...row,
          reactions,
          isRecalled: scenario === 'gone',
          channel: { id: scenario === 'wrong' ? 'wrong' : chatId },
        }
        return { entity: { messages: { [messageId]: message }, chatters: { peer: { name: 'Other' } } } }
      }
      assert.ok([1011, 1012].includes(code))
      assert.deepEqual({ ...params }, { messageId, type })
      writes.push(code)
      if (scenario !== 'unconfirmed') ids = code === 1011 ? [...ids, 'me'] : ids.filter((id) => id !== 'me')
      return {}
    }
    vm.runInNewContext(readBridgeScript(), {
      window: {},
      console,
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => 0,
      LarkAPI: {
        passport: { getCurrentUserInfo: async () => ({ user: { id: actor, name: 'Me' } }) },
        transport: {
          onSdkPush: (cmd, handler) => listeners.set(Number(cmd.split('|')[0]), handler),
          callSdkApi,
        },
      },
      fetch: async (url, opts) => {
        const res = await fetch(url.replace('http://127.0.0.1:19533', base), { ...opts, signal: stop.signal })
        if (url.includes('includeWatermarks=1')) ready.resolve()
        if (url.endsWith('/ingest')) pushed.resolve()
        return res
      },
    })
    await ready.promise
    for (const url of ['/health', '/api/stats']) {
      const info = await request(url)
      assert.ok(info.bridgeCapabilities.includes('reactions'))
      assert.ok(info.features.includes('reactions'))
    }
    const keys = ['Get', 'THUMBSUP', 'LightThumbsup']
    assert.deepEqual((await request('/api/reaction-types')).types, keys)
    assert.deepEqual((await tool('fms_list_reaction_types', {})).types, keys)
    assert.equal((await tool('fms_create_reaction', { messageId, type })).isError, true)
    const live = await request('/api/messages/om_test/reactions')
    assert.equal(live.source, 'live')
    assert.equal(live.reactions[0].reactedByMe, false)
    assert.equal(live.chatters[0].name, 'Other')
    assert.equal((await tool('fms_delete_reaction', { messageId, type }, writer)).changed, false)
    hold = Promise.withResolvers()
    const add = request(path, 'POST', { type }, writer)
    await entered.promise
    assert.equal((await request(path + '/' + type, 'DELETE', undefined, writer)).status, 409)
    hold.resolve()
    hold = null
    const created = await add
    assert.equal(created.changed, true)
    assert.equal(created.reactions[0].reactedByMe, true)
    assert.equal((await tool('fms_create_reaction', { messageId, type }, writer)).changed, false)
    assert.equal((await tool('fms_list_reactions', { messageId, refresh: false })).reactions[0].chatterCount, 2)
    assert.equal((await tool('fms_get_chat_messages', { chatId })).messages[0].reactions[0].type, type)
    assert.equal((await request(path + '/' + type, 'DELETE', undefined, writer)).changed, true)
    assert.deepEqual(ids, ['peer'])
    assert.equal((await request(path + '/' + type, 'DELETE', undefined, writer)).changed, false)
    assert.deepEqual(writes, [1011, 1012])
    listeners.get(5090)({ data: { chatId, msgId2reactions: { [messageId]: { reactions: [] } } } })
    await pushed.promise
    assert.deepEqual((await request(path + '?refresh=0')).reactions, [])
    for (scenario of ['wrong', 'gone', 'partial']) {
      const failed = await request(path, 'POST', { type }, writer)
      assert.equal(failed.status, scenario === 'gone' ? 410 : 502)
      assert.equal(failed.unconfirmed, undefined)
    }
    actor = 'someone-else'
    scenario = ''
    assert.equal((await request(path, 'POST', { type }, writer)).status, 502)
    assert.deepEqual(writes, [1011, 1012])
    actor = 'me'
    scenario = 'unconfirmed'
    const uncertain = await request(path, 'POST', { type }, writer)
    assert.equal(uncertain.status, 502)
    assert.equal(uncertain.unconfirmed, true)
    assert.deepEqual(writes, [1011, 1012, 1011])
    const audit = fms.db.listWriteAuditLogs()
    assert.equal(audit[0].status, 'unconfirmed')
    assert.ok(audit.some((r) => r.action === 'delete_reaction' && r.status === 'ok' && r.targetChatId === chatId))
  })

  it('revokes Access Token and immediately denies further access', async () => {
    const delRes = await fetch(`${baseUrl}/api/tokens/${accessTokenId}`, {
      method: 'DELETE',
      headers: { 'X-FMS-Admin-Token': 'test-admin-secret' },
    })
    assert.equal(delRes.status, 200)

    const afterRevoke = await fetch(`${baseUrl}/api/stats`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    assert.equal(afterRevoke.status, 401)
  })
})
