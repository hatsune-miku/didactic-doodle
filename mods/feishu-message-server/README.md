# Feishu Message Server (FMS)

基于 WAL（WalAssistantLark）的飞书消息本地接收与存储 Mod。通过飞书客户端接收推送并补拉遗漏的消息，存入本地非加密 SQLite，对外提供带 Access Token 鉴权的 REST 查询 API 与 MCP（Streamable HTTP）端点。

## 环境要求

- Node.js >= 22.5（内置 `node:sqlite`，零外部 npm 依赖）

## 在 WAL 中使用

1. 在 WAL 的「Mod 管理」中导入 `mods/feishu-message-server/wal-mod-fms.yaml`。
2. 勾选该 Mod 并应用补丁，随后重启飞书。
3. 在 WAL 选中该 Mod，在右侧详情面板的本地服务区域确认 `Feishu Message Server (FMS)` 处于运行状态（默认监听 `127.0.0.1:19533`），并生成对外读取用的 Access Token。
4. 浏览器访问 `http://127.0.0.1:19533/`（或 `/ui`）打开内置 WebUI，填入上述 Access Token 即可检视全部会话、消息正文、上下文、联系人及原始 JSON。
5. 若有本地服务正在运行，关闭 WAL 主窗口会自动最小化到系统托盘保持服务常驻；在托盘菜单中选择「退出 WAL」将自动停止所有托管服务。

## 后台消息补收

飞书有时只给未打开的会话推送红点或话题摘要。FMS 会根据会话活动补查消息。从 0.9.2 起，新话题和回复分别跟踪。即使没有红点，桥接也会在空闲时轮流检查已知话题群，跳过已排除的群。每次读取一个群的话题列表首屏，最多请求 30 个话题及飞书附带的回复预览。若请求失败或没有可用消息，再尝试读取普通消息列表。首屏以外的话题和未出现在预览中的回复仍可能遗漏。

同一群的定期检查至少间隔 2 分钟。群数量、客户端在线状态和任务负载都会影响实际间隔。补查或重复推送不会覆盖已有消息的入库时间。

升级时在 WAL 同步 FMS 源文件，重启本地服务，重新应用 Mod 并启动飞书。通过 `/health` 确认 `version` 和 `bridgeVersion` 均为 `0.9.2` 且 `bridgeOnline` 为 `true`。更早的消息可用单群历史回填。

## 检查订阅

`GET /health` 的 `bridgeOnline` 表示桥接在线。`subscriptions.status` 表示监听注册情况，`ok` 为 12 项均已注册，`degraded` 为有缺项，`stale` 为超过 60 秒未收到自检报告，`offline` 为桥接离线，`unknown` 为尚未收到报告。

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
- `POST /api/chats/:chatId/card`（需 `scope=write` 令牌，写操作独立限流 10 次/60s）：以当前用户身份发送飞书消息卡片（`7004 CARD_JSON_TO_PB` → `7005 SEND_PREVIEW_CARD`）；默认使用 Miku 应用 `appId`（`cli_a7451669221f100d`，也可显式传入或在 WAL 面板覆盖默认 Card App ID），自动将裸卡片或快捷 `text` 包裹为 `{ msg_type: "interactive", card }` 信封且绝不自行添加 `header` 标题，支持 `idempotencyKey`（请求体或 `Idempotency-Key` / `X-Idempotency-Key` 请求头）与 `dryRun`，顶层返回并自动持久化 `openChatId` 与 `openMessageId`

## MCP 接入

FMS 在 `http://127.0.0.1:19533/mcp` 提供标准 Streamable HTTP MCP 端点（JSON-RPC 2.0）。面向外部 Agent 时默认限制单次返回条数与 20KB 响应字符预算，并去除无关内部字段（如 `rawJson`、`updateTime`、`rootId`、`threadId` 等；REST 接口不做此限制）：
- `fms_stats`
- `fms_list_chats`（最多 30 条）
- `fms_search_messages`（最多 30 条）
- `fms_get_chat_messages`（最多 40 条）
- `fms_get_message_context`（前后各最多 8 条）
- `fms_backfill_chat`（通过本机在线飞书向前补拉指定群历史，单次最多 60 条）
- `fms_list_bots`（列出当前用户可见的应用机器人及 `botId`）
- `fms_invite_bot`（以当前用户身份邀请应用机器人进入指定群聊）
- `fms_send_card`（以当前用户身份向指定会话发送飞书卡片消息，支持 `dryRun` 校验）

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
