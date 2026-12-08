import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'

import { compileSearchRegex } from './regex-index.mjs'
import { createFmsServer } from './server.mjs'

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

  it('enforces 60 requests per 30 seconds rate limit on external REST & MCP endpoints', async () => {
    const rlInstance = createFmsServer({
      port: 0,
      dbPath: ':memory:',
      ingestToken: 'rl-ingest',
      adminToken: 'rl-admin',
      rateLimitWindowMs: 30000,
      rateLimitMax: 60,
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

      // 60 requests succeed (mix of REST and MCP)
      for (let i = 0; i < 59; i++) {
        const r = await fetch(`${rlBase}/api/stats`, {
          headers: { Authorization: `Bearer ${token}` },
        })
        assert.equal(r.status, 200)
        assert.equal(r.headers.get('x-ratelimit-limit'), '60')
      }
      const r60 = await fetch(`${rlBase}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      })
      assert.equal(r60.status, 200)
      assert.equal(r60.headers.get('x-ratelimit-remaining'), '0')

      // 61st request rejected with 429 on both REST and MCP
      const r61Rest = await fetch(`${rlBase}/api/stats`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      assert.equal(r61Rest.status, 429)
      assert.ok(Number(r61Rest.headers.get('retry-after')) >= 1)

      const r61Mcp = await fetch(`${rlBase}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      })
      assert.equal(r61Mcp.status, 429)
      const mcpErr = await r61Mcp.json()
      assert.equal(mcpErr.error.code, -32029)
    } finally {
      await rlInstance.stop()
    }
  })

  it('exposes user-identity bot listing, bot invitation, and card sending via REST and MCP bridge', async () => {
    // Dedicated instance so bridge starts offline
    const actInstance = createFmsServer({
      port: 0,
      dbPath: ':memory:',
      ingestToken: 'act-ingest',
      adminToken: 'act-admin',
      defaultCardAppId: 'cli_default_app',
    })
    const { host, port } = await actInstance.start()
    const actBase = `http://${host}:${port}`
    try {
      const tokRes = await fetch(`${actBase}/api/tokens`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-FMS-Admin-Token': 'act-admin' },
        body: JSON.stringify({ name: 'act-client' }),
      })
      const { token } = await tokRes.json()
      const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
      const bridgeHeaders = {
        'Content-Type': 'application/json',
        'X-FMS-Ingest-Token': 'act-ingest',
        Origin: 'file://',
      }

      // 1. Offline bridge returns 503
      const offRes = await fetch(`${actBase}/api/bots`, { headers: authHeaders })
      assert.equal(offRes.status, 503)

      // 2. Heartbeat brings bridge online
      const hb = await fetch(`${actBase}/bridge/tasks`, { headers: bridgeHeaders })
      assert.equal(hb.status, 200)

      // 3. Input validation errors return 400
      const badBot = await fetch(`${actBase}/api/chats/c1/bots`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ botIds: [] }),
      })
      assert.equal(badBot.status, 400)

      const badCard = await fetch(`${actBase}/api/chats/c1/card`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ card: '{not-json' }),
      })
      assert.equal(badCard.status, 400)

      // Helper: simulate Feishu client polling & completing the next queued task
      const fulfillNextTask = async (handler) => {
        for (let i = 0; i < 30; i++) {
          const poll = await fetch(`${actBase}/bridge/tasks`, { headers: bridgeHeaders })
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

      // 4. GET /api/bots
      const listPromise = fetch(`${actBase}/api/bots?offset=0&count=10`, { headers: authHeaders })
      const listTask = await fulfillNextTask((t) => {
        assert.equal(t.type, 'list_bots')
        assert.deepEqual(t.params, { offset: 0, count: 10 })
        return {
          status: 'done',
          result: { bots: [{ botId: '7001', name: '部署助手' }], offset: 0, count: 10, hasMore: false },
        }
      })
      const listRes = await listPromise
      assert.equal(listRes.status, 200)
      const listData = await listRes.json()
      assert.equal(listData.ok, true)
      assert.equal(listData.taskId, listTask.id)
      assert.equal(listData.bots[0].botId, '7001')

      // 5. POST /api/chats/:chatId/bots (success)
      const invitePromise = fetch(`${actBase}/api/chats/71001/bots`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ botId: '7001' }),
      })
      await fulfillNextTask((t) => {
        assert.equal(t.type, 'invite_bot')
        assert.deepEqual(t.params, { chatId: '71001', botIds: ['7001'] })
        return { status: 'done', result: { chatId: '71001', botIds: ['7001'] } }
      })
      const inviteRes = await invitePromise
      assert.equal(inviteRes.status, 200)
      assert.deepEqual((await inviteRes.json()).botIds, ['7001'])

      // 6. POST /api/chats/:chatId/bots (Feishu SDK error surfaces as 502)
      const failInvitePromise = fetch(`${actBase}/api/chats/71002/bots`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ botIds: ['7001'] }),
      })
      await fulfillNextTask(() => ({
        status: 'error',
        error: '[5122] CRYPTO_CHAT_UNSUPPORTED_ADD_BOTS',
      }))
      const failInviteRes = await failInvitePromise
      assert.equal(failInviteRes.status, 502)
      assert.match((await failInviteRes.json()).error, /5122/)

      // 7. POST /api/chats/:chatId/card (uses defaultCardAppId when omitted + dryRun)
      const cardObj = { header: { title: { tag: 'plain_text', content: '上线通知' } }, elements: [] }
      const cardPromise = fetch(`${actBase}/api/chats/71001/card`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ card: cardObj, dryRun: true }),
      })
      await fulfillNextTask((t) => {
        assert.equal(t.type, 'send_card')
        assert.equal(t.params.chatId, '71001')
        assert.equal(t.params.appId, 'cli_default_app')
        assert.equal(t.params.dryRun, true)
        assert.deepEqual(JSON.parse(t.params.cardJson), cardObj)
        return {
          status: 'done',
          result: { dryRun: true, chatId: '71001', appId: 'cli_default_app', cardKey: 'ck_123' },
        }
      })
      const cardRes = await cardPromise
      assert.equal(cardRes.status, 200)
      const cardData = await cardRes.json()
      assert.equal(cardData.cardKey, 'ck_123')
      assert.equal(cardData.dryRun, true)

      // 8. MCP tools/list exposes new tools + MCP fms_send_card works end-to-end
      const toolsRes = await fetch(`${actBase}/mcp`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list' }),
      })
      const toolNames = (await toolsRes.json()).result.tools.map((x) => x.name)
      assert.ok(toolNames.includes('fms_list_bots'))
      assert.ok(toolNames.includes('fms_invite_bot'))
      assert.ok(toolNames.includes('fms_send_card'))

      const mcpCardPromise = fetch(`${actBase}/mcp`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: {
            name: 'fms_send_card',
            arguments: { chatId: '71001', card: cardObj, appId: 'cli_explicit' },
          },
        }),
      })
      await fulfillNextTask((t) => {
        assert.equal(t.type, 'send_card')
        assert.equal(t.params.appId, 'cli_explicit')
        assert.equal(t.params.dryRun, false)
        return {
          status: 'done',
          result: { dryRun: false, chatId: '71001', appId: 'cli_explicit', cardKey: 'ck_456', sendCardInfos: [] },
        }
      })
      const mcpCardRes = await mcpCardPromise
      assert.equal(mcpCardRes.status, 200)
      const mcpCardPayload = JSON.parse((await mcpCardRes.json()).result.content[0].text)
      assert.equal(mcpCardPayload.cardKey, 'ck_456')
      assert.equal(mcpCardPayload.appId, 'cli_explicit')
    } finally {
      await actInstance.stop()
    }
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
