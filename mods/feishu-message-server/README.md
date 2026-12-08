# Feishu Message Server (FMS)

基于 WAL（WalAssistantLark）的飞书消息本地接收与存储 Mod。通过飞书客户端内部 `LarkAPI.transport.onSdkPush` 实时捕获全量新消息（含未点开的后台群聊），落盘至本地非加密 SQLite，并对外提供带 Access Token 鉴权的 REST 查询 API 与标准 MCP（Streamable HTTP）端点。

## 环境要求

- Node.js >= 22.5（内置 `node:sqlite`，零外部 npm 依赖）

## 在 WAL 中使用

1. 在 WAL 的「Mod 管理」中导入 `mods/feishu-message-server/wal-mod-fms.yaml`。
2. 勾选该 Mod 并应用补丁，随后重启飞书。
3. 在 WAL 选中该 Mod，在右侧详情面板的本地服务区域确认 `Feishu Message Server (FMS)` 处于运行状态（默认监听 `127.0.0.1:19533`），并生成对外读取用的 Access Token。
4. 浏览器访问 `http://127.0.0.1:19533/`（或 `/ui`）打开内置 WebUI，填入上述 Access Token 即可检视全部会话、消息正文、上下文、联系人及原始 JSON。
5. 若有本地服务正在运行，关闭 WAL 主窗口会自动最小化到系统托盘保持服务常驻；在托盘菜单中选择「退出 WAL」将自动停止所有托管服务。

## REST 查询接口

所有对外 `/api/*` 与 `/mcp` 接口均需携带已签发的 Access Token（`Authorization: Bearer <token>` 或 `X-FMS-Token: <token>`），并统一受 **30 秒 60 次**滑动窗口频率限制（超限返回 `429` 与 `Retry-After`）。平时仅被动接收飞书推送事件，不会自发调用飞书接口；主动拉取仅在显式触发时执行，且单次仅限单个群聊并串行互斥：

- `GET /` 或 `GET /ui`：内置数据检视 WebUI（输入 Access Token 后通过 `/api/*` 浏览数据）
- `GET /health`：健康检查（含 `bridgeOnline`、`bridgeVersion`、`bridgeCapabilities`、`bridgeOutdated`、`currentUserId`、`latestSeq`、`defaultCardAppIdConfigured`，不含聊天正文）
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
- `POST /api/chats/:chatId/card`（别名 `POST /api/chats/:chatId/messages`，需 `scope=write` 令牌，写操作独立限流 10 次/60s）：以当前用户身份发送素净富文本消息（统一走飞书原生 `1001 CREATE_QUASI_MESSAGE` → `2003 SEND_MESSAGE`，无彩色标题栏、无分割线、无智能体脚标、无需 `appId`）；支持直接传 `text`（支持 `**加粗**`、`[文案](url)`、`<at id=64位userId>姓名</at>`、`<at id=all></at>`）或素净 `card` JSON，支持话题群新建话题与传 `threadId`/`parentId`/`rootId` 回复，支持 `idempotencyKey`（请求体或 `Idempotency-Key` / `X-Idempotency-Key` 请求头）与 `dryRun` 预检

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
