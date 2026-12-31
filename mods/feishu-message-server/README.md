# Feishu Message Server (FMS)

基于 WAL（WalAssistantLark）的飞书消息本地接收与存储 Mod。通过飞书客户端接收推送并补拉遗漏的消息，存入本地非加密 SQLite，对外提供带 Access Token 鉴权的 REST 查询 API 与 MCP（Streamable HTTP）端点。

## 环境要求

- 推荐 Node.js 24。使用 22.x 时至少需要 22.16.0。服务启动前会在内存中检查 `node:sqlite`、FTS5 和 trigram 支持。无需额外安装 npm 包。
- Apple Silicon 的安装和排查步骤见 [macOS 说明](../../docs/MACOS.md#apple-silicon-上的-fms)。`/health` 的 `runtime` 会显示操作系统、Node 架构与版本，以及 `ffmpeg`、`ffprobe` 的可用性。
- 视频抽帧需要 WAL 服务进程能从 PATH 调用 `ffmpeg` 和 `ffprobe`。缺少它们时仍可读原视频和封面。

## 在 WAL 中使用

1. 在 WAL 的「Mod 管理」中导入 `mods/feishu-message-server/wal-mod-fms.yaml`。
2. 勾选该 Mod 并应用补丁，随后重启飞书。
3. 在 WAL 选中该 Mod，在右侧详情面板的本地服务区域确认 `Feishu Message Server (FMS)` 处于运行状态（默认监听 `127.0.0.1:19533`），并生成对外读取用的 Access Token。
4. 浏览器访问 `http://127.0.0.1:19533/`（或 `/ui`）打开内置 WebUI，填入上述 Access Token 即可检视全部会话、消息正文、上下文、联系人及原始 JSON。
5. 若有本地服务正在运行，关闭 WAL 主窗口会自动最小化到系统托盘保持服务常驻；在托盘菜单中选择「退出 WAL」将自动停止所有托管服务。

## 守护进程和运行日志

从 0.13.0 起，WAL 启动本地服务或手动运行 `node server.mjs` 时会同时启动守护进程和 FMS 工作进程。已有安装更新服务目录后，在 WAL 点击「重启」即可启用守护，无需重启飞书。查看 [本机健康检查](http://127.0.0.1:19533/health) 中的 `watchdog.enabled` 和 `watchdog.restarts`，分别表示是否启用、这次守护进程启动以来自动重启的次数。

- 工作进程意外退出时，守护进程等待 1 秒后重新启动。反复失败时等待时间逐次翻倍，最长 60 秒。连续健康运行 5 分钟后恢复为 1 秒。
- 最多等待 120 秒完成启动。开始监听后立即检查一次 `GET /health`，此后每 15 秒检查一次，单次限时 5 秒。连接失败、超时、HTTP 状态非 200、响应格式错误、服务标识不符或 `ok` 不为 `true` 都计入失败。连续 3 次失败时先请求工作进程退出，5 秒内未退出才强制结束。守护进程只重启自己启动的 FMS。
- 桥接曾正常工作后，如果持续 3 分钟离线或订阅异常，尝试重启一次 FMS。离线时还要确认飞书进程仍在运行。重新恢复正常且距上一次桥接重启至少 15 分钟后，才会再次检查是否需要恢复。飞书未启动、初次等待登录或主动停止本地服务时不会反复拉起。
- 重启期间现有 SSE 和 HTTP 连接会断开。SSE 客户端可携带 `Last-Event-ID` 续传。停止服务或退出 WAL 会一并停止守护进程。

运行日志位于 FMS 数据目录的 `logs/` 子目录。Windows 默认路径为 `%APPDATA%\com.miku.wal\service-data\feishu-message-server\logs`，macOS 默认路径为 `~/Library/Application Support/com.miku.wal/service-data/feishu-message-server/logs`。手动启动可用 `FMS_DATA_DIR` 指定数据目录。

| 文件 | 内容 |
| --- | --- |
| `fms.log` | 服务启动、入库计数、警告和错误 |
| `watchdog.log` | 各次健康检查的耗时与桥接状态、失败原因、进程退出与重启记录 |

每份日志独立滚动，当前文件和上一卷（后缀 `.1`）各最多 32 MiB，合计最多 64 MiB。时间为 UTC。WAL 仍显示近期服务输出，写入操作的审计记录仍保存在数据库。

## 后台消息补收

从 0.14.0 起，飞书桥接启动或 FMS 工作进程重启后，桥接会扫描近期群聊。即使群已读或开启了免打扰，只要本地还没有该群的消息，就会排队补收最近一页。只有群名、没有消息的会话也会补收。私聊、加密会话和已排除的群会跳过。

每次扫描最多从收件箱和群聊分类各读 2 页，每页请求 40 项，另外最多检查 3 个折叠盒的首屏。普通群每次请求 15 条，飞书可能附带更多消息。已有消息的群继续依靠实时推送和会话变化补查。扫描范围外的群以及更早的消息仍需按群回填。

在 `GET /health` 查看 `feedScan`。尚未收到扫描结果时为 `null`，之后显示扫描时间 `scannedAt`、非空页数 `pages`、去重后的候选群数 `groups`、需要补收的群数 `missing` 和其中已收到消息的群数 `recovered`。后两个字段按群计数。

飞书有时只给未打开的会话推送红点或话题摘要。FMS 会根据会话活动补查消息。从 0.9.2 起，新话题和回复分别跟踪。即使没有红点，桥接也会在空闲时轮流检查已知话题群，跳过已排除的群。每次读取一个群的话题列表首屏，最多请求 30 个话题及飞书附带的回复预览。若请求失败或没有可用消息，再尝试读取普通消息列表。首屏以外的话题和未出现在预览中的回复仍可能遗漏。

同一群的定期检查至少间隔 2 分钟。群数量、客户端在线状态和任务负载都会影响实际间隔。补查或重复推送不会覆盖已有消息的入库时间。

启用启动扫描需要同时更新本地服务和飞书页面脚本。在 WAL 同步 FMS 源文件，重启本地服务，重新应用 Mod 并启动飞书。通过 `/health` 确认 `version` 和 `bridgeVersion` 均不低于 `0.14.0` 且 `bridgeOnline` 为 `true`。只更新并重启服务时，`bridgeVersion` 会暂时低于 `version`。是否必须重新应用 Mod，看 `bridgeOutdated`。睡眠唤醒或网络恢复后，桥接会检查超时的取任务请求并重新获取水位，不会重发已经开始执行的写操作。

## 检查订阅

`GET /health` 的 `bridgeOnline` 表示桥接在线。`subscriptions.status` 表示监听注册情况，`ok` 为 14 项均已注册，`degraded` 为有缺项，`stale` 为超过 60 秒未收到自检报告，`offline` 为桥接离线，`unknown` 为尚未收到报告。文件下载完成事件是 `5011`，消息表情回应事件是 `5090`。

排查话题群时查看 `subscriptions.events["5028"]` 和 `["5069"]`。每项列出注册状态 `status`、尝试和失败次数 `attempts` / `failures`、最近失败类型与时间 `lastFailure` / `lastFailureAt`、下次重试时间 `nextRetryAt`、收到的事件数 `received`、最近收包时间 `lastEventAt` 和回调处理异常数 `handlerErrors`。时间为 Unix 毫秒，计数从本次桥接脚本启动时开始。事件按整类统计，一个事件可以包含多个群或多条消息。注册成功后仍需结合事件计数和消息入库情况判断是否漏收。

## 实时事件流

从 0.12.0 起，`GET /health` 的 `features` 包含 `events`。使用只读或可写 Access Token 建立 SSE 长连接。每个令牌可同时连接 2 条流，第 3 条返回 `429` 并说明原因。事件流独立于 REST 和 MCP 请求额度。连续 15 秒没有事件时服务器发送 `: ping` 注释。

```http
GET /api/events?sinceSeq=12345 HTTP/1.1
Accept: text/event-stream
Authorization: Bearer <token>
```

省略游标时从连接建立后开始推送。传入 `sinceSeq` 时先补发该游标之后的事件。重连时把最后处理成功的 `id` **原样作为字符串**放入 `Last-Event-ID` 请求头，该值优先于 `sinceSeq`。没有 `id` 的事件不改变游标。无效游标返回 `400`。

| 事件 | 一行 JSON 的 `data` | 续传 |
| --- | --- | --- |
| `message` | 与 `GET /api/messages` 默认返回的一条消息相同 | `id` 为消息的 `seq` |
| `update` | `messageId`、`chatId`、原消息的 `seq`、`isRecalled`、修改后的全文 `textContent`、毫秒时间戳 `updateTime`，以及 0.16.0 起的发送时间 `createTime` 和说明原因的 `change`、`editVersion`、`editedAt`（见[编辑和撤回](#编辑和撤回)） | `id` 由修改时最新的消息序号和修订序号组成，例如 `12346.10` |
| `reactions` | `messageId`、`chatId` 和当前全部 `reactions`，与 `GET /api/messages/:id/reactions?refresh=0` 一致 | 仅实时发送 |
| `chat` | 已有会话改名或头像变化后，与 `GET /api/chats` 的对应项相同 | 仅实时发送 |
| `gap` | 无法完整补发的序号范围 `fromSeq` 到 `toSeq`，包含两端 | 在补发前发送 |

新消息与修改合计最多补发最近 1000 条。收到 `gap` 后，可用 `GET /api/messages?sinceSeq=…&untilSeq=…` 从 `fromSeq - 1` 分页补读至 `toSeq`，按 `messageId` 合并最新状态。若错过对更早消息的修改，需要重新读取相关会话。表情和会话资料可在打开会话时重读。

### 编辑和撤回

`features` 包含 `edits`（0.16.0 起）时，`update` 事件的 `change` 说明消息为什么变了，不需要比较正文。

| `change` | 含义 |
| --- | --- |
| `edited` | 发送人编辑了消息。正文可能与之前相同，例如只换了图片 |
| `recalled` | 消息被撤回，`isRecalled` 为 `true` |
| `content` | 正文因其他原因变化，例如机器人刷新自己的卡片 |

`editVersion` 是飞书记录的编辑次数，没有编辑过时为 `0`。`editedAt` 是最近一次编辑的毫秒时间戳，没有编辑过或飞书没有给出时为 `null`。`GET /api/messages` 等接口返回的消息和 `message` 事件也带这两个字段。FMS 首次收到一条消息时它可能已经编辑过，这时只有 `message` 事件，`editVersion` 大于 `0`。

连续编辑时，飞书可能只把最后的结果交给 FMS，`editVersion` 会一次增加不止 1。

### 推送时机

推送遵守噪音群排除规则，在本地入库成功后触发。飞书尚未交给 FMS 的消息要等客户端推送或后台补收后才会出现。

## 接口约定

外部程序只应依赖本文档写明的路径、参数和字段。没有写明的字段、`error` 的措辞、数据库结构和飞书侧脚本随时可能改变。

### 判断支持哪些能力

`GET /health`（无需令牌）和 `GET /api/stats` 的 `features` 列出服务端能力，`bridgeCapabilities` 列出飞书侧脚本的能力。先看有没有需要的名字，再调用对应接口，不要比较版本号或尝试后解析报错。

| `features` 中的名字 | 对应接口 |
| --- | --- |
| `attachments`、`attachment_frames` | [头像和历史附件](#头像和历史附件) |
| `events` | [实时事件流](#实时事件流) |
| `attachment_frames_range`（0.17.0 起） | 抽帧的 `fromMs` 和 `toMs`。同时表示作为文件发送的视频可以抽帧，富文本里的视频会列入 `attachments` |
| `edits`（0.16.0 起） | [编辑和撤回](#编辑和撤回)的 `change`、`createTime`、`editVersion` 和 `editedAt` |
| `reactions` | [消息表情回应](#消息表情回应) |
| `stickers`（0.15.0 起） | `GET /api/stickers/:key` |
| `backfill_latest`（0.15.0 起） | [补拉历史](#补拉历史)的 `latest` 参数 |

### 请求失败

失败时返回 HTTP 状态码和 JSON。`error` 是给人看的说明，措辞会变。程序按下列字段判断。

| 字段 | 含义 |
| --- | --- |
| `code` | 需要程序区分的原因。`429` 时 `rate_limited` 表示超出请求额度，`sync_busy` 表示已有补拉任务在执行，等它结束即可。附件接口的取值见[头像和历史附件](#头像和历史附件)。其他失败不一定有。 |
| `retryAfterSec` | 只随 `rate_limited` 返回，几秒后可以再试，与 `Retry-After` 响应头相同。 |
| `unconfirmed` | 写操作交给飞书后没有得到确认，结果未知。为 `true` 时先到飞书核实，不要直接重试。发卡片失败时总会返回这个字段，`false` 表示没有发出。 |

### 正文里的标记

`textContent` 是消息的纯文本。文字以外的内容按下表写成标记，REST、MCP 和事件流相同。

| 内容 | 标记 |
| --- | --- |
| 图片 | `[图片]`，带说明时为 `[图片: 说明]`。一条消息里第 n 个图片标记对应 `GET /api/messages/:messageId/images/:index` 中从 0 开始的第 n 个 |
| 富文本里的表情 | `[表情:KEY]`，`KEY` 与表情回应的类型相同，例如 `[表情:SMILE]`。缺少名称时为 `[表情]` |
| 表情包消息 | `[表情]` |
| 文件消息 | `[文件] 文件名`，缺少文件名时为 `[文件]` |
| 视频 | 视频消息为 `[视频] 文件名`，缺少文件名时为 `[视频/媒体]`。富文本里的视频为 `[视频: 文件名]` |
| 语音消息 | `[语音] 转写文字`，没有转写时为 `[语音]` |
| 撤回的消息 | `[已撤回消息]` |

文件名、大小和类型优先从消息的 `attachments` 读取，标记只用于在正文中定位。用户也可能手动输入相同的文字。

## REST 查询接口

所有对外 `/api/*` 与 `/mcp` 接口均需携带已签发的 Access Token（`Authorization: Bearer <token>` 或 `X-FMS-Token: <token>`）。除 `GET /api/events` 外，同一令牌的 REST 和 MCP 请求共享 **30 秒 600 次**滑动窗口额度（超限返回 `429` 与 `Retry-After`）。手动历史回填每次限一个群，任务串行执行。

- `GET /` 或 `GET /ui`：内置数据检视 WebUI（输入 Access Token 后通过 `/api/*` 浏览数据）
- `GET /health`：健康检查（含 `bridgeOnline`（飞书侧取任务的请求正挂着，或 15 秒内见过它）、`bridgeVersion`、`bridgeCapabilities`、`bridgeOutdated`、`currentUserId`、`latestSeq`、`defaultCardAppIdConfigured`，不含聊天正文）
- `GET /api/me`：查询当前登录飞书客户端的用户身份（`{ ok, bridgeOnline, user: { userId, name, enName, alias, tenantId, updatedAt } }`）
- `GET /api/stats`：库内消息、会话、联系人统计、`latestSeq`、`currentUser`、桥接版本与当前令牌权限 `tokenScope`
- `GET /api/audit-logs?limit=50&offset=0` 查看邀请机器人、发卡片、添加和撤销表情回应的审计日志。
- `GET /api/chats?q=&limit=50&offset=0`：最近活跃会话列表（返回并支持按 `openChatId` 检索，包含 `chatMode` 与 `isTopicGroup` 话题群标记）
- `GET /api/chatters?q=&limit=50&offset=0`：联系人与机器人列表（含消息数）
- `GET /api/messages?q=&regex=&regexFlags=i&chatId=&senderId=&type=&since=&until=&sinceSeq=&untilSeq=&order=&limit=50&offset=0`：消息检索与跨会话增量拉取（返回 `{ messages, latestSeq, nextSeq }`，每条消息包含 `seq`、`senderType`、`mentions`、`isAtAll`、`editVersion`、`editedAt`；传入 `sinceSeq` 时默认按 `seq_asc` 顺序返回）
- `GET /api/messages/:messageId`：单条完整消息（透明从冷库 `fms_raw.db` 解压 `rawJson`）
- `GET /api/messages/:messageId/context?before=5&after=5`：单条消息上下文
- `GET /api/exclusions`、`POST /api/exclusions`、`DELETE /api/exclusions/:ruleKey`：管理排除的噪音群规则（默认排除 `工单-TASK通知`、`机器人测试`、`邮箱助手`，支持一键清理历史）
- `DELETE /api/chats/:chatId`：按群删除该群的热/冷全部消息
- `POST /api/sync/backfill-chat`：通过在线飞书客户端拉取指定会话的历史消息，见[补拉历史](#补拉历史)
- `POST /api/sync/chatters`：通过在线飞书客户端补全库内未知发送人的姓名
- `GET /api/sync/tasks`：查看飞书桥接在线状态与最近同步任务
- `GET /api/sync/tasks/:taskId`：查询一个同步任务的进度
- `GET /api/bots?q=&offset=0&count=20`：通过在线飞书客户端列出当前用户可见的应用机器人（`2038 GET_BOTS`，支持关键词 `q` 自动翻页筛选，返回 `botId`、文本 `description` 与关联 `appId`）
- `POST /api/chats/:chatId/bots`（需 `scope=write` 令牌，写操作独立限流 100 次/60s）：以当前用户身份邀请应用机器人进群（`1107` 检查在群 + `2013 ADD_CHAT_CHATTERS` + `2 MGET_CHATS`，返回 `alreadyInChat`、`newlyAdded`、`verifiedInChat`、`chatterCount`）
- `POST /api/chats/:chatId/card` 以当前用户身份发卡片，要求 `scope=write`，写操作独立限流 100 次/60s。接受裸 `card`、完整交互卡片信封或快捷 `text`，默认使用 WAL 配置或 Miku 应用 `cli_a7451669221f100d`，可传 `appId` 覆盖。

### 补拉历史

`POST /api/sync/backfill-chat` 让在线的飞书客户端读取一个会话的历史消息并入库，只读令牌即可调用。

| 参数 | 含义 |
| --- | --- |
| `chatId` | 会话 ID，一次一个 |
| `count` | 想要的条数，1–200，默认 50。飞书按页返回，实际条数可能略多或更少 |
| `latest` | 默认 `false`，从已入库的最早一条继续向前读。为 `true` 时从会话最新的消息开始读，用来补上最近漏收的消息。0.15.0 起支持，`features` 包含 `backfill_latest` |

接受后返回 `202` 和 `task`。用 `GET /api/sync/tasks/:taskId` 查询进度，返回 `{ bridgeOnline, task }`。`task.status` 依次为 `queued`、`dispatched`、`running`，结束时为 `done` 或 `error`。`fetchedMessages` 是读到的条数，`reachedBeginning` 表示已读到会话开头，失败原因在 `error`。FMS 只保留最近约 30 个任务，查不到时返回 `404`。

同一时间只执行一个补拉任务，期间的新请求返回 `429` 和 `code: "sync_busy"`。飞书不在线时任务会一直排队，调用方应自己设等待上限。任务 60 秒没有进展后不再阻挡新任务。

### 消息表情回应

FMS 0.11.0 起支持对已有消息添加、撤销和查询表情回应。`/health` 和 `/api/stats` 的 `bridgeCapabilities` 与 `features` 中出现 `reactions` 表示已加载相应桥接。使用 FMS 中的消息 ID 或已关联的 `om_` ID，均按字符串传入。话题回复使用回复本身的消息 ID。

| REST | MCP | 作用 |
| --- | --- | --- |
| `GET /api/reaction-types` | `fms_list_reaction_types` | 从飞书表情面板读取 `types`，例如 `SOB`（流泪）、`THUMBSUP`（赞）、`Get`。保留大小写。 |
| `GET /api/messages/:messageId/reactions` | `fms_list_reactions` | 查询消息的表情、人数、回应者和自己是否回应。默认在线回读，离线或旧桥接时返回本地快照。 |
| `POST /api/messages/:messageId/reactions` | `fms_create_reaction` | 请求体为 `{"type":"SOB"}`，以飞书当前登录账号添加该表情。 |
| `DELETE /api/messages/:messageId/reactions/:type` | `fms_delete_reaction` | 撤销当前账号的指定表情，例如路径末尾为 `/reactions/SOB`。保留其他人的回应。 |

两项查询可使用只读令牌。消息查询可用 `?refresh=1` 强制在线回读，或用 `?refresh=0` 仅读本地。MCP 对应参数为布尔值 `refresh`。消息查询和写入响应包含以下字段。

- `source` 为 `live` 或 `cache`。`observedAt` 是回读或变更推送的毫秒时间戳，只有历史消息快照时为 `null`。
- `reactions` 按表情类型分组，每组有 `type`、`chatterCount`、`chatterIds` 和 `reactedByMe`。`chatters` 提供已知的 `chatterId` 和显示名 `name`。若名单不完整且无法确认当前账号是否在其中，`reactedByMe` 为 `null`。
- 消息列表、详情和上下文也带有缓存的 `reactions`。MCP 历史记录只给出类型和人数。飞书可能不推送本人操作或未打开会话的变化，依赖最新状态时使用强制在线查询。

添加和撤销需要 `scope=write`，与发卡片、邀请机器人共享每令牌每分钟 100 次的写入限制。MCP 写入参数为 `messageId` 与 `type`。已达到目标状态时 `changed=false`，不会重复提交。实际提交后回读确认，成功时 `changed=true`。同一消息有写入进行中时返回 409，消息已撤回时返回 410。若收到 `unconfirmed=true`，先强制在线查询，再决定是否需要操作。

### 头像和历史附件

以下操作均接受只读令牌。`GET /health` 和 `GET /api/stats` 的 `bridgeCapabilities` 含 `avatars` 时可读取头像。`features` 中的 `attachments` 表示支持附件协议 v1，`attachment_frames` 表示可抽帧。

`GET /api/chats` 包含 `avatarKey`。私聊优先使用对方的头像，普通群和话题群使用群头像。没有记录时返回空字符串。用 `GET /api/chats/:chatId/avatar?size=96` 或 `GET /api/chatters/:chatterId/avatar?size=96` 取图。返回 PNG、JPEG 或 WebP，最多 512 KiB。`ETag` 是头像 key，配合 `If-None-Match` 可返回 304。未知实体、无头像或客户端无法读取时返回 404，调用方可显示首字母。

消息列表、详情和上下文的 `attachments` 按正文顺序给出 `index`、`kind`、`name`、`size`、`mime`、`width`、`height`、`durationMs` 和 `hasCover`。索引从 0 开始。未知的文件名为空字符串，未知的大小、格式、尺寸和时长为 `null`。支持单图、富文本和卡片里的图片、富文本里的视频（0.17.0 起），以及视频、文件、语音和表情。撤回消息与合并转发的附件列表为空。作为文件发送的视频，`kind` 是 `file`。

| 请求 | 行为 |
| --- | --- |
| `GET /api/messages/:messageId/attachments/:index` | 默认取 `original`。`variant=cover` 取视频封面或图片缩略图，`variant=preview` 取中等尺寸图片。`maxBytes` 以字节计，已知超限时跳过下载。`HEAD` 只读响应头，已知大小或已有缓存时无需客户端。 |
| `GET /api/messages/:messageId/attachments/:index/frames` | 仅限视频，包括 `mime` 以 `video/` 开头或扩展名是常见视频格式的 `file`（0.17.0 起）。`count` 为 1–12，默认 6，在整段中均匀分布。`fromMs`、`toMs`（0.17.0 起）只看其中一段，`toMs` 超过时长时看到结尾，`fromMs` 超过时长时返回 `invalid_parameter`。`maxEdge` 为 320–1920，默认 1280。返回原视频 `durationMs`、`width`、`height` 和 `frames`，每帧有 `atMs`、`mime`、`dataBase64`。取不到的时刻会跳过，`frames` 可能比 `count` 少。文件不经过调用方，大小不受 `maxBytes` 限制。 |
| `GET /api/messages/:messageId/images/:index` | 保留已有图片读取方式和顺序。 |
| `GET /api/messages/:messageId/files/0` | 0.10.0 之前的文件读取方式，限 2 MiB。新接入使用 `attachments`。 |
| `GET /api/stickers/:key` | 仅允许读取消息库中有未撤回记录的表情。 |

原文件响应含 `Content-Type`、`Content-Length`、`Content-Disposition`、`X-FMS-Attachment-Kind` 与 `X-FMS-Cache`（`hit` 或 `miss`）。FMS 在数据目录下的 `media-cache/` 保存未加密附件，默认上限 2 GiB，优先淘汰最久未访问的文件。图片限时 30 秒，文件、视频、语音和抽帧限时 120 秒。

附件请求失败时返回 `{error, code}`。404 区分 `message_not_found` 和 `attachment_not_found`。其余包括 400 `invalid_parameter`、410 `expired`、413 `too_large`、415 `no_variant`、422 `cannot_decode`、502 `client_failed`、503 `client_unavailable`、504 `timeout`。批量加载头像时也要遵守令牌的请求频率限制。

### 在已有话题内回复

确认 `/health` 或 `/api/stats` 返回 `bridgeOnline: true`，且 `bridgeCapabilities` 包含 `send_card_topic`。将消息记录的 `threadId`（话题首条消息的 `messageId`）作为字符串传给发卡片接口。以下请求体只校验群、话题和卡片，不创建待发消息。

```json
{
  "threadId": "7719492010125610170",
  "card": { "elements": [{ "tag": "markdown", "content": "问题已复现，正在排查。" }] },
  "dryRun": true,
  "idempotencyKey": "patrol-123-preview"
}
```

- 正式发送时去掉 `dryRun` 并使用新的幂等键。指定 `threadId` 只回复该话题，返回经飞书回读确认的 `chatId`、`threadId` 和 `messageId`。此通道不保证返回开放平台 ID。
- 话题群（`chatMode=3`）使用原生富文本卡片。标题转为首行，保留正文、粗体、链接和数字用户 ID 的提及。布局可能简化，图片、按钮等不能保留的组件会报错。普通群不支持指定话题。
- 省略 `threadId` 沿用 `7004 → 7005`，在话题群中会新开话题。参数错误返回 400，桥接不支持、话题不可用或客户端拒绝返回 502。**失败时不要删掉 `threadId` 重试。**
- 幂等键可放在请求体或 `Idempotency-Key` / `X-Idempotency-Key` 请求头。相同键和参数重放已保存的结果，换话题、去掉话题或更改请求内容返回 409。
- 失败时用 `unconfirmed` 判断能否重发。`false` 表示没有发出，可以修正后重试。`true` 表示已经交给飞书但没有得到确认，先到飞书核实。此时同键重试只会返回已记录的错误，不会再次发送。确认没有发出后要重发，需更换幂等键。0.15.0 起普通卡片超时也按此处理。

### 在测试里使用

`sandbox.mjs` 在内存中启动一个真实的 FMS，并扮演飞书客户端。接入方可以用它检查自己的代码与 FMS 是否相符，无需安装飞书、WAL 或 npm 包，也不会读写已有的数据。

```js
import { startSandbox } from './mods/feishu-message-server/sandbox.mjs'

const sandbox = await startSandbox({ me: { userId: '7000', name: '我' } })
await sandbox.receive({
  chats: [{ chatId: '71001', name: '测试群' }],
  people: [{ userId: '7001', name: '张三' }],
  messages: [{ messageId: '901', chatId: '71001', senderId: '7001', text: '早', mentions: ['7000'] }],
})
await fetch(sandbox.url + '/api/messages?sinceSeq=0', { headers: { Authorization: `Bearer ${sandbox.readToken}` } })
await sandbox.stop()
```

| 返回值 | 含义 |
| --- | --- |
| `url`、`readToken`、`writeToken` | 服务地址，只读和可写的令牌 |
| `receive({ chats, people, messages })` | 让客户端收到会话、联系人和消息 |
| `client.cards` | 发卡片的结果。`sent` 为成功，`refused` 为飞书拒绝，`lost` 为没有回音，结果未知 |
| `client.delayMs` | 客户端每次处理请求前等待的毫秒数，默认 0 |
| `client.sent`、`client.backfilled` | 飞书收到的卡片（`chatId`、`threadId`、`card`），以及补拉过的会话 ID |
| `stop()` | 停止服务 |

- `chats` 的 `topic: true` 表示话题群，`p2p` 填对方的 `userId` 表示私聊，`avatar` 为头像图片的 `Buffer`。
- `messages` 可带 `at`（毫秒时间戳）、`threadId`、`recalled`、`edited`（编辑次数）、`editedAt`、`reactions`、`images`（`Buffer` 数组），`videos`（正文里的视频，`{ name, data }` 数组），以及 `file`（`{ name, mime, data }`）、`video`（`{ name, data }`）或 `sticker`（`{ key, data }`）。`mentions` 中的 `all` 表示所有人。再次收到同一个 `messageId` 视为修改。
- `startSandbox({ online: false })` 表示飞书不在线。沙箱里的写操作等待 1 秒后视为结果未知，正式服务为 15 秒。

## MCP 接入

FMS 在 `http://127.0.0.1:19533/mcp` 提供标准 Streamable HTTP MCP 端点（JSON-RPC 2.0）。面向外部 Agent 时默认限制单次返回条数与 20KB 响应字符预算，并去除无关内部字段（如 `rawJson`、`updateTime`、`rootId`、`threadId` 等；REST 接口不做此限制）：
- `fms_stats`
- `fms_list_chats`（最多 30 条）
- `fms_search_messages`（最多 30 条）
- `fms_get_chat_messages`（最多 40 条）
- `fms_get_message_context`（前后各最多 8 条）
- `fms_list_reaction_types`、`fms_list_reactions`、`fms_create_reaction`、`fms_delete_reaction`（参数和权限见[消息表情回应](#消息表情回应)）
- `fms_get_attachment`（按 `messageId` 和 `index` 打开附件，默认索引 0。图片和表情最多 8 MiB，视频返回 JPEG 帧，可传 `count`、`maxEdge`、`fromMs`、`toMs` 或用 `variant=cover` 取封面。图片可传 `variant=preview`。图像以独立的 MCP image 内容块返回。UTF-8 文本文件限 2 MiB，按 `nextOffset` 传入 `offset` 续读。其他文件和语音只显示元数据。）
- `fms_backfill_chat`（通过本机在线飞书补拉指定会话的历史，单次最多 60 条，`latest` 为 `true` 时读最新的消息）
- `fms_list_bots`（列出当前用户可见的应用机器人及 `botId`）
- `fms_invite_bot`（以当前用户身份邀请应用机器人进入指定群聊）
- `fms_send_card`（可选 `threadId`、`dryRun` 和 `idempotencyKey` 与 REST 发卡片接口一致）

客户端配置示例（可在 WAL「本地服务」生成 Token 后直接复制）：

```json
{
  "mcpServers": {
    "feishu-message-server": {
      "url": "http://127.0.0.1:19533/mcp",
      "headers": {
        "Authorization": "Bearer fms_your_access_token"
      }
    }
  }
}
```

## CLI 辅助命令

```powershell
node mods/feishu-message-server/cli.mjs stats
node mods/feishu-message-server/cli.mjs token create my-agent --scope read
node mods/feishu-message-server/cli.mjs token create my-writer --scope write
node mods/feishu-message-server/cli.mjs token list
node mods/feishu-message-server/cli.mjs token revoke <id>
node mods/feishu-message-server/cli.mjs audit 30
```
