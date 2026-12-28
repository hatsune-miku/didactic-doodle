# 04 — FMS 本地存储、四层安全边界、限流与 MCP 上下文收敛

本篇总结 FMS 本地服务端的数据持久化模型、纵深安全防护设计、频率限制机制，以及为什么面向个人工作台的 MCP 协议与面向人工排障的 REST 接口采用截然不同的数据收敛策略。

对应核心实现：
- [mods/feishu-message-server/db.mjs](../../mods/feishu-message-server/db.mjs)
- [mods/feishu-message-server/server.mjs](../../mods/feishu-message-server/server.mjs)
- [mods/feishu-message-server/mcp.mjs](../../mods/feishu-message-server/mcp.mjs)
- [mods/feishu-message-server/ui.html](../../mods/feishu-message-server/ui.html)

---

## 1. 零外部依赖的本地持久化模型

### 1.1 运行时选型：`node:sqlite` + WAL 模式

FMS 使用 Node.js 内置的 `node:sqlite`（`DatabaseSync`），无需编译原生插件或安装 `node_modules`。推荐 Node.js 24，22.x 至少需要 22.16.0。打开真实数据库前，先在内存库创建 FTS5 trigram 虚拟表以确认当前构建支持全文检索。

数据库采用**冷热分离双 SQLite** 存放在 `<WAL_SERVICE_DATA_DIR>/`（`fms.db` 热库 + `fms_raw.db` 冷库），开启：

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
```

- **热库 `fms.db`**：剥离大体积 `raw_json`，提升 `position` 为独立列，并挂载多列 External Content `FTS5 trigram` 倒排索引（`text_content`、`sender_name`、`chat_name`），配合 [regex-index.mjs](../../mods/feishu-message-server/regex-index.mjs) 的必含字面量析取提取，保证正则检索 **100% 召回率**且在十万级消息下仍保持毫秒级响应。
- **冷库 `fms_raw.db`**：以 `zstd` 压缩 BLOB 归档原始 `raw_json`，仅在按 `messageId` 查看详情或解析器版本升级时按需透明解压。
- **噪音群两级排除**：默认在 `/ingest` 与飞书注入端双向丢弃高频噪音群（`工单-TASK通知`、`机器人测试`、`邮箱助手`），支持通过 `/api/exclusions` 动态维护并自动锁定 `chat_id`。

### 1.2 关系表设计与幂等语义

| 表名 | 主键 | 核心职责 |
| :--- | :--- | :--- |
| `chats` | `chat_id` | 会话元数据（群名、私聊标记 `is_p2p`、`last_message_time`、`raw_json`） |
| `chatters` | `chatter_id` | 联系人与机器人（`name`、`en_name`、`alias`、`chatter_type`、`raw_json`） |
| `messages` | `message_id` | 规范化消息、话题关联、位置、增量序号 `seq` 和入库时间 `ingested_at`。从 0.9.2 起重复推送与补查保留首次入库时间，旧版已覆盖的时间无法追溯。 |
| `message_updates` | `revision` | 编辑及撤回与原消息在同一事务内写入。以提交时最新消息序号 `anchor_seq` 和修订序号排序，保留最近 1000 条。撤回清除此前的编辑正文，清理消息时级联删除。 |
| `access_tokens` | `id` | 对外只读令牌元数据（仅存 `SHA-256(token)` 的 `token_hash`、前缀 `token_prefix`、`created_at`、`last_used_at`、`revoked_at`） |
| `fms_meta` | `key` | 内部元数据（如 `parser_version`，用于解析器升级自动重解析） |
| `idempotency_keys` | `key` | 发卡片请求指纹和结果。仅在指定话题时把 `threadId` 加入指纹，保留普通卡片原有指纹。 |

关键查询与写入设计：
- **三组复合索引**：`(chat_id, create_time DESC)`、`(sender_id, create_time DESC)`、`(create_time DESC)`，支撑按群翻页、按人筛选和全局检索。
- **非破坏性 Upsert**：所有实体写入均采用 `ON CONFLICT DO UPDATE`，配合 `CASE WHEN excluded.xxx != ''` 与 `COALESCE(excluded.raw_json, old.raw_json)`，确保后续信息更稀疏的推送不会覆盖已有的完整姓名或 `raw_json`。
- **引用回复自联表**：查询消息时通过 `LEFT JOIN messages pm ON pm.message_id = m.parent_id` 与发送人联表，一次查出 `parentSenderName`、`parentMsgType`、`parentTextContent`，直接还原「回复某人的某条消息/图片」语义。

---

## 2. 四层纵深安全边界（Threat Model）

本地消息库包含个人全部工作沟通，面临三类典型本地威胁：**局域网/公网探测**、**浏览器恶意网页跨站读取 localhost**、**外部 Agent 或失控脚本越权/刷爆接口**。FMS 采用四层隔离进行纵深防御：

### 第 1 层：网络回环隔离
- HTTP 服务强制绑定 `host = '127.0.0.1'`，绝不监听 `0.0.0.0`，从传输层阻断局域网与外部主机直连。

### 第 2 层：Origin 与 CORS 严格分流
- 仅飞书内部通道 `/ingest` 与 `/bridge/*` 对 `file://`、`native-resource://`（及无 Origin）返回 CORS 头；
- 高权限管理接口 `/api/tokens` 与全部对外查询接口 `/api/*`、`/mcp` **一律不返回 CORS 头**，阻止浏览器中打开的第三方网页跨域读取本地响应。

### 第 3 层：三权分立令牌体系

| 令牌 | 持有方 | 权限范围 | 存储与校验方式 |
| :--- | :--- | :--- | :--- |
| **`X-FMS-Ingest-Token`** | 仅飞书注入脚本 | 写 `/ingest`、轮询 `/bridge/tasks`、回报进度 | WAL 启动时生成，经环境变量注入；`crypto.timingSafeEqual` 常量时间比对 |
| **`X-WAL-Service-Token`** | 仅 WAL Rust 端 | `/api/tokens`、`/api/config` | 同上，WAL 管理任何本地服务都携带这个请求头，由原生回环代理发出，不暴露给任何浏览器。FMS 同时接受 `X-FMS-Admin-Token`，供 WAL 1.3.x 和直接管理 FMS 的程序使用 |
| **Access Token (`fms_<48 hex>`)** | WebUI / AI Agent / 外部脚本 | `/api/*` 查询、单群回填、应用机器人列表/邀请、用户身份发卡片、`/mcp` | 仅签发瞬间返回一次明文，SQLite 内只保存 `SHA-256` 摘要；支持按条即时吊销（`revoked_at`） |

话题卡片复用 `send_card` 写权限、限流及审计。相同幂等键用于其他话题会返回 409。若任务已分发但超时或投递后无法确认，记录 `send_card_unconfirmed`，同键请求重放错误以避免重复投递。飞书回读与推送使用相同的消息入库逻辑，后到的完整记录可补齐空缺的 `thread_id`、`root_id` 和 `parent_id`，保留原来的序号和首次入库时间。

### 第 4 层：统一频率限制与同步互斥
- **对外 30 秒 600 次滑动窗口限流**（`createSlidingWindowLimiter`）：
  - 覆盖普通 REST 与 MCP 请求，包括未鉴权请求。
  - 按 `SHA-256(token)` 前缀或来源 IP 独立计数，每次响应附带标准头 `X-RateLimit-Limit`、`X-RateLimit-Remaining`、`X-RateLimit-Reset`；
  - 超限时立即返回 HTTP `429` + `Retry-After`（MCP 端点返回 JSON-RPC 2.0 错误码 `-32029`）。
- [`GET /api/events`](../../mods/feishu-message-server/README.md#实时事件流) 单独按 Access Token 限制 2 条并发连接。服务在热库事务提交后推送，令牌吊销时关闭对应的流。慢连接积压过多时断开，调用方可用最后处理的事件 ID 续传。
- 发卡片、邀请机器人、添加及撤销表情回应还共享每个写令牌 60 秒 100 次的独立额度。达到写入上限时，只要总额度仍有余量，查询仍可继续。
- **内部通道解耦**：飞书被动推送 `/ingest` 与本地桥接 `/bridge/*` 不计入对外限流，避免外部查询触发限流时丢掉实时到达的飞书消息。
- **主动回填单飞保护**：结合 [03 号文档](./03-feishu-sdk-bridge-and-protocol.md) 的单群校验与 60 秒单飞锁，确保即使在 600 次/30 秒的对外额度内，也不可能并发触发多路飞书拉取任务。

---

## 3. REST 与 MCP 的定位分化：面向个人工作台的上下文收敛

FMS 同时提供 REST（`/api/*`）与标准 Streamable HTTP MCP（`/mcp`，JSON-RPC 2.0，协议版本 `2025-03-26`），但两者服务对象不同，因此刻意做了策略分化：

| 维度 | REST (`/api/*`) | MCP (`/mcp`) |
| :--- | :--- | :--- |
| **服务对象** | 内置 WebUI、人工排障、离线脚本 | 个人工作台 AI Agent（记忆产品在 PRD 之外的口头 patch 与特殊决策） |
| **返回字段** | 完整字段，单条详情附带完整 `rawJson` | **仅保留决策相关字段**，剔除无关内部字段 |
| **单次条数** | 不设低限（分页默认 50，最高 200） | 严格收紧（会话 ≤ 30、搜索 ≤ 30、单群消息 ≤ 40、上下文前后各 ≤ 8、回填 ≤ 60） |
| **响应体积** | 不截断 | 单条正文 ≤ 1200 字、引用 ≤ 200 字、单次响应总预算 **20,000 字符**，紧凑 JSON 序列化 |

### 3.1 MCP 字段收敛原则（只删真正无关的噪声）

- **保留**（决定「谁在什么时间对什么议题/回复做出了什么决定」）：
  - `id`、`sender`（已解析姓名时直接给姓名，省去重复的 19 位数字 ID）、`time`（可读时间 `YYYY-MM-DD HH:mm:ss`，比 13 位毫秒时间戳更利于 LLM 推理时序）、`text`、`type`（常规 `TEXT` 省略，仅非文本如 `CARD`/`POST`/`IMAGE` 附带）、`replyTo`（仅存在引用回复时附带 `{ id, sender, text }`）、`recalled: true`（仅撤回时附带）；跨群搜索保留 `chatId`/`chat`，单群查询则提升到顶层避免逐条重复。
- **剔除**（对语义决策无价值的协议内部冗余）：
  - `rawJson`、`updateTime`、`rootId`、`threadId`、`isRecalled: 0`、空字符串字段、列表中的 `chatType`/`chatterCount` 等。
- **预算截断信号**：当按条打包超过 20KB 字符预算时提前截断并附带 `"truncated": true`，提示 Agent 缩小时间窗或改用关键词检索，而非静默撑爆上下文窗口。

---

### 3.2 头像、附件索引和按需读取

会话表从既有 `raw_json` 回填 `avatar_key` 与 `peer_id`。私聊通过 `peer_id` 关联联系人，优先使用联系人的头像 key。列表和头像接口共用同一选择规则，key 同时用于 HTTP 条件请求。

首次升级时从冷库回填热表的 `attachments_json` 和表情 key 摘要 `sticker_hash`，保留消息的原始顺序及时间。后续由采集解析器同步更新。历史列表只读附件元数据。取字节时服务重新按消息 ID 和序号解析冷库记录，检查撤回状态，确定资源版本。资源密钥和本地路径不出现在附件摘要或公开任务队列中。

附件缓存以消息 ID、序号、版本和资源 key 的 SHA-256 摘要命名。同一附件的并发请求共享下载，下载完成后再将临时文件重命名。读取和抽帧期间保留对应文件，空闲文件按最近使用时间淘汰。视频抽帧通过本机 FFprobe 与 FFmpeg 读取受限格式的本地文件，同时最多解码两个视频。

MCP 历史搜索和上下文对包含附件的消息返回 `attachments`。调用 `fms_get_attachment` 时才提取图片、视频帧或一页文本。图像使用 MCP 的 `image` 内容块，独立于消息列表的文字预算。接入其他 Agent 时需要在其工具列表里公开该工具，或对接 [附件 REST 接口](../../mods/feishu-message-server/README.md#头像和历史附件)。

### 3.3 消息表情回应

升级时从历史消息回填热表的 `reactions_json`。普通消息同步提供初始快照。收到 5090 事件或主动回读结果后，按消息 ID 和会话 ID 替换快照，记录 `reactions_at`，拒绝更早的离线事件覆盖新值。空列表清除已有回应。此更新不生成新消息，不改变首次入库时间、消息序号或正文。冷库的原始消息只反映采集时的数据。

REST 与 MCP 共用读写逻辑。写操作使用 `scope=write`、写入限流及审计，按消息 ID 互斥。桥接在实际提交前检查当前账号与请求截止时间。提交后结果不明确时记录 `unconfirmed`，调用方可使用[在线回应查询](../../mods/feishu-message-server/README.md#消息表情回应)核对。

## 4. 零依赖内置 WebUI 原理

[ui.html](../../mods/feishu-message-server/ui.html) 由 `server.mjs` 在 `GET /` 与 `GET /ui` 以 `Cache-Control: no-store` 直接托管：
- **静态壳与数据分离**：HTML 源码本身不包含任何聊天数据；打开时先通过免鉴权的 `GET /health` 展示服务连通状态与总数，只有输入有效 Access Token 后才通过同源 `fetch` 调用 `/api/*`。
- **凭据最小暴露**：Token 保存在当前浏览器 `localStorage`（支持 URL `#token=...` 一次性带入并立即 `history.replaceState` 清除 hash，避免滞留在地址栏与历史记录中）。
- **XSS 防护**：飞书消息正文、群名、用户名、卡片文本与原始 JSON 在注入 DOM 前全部经 `esc()` 严格转义，杜绝恶意消息内容在本地检视页触发脚本执行。
