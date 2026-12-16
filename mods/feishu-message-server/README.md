# Feishu Message Server (FMS)

基于 WAL（WalAssistantLark）的飞书消息本地接收与存储 Mod。通过飞书客户端接收推送并补拉遗漏的消息，存入本地非加密 SQLite，对外提供带 Access Token 鉴权的 REST 查询 API 与 MCP（Streamable HTTP）端点。

## 环境要求

- Node.js >= 22.5（内置 `node:sqlite`，零外部 npm 依赖）
- 视频抽帧需要 WAL 服务进程能从 PATH 调用 `ffmpeg` 和 `ffprobe`。缺少它们时仍可读原视频和封面。

## 在 WAL 中使用

1. 在 WAL 的「Mod 管理」中导入 `mods/feishu-message-server/wal-mod-fms.yaml`。
2. 勾选该 Mod 并应用补丁，随后重启飞书。
3. 在 WAL 选中该 Mod，在右侧详情面板的本地服务区域确认 `Feishu Message Server (FMS)` 处于运行状态（默认监听 `127.0.0.1:19533`），并生成对外读取用的 Access Token。
4. 浏览器访问 `http://127.0.0.1:19533/`（或 `/ui`）打开内置 WebUI，填入上述 Access Token 即可检视全部会话、消息正文、上下文、联系人及原始 JSON。
5. 若有本地服务正在运行，关闭 WAL 主窗口会自动最小化到系统托盘保持服务常驻；在托盘菜单中选择「退出 WAL」将自动停止所有托管服务。

## 后台消息补收

飞书有时只给未打开的会话推送红点或话题摘要。FMS 会根据会话活动补查消息。从 0.9.2 起，新话题和回复分别跟踪。即使没有红点，桥接也会在空闲时轮流检查已知话题群，跳过已排除的群。每次读取一个群的话题列表首屏，最多请求 30 个话题及飞书附带的回复预览。若请求失败或没有可用消息，再尝试读取普通消息列表。首屏以外的话题和未出现在预览中的回复仍可能遗漏。

同一群的定期检查至少间隔 2 分钟。群数量、客户端在线状态和任务负载都会影响实际间隔。补查或重复推送不会覆盖已有消息的入库时间。

升级时在 WAL 同步 FMS 源文件，重启本地服务，重新应用 Mod 并启动飞书。通过 `/health` 确认 `version` 和 `bridgeVersion` 均为 `0.10.0` 且 `bridgeOnline` 为 `true`。更早的消息可用单群历史回填。

## 检查订阅

`GET /health` 的 `bridgeOnline` 表示桥接在线。`subscriptions.status` 表示监听注册情况，`ok` 为 13 项均已注册，`degraded` 为有缺项，`stale` 为超过 60 秒未收到自检报告，`offline` 为桥接离线，`unknown` 为尚未收到报告。文件下载完成事件是 `5011`。

排查话题群时查看 `subscriptions.events["5028"]` 和 `["5069"]`。每项列出注册状态 `status`、尝试和失败次数 `attempts` / `failures`、最近失败类型与时间 `lastFailure` / `lastFailureAt`、下次重试时间 `nextRetryAt`、收到的事件数 `received`、最近收包时间 `lastEventAt` 和回调处理异常数 `handlerErrors`。时间为 Unix 毫秒，计数从本次桥接脚本启动时开始。事件按整类统计，一个事件可以包含多个群或多条消息。注册成功后仍需结合事件计数和消息入库情况判断是否漏收。

## REST 查询接口

所有对外 `/api/*` 与 `/mcp` 接口均需携带已签发的 Access Token（`Authorization: Bearer <token>` 或 `X-FMS-Token: <token>`），并统一受 **30 秒 60 次**滑动窗口频率限制（超限返回 `429` 与 `Retry-After`）。手动历史回填每次限一个群，任务串行执行。

- `GET /` 或 `GET /ui`：内置数据检视 WebUI（输入 Access Token 后通过 `/api/*` 浏览数据）
- `GET /health`：健康检查（含 `bridgeOnline`（飞书侧取任务的请求正挂着，或 15 秒内见过它）、`bridgeVersion`、`bridgeCapabilities`、`bridgeOutdated`、`currentUserId`、`latestSeq`、`defaultCardAppIdConfigured`，不含聊天正文）
- `GET /api/me`：查询当前登录飞书客户端的用户身份（`{ ok, bridgeOnline, user: { userId, name, enName, alias, tenantId, updatedAt } }`）
- `GET /api/stats`：库内消息、会话、联系人统计、`latestSeq`、`currentUser`、桥接版本与当前令牌权限 `tokenScope`
- `GET /api/audit-logs?limit=50&offset=0`：查看写操作（拉机器人 / 发卡片）审计日志
- `GET /api/chats?q=&limit=50&offset=0`：最近活跃会话列表（返回并支持按 `openChatId` 检索，包含 `chatMode` 与 `isTopicGroup` 话题群标记）
- `GET /api/chatters?q=&limit=50&offset=0`：联系人与机器人列表（含消息数）
- `GET /api/messages?q=&regex=&regexFlags=i&chatId=&senderId=&type=&since=&until=&sinceSeq=&untilSeq=&order=&limit=50&offset=0`：消息检索与跨会话增量拉取（返回 `{ messages, latestSeq, nextSeq }`，每条消息包含 `seq`、`senderType`、`mentions`、`isAtAll`；传入 `sinceSeq` 时默认按 `seq_asc` 顺序返回）
- `GET /api/messages/:messageId`：单条完整消息（透明从冷库 `fms_raw.db` 解压 `rawJson`）
- `GET /api/messages/:messageId/context?before=5&after=5`：单条消息上下文
- `GET /api/exclusions`、`POST /api/exclusions`、`DELETE /api/exclusions/:ruleKey`：管理排除的噪音群规则（默认排除 `工单-TASK通知`、`机器人测试`、`邮箱助手`，支持一键清理历史）
- `DELETE /api/chats/:chatId`：按群删除该群的热/冷全部消息
- `POST /api/sync/backfill-chat`：通过在线飞书客户端向前拉取指定群更早历史消息（只读，`{ chatId, count }`）
- `POST /api/sync/chatters`：通过在线飞书客户端补全库内未知发送人的姓名
- `GET /api/sync/tasks`：查看飞书桥接在线状态与最近同步任务
- `GET /api/bots?q=&offset=0&count=20`：通过在线飞书客户端列出当前用户可见的应用机器人（`2038 GET_BOTS`，支持关键词 `q` 自动翻页筛选，返回 `botId`、文本 `description` 与关联 `appId`）
- `POST /api/chats/:chatId/bots`（需 `scope=write` 令牌，写操作独立限流 10 次/60s）：以当前用户身份邀请应用机器人进群（`1107` 检查在群 + `2013 ADD_CHAT_CHATTERS` + `2 MGET_CHATS`，返回 `alreadyInChat`、`newlyAdded`、`verifiedInChat`、`chatterCount`）
- `POST /api/chats/:chatId/card` 以当前用户身份发卡片，要求 `scope=write`，写操作独立限流 10 次/60s。接受裸 `card`、完整交互卡片信封或快捷 `text`，默认使用 WAL 配置或 Miku 应用 `cli_a7451669221f100d`，可传 `appId` 覆盖。

### 头像和历史附件

以下操作均接受只读令牌。`GET /health` 和 `GET /api/stats` 的 `bridgeCapabilities` 含 `avatars` 时可读取头像。`features` 中的 `attachments` 表示支持附件协议 v1，`attachment_frames` 表示可抽帧。

`GET /api/chats` 包含 `avatarKey`。私聊优先使用对方的头像，普通群和话题群使用群头像。没有记录时返回空字符串。用 `GET /api/chats/:chatId/avatar?size=96` 或 `GET /api/chatters/:chatterId/avatar?size=96` 取图。返回 PNG、JPEG 或 WebP，最多 512 KiB。`ETag` 是头像 key，配合 `If-None-Match` 可返回 304。未知实体、无头像或客户端无法读取时返回 404，调用方可显示首字母。

消息列表、详情和上下文的 `attachments` 按正文顺序给出 `index`、`kind`、`name`、`size`、`mime`、`width`、`height`、`durationMs` 和 `hasCover`。索引从 0 开始。未知的文件名为空字符串，未知的大小、格式、尺寸和时长为 `null`。支持单图、富文本和卡片里的图片，以及视频、文件、语音和表情。撤回消息与合并转发的附件列表为空。

| 请求 | 行为 |
| --- | --- |
| `GET /api/messages/:messageId/attachments/:index` | 默认取 `original`。`variant=cover` 取视频封面或图片缩略图，`variant=preview` 取中等尺寸图片。`maxBytes` 以字节计，已知超限时跳过下载。`HEAD` 只读响应头，已知大小或已有缓存时无需客户端。 |
| `GET /api/messages/:messageId/attachments/:index/frames` | 仅限视频。`count` 为 1–12，默认 6。`maxEdge` 为 320–1920，默认 1280。返回原视频 `durationMs`、`width`、`height` 和 `frames`，每帧有 `atMs`、`mime`、`dataBase64`。 |
| `GET /api/messages/:messageId/images/:index` | 保留已有图片读取方式和顺序。 |
| `GET /api/messages/:messageId/files/0` | 兼容旧版 desu 文件读取，限 2 MiB。 |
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
- 幂等键可放在请求体或 `Idempotency-Key` / `X-Idempotency-Key` 请求头。相同键和参数重放已保存的结果，换话题、去掉话题或更改请求内容返回 409。若投递后未能确认结果，先到飞书核实，同键重试会返回已记录的错误。

## MCP 接入

FMS 在 `http://127.0.0.1:19533/mcp` 提供标准 Streamable HTTP MCP 端点（JSON-RPC 2.0）。面向外部 Agent 时默认限制单次返回条数与 20KB 响应字符预算，并去除无关内部字段（如 `rawJson`、`updateTime`、`rootId`、`threadId` 等；REST 接口不做此限制）：
- `fms_stats`
- `fms_list_chats`（最多 30 条）
- `fms_search_messages`（最多 30 条）
- `fms_get_chat_messages`（最多 40 条）
- `fms_get_message_context`（前后各最多 8 条）
- `fms_get_attachment`（按 `messageId` 和 `index` 打开附件，默认索引 0。图片和表情最多 8 MiB，视频返回 JPEG 帧，可传 `count`、`maxEdge` 或用 `variant=cover` 取封面。图片可传 `variant=preview`。图像以独立的 MCP image 内容块返回。UTF-8 文本文件限 2 MiB，按 `nextOffset` 传入 `offset` 续读。其他文件和语音只显示元数据。）
- `fms_backfill_chat`（通过本机在线飞书向前补拉指定群历史，单次最多 60 条）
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
