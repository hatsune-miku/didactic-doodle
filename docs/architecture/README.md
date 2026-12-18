# WAL 与 FMS 技术原理与理论基础

本目录系统梳理 Wal Assistant Lark（WAL）与配套飞书消息服务 Mod（Feishu Message Server，简称 FMS）的底层技术原理、协议细节与安全边界。

## 总体架构

WAL 与 FMS 共同构成一个运行在个人本机的分层系统：**客户端静态注入层**负责在飞书桌面端内挂载样式、脚本与只读事件桥接，**WAL 宿主运行时**负责 Mod 生命周期、本地服务进程托管与凭证分发，**本地服务层（FMS）**负责持久化存储、协议解析、访问控制与面向个人工作台的 MCP / REST / WebUI 服务。

```mermaid
flowchart TB
    subgraph Feishu["飞书桌面客户端 (Electron)"]
        ASAR["webcontent/*.asar\n(WAL 无损增量注入)"]
        RT["runtime~messenger\n(被动监听 PUSH_MESSAGES_V2\n+ 按需只读 callSdkApi)"]
        IDB["IndexedDB 离线缓冲\n(服务离线时暂存)"]
        SDK["飞书本地 Rust SDK\n(复用当前登录态与本人权限)"]
        ASAR --> RT
        RT <--> SDK
        RT <--> IDB
    end

    subgraph WAL["WAL 桌面端 (Tauri 2 + Rust + React/CakeUI)"]
        Patcher["ASAR 补丁引擎\n(合并 / 完整性重算 / 备份恢复)"]
        SvcMgr["ServiceManager\n(子进程托管 / 端口与令牌生成 / 托盘常驻)"]
        AdminProxy["Rust 回环管理代理\n(127.0.0.1 TCP 直连，无 CORS)"]
        Patcher -->|离线改写并校验| ASAR
        SvcMgr -->|拉起/清理子进程| FMS
    end

    subgraph FMS["本地常驻服务: FMS (Node.js 零依赖, 127.0.0.1:19533)"]
        Ingest["/ingest & /bridge/tasks\n(X-FMS-Ingest-Token + Origin 校验)"]
        Parser["Protobuf-JSON 解析器\n(richText 树 / 卡片 v2 / 合并转发)"]
        DB["node:sqlite WAL 模式\n(chats / chatters / messages / tokens)"]
        RateLimit["REST 和 MCP 限流器\n(30s 600次 + Access Token SHA-256)"]
        SSE["GET /api/events\n(每个 Access Token 最多 2 条流)"]
        MCP["/mcp\n(精简字段 + 20KB 预算)"]
        REST["/api/* & /ui\n(完整检视 + 手动单群回填)"]
        Ingest --> Parser --> DB
        RateLimit --> MCP --> DB
        RateLimit --> REST --> DB
        DB -->|"提交后推送及断线补发"| SSE
    end

    RT -->|"POST /ingest (推送与补收)\nGET /bridge/tasks (任务与话题群名单)"| Ingest
    AdminProxy -->|"GET/POST/DELETE /api/tokens\n(X-FMS-Admin-Token)"| FMS
    Agent["个人工作台 / AI Agent"] -->|"Bearer fms_..."| RateLimit
    SSE -->|"消息、编辑、撤回、表情和会话变化"| Agent
    Browser["本机浏览器 WebUI"] -->|"Bearer fms_..."| RateLimit
```

## 核心设计前提与工程取舍

| 候选路线 | 优点 | 根本限制 | 本项目取舍 |
| :--- | :--- | :--- | :--- |
| **飞书开放平台 OpenAPI / 机器人** | 官方支持、结构标准 | 需企业管理员审批权限、需逐群拉机器人、且权限容易超出或低于个人实际可见范围 | 不采用 |
| **系统级网络抓包 / 内存 Hook** | 无需改包 | 飞书通信加密（TLS + 内部二进制协议）、强依赖二进制偏移、易触发安全告警 | 不采用 |
| **客户端 ASAR 静态注入 + 本地回环服务（本方案）** | 复用飞书已解密的渲染层 `LarkAPI.transport`，权限天然严格等于「当前登录用户本人」，且可无损还原官方原版 | 需退出飞书应用补丁；飞书大版本升级后需重打补丁 | **采用** |

本架构围绕四条核心不变量设计：
1. **权限最小化**：所有采集与按需拉取均在个人本机客户端内执行，数据可读范围不可能超出当前登录用户自己的飞书权限。
2. **推送优先**。桥接收到会话活动信号时按需补拉，并在空闲时轮流检查已知话题群。自动补收共用串行队列，手动历史回填由用户或 Agent 指定单个会话。
3. **存储与运行隔离**：客户端脚本只做轻量化事件转发与离线缓冲，所有解析、落盘、鉴权、限流和对外协议均下沉到独立本地服务进程，避免污染飞书进程内存。
4. **完全可逆**：ASAR 写入保留原始内容与外部备份，随时可逐字节恢复飞书官方原版。

## 文档目录

1. [01 — Electron ASAR 无损补丁、多 Mod 合并与跨平台安全边界](./01-asar-patching-and-mod-composition.md)
   - ASAR 二进制格式与 SHA-256 分块完整性重算、Webpack 入口脚本定位、多 Mod 优先级合并代数、Windows 与 macOS 定位/权限/原子备份恢复机制。
2. [02 — WAL 通用本地服务托管运行时](./02-local-service-runtime.md)
   - Mod 声明式本地服务契约、双端占位符与随机凭证生成、Rust 回环管理代理（避免暴露管理端 CORS）、进程树生命周期与跨平台系统托盘模型。
3. [03 — 飞书内部传输层、实时采集与 Protobuf-JSON 解析原理](./03-feishu-sdk-bridge-and-protocol.md)
   - 飞书多 ASAR 隔离、`LarkAPI.transport` 推送与只读 RPC 协议（`PUSH_MESSAGES_V2`、`GET_CHAT_MESSAGES`、`MGET_CHATTERS`）、IndexedDB 离线队列、反向任务桥接、嵌套 `richText` 树与卡片 v2 解析。
4. [04 — FMS 本地存储、四层安全边界、限流与 MCP 上下文收敛](./04-fms-storage-security-and-mcp.md)
   - SQLite WAL 并发模型与表结构、网络/Origin/三权分立令牌/频控四层安全设计、30 秒 600 次请求与每分钟 100 次写入的滑动窗口限流与单群互斥锁、面向个人工作台的 MCP 精简协议与零依赖 WebUI。

## 关联参考文档

- [飞书 Web / PC 端 UI 与 CSS 隔离走查文档](../feishu-ui-theme-audit.md)
- [macOS 适配、签名与原子备份细则](../MACOS.md)
- [WAL 桌面端界面设计规范](../UI.md)
- [FMS 使用与接口速查](../../mods/feishu-message-server/README.md)
