# 发布与回退

仓库里有四样东西分别发布，版本号互不相同。先看改动落在哪一样，再按对应的一节做。

| 改了什么 | 发布什么 | 会中断什么 |
| --- | --- | --- |
| `mods/feishu-message-server/` 中除 `wal-mod-fms.yaml` 以外的文件 | [FMS 服务](#fms-服务) | FMS 停几秒，接入方的请求和事件流断开后重连 |
| `wal-mod-fms.yaml` | [飞书侧脚本](#飞书侧脚本)，通常连同 FMS 服务 | 要重启飞书 |
| `src/`、`src-tauri/`、`shared/` | [WAL](#wal) | 退出 WAL 时它托管的服务一起停止 |
| `src-editor/`、`shared/` | [Mod 编辑器](#mod-编辑器) | 无 |

发布前先取得使用者同意。FMS 停止期间收到的消息，飞书重新连上后会按[后台消息补收](../mods/feishu-message-server/README.md#后台消息补收)补回最近一页，更早的不保证。

## FMS 服务

**当前版本**：`GET http://127.0.0.1:19533/health` 的 `version`。源码中的版本是 `server.mjs` 的 `SERVER_VERSION`。

**检查**：`yarn test:fms`。只需要 Node.js，不用安装依赖。

**发布**

1. 接口有变化时更新 `SERVER_VERSION` 和 FMS 的 README。新能力在 `features` 中加名字，旧的参数和字段保留。
2. 合入 `main`，等 Apple Silicon 工作流通过。
3. FMS 从 Mod 源文件所在的目录直接运行。在那台机器的检出里 `git pull --ff-only`。
4. 在 WAL 的本地服务中点击「重启」。
5. 核对 `/health`：`version` 是新版本，`bridgeOnline` 为 `true`，`subscriptions.status` 为 `ok`。

**回退**：检出上一个版本的提交，再重启服务。升级只给数据库加列，没有降级步骤，跨多个版本回退前先停止服务并复制数据目录中的 `fms.db`。

## 飞书侧脚本

**当前版本**：`/health` 的 `bridgeVersion`。`bridgeOutdated` 为 `true` 时必须更新，只是版本号落后时不必。

**发布**

1. 按上一节更新源码目录。
2. 在 WAL 的 Mod 详情中点击「同步源文件」，再点击「应用 Mod」。
3. 启动飞书，核对 `/health` 的 `bridgeVersion` 和 `bridgeOnline`。

**注意**：飞书每次关闭都可能装上自己的更新，更新后补丁会失效，表现为 `bridgeOnline` 一直为 `false`。这时在 WAL 点击「应用 Mod」，再启动飞书。

**回退**：检出上一个版本的 YAML，重复上面的步骤。需要完全移除时在 WAL 中点击「恢复原版」。

## WAL

**当前版本**：KFC 中显示的版本。源码中的版本在 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 和 `src-tauri/Cargo.lock`，四处一致。

**检查**：`yarn test`、`yarn test:editor`、`yarn format:check`、`yarn build`，以及 Windows 或 macOS 上的 `cargo test --locked --manifest-path src-tauri/Cargo.toml`。

**发布**

1. 更新四处版本号，合入 `main`。
2. 把 `release` 分支快进到这次提交并推送。[publish 工作流](../.github/workflows/main.yml) 构建三个平台的包并创建 GitHub 草稿 Release。
3. 从工作流产物取得 macOS 的 KFC ZIP。Windows 的 ZIP 用 `kfc:pack` 在 Windows 上打包，或把草稿 Release 安装包中的 `wal-assistant-lark.exe` 放进 ZIP 根目录。
4. 设好 `KFC_HUB` 和 `KFC_TOKEN`，用 `yarn kfc:publish --version <版本号> --dist <目录>` 发布，在 KFC Hub 核对三个平台的 sha256。可先加 `--dry-run` 查看将要上传的文件。
5. 使用者在 KFC 中更新，退出旧窗口后重新打开。

**退出旧版时**：从托盘选择「退出 WAL」。从 WAL 启动的飞书是它的子进程，用任务管理器结束整个进程树会把飞书一起关掉。

**回退**：发布过的版本号不复用。从上一个版本的提交重新构建，以更高的版本号发布。

## Mod 编辑器

**当前版本**：没有版本号，以 <https://wal-theme.vanillacake.cn/> 上的内容为准。

**发布**：先运行 `yarn test:editor`，再在 `src-editor/` 执行 `yarn online`。

**回退**：检出上一个版本的提交，再执行一次 `yarn online`。

## 有接入方依赖的改动

FMS 不知道谁在调用它。接口按下面的顺序改，接入方才能自己安排升级时间。

1. FMS 先增加新的字段、参数或 `features` 名称，旧用法照常工作，发布。
2. 接入方按 `features` 判断后改用新接口，各自发布。
3. 确认没有接入方使用旧用法之后，再在新版本中移除。

接入方可以用[测试沙箱](../mods/feishu-message-server/README.md#在测试里使用)对着 `main` 上的 FMS 运行自己的测试。
