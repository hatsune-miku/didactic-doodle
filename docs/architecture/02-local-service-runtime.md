# 02 — WAL 通用本地服务托管运行时

传统的飞书主题/脚本补丁只活在飞书的 Electron 渲染进程中，存在三个根本局限：
1. **无可靠持久化与跨进程查询能力**：无法安全持有 SQLite 数据库或向外部 AI Agent / 命令行工具暴露本地 API。
2. **生命周期受制于飞书页面刷新**：飞书切账号、重载页面或重启会清空内存状态。
3. **安全凭证难管理**：把固定端口或明文密码硬编码在公开分享的 YAML Mod 里既容易端口冲突，也不安全。

为此，WAL 扩展出了一套**通用本地服务托管框架**，允许任意 Mod 通过 YAML 声明一个本地常驻子进程，由 WAL 统一管理配置、进程、日志、系统托盘与管理端通信。

对应核心实现：
- [src-tauri/src/utils/service_manager/mod.rs](../../src-tauri/src/utils/service_manager/mod.rs)
- [src-tauri/src/lib.rs](../../src-tauri/src/lib.rs)
- [src/store/mod-services.ts](../../src/store/mod-services.ts)
- [src/store/theme-library.ts](../../src/store/theme-library.ts)
- [src/App/components/Inspector/components/ThemeDetail/components/ServicePanel/index.tsx](../../src/App/components/Inspector/components/ThemeDetail/components/ServicePanel/index.tsx)

---

## 1. 声明式服务契约与双端占位符替换

任意 Mod YAML 可增加可选的 `service` 区块。WAL 的代码不认识任何具体的 Mod，服务面板上出现什么由这里的声明决定：

```yaml
id: my-service
service:
  command: node
  args: ['server.mjs']
  cwd: '${modDir}'
  port: 18080
  healthUrl: 'http://127.0.0.1:${port}/health'
  autoStart: true
  tokenApi: '/api/tokens'
  tokenWriteHint: 发送消息、修改资料
  settings:
    api: '/api/config'
    fields:
      - key: region
        label: 区域
        placeholder: 如 cn
  mcpPath: '/mcp'
  env:
    MY_PORT: '${port}'
    MY_TOKEN: '${token}'
    MY_DATA_DIR: '${dataDir}'
```

实际例子见 [FMS 的 YAML](../../mods/feishu-message-server/wal-mod-fms.yaml)。

### 服务需要实现的接口

以下接口都是可选的，声明了才会使用。WAL 发出的请求都携带 `X-WAL-Service-Token`，值与注入给服务的 `WAL_SERVICE_TOKEN` 相同，服务应校验它，不符时返回 `401`。WAL 1.3.x 发送的是 `X-FMS-Admin-Token`，需要兼容旧版的服务可以同时接受。

| 声明 | 服务提供的接口 | 服务面板的表现 |
| --- | --- | --- |
| `healthUrl` | `GET`，JSON 里可带 `notices: [{ tone, text }]`，`tone` 为 `neutral`、`warning` 或 `danger` | 服务运行时显示这些提示，最多 3 条。只使用路径部分，请求固定发往本服务的端口 |
| `tokenApi` | `GET` 返回 `{ tokens: [{ id, name, scope, tokenPrefix, createdAt, lastUsedAt }] }`。`POST { name, scope }` 返回 `{ id, name, scope, token, tokenPrefix }`，`scope` 为 `read` 或 `write`。`DELETE <tokenApi>/<id>` 吊销 | 生成、列出和吊销访问令牌。`tokenWriteHint` 说明可写令牌能做什么 |
| `settings` | `GET <api>` 返回以 `key` 为键的 JSON 对象，值为字符串。`PUT <api>` 提交全部声明的键，返回保存后的对象 | 每项一个文本框，一起保存。读取失败时不能保存，避免覆盖已有设置 |
| `mcpPath` | MCP HTTP 端点 | 生成令牌后可复制 MCP 配置 |

### 双端变量注入模型

WAL 为每个声明了 `service` 的 Mod 在 `<app_data>/service-configs/<modId>.json` 中自动生成并持久化一份本机专属配置：
- `port`：来自 YAML 声明的端口，没有声明时由系统分配一个空闲端口并一直沿用（若后续 YAML 修改了 `port`，`get_or_init_config` 会自动同步更新并回写配置，避免旧缓存锁死端口）；
- `token`：由双 UUID v4 拼接生成的 64 位随机十六进制密钥（每台机器独立，从不写入 Mod YAML）；
- `dataDir`：隔离的持久化目录 `<app_data>/service-data/<modId>`。

这份配置同时以两套占位符注入到两端，确保「客户端注入脚本」与「本地服务进程」自动配对且零硬编码：

1. **子进程启动侧（Rust `expand_placeholders`）**：
   - 在 `command`、`args`、`cwd`、`env` 中展开 `${port}`、`${token}`、`${dataDir}`、`${modDir}`（导入 YAML 时记录的 `sourceDir`）、`${modId}`；
   - 并默认注入标准环境变量 `WAL_MOD_ID`、`WAL_SERVICE_PORT`、`WAL_SERVICE_TOKEN`、`WAL_SERVICE_DATA_DIR`、`WAL_MOD_DIR`。
2. **飞书注入脚本侧（前端 `interpolateServicePlaceholders`）**：
   - 在「应用 Mod」合并前，将 `customScript` 中的 `{{WAL_SERVICE_PORT}}`、`{{WAL_SERVICE_TOKEN}}`、`{{WAL_SERVICE_DATA_DIR}}`、`{{WAL_MOD_ID}}` 替换为上述同一份运行时配置。

---

## 2. 回环管理代理：为什么不给管理接口开 CORS

WAL 的前端界面运行在 Tauri WebView 中，需要向本地服务发起高权限管理请求（签发与吊销 Access Token、读写设置）。

如果让 WebView 直接 `fetch("http://127.0.0.1:<port>/api/tokens")`，本地服务就必须返回 `Access-Control-Allow-Origin` 响应头，且 WebView 侧必须持有 `X-WAL-Service-Token`——这会扩大攻击面（一旦 CORS 配置不慎，本机打开的任意网页都可能尝试探测管理接口）。

因此 WAL 采用 **Rust 端直连回环代理**（`mod_service_admin_request`）：

```mermaid
sequenceDiagram
    participant UI as WAL WebView (ServicePanel)
    participant Rust as WAL Rust (service_manager)
    participant Svc as 本地 Mod 服务 (127.0.0.1:port)

    UI->>Rust: invoke("mod_service_admin_request", { modId, method, path, body })
    Note over Rust: 从 service-configs/<modId>.json 读取 port 与 token
    Rust->>Svc: TCP 127.0.0.1:port HTTP/1.1<br/>X-WAL-Service-Token: <token>
    Note over Svc: 校验管理令牌（不返回任何 CORS 头）
    Svc-->>Rust: HTTP 响应（支持 chunked 解码）
    Rust-->>UI: { status, body }
```

这套设计带来两个直接收益：
- 管理密钥（`X-WAL-Service-Token`）始终留在 Rust 原生层，不暴露给前端 JS；
- 本地服务对管理接口完全不返回 CORS 头，浏览器里的任何网页都无法跨域读取响应。

---

## 3. 子进程树生命周期与跨平台系统托盘

### 3.1 进程托管与实时日志流

`service_manager::start_service` 启动子进程时：
- **静默窗口**：Windows 上附加 `CREATE_NO_WINDOW (0x08000000)`，不弹出黑框控制台。
- **双管道日志采集**：为 `stdout` 和 `stderr` 各起一个独立读取线程，写入最多保留 200 行的内存环形缓冲区（`VecDeque`），并实时通过 Tauri 事件 `service-log` 推送给前端 `ServicePanel`。
- **退出监控**：监控线程每 500ms `try_wait()`，若进程异常退出则记录退出码到 `last_error` 并发射 `service-status-changed` 事件。
- macOS 启动服务时仅补充子进程 PATH，尊重 Mod 的显式 PATH。声明 `WAL_NODE_REQUIRE_FTS5: '1'` 且命令为 `node` 时，依次检查候选 Node 的 SQLite 能力。单次探测限时 2 秒，总计 6 秒，不打开用户数据库。
- Windows 使用 `taskkill /T /F /PID <pid>`。macOS 将每个服务放进独立进程组，停止时发送 TERM，最多等待 800 毫秒再清理残留进程。用户确认腾退端口的操作仅针对对应 PID，不会终止该进程所在的整个进程组。

FMS 0.13.0 起由 WAL 托管 `node server.mjs` 守护进程，后者使用 Node IPC 启动一个独立工作进程，由工作进程持有 SQLite 和监听端口。守护进程从 IPC 获取实际端口，周期性访问本机 `/health`，等待原进程退出后才启动下一代。WAL 停止整个进程树或进程组时不会触发自动恢复。若守护进程单独退出，工作进程收到 IPC 断开通知后自行关闭。

服务和守护进程使用相同的[滚动日志实现](../../mods/feishu-message-server/rolling-log.mjs)，分别记录在数据目录的 `logs/fms.log` 和 `logs/watchdog.log`。工作进程的输出仍转发给 WAL。健康检查的成功记录只在状态恢复或首次成功时转发，完整记录可查阅[日志和恢复说明](../../mods/feishu-message-server/README.md#守护进程和运行日志)。

### 3.2 系统托盘与常驻策略

带本地服务的 Mod 需要长期在后台运行，不能因为用户关闭 WAL 主窗口就立刻中断：

- **关窗行为（`WindowEvent::CloseRequested`）**：
  - 调用 `service_manager::has_running_services()`；
  - 若存在运行中的托管服务：`api.prevent_close()` + `window.hide()`，应用安静转入系统托盘常驻；
  - 若无运行中的服务：允许正常关闭退出。
- **唤回与彻底退出**：
  - Windows / macOS 左键托盘图标或托盘菜单「显示主窗口」（以及 macOS Dock 点击触发的 `RunEvent::Reopen`）均恢复并聚焦主窗口；
  - 托盘菜单「退出 WAL」及应用退出钩子 `RunEvent::Exit` 会先调用 `service_manager::stop_all()` 清理全部子进程再退出。
- **禁用/删除联动**：用户在 WAL 列表删除某个 Mod 时，`vm.ts` 会先停止其托管服务再移除配置，避免僵尸服务继续运行。
