# 01 — Electron ASAR 无损补丁、多 Mod 合并与跨平台安全边界

WAL 的基础能力是在不破坏飞书客户端其余资源的前提下，向指定的 Electron `.asar` 归档中的前端入口脚本注入样式、CSS 变量或自定义 JavaScript，并支持多个 Mod 按优先级组合及随时恢复官方原版。

对应核心实现：
- [src-tauri/src/utils/lark/archive.rs](../../src-tauri/src/utils/lark/archive.rs)
- [src-tauri/src/utils/lark/file.rs](../../src-tauri/src/utils/lark/file.rs)
- [src-tauri/src/utils/lark/wrappers/session.rs](../../src-tauri/src/utils/lark/wrappers/session.rs)
- [src/theme/merge.ts](../../src/theme/merge.ts)

---

## 1. Electron ASAR 二进制格式与无损增量改写

### 1.1 ASAR 文件布局

ASAR（Atom Shell Archive）本质上是「Chromium Pickle 头部 + 顺序拼接的原始文件字节流」：

```text
Offset  Size   Field
------  -----  --------------------------------------------------
0       4      header_size_pickle_payload_size (恒为 4, little-endian u32)
4       4      header_size (后续头部区块总长度, u32)
8       4      header_pickle_size (= header_size - 4, u32)
12      4      header_json_size (UTF-8 JSON 字符串实际字节数, u32)
16      N      header_json (描述目录树、各文件 offset/size/integrity/unpacked/link)
8+H     ...    data_section (所有打包文件的原始字节，各节点 offset 相对于 data_offset = 8 + header_size)
```

解析校验（`Archive::parse`）严格检查 `word(0) == 4`、`word(8) == size - 4`、`json_size <= size - 8`、`offset <= bytes.len()` 以及 64 MiB 上限，防止损坏或恶意的归档引发越界读取。

### 1.2 为什么采用「保留原数据区 + 尾部追加 + 重定向偏移」

传统解包再全量重打包（extract & repack）存在三类高风险隐患：
1. 飞书的 `.asar` 头部可能包含 `unpacked: true`（指向 `.asar.unpacked` 外置二进制）、符号链接 `link` 以及 Electron 扩展元数据，简单遍历重打包极易丢失这些属性。
2. 全量重建需要对成千上万个未修改文件重新拷贝和算哈希，速度慢且易引入无关字节差异。

因此 `Archive::patched` 采用**无损增量重写策略**：
- 完整克隆原始 `header` JSON 树与原始 `data_section` 字节流；
- 明确拒绝修改 `unpacked: true` 或 `link` 节点；
- 仅对本次被修改的少数目标文件，把新内容依次追加到原 `data_section` 末尾，并只更新该文件节点的 `offset` 与 `size`；
- 重新序列化新 `header` JSON（按 4 字节对齐补零），拼出新的 Pickle 头部 + 原数据区 + 追加载荷。

这样未触及的数千个文件字节与元数据零改动，写入速度快且结构风险最低。

### 1.3 Electron ASAR 完整性校验（Integrity）重算

新版 Electron 在打包时可为 ASAR 头部中的每个文件写入 `integrity` 对象，供运行时按块校验：

```json
{
  "algorithm": "SHA256",
  "hash": "<整个文件的 SHA-256 hex>",
  "blockSize": 4194304,
  "blocks": ["<chunk0 SHA-256>", "<chunk1 SHA-256>"]
}
```

如果只改文件内容而不重算 `integrity`，Electron 开启完整性校验时会直接拒绝加载该脚本。WAL 在 `Archive::patched` 中检测到目标节点存在 `integrity` 时：
1. 校验 `algorithm == "SHA256"` 且 `blockSize > 0`；
2. 对新字节流计算整文件 `SHA-256` 写入 `integrity.hash`；
3. 按 `blockSize` 切片分别计算每块 `SHA-256` 写入 `integrity.blocks`。

---

## 2. 目标脚本定位与安全代码注入

### 2.1 两类目标定位模式

飞书前端经 Webpack 构建后会带有内容哈希（如 `runtime~messenger/a1b2c3d4.js`），每次客户端更新文件名都会变化。WAL 提供两种定位机制（`LarkAsarFile`）：

1. **`kind: file`**：直接指定归档内相对路径，用于固定路径文件。
2. **`kind: main-script`**：传入页面模块目录 `subject`（如 `messenger` 或 `runtime~messenger`）：
   - 若 `<subject>/` 目录下恰有唯一 `.js` 文件，直接选中；
   - 若 `<subject>/` 下存在多个分块 JS（Webpack splitChunks），则解析 `<subject>/*.html` 中 `<script src="...">` 引用的 `runtime~<subject>/*.js` 入口；只有当解析出的 runtime 唯一且真实存在时才通过，**遇到歧义直接报错拒绝盲猜**，避免注入到错误的懒加载分片里。

### 2.2 尾部 IIFE 注入原理

注入代码时（`LarkAsarFile::patch_script`），WAL 不会把代码插在原文件头部，而是**追加到原脚本末尾并用前导分号隔离的 IIFE 包裹**：

```javascript
<原始脚本字节保持不动>
;(() => {
/* WAL 注入代码 */
})();
```

理论依据：
- **保护指令序言**：ECMAScript 规范要求 `"use strict"` 必须出现在脚本最前方的指令序言位置；若头部插代码会静默取消原脚本的严格模式。
- **规避字面量误匹配**：原脚本内部可能出现包含 `"use strict"` 的字符串常量或单行注释 `// ...`，尾部加 `\n;` 既能终止末尾无分号语句或行尾注释，又不破坏 AST。
- **作用域隔离**：IIFE 避免与原脚本的顶层 `const`/`let` 标识符冲突。
- **样式注入时机**：生成的样式脚本等待 DOM 就绪并挂载独立的 `<style>` 元素，避免覆盖飞书原有样式节点。

---

## 3. 多 Mod 优先级合并代数

由于 Rust 端对归档内每个目标文件只执行一次覆盖式补丁，若多个启用中的 Mod 修改同一目标文件，必须在应用前完成确定性合并（[src/theme/merge.ts](../../src/theme/merge.ts)）。

设启用的 Mod 按列表从上到下排列为 $[M_0, M_1, \dots, M_{k-1}]$，其中 $M_0$ 优先级最高：

1. **分桶**：按 `(asarPath, targetKey)` 分组，其中 `targetKey` 为 `file::<path>` 或 `main-script::<subject>`。
2. **从低优先级向高优先级归约（$M_{k-1} \to M_0$）**：
   - **样式覆盖（`styleOverridesBySelector`）**：按选择器两层浅合并，同一选择器下的不同 CSS 属性保留并集，冲突属性由高优先级 Mod 胜出。
   - **颜色变量（`colorOverrides`）**：按键合并，高优先级变量值覆盖低优先级。
   - **自定义脚本（`customScript`）**：按「低优先级在前、高优先级在后」拼接，确保高优先级脚本最后执行并可覆盖前者行为。
   - **开发者工具（`enableDevTools`）**：取逻辑或（任一启用即开启）。
3. **每次应用前重新读盘**：`collectEnabledThemes()` 始终从托管目录重新读取磁盘 YAML 并完成占位符插值（不信任内存旧快照），确保外部编辑的 YAML 立即生效。

---

## 4. 跨平台安装定位、权限与原子备份恢复

详细操作细则见 [docs/MACOS.md](../MACOS.md)，此处归纳两端核心机制差异：

| 维度 | Windows | macOS |
| :--- | :--- | :--- |
| **飞书路径定位** | 查询注册表获取安装目录及 `lark.ini` 指向的活动版本目录（如 `Feishu\app`），`canonicalize` 校验路径不逃逸安装根 | 依次探测 `/Applications`、`~/Applications` 及 Spotlight，校验 Bundle ID `com.electron.lark`，解析 Framework `Versions/Current/Resources` |
| **进程互斥检查** | 写入/恢复前检测飞书进程是否在运行，运行中拒绝覆盖防止文件锁损坏 | 同左，先校验进程再执行原子替换 |
| **系统写入权限** | 普通用户目录直接可写（默认安装在 `%LOCALAPPDATA%\Feishu`） | 需先探测 macOS 13.3+ 的 TCC「App 管理」权限（写入即删临时探针）；若被系统拦截优先引导授权而非盲目弹管理员提权 |
| **备份存放位置** | 同级 `.bak` 原始归档备份 | 隔离保存在 `~/Library/Application Support/com.miku.wal/asar-backups/`（不污染 `.app` 包），按安装位置与版本指纹分桶 |
| **签名与还原语义** | 替换后直接运行，恢复即拷回 `.bak` | **不重签飞书 `.app`**，保留原签名数据；使用同盘 `rename` 原子替换并在多文件失败时回滚；恢复前校验文件哈希仅接受原始或 WAL 记录过的补丁字节，恢复后原 `codesign --verify --deep --strict` 校验恢复有效 |
