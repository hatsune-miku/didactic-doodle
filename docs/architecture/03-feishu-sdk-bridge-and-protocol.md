# 03 — 飞书内部传输层、实时采集与 Protobuf-JSON 解析原理

本篇介绍 Feishu Message Server（FMS）如何利用飞书 PC 客户端接收消息推送、补查话题群、回填单群历史和解析富文本与机器人卡片。

对应核心实现：
- [mods/feishu-message-server/wal-mod-fms.yaml](../../mods/feishu-message-server/wal-mod-fms.yaml)
- [mods/feishu-message-server/parser.mjs](../../mods/feishu-message-server/parser.mjs)
- [mods/feishu-message-server/server.mjs](../../mods/feishu-message-server/server.mjs)

---

## 1. 飞书 PC 客户端的渲染与传输架构

飞书桌面端采用 **Electron 多 ASAR 模块化分包 + 本地 Rust SDK 进程** 架构：
- 每个业务域被打包到独立的 `.asar` 归档（如 `webcontent/messenger.asar`、`webcontent/lark-api.asar`、`webcontent/setting.asar`、`webcontent/search.asar` 等），并通过独立渲染窗口或 WebView 加载（页面源为 `file://` 或 `native-resource://`）。
- 渲染进程与服务端之间的加密长连接、本地 SQLite 缓存、Protobuf 编解码均由飞书内嵌的 Rust SDK 托管；前端通过 `lark-api.asar` 注入的全局桥接对象 `globalThis.LarkAPI.transport` 与 Rust SDK 通信：
  - `LarkAPI.transport.onSdkPush(cmdInfo, listener)`：订阅来自本地 Rust SDK 解码后的推送事件；
  - `LarkAPI.transport.callSdkApi(cmdInfo, payload, options)`：向本地 Rust SDK 发起单次 RPC 调用，返回 `{ data, sdkCostTime, contextId }`。

由于 `messenger.asar` 的 `runtime~messenger` 在飞书主窗口常驻，注入于此的脚本天然具备三个关键特性：
1. **数据已解密**：`LarkAPI.transport` 返回的 `data` 已经是 Protobuf 解码完成的明文 JS 对象，无需逆向 TLS 或内部加密层。
2. **权限严格等价于本人**：所有推送与 RPC 复用当前客户端登录态，既不需要企业管理员审批 OpenAPI，也绝不可能读取到超出用户自身权限范围的群聊或私聊。
3. **跨群全覆盖**：即使某个群聊或机器人通知从未被用户点击打开，只要用户在该会话中，Rust SDK 都会把新消息推送给主窗口。

---

## 2. 实时被动推送与离线缓冲（Passive Push）

### 2.1 `PUSH_MESSAGES_V2` 订阅

注入脚本通过 `onSdkPush` 注册消息监听，主消息事件的标识为

```text
cmdInfo = "5065||im.v1.PushMessageResponse||PUSH_MESSAGES_V2"
```

单条推送事件的 `evt.data.entity` 包含四个实体字典：
- `entity.messages`：`{ [messageId]: Message }`
- `entity.chats`：`{ [chatId]: Chat }`
- `entity.chatters`：`{ [chatterId]: Chatter }`
- `entity.chatChatters`：`{ [chatId]: { chatters: { [chatterId]: Chatter } } }`

注入脚本收到推送后，立即通过 `fetch("http://127.0.0.1:<port>/ingest")` 上报给本地 FMS 服务（携带 `X-FMS-Ingest-Token`）。实测飞书 `file://` 渲染源访问 `127.0.0.1` 仅需服务端返回匹配 Origin 的 CORS 与 `Access-Control-Allow-Private-Network: true`，无内置 ACL 阻拦。

桥接在取任务前和每 5 秒自检一次。注册抛错、异步拒绝、返回 `false` 或等待 15 秒未完成时，单项按 5、10、20、40、60 秒退避重试。SDK 暂时不可用时持续等待，传输对象或注册函数变化后重新绑定。旧回调通过绑定标识失效，SDK 提供取消函数时一并释放。收到事件前无法从注册返回值判断上游是否实际下发了消息。

自检通过带 `X-FMS-Ingest-Token` 的 `POST /bridge/subscriptions` 上报。状态变化时最多每 5 秒一次，空闲时每 20 秒一次，后台调度可能延迟。服务端只在内存保留最新快照，按固定事件及字段筛选后公开到 `/health`。诊断上报独立于桥接心跳，事件数在过滤和解析前累加，`handlerErrors` 只统计回调同步处理异常。

### 2.2 后台补收

从 0.14.0 起，服务通过 `/bridge/tasks` 向声明了 `feed_scan` 的桥接返回启动时间 `feedScanEpoch`。页面首次看到该值或该值变化时，异步调用 `2480 GET_FEED_CARDS_V4`。收件箱和群聊分类各查两页，每页请求 40 条，折叠盒最多查三个首屏。分页游标的 `id` 和 `rankTime` 保留原来的整数串。登录初期取不到候选群时，后续取任务会重试，每次启动合计最多尝试三次。

桥接把去重后的群 ID 和名称通过带采集令牌的 `POST /bridge/feed-scan` 提交给本地服务。服务检查排除规则和 `messages` 表，返回没有消息的群 ID。缺记录的群单独排队，复用原来的串行补收流程，优先处理实时信号。确认消息入库后更新 `/health.feedScan.recovered`，公开状态和运行日志只汇总计数。

普通会话出现红点、消息位置或时间前进等信号时，桥接先等待直接推送。如果仍有缺口，用 `1020 GET_CHAT_MESSAGES` 查本地缓存，必要时再同步服务端。

话题群的 `lastThreadPosition` 按话题编号，`lastMessagePosition` 按消息编号。桥接分别跟踪两个位置。话题位置前进或收到 `5028`、`5069` 话题摘要时，即使收到了其他消息，也保留该群的补查请求。

部分话题群用 `1020 GET_CHAT_MESSAGES` 读取会得到空页。补查优先调用 `2226 GET_CHANNEL_THREADS`，设置 `channel: { id: chatId, type: 1 }`、`scene: 1`、`strategy: 3`、`count: 30`，同步首屏话题及所附的回复预览。上报 `messages` 和 `threads` 中的消息，保留位置较小的迟到回复。若请求失败或没有可用消息，回退到 `1020` 查询 30 条普通消息。首屏和预览的范围有限，无法保证覆盖所有旧话题的回复。

从 0.9.2 起，空闲的长轮询返回后，桥接从 `topicChatIds` 中选出最久未同步的一个话题群，跳过已排除或正在排队的群。同群定期检查至少间隔 2 分钟，推送仍可提前触发。补查在串行队列中执行，取任务循环继续运行。上一页已成功上报且消息 ID、更新时间和撤回状态都相同时，跳过重复上报。

### 2.3 IndexedDB 断线队列

飞书客户端与 FMS 本地服务的启停彼此独立。若 FMS 尚未启动或正在重启，上报失败的事件不会丢弃：
- 写入渲染进程本地 IndexedDB（数据库 `wal_fms_offline_queue`，表 `pending`），采用环形截断上限 `MAX_QUEUE = 3000` 防止无限膨胀；
- 每 10 秒以及每次新消息上报成功时触发 `flushOffline()`，按 50 条/批有序补传并在服务端返回 `200` 后删除已确认条目；
- 配合 FMS 服务端 `ON CONFLICT(message_id) DO UPDATE` 幂等写入，实现至少一次投递（At-Least-Once）且无重复记录。

---

## 3. 按需桥接能力：历史回填、邀请机器人与用户身份发卡片

FMS 采用**反向长轮询桥接**。注入脚本向本机 `127.0.0.1` 请求 `/bridge/tasks?wait=20000`，复用当前登录用户的 Rust SDK 会话执行补收、历史回填和用户身份交互操作。

长轮询的规则（桥接 0.9.1 起）：
- **挂起**：没有排队任务时，FMS 把取任务的请求挂起，最多 25 秒（以请求的 `wait` 为准）。期间有新任务立即返回；到时返回空列表；飞书侧断开则放弃这次请求。
- **不挂起**：带 `includeWatermarks=1` 的请求（启动时和每 5 分钟一次）立即返回，好让红点补收尽快拿到水位；不带 `wait` 的旧版桥接也照旧立即返回。返回体的 `wait` 告诉桥接 FMS 是否支持长轮询。
- **在线判断**：有请求正挂着，或 15 秒内见过桥接（取任务返回、回报进度、`/ingest`），就算在线。`/api/sync/tasks` 的 `bridgeHeldPolls` 是挂着的请求数。
- **桥接侧**：一次返回后立即发下一次，不靠计时器。飞书窗口在后台时，Chromium 会把页面的连续计时器限流到每分钟一次，网络请求的回调不受影响；按计时器每 1.5 秒轮询时，后台每分钟只有约 15 秒算在线，以用户身份发卡片也常等不到任务被取走（FMS 只等 15 秒）。FMS 未启动、出错或是旧版时，才按 1.5–3 秒的间隔重试。

### 3.1 核实后的飞书内部 RPC 协议

以下协议字符串与数值枚举均从本机 PC 飞书 `messenger.asar` / `messenger-modals.asar` 交叉核对得到：

1. **按群拉取历史消息（只读）**：
   - 命令字：`1020|im.v1.GetChatMessagesRequest|im.v1.GetChatMessagesResponse|1|GET_CHAT_MESSAGES`
   - `scene`：`FIRST_SCREEN = 1`、`PREVIOUS_PAGE = 3`；`strategy`：`SYNC_SERVER_DATA = 3`
   - **翻页游标**：FMS 通过热库 `messages.position` 列算出该群最早消息位置 `minPos`，严格向前翻页直到达到目标条数或 `reachedBeginning = true`。
2. **批量查询联系人（只读）**：
   - 命令字：`3|contact.v1.MGetChattersRequest|contact.v1.MGetChattersResponse|1|MGET_CHATTERS`
   - 请求体：`{ chatterIds: string[], isFromServer: true }`，按 50 人/批分块、批间间隔 400ms。
3. **查询可见应用机器人（只读）**：
   - 命令字：`2038|contact.v1.GetBotsRequest|contact.v1.GetBotsResponse|1|GET_BOTS`
   - 请求体：`{ offset, count }`，返回当前用户可见的开放平台应用机器人及 64 位数字 `botId`（`chatterId`）。
4. **以当前用户身份邀请应用机器人进群（写操作）**：
   - 命令字：`2013|im.v1.AddChatChattersRequest|im.v1.AddChatChattersResponse|1|ADD_CHAT_CHATTERS`
   - 请求体：`{ chatId, chatterIds: botIds, type: 1 }`（`type = 1` 对应 `INVITATION`）。
   - 边界：受群管理权限、群机器人上限与群类型限制（不支持加密/密聊群，错误码 `5122` / `5103`）；自定义 Webhook 机器人走开放平台 HTTP 接口，不经此 RPC。
5. **省略 `threadId` 的普通卡片发送**：
   - 第一步（卡片 JSON 转 PB 并换取 `cardKey`）：`7004|openplatform.v1.CardJsonToPBRequest|openplatform.v1.CardJsonToPBResponse|1|CARD_JSON_TO_PB`，请求体 `{ jsonStr, appId, chatId }`；
   - 第二步（发送预览卡片）：`7005|openplatform.v1.SendPreviewCardRequest|openplatform.v1.SendPreviewCardResponse|1|SEND_PREVIEW_CARD`，请求体 `{ cardKey, chatIds: [chatId], version: 2 }`。
   - 边界：对应官方客户端 JSAPI `tt.sendMessageCard` 底层链路；发送者显示为当前登录用户本人，但 `7004` 依赖服务端对 `appId` 的合法性校验；支持 `dryRun: true` 仅执行 `7004` 校验而不实际发送。

6. **指定 `threadId` 的话题卡片回复（0.9.3）**
   - 使用独立的 `send_card_topic` 任务。服务端按每次轮询声明的能力分发，即使旧桥接仍挂着长轮询，也不能领到该任务。任何失败都不调用 `7005`。
   - `2221 MGET_THREADS` 从服务端核对话题、频道、根消息与关闭状态。按需调用 `2 MGET_CHATS` 确认群模式为 3。再用 `7004` 校验卡片和应用。`dryRun` 到此结束。
   - 普通预览卡片的 v2 `jsonBody` 经原生消息通道可能丢失。服务端复用 `buildPostRichText` 编译正文，客户端把它放进 v1 `content.cardContent.richtext`。消息类型为 `13 CARD`，卡片子类型为 `2 TEXT`。
   - `1001 CREATE_QUASI_MESSAGE` 使用群频道，将 `threadId`、`rootId`、`parentId` 指向同一话题首条消息。话题群不设置普通群的 `isReplyInThread`。核对待发消息的群、话题、类型和正文，异常时用 `2103` 清理本次待发消息。
   - `2003 SEND_MESSAGE` 只提交一次。使用返回的消息 ID 调用 `1 MGET_MESSAGES` 从服务端回读，确认话题和正文后上报原始消息并返回结果。投递结果不明时提示用户核实。

7. **头像与消息附件（0.10.0）**

   - 服务只将 `avatars` 和 `fetch_attachment` 交给本次轮询声明了相应能力的页面。桥接异步执行任务，继续取任务和补查消息。FMS 限制同时运行的媒体请求为 6 个。
   - 头像通过 `native-resource://sdk/avatar` 按实体 ID、头像 key 和尺寸读取。图片、视频封面、表情和语音用客户端的原生资源协议读取，字节通过携带采集令牌的 `POST /bridge/tasks/:id/bytes` 回传，避开 JSON 上报的体积限制。
   - 文件和视频使用 `1033 DOWNLOAD_FILE`。服务端生成独立临时路径，桥接在调用前登记任务，等待 `5011 PUSH_DOWNLOAD_FILE` 的完成或失败事件。若完成事件漏达，已知大小的文件在落盘字节数相符后可完成任务。
   - 飞书返回通用错误 `100000` 时，用 `1 MGET_MESSAGES` 回读原消息并核对资源 key，结合 `2169 GET_FILE_STATE` 检查文件状态。通过核验后最多再下载一次。撤回、已删除或过期的资源返回 410。

8. **消息表情回应（0.11.0）**

   - `5121 GET_EMOJI_PANEL` 从当前客户端读取表情 key。查询消息时用 `1 MGET_MESSAGES` 和 `syncDataStrategy=3`，从消息的 `reactions` 中读取类型、人数与回应者 ID。
   - 创建和撤销分别调用 `1011 CREATE_REACTION`、`1012 DELETE_REACTION`，参数仅有 `messageId` 和 `type`。客户端使用当前登录身份。先核对会话、消息和账号，发现已达到目标状态就返回。两个命令均返回空响应，提交后最多回读三次，写命令只调用一次。
   - `5090 PUSH_MESSAGE_REACTIONS` 中的 `msgId2reactions` 按消息给出回应列表。只提交对应消息的快照及接收时间，沿用离线队列。飞书可能省略推送，在线查询和写入确认直接回读原消息。

### 3.2 防轰炸与安全硬边界

- 取任务的长轮询只访问本机回环地址。启动扫描完成后，普通轮询不会重复扫描会话列表。已知话题群仍按空闲间隔补查。
- **单群隔离与单飞互斥**：历史回填严格限定单个 `chatId`，且重型同步任务（`backfill_chat` / `sync_chatters`）全局单飞互斥（60 秒自动过期解锁），单次 REST 最多 5 页（200 条）、MCP 最多 60 条，页间强制休眠 600ms。
- **写操作错误**。邀请机器人、发送普通卡片和话题卡片都要校验参数。SDK 拒绝时，REST 返回 `502`，MCP 返回 `isError`，错误信息包含失败步骤。

---

## 4. 飞书 Protobuf-JSON 消息体解析理论

飞书 PC 端下发的消息体与开放平台 REST 文档存在明显结构差异。[parser.mjs](../../mods/feishu-message-server/parser.mjs) 通过实测真实样本总结出四类核心解析规则：

### 4.1 数值消息类型映射（`MSG_TYPE_MAP`）

PC 端 `raw.type` 为整数枚举，常见类型包括：`2 = POST`（富文本/图文混排）、`3 = FILE`、`4 = TEXT`、`5 = IMAGE`、`6 = SYSTEM`、`7 = AUDIO`、`10 = STICKER`、`11 = MERGE_FORWARD`、`13 / 14 = CARD`（真实 PC 端机器人交互卡片为 `13`）、`15 = MEDIA`。

### 4.2 嵌套 `richText` 有向树遍历

PC 端的 `content.richText` 并不是简单的元素数组，而是由 `elementIds`（根节点 ID 列表）和 `elements`（节点字典）构成的树，且节点 `tag` 为数字、`property` 按类型嵌套：

- **块级容器节点**：`docs (tag=22)`、`paragraph (tag=3)`、`figure (tag=4)`、`quote`、`list`、`codeBlock` 等，包含 `childIds: string[]`；
- **行内叶节点**：
  - `text (tag=1)`：`property.text.content`
  - `at (tag=5)`：`property.at = { userId, content }` → 格式化为 `@姓名`
  - `image (tag=2)`：`property.image.alt` → `[图片]` 或 `[图片: alt]`
  - `media (tag=18)`：`property.media = { name, mime }` → `[视频: name]` / `[媒体]`
  - `emotion (tag=10)`：`property.emotion.key` → `[表情:key]`
  - `a / anchor`：`property.a.content || href`

解析器采用带 `visited` 集合防环的深度优先递归遍历，并按 `isBlock` 标志区分排版：相邻行内节点直接拼接（保证 `@董小龙（Shawn） 这个没法内测...` 保持在同一行），块级节点之间以 `\n` 分隔（保证 `POST` 的多段正文与图片/视频有序分行），同时保留对扁平 `property.content` 结构的向后兼容。

### 4.3 机器人卡片 v2（`cardContent.jsonBody`）解析

飞书机器人通知（如工单状态变更、告警、AI 助手回复）以 `type = 13` 推送，核心内容位于 `content.cardContent.jsonBody`（**二次 JSON 序列化的卡片 v2 AST**）：
- 顶层含可选 `header`（`title`、`subtitle`）与 `body.elements`；
- 块级节点（`div`、`column_set`、`column`、`list`、`collapsible_panel`、`note`、`code_block`、`hr`）纵向换行拼接；
- 行内节点（`markdown`、`plain_text`、`link`、`code_span`、`at`、`br`、`img`）横向紧拼，从而把 `link("TICKET-249286") + plain_text(" P1 ...")` 自然还原为单行可读文本，而非拆碎成无上下文的碎片。
- 同时兼容卡片 v1（`cardContent.cardHeader` + `cardContent.richtext`）与通用 `json` / `dsl` 卡片。

### 4.4 合并转发、多源联系人汇聚与版本化重解析

- **`MERGE_FORWARD`**：解析 `content.mergeForwardContent` 的群名/双人标题与前若干条子消息摘要（递归调用 `extractReadableText`），同时提取其内置 `chatters` 与 `p2pCreatorName`/`p2pPartnerName`。
- **多源联系人汇聚**：即便 `PUSH_MESSAGES_V2` 未附带 `entity.chatters`，解析器也会从 `entity.chatChatters`、`richText` 的 `@` 节点（`userId` + `content`）及 `mergeForwardContent` 中增量提取联系人；入库时自动把 `messages` 表里此前 `sender_name = ''` 的历史消息一并回填。
- **解析器版本自动迁移**：`parser.mjs` 导出单调递增的 `PARSER_VERSION`（当前为 `3`），数据库 `fms_meta` 表记录已执行的版本；升级后首次启动自动重跑 `reparseAll()`，基于原始 `raw_json` 无损升级全部历史消息的 `msg_type` 与 `text_content`（亦可随时通过 `node cli.mjs reparse` 手动触发）。
