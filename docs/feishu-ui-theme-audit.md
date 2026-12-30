# 飞书 UI 与主题定制 CSS 走查分析文档

## 果冻 Jelly

在 WAL 中导入 [wal-theme-jelly.yaml](../examples/wal-theme-jelly.yaml)，启用「果冻 Jelly」并关闭其他外观主题，再应用 Mod。FMS 可以保持启用。主题覆盖会话列表、聊天、全局搜索、设置、个人菜单和个人资料等 8 个页面，原生侧栏和窗口标题栏沿用飞书皮肤。

主题沿用 CakeUI 1.0.0 的果冻配色，优先使用本机的 Fredoka 可变字体和寒蝉全圆体（常规、粗体）。缺少字体时会回退到系统字体，不会联网下载。聊天正文和输入区默认至少 16px，聊天标题 18px，会话摘要 14px。要调整正文和会话名称的字号，可修改文件开头的 `--jelly-size`。

在 Windows 飞书 8.13.0.30 的资源包中核对了页面入口，使用本机样式表和模拟内容验证了明暗配色。会话列表与 FMS 使用相同的 `runtime~messenger`，使 WAL 能在写入前合并补丁。以下原始走查的版本基线为 8.9.2。

> **走查基线**
> - **网页版实测**：`https://chuanyuapp.feishu.cn/next/messenger/` 与 `https://chuanyuapp.feishu.cn/next/messenger/setting`（纯只读走查，涵盖会话列表、群聊卡片消息、单聊收发消息、已读回执、表情回应、悬停工具条、输入框、右侧搜索抽屉、**左上角个人菜单、点击头像个人资料卡、设置页与全局搜索面板**）
> - **PC 客户端交叉验证**：`C:\Users\guanz\AppData\Local\Feishu\8.9.2\webcontent`（解析 `larklet.config.json`、`resource.asar`、`messenger.asar`、`main-window.asar`、`messenger-modals.asar`、`search.asar`、`setting.asar`）
> - **适配注入引擎**：`wal-assistant-lark`（[types.ts](../src/theme/types.ts)、[merge.ts](../src/theme/merge.ts)、[style-scripts.ts](../src/helper/style-scripts.ts)）

---

## 1. 架构对比与 PC 版 CSS 隔离边界（交叉验证核心结论）

网页版与 PC 版的**业务组件 DOM 结构、语义类名（Selector）和设计令牌（CSS Custom Properties）高度通用**，但二者的容器承载模型完全不同——这是设计 PC 端主题时必须先厘清的边界。

```mermaid
flowchart LR
  subgraph Web["网页版飞书 (单文档 SPA)"]
    WDoc["单个 Document / CSSOM"]
    WDoc --> WNav[".appNavbar (左侧主导航 + 全局搜索)"]
    WDoc --> WFeed[".page-view-messenger (会话列表)"]
    WDoc --> WChat[".page-view-messenger-chat (聊天主窗 + 右侧抽屉)"]
  end

  subgraph PC["PC 版飞书 8.9.2 (原生壳 + 多 Electron WebView / ASAR 隔离)"]
    PCNative["原生窗口外壳 (Aha/C++): 顶部标题栏 + 左侧主导航栏\n❌ 无法通过 webcontent CSS 定制"]
    Res["resource.asar (全局共享层)\ntheme.css / global_with_bg.css / before-*.js / after-js-load.js"]
    WV1["WebView 1: messenger.asar / messenger\n左侧会话列表 (独立 DOM & CSSOM)"]
    WV2["WebView 2: messenger.asar / messenger-chat\n右侧聊天主窗 + 输入框 + 侧边抽屉 (独立 DOM & CSSOM)"]
    WV3["独立弹窗/窗口 WebViews\nsearch.asar / setting.asar / main-window.asar / messenger-modals.asar"]

    Res -.加载.-> WV1
    Res -.加载.-> WV2
    Res -.加载.-> WV3
  end
```

### 1.1 六条必须知晓的交叉验证结论

1. **PC 左侧主导航栏与顶栏无法通过 Web CSS 修改**
   - 网页版的 `.appNavbar`、`.navbarMenu`、`.appLayout`、`.messagesLayout`、`.page-view-messenger`、`.page-view-messenger-chat`、`.sidebar-resizer` 仅属于网页端框架外壳（`web-framework`）。
   - 经对 PC `8.9.2/webcontent` 全量 `.asar` 核验，`main-window.asar` 仅包含弹窗/浮层（`userCardModal`、`search-page-v7`、`history-list` 等），PC 主窗口的左侧深蓝导航栏与顶栏由客户端原生外壳（Aha）绘制，**`styleOverridesBySelector` 对其无效**（仅能借助飞书设置内自带的 5 套皮肤 `horizon` / `lake` / `obsidian` / `sky` / `air` 与浅/深色切换去呼应主题色）。

2. **PC 消息主界面拆分为 2 个完全 CSS 隔离的 WebView**
   - 根据 `webcontent/larklet.config.json`：
     - **左侧会话列表（Feed）**：`webcontent/messenger.asar` → `messenger/zh-CN.html`（`contributes: "navigation-application"`）。
     - **右侧对话窗口（Chat）**：`webcontent/messenger.asar` → `messenger-chat/zh-CN.html`（`contributes: "child"`）。
   - 两者各自拥有独立的 `document`、`window` 和 CSSOM。**在主题 YAML 中必须分别配置两条 patch**，才能同时美化左侧列表与右侧对话区（参考 [wal-theme-pink.yaml](file:///C:/Users/guanz/projects/wal-theme-cake/wal-theme-pink.yaml) 同时针对 `messenger~6` 与 `messenger-chat~1`）。

3. **其他外围面板/弹窗各自隔离在不同 ASAR 或 Subject 中**

   | 业务窗口/场景 | PC 所在 ASAR | 入口 Subject（`zh-CN.html`） | 隔离说明 |
   |---|---|---|---|
   | 左侧会话列表 | `webcontent/messenger.asar` | `messenger`（chunk：`runtime~messenger`、`messenger~0..16`） | 主界面常驻 WebView |
   | 右侧聊天窗口（含消息流/输入框/右侧抽屉） | `webcontent/messenger.asar` | `messenger-chat`（chunk：`runtime~messenger-chat`、`messenger-chat~0..1`） | 主界面常驻 WebView |
   | 独立聊天预览窗 / 话题预览窗 | `webcontent/messenger.asar` | `chat-preview-window` / `thread-preview-window` | 独立弹窗 WebView |
   | 合并转发消息 / 独立卡片查看器 | `webcontent/messenger.asar` | `merge-message-viewer` / `universal-card-viewer` | 独立弹窗 WebView |
   | 聊天文件管理 / AI 对话 | `webcontent/messenger.asar` | `message-file-manager` / `my-ai-chat` | 独立 WebView |
   | 全局搜索命令栏（`Ctrl+K`） | `webcontent/search.asar` | `search-command-bar`（单 JS，直接可用 `main-script`） | 独立浮层 WebView；`styleSheets[0]` 为 `global_with_bg.css` |
   | 左上角头像个人/租户菜单 | `webcontent/main-window.asar` | `ternantCardModal`（注意官方拼写含 `r`，单 JS） | 独立弹窗 WebView；`styleSheets[0]` 为 `theme.css` |
   | 点击头像个人资料卡弹窗 | `webcontent/main-window.asar` | `userCardModal`（单 JS，含 AI 资料卡） | 独立弹窗 WebView；`styleSheets[0]` 为 `theme.css` |
   | 完整个人主页（弹窗 / Tab 态） | `webcontent/main-window.asar` | `userPageModal` / `userPageTab`（单 JS） | 独立 WebView；`styleSheets[0]` 为 `theme.css` |
   | 系统设置页 | `webcontent/setting.asar` | `setting`（单 JS，直接可用 `main-script`） | 独立窗口 WebView；`styleSheets[0]` 为 `theme.css` |
   | 转发/群资料/Ding/表情详情/文件预览等 87 个弹窗 | `webcontent/messenger-modals.asar` | `transmitModal`、`chatProfileModal`、`dingModal`、`messageReactionModal`、`preview-file` 等 | 各自独立 HTML/WebView |

   > **扩展走查关键结论**：网页版中，设置页（`#root-setting-nav-application`）、左上角个人菜单（`#root-ternantCardModal`）、个人资料卡（`#root-userCardModal`）、全局搜索（`#root-search-command-bar`）全都挂载在同一文档的 `#app` 或 `body > .larklet-modal-container` 内（**均为 Light DOM，无 Shadow DOM**）；而 **PC 版全部拆为独立 ASAR / 独立 WebView 隔离域**。好消息是这几个外围 Subject 目录下**各自仅含 1 个主 JS**，无需像 `messenger~6` 那样依赖 webpack chunk 序号，直接用 `kind: main-script` 指定语义 `subject` 即可稳定命中。

4. **跨全部 WebView 的共享资产层：`webcontent/resource.asar`**
   - PC 几乎所有 WebView 都会加载 `native-resource://sandbox_fs/webcontent/resource/` 下的共享文件：
     - `theme.css`（1.16 MB）：定义全部 **2,033** 个语义 CSS 变量（含默认浅色、默认深色 `@media (prefers-color-scheme: dark)` 及 5 套官方皮肤 `@media (aha-prefers-lark-skin: ...)`）。
     - `css/global_with_bg.css`（或 `css/global.css`）：文本选区 `--bg-text-selection` 与基础 `body` 背景。
     - `js/before-css-load.js`、`js/before-js-load.js`、`js/after-js-load.js`：所有 WebView 均会执行的公共生命周期脚本。
   - **设计启示**：常规主题优先分别配置 `messenger.asar` 的 Feed 与 Chat 两个主 WebView；若未来要让一套 `colorOverrides` 一次性渗透到搜索框、设置页、资料卡和 87 个弹窗，可考虑以 `kind: file` 注入 `webcontent/resource.asar` 的 `js/after-js-load.js`（需注意执行时 `document.styleSheets` 可能已就绪但页面 DOM 尚未挂载完毕）。

5. **Web 版与 PC 版的 Shadow DOM 差异核验**
   - 网页版走查中，`.messageList .scroller` 表现出 Shadow Root 隔离特征；但通过对 PC `8.9.2` `messenger.asar` 全量 JS 扫描 `attachShadow`，全包仅 5 处调用：
     - `common/4ced536ef1.js`（4 处）：Blockit 开放平台嵌入式块。
     - `common/652c9916d9.js`（1 处）：`emoji-mart` 表情组件。
   - **结论**：PC 版主消息流 `.messageList .scroller` 为 **Light DOM**，可通过 `document.styleSheets` 样式规则和 `document.querySelectorAll` 直接命中（与现有 [wal-theme-pink.yaml](file:///C:/Users/guanz/projects/wal-theme-cake/wal-theme-pink.yaml) 及 [wal-theme-jira-agent.yaml](file:///C:/Users/guanz/projects/wal-theme-cake/wal-theme-jira-agent.yaml) 实测行为完全一致）。但卡片内的开放平台 Blockit 块仍受 Shadow DOM / iframe 隔离，仅继承 CSS 变量。

6. **`wal-assistant-lark` 注入机制的 4 个关键工程注意事项**
   - **注意 1 — 选择器优先级**：[style-scripts.ts](../src/helper/style-scripts.ts) 将 `styleOverridesBySelector` 写入新建的 `<style data-wal-theme>` 并附加到 `head`。飞书还会按需加载样式，字体也可能受 `html[lang]` 限定。优先使用页面语义类名限定作用域。
   - **注意 2 — 明暗配色**：`colorOverrides` 写入 `<html>` 内联样式，固定色值会覆盖飞书两种模式下的同名变量。支持 `light-dark()` 的客户端可在 `:root` 声明 `color-scheme: light dark`，并将颜色写成 `'light-dark(#f7f4ff, #161228)'`。务必保留引号，否则 YAML 会把空格后的 `#` 当成注释。
   - **注意 3 — `-raw` 与 `-SA` 衍生色变量陷阱**：飞书大量半透明效果采用 `rgba(var(--TOKEN-raw), calc(var(--TOKEN-SA) * 0.6))`（例如顶栏背景 `--bg-content-base-raw`、拖拽遮罩 `--imtoken-message-bg-chat-raw`、滚动条 `--N900-raw`、位置闪烁 `--imtoken-message-bg-location-raw`）。其中 `-raw` 的值是无引号逗号分隔 RGB（如 `255, 240, 245`），`-SA` 是透明度（通常 `1`）。**如果改了主颜色但半透明区域仍发灰/发蓝，务必同步覆盖对应的 `--*-raw` 变量**。
   - **注意 4 — 稳定 `subject` 选型**：`messenger~6`、`messenger-chat~1` 是 webpack split chunk 序号，飞书跨版本更新后序号可能变化；同入口加载的 `runtime~messenger` 与 `runtime~messenger-chat` 名称更稳定（不过执行时机更早，涉及 DOM 查询的 `customScript` 需确保在 `DOMContentLoaded` 后或通过 `MutationObserver` 运行）。

---

## 2. 高杠杆设计令牌（Design Tokens / `colorOverrides`）热路径

> **强烈建议**：设计主题时优先通过 `colorOverrides` 覆盖语义令牌，**可一次性自动覆盖约 75%~85% 的视觉元素（含悬停态、激活态、图标、边框与 CSS-Module 哈希类组件）**，再对少量特殊视觉做 `styleOverridesBySelector` 精修。

以下全部令牌及浅/深色默认值均提取并校验自 PC `8.9.2` `resource.asar/theme.css`。

### 2.1 基础画布与容器背景（`--bg-*`）

| CSS 变量 | 浅色默认值 | 深色默认值 | 对应业务位置 | 需注意 `-raw` 联动 |
|---|---|---|---|---|
| `--bg-body` | `rgb(255, 255, 255)` | `rgb(26, 26, 26)` | 页面主体背景（Feed 列表底色、输入框/设置页主底色） | 是 |
| `--bg-content-base` | `rgb(248, 249, 250)` | `rgb(18, 18, 18)` | 聊天窗口顶栏 `.chatContainer__headerWrapper`（60% 透明）等次级内容底色 | **极重要**（顶栏直接用 `--bg-content-base-raw`） |
| `--bg-base` | `rgb(242, 243, 245)` | `rgb(10, 10, 10)` | 最底层画布/窗口衬底 | 是 |
| `--bg-body-overlay` | `rgb(245, 246, 247)` | `rgb(41, 41, 41)` | 卡片内嵌块、次级面板浮层底色 | 是 |
| `--bg-float` | `rgb(255, 255, 255)` | `rgb(41, 41, 41)` | **通用卡片 `.universal-card-root`、Popover、下拉菜单、右键菜单、悬停工具条底色** | 是 |
| `--bg-float-overlay` | `rgb(245, 246, 247)` | `rgb(55, 55, 55)` | 浮层内的次级区块底色 | 是 |
| `--bg-filler` | `rgb(239, 240, 241)` | `rgb(55, 55, 55)` | 占位填充块、未激活开关/输入框背景 | 是 |
| `--bg-sub-navigation` | `rgb(245, 246, 247)` | `rgb(38, 38, 38)` | 子导航栏/二级侧边栏底色 | 是 |
| `--bg-text-selection` | `rgba(20, 86, 240, 0.3)` | `rgba(117, 164, 255, 0.3)` | 文本选中高亮背景（`::selection`） | 否 |
| `--bg-tips` | `rgb(31, 35, 41)` | `rgb(80, 80, 80)` | Tooltip 气泡背景 | 否 |
| `--bg-mask` | `rgba(0, 0, 0, 0.55)` | `rgba(0, 0, 0, 0.6)` | 模态框/嵌入式编辑器遮罩 | 否 |

### 2.2 文本、链接与图标（`--text-*` / `--icon-*`）

| CSS 变量 | 浅色默认值 | 深色默认值 | 对应业务位置 |
|---|---|---|---|
| `--text-title` | `rgb(31, 35, 41)` | `rgb(235, 235, 235)` | **核心正文与标题**：会话名、消息正文、文件名、卡片标题 |
| `--text-caption` | `rgb(100, 106, 115)` | `rgb(166, 166, 166)` | **次要文字**：消息预览、时间戳、发送者副信息、表情回应人名/计数 |
| `--text-placeholder` | `rgb(143, 149, 158)` | `rgb(117, 117, 117)` | 输入框占位提示、禁用辅助提示 |
| `--text-disabled` | `rgb(187, 191, 196)` | `rgb(95, 95, 95)` | 禁用态文字 |
| `--text-link-normal` | `rgb(20, 86, 240)` | `rgb(76, 136, 255)` | 超链接、`@某人` 提及文字、可点击链接 |
| `--text-link-hover` | `rgb(51, 109, 244)` | `rgb(51, 112, 235)` | 链接悬停态 |
| `--text-link-pressed` | `rgb(4, 66, 210)` | `rgb(117, 164, 255)` | 链接按下态 |
| `--icon-n1` | `rgb(43, 47, 54)` | `rgb(232, 232, 232)` | 主图标（重要操作/激活图标） |
| `--icon-n2` | `rgb(100, 106, 115)` | `rgb(166, 166, 166)` | **最常用工具图标**：聊天顶栏右侧按钮、输入框工具栏图标、发送按钮默认色 |
| `--icon-n3` | `rgb(143, 149, 158)` | `rgb(117, 117, 117)` | 弱化图标（静音、小箭头、提示图标） |
| `--icon-disabled` | `rgb(187, 191, 196)` | `rgb(95, 95, 95)` | 禁用图标 |

### 2.3 交互态填充、边框与分割线（`--fill-*` / `--line-*`）

| CSS 变量 | 浅色默认值 | 深色默认值 | 对应业务位置 |
|---|---|---|---|
| `--fill-hover` | `rgba(31, 35, 41, 0.05)` | `rgba(235, 235, 235, 0.05)` | 列表项/按钮/菜单项悬停背景 |
| `--fill-pressed` | `rgba(31, 35, 41, 0.08)` | `rgba(235, 235, 235, 0.08)` | 按下反馈背景 |
| `--fill-selected` | `rgba(20, 86, 240, 0.1)` | `rgba(76, 136, 255, 0.15)` | 通用选中态背景 |
| `--fill-active` | `rgba(20, 86, 240, 0.15)` | `rgba(76, 136, 255, 0.2)` | **聊天顶栏当前激活 Tab（`.chat-tab-active`）背景**、强激活态填充 |
| `--fill-tag` | `rgba(31, 35, 41, 0.1)` | `rgba(235, 235, 235, 0.1)` | 中性标签背景 |
| `--line-divider-default` | `rgba(31, 35, 41, 0.15)` | `rgba(207, 207, 207, 0.15)` | **核心分割线**：聊天顶栏底线、输入框默认边框、发送按钮左侧竖线、引用/译文分割线 |
| `--line-divider-subtle` | `rgba(31, 35, 41, 0.08)` | `rgba(207, 207, 207, 0.08)` | 轻量分割线 |
| `--line-border-card` | `rgb(222, 224, 227)` | `rgba(235, 235, 235, 0.15)` | **卡片与浮层边框**：`.universal-card-root--hasBorder`、`.message-menu`、预览卡片边框 |
| `--line-border-component` | `rgb(208, 211, 214)` | `rgb(80, 80, 80)` | 表单控件/按钮描边 |

### 2.4 品牌主色与中性色阶（`--primary-*` / `--colorful-*` / `--N*`）

| CSS 变量 | 浅色默认值 | 深色默认值 | 对应业务位置 |
|---|---|---|---|
| `--primary-content-default` | `rgb(20, 86, 240)` | `rgb(76, 136, 255)` | **品牌强调前景色**：激活 Tab 文字/图标、选中会话高亮字、主文字按钮 |
| `--primary-content-hover` | `rgb(51, 109, 244)` | `rgb(51, 112, 235)` | 强调前景色悬停 |
| `--primary-fill-default` | `rgb(20, 86, 240)` | `rgb(51, 112, 235)` | 主按钮填充背景、选中 Checkbox/Radio |
| `--primary-fill-hover` | `rgb(51, 109, 244)` | `rgb(39, 95, 206)` | 主按钮悬停背景 |
| `--primary-fill-solid-01` / `02` | `#f0f4ff` / `#e0e9ff` | `#152340` / `#173166` | 品牌浅色底（常用于高亮卡片/选中区） |
| `--primary-fill-transparent-01` / `02` | `rgba(20,86,240,.1)` / `.15` | `rgba(76,136,255,.15)` / `.2` | 品牌半透明选中底 |
| `--colorful-blue` | `rgb(51, 109, 244)` | `rgb(51, 109, 244)` | 飞书蓝强调色（`@all` 悬停、重新编辑悬停、蓝色图标等） |
| `--N300` / `--N400` | `#dee0e3` / `#bbbfc4` | `#373737` / `#505050` | 输入框聚焦边框（`--N400`）、卡片细边框（`--N300`） |
| `--N600` / `--N900` | `#646a73` / `#1f2329` | `#a6a6a6` / `#ebebeb` | 弱化文本/回复头（`--N600`）；主文字与滚动条（`--N900` / `--N900-raw`） |

### 2.5 IM 消息与会话列表专属热路径令牌（`--imtoken-*`）

> 这是**消息界面换肤最精准的一组变量**，直接控制聊天画布、双方气泡、表情回应、左侧列表激活态、已读图标等核心视觉！

| CSS 变量 | 浅色默认值 | 深色默认值 | 对应业务位置（已验证消费规则） |
|---|---|---|---|
| `--imtoken-message-bg-chat` | `#fcfcfc` | `#151515` | **右侧聊天区主背景**（`.chatMainContent`；需同步 `--imtoken-message-bg-chat-raw`） |
| `--imtoken-message-bg-chat-simple` | `#fcfcfc` | `#1a1a1a` | 简洁模式聊天区背景 |
| `--imtoken-message-bg-bubbles-blue` | `#d1e3ff` | `#133063` | **自己发送的消息气泡背景**（`.message-self .message-section-left`） |
| `--imtoken-message-bg-bubbles-grey` | `#ebeced` | `#262626` | **对方发送的消息气泡背景**（`.message-not-self` / 通用灰气泡） |
| `--imtoken-message-text-bubbles-blue` | `#1456f0` | `#75a4ff` | 自己气泡内的强调/链接类文字 |
| `--imtoken-message-text-bubbles-grey` | `#51565d` | `#cfcfcf` | 对方气泡内的弱强调文字 |
| `--imtoken-message-bg-reaction-blue` | `rgba(20, 86, 240, 0.15)` | `#102954` | **自己消息下方的表情回应胶囊背景**（`.message-self .reaction-item`） |
| `--imtoken-message-bg-reaction-grey` | `rgba(31, 35, 41, 0.05)` | `#1f1f1f` | **对方消息下方的表情回应胶囊背景**（`.message-reactions .reaction-item`） |
| `--imtoken-message-card-bg-body` | `#ffffff` | `#373737` | 卡片消息体背景 |
| `--imtoken-message-card-border` | `#dee0e3` | `rgba(235, 235, 235, 0)` | 卡片/文件消息外边框 |
| `--imtoken-message-icon-read` | `#10a893` | `#1fa18f` | **消息已读圆环/勾图标颜色**（`.readable-at.has-read .dot` 等） |
| `--imtoken-message-icon-unread` | `#8f959e` | `#757575` | 消息未读图标颜色 |
| `--imtoken-message-bg-pin` | `#fcf5df` | `#473409` | 被 Pin 消息的高亮背景 |
| `--imtoken-message-icon-pin` / `--imtoken-message-text-pin` | `#10a893` | `#1fa18f` | Pin 图标与提示文字 |
| `--imtoken-message-bg-location` | `#faeec4` | `#63470f` | 定位跳转消息闪烁高亮背景（同步 `--imtoken-message-bg-location-raw`） |
| `--imtoken-message-bg-selected` | `rgba(0, 0, 0, 0.02)` | `rgba(255, 255, 255, 0.05)` | 多选消息选中行背景 |
| `--imtoken-message-sidebar-group-bg` | `#f5f6f7` | `#1a1a1a` | 消息分组侧边栏 `.sideBarMenu` 背景 |
| `--imtoken-feed-bg-body` | `#ffffff` | `#757575` | 左侧 Feed 主体背景 |
| `--imtoken-feed-fill-active` | `rgba(51, 133, 255, 0.12)` | `rgba(76, 136, 255, 0.2)` | **左侧会话列表当前选中项背景** |
| `--imtoken-feed-text-pri-selected` / `--imtoken-feed-icon-pri-selected` | `#1456f0` | `#ffffff` | 左侧会话列表选中态主色文字/图标 |
| `--imtoken-feed-topitem-bg-default` | `#f2f3f5` | `#292929` | 置顶会话默认背景 |
| `--imtoken-feed-topitem-bg-hover` | `#e8e9eb` | `#373737` | 置顶会话悬停背景 |
| `--imtoken-side-unread-bg-default` / `-hover` / `-active` | `#f5f6f7` / `#e4e5e7` / `#dee8f8` | `#262626` / `#363636` / `#343d4f` | 未读筛选/分组侧边按钮背景 |
| `--imtoken-profile-bg-normal` / `-hover` / `-press` | `#f5f6f7` / `#eff0f1` / `#eff0f1` | `#373737` / `#434343` / `#434343` | **个人资料卡 CTA 快捷操作按钮**（发消息/语音/视频）背景 |
| `--imtoken-profile-icon-normal` / `--imtoken-profile-text-normal` | `#373c43` / `#2b2f36` | `#e0e0e0` / `#e8e8e8` | **个人资料卡 CTA 快捷按钮**图标色与文字色 |

### 2.6 通用组件与卡片色板（`--udtoken-*` / `--searchtoken-*`）

| CSS 变量 | 浅色默认值 | 深色默认值 | 对应业务位置 |
|---|---|---|---|
| `--udtoken-message-card-bg-blue` | `#e0e9ff` | `#173166` | 蓝色卡片顶栏背景（`.universal-card-header--blue`） |
| `--udtoken-message-card-text-blue` | `#1456f0` | `#8fb4ff` | 蓝色卡片顶栏文字与引用条 |
| `--udtoken-message-card-bg-{green,orange,red,purple,indigo,yellow,turquoise,carmine,violet,wathet,lime,light-neutral}` | 对应柔和色板 | 对应暗色色板 | 各色系机器人/通知卡片头部背景 |
| `--udtoken-tag-bg-blue-default` / `--udtoken-tag-text-s-blue` | `rgba(20,86,240,.12)` / `#1456f0` | `rgba(117,164,255,.12)` / `#8fb4ff` | 蓝色标签（外部/部门等） |
| `--udtoken-btn-text-bg-neutral-hover` | `rgba(31, 35, 41, 0.1)` | `rgba(235, 235, 235, 0.1)` | 图标/文字按钮悬停背景 |
| `--udtoken-component-bg-{top,bottom,left,right}-mask` | 白色渐变遮罩 | `#1a1a1a` 渐变遮罩 | 横向/纵向溢出渐变遮罩（如快捷栏边缘） |
| `--searchtoken-serp-highlight-fill` / `-text` | `rgba(252,223,126,.65)` / `#1f2329` | `rgba(99,71,15,.65)` / `#fcd456` | 搜索结果关键词高亮 |

### 2.7 布局与尺寸变量（`--LARK_IM_WV_*`）

网页版与 PC 版均在 `<html>` 内联写入了 48 个 `--LARK_IM_WV_*` 尺寸令牌，适合做**紧凑模式 / 宽屏卡片模式**等布局改造：

| 变量名 | 默认值 | 业务含义 |
|---|---|---|
| `--LARK_IM_WV_ChatAvatarWidth` | `62px` | 消息头像列宽度 |
| `--LARK_IM_WV_CardMinWidth` / `--LARK_IM_WV_CardMaxWidth` | `180px` / `400px` | 卡片消息最小/最大宽度 |
| `--LARK_IM_WV_OpenCardMinWidth` | `min(300px, calc(100% - 62px))` | 开放平台卡片最小宽度 |
| `--LARK_IM_WV_MergeMessageMaxWidth` | `308px` | 合并转发卡片最大宽度 |
| `--LARK_IM_WV_MessageMinWidth` | `226px` | 含回应消息最小宽度 |
| `--LARK_IM_WV_ChatRightMinWidth` | `350px` | 右侧聊天面板最小宽度 |
| `--LARK_IM_WV_messageItemPaddingTop` | `2px` | 连续消息项上间距 |
| `--LARK_IM_WV_messageInfoHeight` / `P2P` | `30px` / `17px` | 发送者信息行高（群聊 / 单聊） |
| `--LARK_IM_WV_messageInfoPaddingTop` | `12px` | 新消息组顶部间距 |
| `--LARK_IM_WV_messageSectionPaddingTop` | `10px` | 消息区顶部间距 |
| `--LARK_IM_WV_EmojiPanelWidth` | `420px` | 表情面板宽度 |

---

## 3. 业务区域 × Selector 热路径精细清单

> **通用性标注说明**：
> - **Web+PC 通用**：网页版实测存在，且在 PC `8.9.2` `messenger.asar` 中交叉验证命中。
> - **仅 Web 壳**：仅存在于网页版框架，PC 端由原生外壳或独立 ASAR 承载。
> - **避坑提示**：凡形如 `._046df368`、`.bd927b40` 的 7~8 位十六进制类名均为 CSS Modules 构建哈希，**版本升级即失效，禁止作为主题 Selector**。

### 区域 A：左侧主导航栏 & 全局搜索框

| 业务位置 | 网页版 Selector | PC 端对应情况 | 定制策略 |
|---|---|---|---|
| 主导航栏整体 | `.appNavbar` | **PC 原生外壳（Aha）渲染，无对应 Web DOM** | 仅 Web 有效；PC 端需在飞书设置中切换最贴近主题色调的官方内置皮肤 |
| 导航栏头像 / `+` 快捷按钮 | `.appNavbar-navHeader` / `.navHeader_avatarContainer` / `.quick-jump-enter` | PC 原生外壳 | 同上 |
| 导航栏搜索入口 | `.appNavbar-search-input-wrapper` > `.appNavbar-search-input` | PC 原生顶栏；展开后的命令栏位于 `search.asar` → `search-command-bar` | 如需定制 PC 搜索面板，需单独给 `webcontent/search.asar` 的 `search-command-bar` 加 patch |
| 导航菜单项 / 激活项 | `.navbarMenu` / `.navbarMenu.navbarMenu_active` | PC 原生外壳 | 仅 Web 有效 |
| 导航未读红点 | `.navbarMenu-badge .ud__badge-red-filled` | PC 原生外壳 | 仅 Web 有效 |

---

### 区域 B：左侧会话列表（Feed Panel）

- **PC 所属 ASAR**：`webcontent/messenger.asar`
- **PC 入口 Subject**：`messenger`（实操可用 `runtime~messenger` 或 `messenger~6`，同一 WebView）
- **根容器**：Web 为 `.page-view-messenger #root-messenger > .windows`；PC 直接为该 WebView 的 `body > ... > .windows`

| 业务位置 | 推荐稳定 Selector | 原始关联样式 / 令牌 | 通用性 | 说明与避坑 |
|---|---|---|---|---|
| Feed 外层底色容器 | `.windows > div > div[style]` / `body` | `--imtoken-feed-bg-body`、`--bg-body` | Web+PC 通用 | 如需做背景图/透明玻璃，需把 `.windows > div > div[style]` 设为 `background-color: transparent !important` |
| Feed 顶部标题栏菜单按钮 | `.a11y_feed_header_menu_button` | `.ud__button--icon`、`--icon-n2` | Web+PC 通用 | 标题栏容器本身是哈希类（Web 实测 `._79e103ba`），建议靠 `--bg-body` / `--text-title` 统一控制 |
| 顶部快捷置顶头像栏 | `[role="region"][aria-label="scrollable content"] .simplebar-content` | `--imtoken-feed-topitem-bg-default`、`--bg-body` | Web+PC 通用 | 边缘渐变使用 `--udtoken-component-bg-left/right-mask` |
| 会话虚拟滚动列表 | `.lark_feedMainList.scroller`（或 `.a11y_feed_main_list`） | 滚动条：`rgba(var(--N900-raw), calc(var(--N900-SA) * .3))` | Web+PC 通用 | 定制滚动条请用 `.windows .lark_feedMainList.scroller::-webkit-scrollbar-thumb` |
| 单条会话卡片（通用） | `.a11y_feed_card_item`（外层带 `[data-feed-id]`） | `--fill-hover`、`--imtoken-feed-item-bg-press` | Web+PC 通用 | **严禁使用内层哈希类**；通过 `.a11y_feed_card_item` 定位最稳 |
| **当前选中会话卡片** | `.a11y_feed_card_item[data-feed-active="true"]` | 背景：`--imtoken-feed-fill-active`；文字：`--primary-content-default` | Web+PC 通用 | 飞书选中背景写在哈希类上，优先改 `--imtoken-feed-fill-active`，样式微调挂在 `[data-feed-active="true"]` 上 |
| 选中会话的标题文字 | `.a11y_feed_card_item[data-feed-active="true"] .a11y_feed_card_main div[style]` | `--text-title` / `--primary-content-default` | Web+PC 通用 | 已在 [wal-theme-pink.yaml](file:///C:/Users/guanz/projects/wal-theme-cake/wal-theme-pink.yaml) 验证生效 |
| 会话主体内容列（名称/时间/预览） | `.a11y_feed_card_main` | 标题 `--text-title`；摘要/时间 `--text-caption` | Web+PC 通用 | 适合统一设置会话列表字体与字色 |
| 会话头像与角标容器 | `.avatarWithBadge` > `.ud__avatar` | `--fill-img-mask` | Web+PC 通用 | 头像圆角/阴影/边框挂钩点 |
| 未读计数角标（红/灰静音） | `.ud__badge__badge.ud__badge-red-filled` / `.ud__badge__badge.ud__badge-neutral-filled` | `--colorful-red` / `--N500` | Web+PC 通用 | 红点与免打扰灰点区分清晰 |
| 机器人/外部标签 | `.a11y_feed_card_item .ud__tag`（如 `.ud__tag-yellow`） | `--udtoken-tag-*` | Web+PC 通用 | 适合柔和化或统一标签圆角/配色 |
| 二级分组侧栏（如有开启） | `.sideBarMenu` | `--imtoken-message-sidebar-group-bg` | PC 验证存在 | 未读角标状态受 `--imtoken-side-unread-bg-*` 控制 |

---

### 区域 C：右侧对话顶栏与标签页（Chat Header）

- **PC 所属 ASAR**：`webcontent/messenger.asar`
- **PC 入口 Subject**：`messenger-chat`（实操可用 `runtime~messenger-chat` 或 `messenger-chat~1`）

| 业务位置 | 推荐稳定 Selector | 原始关联样式 / 令牌 | 通用性 | 说明与避坑 |
|---|---|---|---|---|
| 聊天窗口最外层容器 | `.chatContainer_contentWrapper` | flex 容器 | Web+PC 通用 | 适合放置聊天区整体背景图/渐变（配合子容器透明） |
| **聊天顶栏外壳** | `.chatContainer__headerWrapper` | `background: rgba(var(--bg-content-base-raw), calc(var(--bg-content-base-SA) * .6)); position: relative;` | Web+PC 通用 | **重要**：顶栏底部分割线画在 `.chatContainer__headerWrapper:after`（`border-bottom: 1px solid var(--line-divider-default)`），设为 `position: unset !important` 或隐藏 `:after` 可去除底线 |
| 顶栏主行与头像 | `.chatWindow_tabHeader` / `.chatNewWindow_headerMain` / `.chatWindow_avatar` | — | Web+PC 通用 | 头像尺寸与间距调整 |
| **会话标题名** | `.chatWindow_chatName` | `--text-title` | Web+PC 通用 | 修改聊天标题字体、字重、字色的首选锚点 |
| 群成员数 / Pin 数元信息 | `.chatWindow_header_metas` | `--text-caption`、`--icon-n2` | Web+PC 通用 | 标题右侧小按钮/徽章 |
| 顶栏标签页条（消息/文件/Pin/云文档） | `.header-tabs-bar` | `--text-caption` | Web+PC 通用 | — |
| 单个标签 / **当前激活标签** | `.chat-tab-item` / `.chat-tab-item.chat-tab-active` | 激活态：`color: var(--primary-content-default); background-color: var(--fill-active);` | Web+PC 通用 | 改 `--primary-content-default` 与 `--fill-active` 即可同步换色 |
| 顶栏右侧操作图标组 | `.chatWindow_rightOperator .operatorIcon` | `color: var(--icon-n2)`；禁用 `--icon-disabled` | Web+PC 通用 | 搜索、通话、群成员、设置、更多等按钮 |

---

### 区域 D：右侧消息流与各类型消息（Message Stream）

- **PC 所属 ASAR**：`webcontent/messenger.asar`
- **PC 入口 Subject**：`messenger-chat`

#### D.1 画布、消息框架与气泡

| 业务位置 | 推荐稳定 Selector | 原始关联样式 / 令牌 | 通用性 | 说明与避坑 |
|---|---|---|---|---|
| **消息区整体主容器** | `.chatMainContent` | `background-color: var(--imtoken-message-bg-chat)` | Web+PC 通用 | 改纯色背景直接改 `--imtoken-message-bg-chat`；用背景图时设 `background: transparent !important` |
| 消息列表容器 / 滚动画布 | `.chatMessageContainer` > `.messageList` > `.scroller` | `contain: strict` | Web+PC 通用 | PC 端为 Light DOM；消息拖拽上传遮罩读 `--imtoken-message-bg-chat-raw` |
| 单条消息外包装 | `.messageItem-wrapper` / `.message-item` | 定位闪烁 `.messageItem-messageblink`（`--imtoken-message-bg-location`） | Web+PC 通用 | 区分消息类型的辅助类：`.message-self`、`.message-not-self`、`.message-item-first`、`.message-me-read`、`.text-card-message`、`.card-message`、`.file-message` |
| 发送者头像 | `.message-item .message-avatar` | `.larkc-avatar` | Web+PC 通用 | 连续同人消息无此节点 |
| 发送者信息栏（姓名 + 时间） | `.message-info` / `.message-info .message-info-name` / `.message-timestamp` | `--text-caption` / `--text-title` | Web+PC 通用 | 连续同人消息无 `.message-info`；仅组内首条 `.message-item-first` 包含 |
| **自己发送的消息气泡** | `.message-self .message-section-left` 或 `.MessageContextMenuTrigger--scene-chatSelfMessage` | `background-color: var(--imtoken-message-bg-bubbles-blue)` | Web+PC 通用 | **优先改 `--imtoken-message-bg-bubbles-blue`**；需要毛玻璃/渐变/阴影/圆角时用 `.MessageContextMenuTrigger--scene-chatSelfMessage`（支持 `backdrop-filter`） |
| **对方发送的消息气泡** | `.message-not-self .message-section-left` 或 `.MessageContextMenuTrigger--scene-chat` | `background-color: var(--imtoken-message-bg-bubbles-grey)` | Web+PC 通用 | **优先改 `--imtoken-message-bg-bubbles-grey`**；注意 `.MessageContextMenuTrigger--scene-chat` 也会匹配所有聊天消息右键容器，若只想改对方气泡需加 `.message-not-self` 前缀 |
| 自己消息纯文本 | `.MessageContextMenuTrigger--scene-chatSelfMessage span.text-only`（或 `.message-self .richTextContainer`） | `--text-title` | Web+PC 通用 | 深色/高饱和度自己气泡时，常需单独覆写文字颜色保证对比度 |
| 任意消息富文本内容 | `.richTextContainer` | `--text-title` | Web+PC 通用 | **统一修改聊天正文字体、字号、行高的最佳全局锚点** |
| `@提及`（普通 / `@我` / `@所有人`） | `.mention` / `.my-mention` / `.all-mention` | `.my-mention`: `color: var(--static-white); background-color: var(--text-link-normal)` | Web+PC 通用 | 改 `--text-link-normal` 会自动联动 `@提及` 与超链接 |
| 消息回复引用头 | `.message-header.reply-header` / `.reply-content` | `color: var(--N600)`；竖条 `rgba(var(--N500-raw), ...)` | Web+PC 通用 | 气泡内部顶部引用的原消息片段 |
| **表情回应胶囊（他人 / 自己）** | `.message-reactions .reaction-item` / `.message-self .reaction-item` / `.reaction-add-button` | 背景 `--imtoken-message-bg-reaction-grey` / `--imtoken-message-bg-reaction-blue`；字色 `--text-caption` | Web+PC 通用 | 默认圆角 `11px`；改两枚 `--imtoken-message-bg-reaction-*` 即可换肤 |
| 右侧已读回执与状态栏 | `.message-section-right` / `.readable-at.has-read .dot` | `--imtoken-message-icon-read`、`--imtoken-message-icon-unread` | Web+PC 通用 | 改 `--imtoken-message-icon-read` 可将默认青绿色已读圈改为与主题协调的灰/主色 |
| 悬停快捷操作栏 & 更多菜单 | `.message-toolbar-portal .message-menu` | `background: var(--bg-float); border: 1px solid var(--line-border-card); box-shadow: var(--shadow-s4-down)` | Web+PC 通用 | 悬停在消息上时动态挂载，视觉主要由 `--bg-float`、`--line-border-card`、`--icon-n2` 驱动 |

#### D.2 特殊消息类型（卡片 / 文件 / 语音 / Pin）

| 业务位置 | 推荐稳定 Selector | 原始关联样式 / 令牌 | 通用性 | 说明与避坑 |
|---|---|---|---|---|
| **通用/机器人卡片外框** | `.card-message.message-item .message-section-left` / `.universal-card-root` | `background-color: var(--bg-float)`；边框 `--imtoken-message-card-border` / `--line-border-card` | Web+PC 通用 | 卡片外层有 `.universal-card-root--hasBorder`、`--withBorderRadius`（8px） |
| 卡片彩色顶栏 | `.universal-card-header`（及 `--blue`、`--green`、`--orange`、`--red` 等修饰类） | `--udtoken-message-card-bg-{color}` / `--udtoken-message-card-text-{color}` | Web+PC 通用 | 改 `--udtoken-message-card-bg-blue` 与 `-text-blue` 可一键主题化蓝头机器人卡片 |
| 卡片正文 / Markdown / 字段 / 按钮 / 分割线 / 备注 | `.universal-card-body` / `.universal-card-markdown` / `.universal-card-div` / `.universal-card-action` / `.universal-card-hr` / `.universal-card-note` | `gap: 12px; padding: 12px;` | Web+PC 通用 | 结构改造（如 Jira Agent 精简 Mod）的核心挂钩点 |
| 文件消息卡片 | `.file-message.message-self .message-section-left` / `.messageFile_filename` / `.messageFile_fileSize` | 背景 `--bg-body`；文件名 `--text-title`；大小 `--text-caption` | Web+PC 通用 | 文件卡片默认用 `--bg-body` 而非气泡色 |
| 语音消息 | `.message-self .message-audio.message-audio-new` / `.message-audio` | `--imtoken-message-bg-audio-blue/grey`、`--imtoken-message-icon-voice-*` | Web+PC 通用 | — |
| 折叠超长消息遮罩 & 展开按钮 | `.height-limit-cut-modal` / `.message-content .height-limit-btn` | 渐变到 `--imtoken-message-bg-bubbles-blue/grey`；按钮 `--imtoken-add-menu-icon-bg` | Web+PC 通用 | 若用 `styleOverridesBySelector` 硬改了气泡色而未改 `--imtoken-message-bg-bubbles-*`，长消息底部渐隐遮罩会出现色差 |

#### D.3 通用卡片的两种正文组件

网页版实测的两张卡片在 `.message-item .universal-card-body` 下都用 `span.universal-card-text` 显示正文，但父级组件不同。Windows 飞书 8.13.0.30 的 `messenger.asar` 样式表中也能找到两套规则。

| 正文类型 | 从卡片主体到正文的路径 | 网页版默认字号 / 行高 |
|---|---|---|
| 普通文本 | `.universal-card-div > .universal-card-div__content > .universal-card-div__text > .universal-card-text` | 14px / 22.4px |
| Markdown | `.universal-card-markdown > .universal-card-markdown__children_wrapper > .universal-card-text` | 14px / 22px |

只覆盖 `.universal-card-markdown` 会漏掉普通文本。回复标记 `.is-reply` 描述消息关系，不能用来判断正文类型。[果冻 Jelly](../examples/wal-theme-jelly.yaml) 在卡片主体内用 `:is(.universal-card-div__text, .universal-card-markdown)` 设置两种正文容器的圆体、字号和行高，排除标题、操作区、按钮与备注中的同类组件。避免直接放大所有 `.universal-card-text`，以免连带改变这些区域的字号。

#### D.4 通用卡片的主标题

网页版实测的两张蓝色卡片中，`.universal-card-header` 和 `.universal-card-body` 是兄弟元素。顶栏通过内联样式引用 `--udtoken-message-card-bg-blue` 和 `--udtoken-message-card-text-blue`，即使没有 `.universal-card-header--blue` 类也能跟随主题变色。

主标题的 `.universal-card-header__text-title > .universal-card-text` 自带内联的 16px 字号和 24px 行高。正文放大到 16px 后，标题即使继承了圆体也会和正文等大。Jelly 在主标题容器设置 18px 粗体，直接子元素用 `font-size: inherit !important` 覆盖内联字号。这样容器和文字的字体度量一致，多行标题也能保持每行 24px，保留飞书的两行或四行截断规则。副标题和标签有各自的容器，无需一起放大。

---

### 区域 E：底部输入框与发送工具栏（Composer / Editor）

- **PC 所属 ASAR**：`webcontent/messenger.asar`
- **PC 入口 Subject**：`messenger-chat`

| 业务位置 | 推荐稳定 Selector | 原始关联样式 / 令牌 | 通用性 | 说明与避坑 |
|---|---|---|---|---|
| 输入区外容器 | `.chatEditor`（含 `.chatEditorMargin`） > `.chatEditorContainer` | 拖拽高亮框 `border: 2px solid var(--B100)` | Web+PC 通用 | 控制输入区外边距与整体布局 |
| **输入框卡片主体** | `.lark__editor--default`（聊天态含 `.lark__editor--chat.lark__editor--new.lark__editor--simple`） | 默认边框 `1px solid var(--line-divider-default)`，圆角 `8px` | Web+PC 通用 | **修改输入框背景色、圆角、毛玻璃、字体的核心锚点** |
| **输入框聚焦态** | `.chatEditor .lark__editor--chat.lark__editor--focus` | `border: 1px solid var(--N400)` | Web+PC 通用 | 定制聚焦描边发光色（如主题主色边框）的绝佳位置 |
| 可编辑正文区 & 占位符 | `.editor-kit-container.innerdocbody` / `.editor__custom--placeholder-content` | 光标/正文 `--text-title`；占位 `--text-placeholder` | Web+PC 通用 | 输入文字的字体和颜色可在此与 `.richTextContainer` 保持一致 |
| 工具栏与功能图标 | `.lark__editor--footer` > `.lark__editor--toolbar` > `.toolbar-item` | `.ud__button--icon`、`--icon-n2` | Web+PC 通用 | 富文本切换、表情、`@`、更多、全屏展开等按钮 |
| **发送按钮（单行简洁态）** | `.lark__editor--footer .submit__button` | 左侧竖线 `--line-divider-default`；默认填充 `.send__button--d { fill: var(--icon-n2) }` | Web+PC 通用 | 飞书新版默认简洁输入框使用 `.submit__button` |
| **发送按钮组（展开富文本态）** | `.submit-button-group` / `.submit-button-group button svg path` | `--primary-fill-default` / `--primary-content-default` | Web+PC 通用 | 多行/富文本编辑器展开时出现（[wal-theme-pink.yaml](file:///C:/Users/guanz/projects/wal-theme-cake/wal-theme-pink.yaml) 已使用）；建议同时覆盖 `.submit__button` 与 `.submit-button-group` |

---

### 区域 F：右侧抽屉与全局 Universe Design 浮层

- **PC 所属 ASAR**：聊天抽屉在 `messenger.asar`（`messenger-chat`）；独立弹窗在 `messenger-modals.asar` / `main-window.asar`

| 业务位置 | 推荐稳定 Selector | 原始关联样式 / 令牌 | 通用性 | 说明与避坑 |
|---|---|---|---|---|
| 聊天右侧抽屉（搜索/Pin/设置/话题） | `.lark-chat-right-box` > `.chatSidebar` > `.chatSidebar_sidebar` | `--bg-body`、`--line-divider-default` | Web+PC 通用 | 抽屉打开时位于右侧 `350px` 宽度区域，和聊天主窗共享 `messenger-chat` WebView |
| Popover 浮层与箭头 | `.ud__popover-content` / `.ud__popover__arrow` | `--bg-float`、`--line-border-card`、`--shadow-s4-down` | Web+PC 通用 | 改 `--bg-float` 和 `--line-border-card` 即可统一所有气泡浮层 |
| Tooltip 提示框 | `.ud__tooltip` / `[role="tooltip"]` | `--bg-tips` | Web+PC 通用 | — |
| 下拉菜单 / 右键菜单 | `.ud__menu` / `.message-toolbar-portal .message-menu` | `--bg-float`、`--fill-hover`、`--text-title` | Web+PC 通用 | — |
| 滚动条（全局） | `::-webkit-scrollbar-thumb` / `::-webkit-scrollbar-track` | `rgba(var(--N900-raw), calc(var(--N900-SA) * .3))` | Web+PC 通用 | 推荐通过 `--N900-raw` 或显式 `::-webkit-scrollbar-thumb` 美化 |

---

### 区域 G：左上角自己头像弹出的个人/租户菜单（Self Avatar Popover）

- **网页版挂载位置**：`body > .larklet-modal-container` > `#root-ternantCardModal` > `.tenantUserCardContainer` > `.tenantUserCard`（Light DOM）
- **PC 所属 ASAR & Subject**：`webcontent/main-window.asar` → `subject: ternantCardModal`（**注意官方目录拼写就是 `ternantCardModal`，多一个 `r`**；单 JS，直接 `kind: main-script`；`styleSheets[0]` 为 `theme.css`）

| 业务位置 | 推荐稳定 Selector | 原始关联样式 / 令牌 | 通用性 | 说明与避坑 |
|---|---|---|---|---|
| 卡片根容器 & 背景遮罩 | `.tenantUserCard` / `.tenantUserCardContainer` / `.tenantUserCardBg` | 宽 `320px`，背景 `--bg-float` | Web+PC 通用 | 整体弹窗圆角、阴影、毛玻璃挂钩点 |
| 顶部个人信息区 | `.tenantUserCard_header` > `.tenantUserCard_profile` | `color: var(--text-title)` | Web+PC 通用 | 包含头像 + 姓名 + 租户/企业认证标签 |
| 头像 & 姓名 & 企业名 | `.tenantUserCard_avatar` / `.tenantUserCard_name` / `.tenantUserCard_company` | 姓名 `--text-title`；企业名 `--text-caption` | Web+PC 通用 | 认证标识使用 `.certification-tag.ud__tag-turquoise` |
| 个人状态与签名行 | `.tenantUserCard_customStatus` / `.tenantUserCard_customStatus_add` / `.tenantUserCard_user-description-container` | 按钮字色 `--text-caption`；图标 `--icon-n2` | Web+PC 通用 | 添加个人状态按钮与个人签名预览器 `.larkw-user-description` |
| **菜单项列表（含「设置」入口）** | `.tenantUserCard_links` > `.tenantUserCard_link` | 高 `38px`；字色 `--text-title`；`:hover { background: var(--fill-hover); border-radius: 6px }` | Web+PC 通用 | 首项带 `.tenantUserCard_personalProfileLink`；外链图标 `.tenantUserCard_link_icon`；红点 `.team-conversion-badge .ud__badge-red-filled` |

---

### 区域 H：点击头像后的个人信息资料卡 & 完整个人页（User Profile Card / Page）

- **网页版挂载位置**：`body > .larklet-modal-container` > `#root-userCardModal` > `.larkw-userprofile__manager` > `.larkw-userprofile__profile`（Light DOM）
- **PC 所属 ASAR & Subject**：
  - 点击头像资料卡弹窗：`webcontent/main-window.asar` → `subject: userCardModal`（单 JS，直接 `kind: main-script`；同包内还包含 AI 助手资料卡 `.larkw-myAiProfile__profile`）
  - 完整个人主页：`webcontent/main-window.asar` → `subject: userPageModal`（弹窗态） / `userPageTab`（独立标签页态）

| 业务位置 | 推荐稳定 Selector | 原始关联样式 / 令牌 | 通用性 | 说明与避坑 |
|---|---|---|---|---|
| **资料卡主体外框** | `.larkw-userprofile__profile`（AI 卡为 `.larkw-myAiProfile__profile`） | `width: 320px; height: 520px; background: var(--bg-float); border-radius: 8px;` | Web+PC 通用 | 改 `--bg-float` 即可一键统一底色 |
| 顶部封面头图 & 渐变蒙层 | `.larkw-userprofile__profile__header` > `.larkw-userprofile__profile__cover-image` / `.larkw-userprofile__profile__cover-mask` | 默认底色 `--static-white`；蒙层 `linear-gradient(180deg, rgba(0,0,0,.16), rgba(0,0,0,.04))` | Web+PC 通用 | 高 `136px`；顶部操作按钮 `.larkw-userprofile__profile__top-button` |
| 滚动吸顶顶栏 | `.larkw-userprofile__profile__shrink-header`（吸顶态 `.larkw-userprofile__profile--shrink .larkw-userprofile__profile__shrink-header`） | 吸顶态背景 `var(--bg-float)` | Web+PC 通用 | 向下滚动资料字段时渐显 |
| 头像悬浮容器 & 描边 | `.larkw-userprofile__profile__avatar-container` / `.larkw-userprofile__profile__avatar-placeholder` | 容器背景 `--bg-body-overlay`；外描边 `3px solid var(--bg-body)` | Web+PC 通用 | `96x96`，压在封面与正文交界处（`top: -48px`） |
| 用户名 / 备注名 & 状态按钮 | `.larkw-userprofile__profile__alias-or-username` / `.larkw-userprofile__profile__custom-status` | `font-size: 22px; font-weight: 600; color: var(--text-title)` | Web+PC 通用 | 个人签名区 `.larkw-userprofile__profile__user-description` |
| **CTA 快捷按钮行（发消息/语音/视频）** | `.larkw-userprofile__profile__cta-buttons` > `.larkw-userprofile__profile__cta-button` | 背景 `--imtoken-profile-bg-normal`（`:hover` `-hover` / `:active` `-press`）；图标 `--imtoken-profile-icon-normal`；文字 `--imtoken-profile-text-normal` | Web+PC 通用 | 高 `42px`，圆角 `10px`；**优先通过 `--imtoken-profile-*` 5 个专属令牌换肤** |
| **资料字段区（部门/邮箱/电话等）** | `.larkw-userprofile__profile__fields-container` > `.larkw-userprofile__profile__fields` | 滚动条：`rgba(var(--N900-raw), 30%)`（hover `60%`） | Web+PC 通用 | 字段名 `.larkw-userprofile__profile__field__label`（`--text-caption`）、图标 `.field__label-icon`（`--icon-n2`）、字段值 `.larkw-userprofile__profile__field__value`（`--text-title`）、链接值 `.larkw-userprofile__profile__link-field__link`（`--text-link-normal` / `-hover`） |

---

### 区域 I：设置页（Settings Page）

- **网页版路由与挂载**：`https://chuanyuapp.feishu.cn/next/messenger/setting`，挂载在 `#root-setting-nav-application` > `.page-setting-new.web` > `.setting`（Light DOM；注意 `body` 类名切换为 `.lark-web.lark-banner-showed.ui4.windows.i18n-zh`）
- **PC 所属 ASAR & Subject**：`webcontent/setting.asar` → `subject: setting`（单 JS，直接 `kind: main-script`；`styleSheets[0]` 为 `theme.css`）
- **Web vs PC 差异**：网页版仅 6 个分类（账号与安全、语言与时间、效率、通知、任务、关于），**无外观/皮肤设置项且无 `.ud__switch` 开关**；PC 版额外包含**通用/外观/深色模式/皮肤预览卡**（`.skin-user` / `.skin__item` / `.appear__item-cover--*`）及 `.ud__switch`。

| 业务位置 | 推荐稳定 Selector | 原始关联样式 / 令牌 | 通用性 | 说明与避坑 |
|---|---|---|---|---|
| **设置页整体外壳** | `.page-setting-new .setting` | `color: var(--text-title); background-color: var(--bg-body)` | Web+PC 通用 | — |
| **设置页顶栏 & 关闭按钮** | `.page-setting-new .setting-header` / `.setting-title` / `.close-setting-icon svg` | 顶栏背景 `var(--bg-sub-navigation)`，底线 `1px solid var(--line-divider-default)`；关闭图标 `var(--icon-n1)` | Web+PC 通用 | 高 `54px`；顶栏与左侧菜单共享 `--bg-sub-navigation` |
| **左侧分类导航栏** | `.page-setting-new .setting-content .left-frame` | `width: 240px; background-color: var(--bg-sub-navigation)` | Web+PC 通用 | **改 `--bg-sub-navigation` 可同时统一设置顶栏与左侧导航底色** |
| 左侧导航项（常态 / 悬停 / **选中**） | `.page-setting-new .setting-content .card.sidebarCard`（悬停 `:hover`；选中 `.card.choose`） | `:hover { background-color: var(--fill-hover) }`；`.card.choose { background-color: var(--fill-active); color: var(--primary-content-default) }`；选中图标 `.card.choose .sidebarCard_icon svg { color: var(--primary-content-default) }` | Web+PC 通用 | 各分类具语义类：`.account`、`.language`、`.efficiency`、`.notification`、`.todo`、`.about`（PC 另有通用/外观等） |
| **右侧配置内容区** | `.page-setting-new .setting-content .right-frame` > `.right` > `.all-setting` | `background-color: var(--bg-body)` | Web+PC 通用 | 包含多个 `.setting-section` 分组块与 `.setting-section-blank` 间距 |
| 设置项标题 / 链接 / 提示 | `.setting-section .first-title` / `.setting-section .title` / `.setting-section .link-text` | 链接 `var(--text-link-normal)`（hover `--text-link-hover`） | Web+PC 通用 | 账号信息行：`.user-info` > `.user-avatar` + `.user-name` |
| 下拉选择框 / 输入框 | `.setting-select` / `.setting-input`（`.ud__select__selector`） | `background-color: var(--bg-body)`；边框 `--line-border-component` | Web+PC 通用 | 宽 `504px`，高 `32px` |
| 复选框 / 单选框 / 开关 / 按钮 | `.ud__checkbox` / `.ud__radio`（`.ud__radio__wrapper--checked`） / `.ud__switch` / `.ud__button` | 选中态由 `--primary-fill-default` 驱动；开关底色 `--line-border-component` | Web+PC 通用（`.ud__switch` 主要在 PC） | 改 `--primary-fill-default` 会自动让所有复选框/单选框/开关统一换色 |
| PC 专属：外观与皮肤预览卡 | `.skin-user` > `.skin__item` / `.appear__item-cover--{light,dark}` | `border: 1px solid var(--line-border-card); border-radius: 6px` | 仅 PC | PC 外观设置里的浅/深色与皮肤缩略图卡片 |

---

### 区域 J：全局搜索命令栏（`Ctrl+K` Search Overlay）

- **网页版挂载位置**：`body > .larklet-modal-container` > `#root-search-command-bar` > `.serp-container.modal`（Light DOM）
- **PC 所属 ASAR & Subject**：`webcontent/search.asar` → `subject: search-command-bar`（单 JS，直接 `kind: main-script`；`styleSheets[0]` 为 `global_with_bg.css`）

| 业务位置 | 推荐稳定 Selector | 原始关联样式 / 令牌 | 通用性 | 说明与避坑 |
|---|---|---|---|---|
| **搜索弹窗主容器** | `.serp-container` / `.serp-container.modal` | `background-color: var(--bg-content-base)`；弹窗态 `border: 1px solid var(--line-border-card); border-radius: 12px` | Web+PC 通用 | — |
| 搜索顶部导航与输入区 | `.serp-nav` > `.serp-nav-header` > `.serp-search-bar` / `.search-editor-focus` | `.serp-nav { background-color: var(--bg-body); box-shadow: var(--shadow-s1-down) }` | Web+PC 通用 | `.serp-search-bar` 附带哈希类，建议仅锚定 `.serp-search-bar` 和 `.search-editor-focus` |
| 分类标签与筛选胶囊 | `.search-tabs-container-v2.serp-tabs` / `.search-active-tab` / `.serp-tabs .capsule-filter-button` | 激活 Tab 底色 `--bg-body`；筛选胶囊 `rgba(var(--N900-raw), calc(var(--N900-SA) * .05))`，hover `--fill-hover` | Web+PC 通用 | — |
| 搜索命中高亮与操作按钮 | `--searchtoken-serp-highlight-fill` / `--searchtoken-serp-highlight-text` / `--searchtoken-application-btn-fill-pri-normal` | 浅色高亮黄 `rgba(252,223,126,.65)` / 深色 `rgba(99,71,15,.65)` | Web+PC 通用 | 建议直接通过 `--searchtoken-*` 令牌微调搜索高亮 |

---

## 4. 主题设计落地方法论与 YAML 标准骨架

### 4.1 推荐三层定制策略

1. **第一层（80% 覆盖率，最抗版本更新）：`colorOverrides`**
   - 优先统一替换：画布背景（`--bg-body`、`--bg-content-base` + `-raw`、`--bg-float`、`--imtoken-message-bg-chat` + `-raw`）、文字与图标（`--text-title`、`--text-caption`、`--text-placeholder`、`--icon-n1/n2`）、边框分割线（`--line-divider-default`、`--line-border-card`、`--N400`）、品牌主色（`--primary-content-default`、`--primary-fill-default`、`--text-link-normal`、`--colorful-blue`、`--fill-active`、`--fill-hover`）、气泡与回应（`--imtoken-message-bg-bubbles-blue/grey`、`--imtoken-message-bg-reaction-blue/grey`、`--imtoken-message-icon-read`、`--imtoken-feed-fill-active`）、蓝色卡片头（`--udtoken-message-card-bg-blue`、`--udtoken-message-card-text-blue`）。
   - **重要**：因为左侧列表与右侧聊天窗相互隔离，**基础色板和品牌主色需同时写在 `messenger` 和 `messenger-chat` 两个 patch 的 `colorOverrides` 中**。

2. **第二层（质感与差异化，15%）：`styleOverridesBySelector`**
   - 仅用于 CSS 变量无法表达的视觉特征：**自定义字体族、圆角、阴影、边框发光、毛玻璃（`backdrop-filter`）、渐变背景、去掉顶栏分割线、输入框聚焦态定制**。
   - 先检查计算样式，仅在需要覆盖内联样式或已有强制规则时使用 `!important`。
   - 只使用第 3 节中标注为「稳定」的语义类名或 `data-*` / `a11y_*` 属性选择器，严禁依赖 CSS Modules 随机哈希类名。

3. **第三层（高级行为 / 暗黑自适应 / 布局改造，5%）：`customScript`**
   - 使用独立防重入标志（如 `if (window.__walMyThemeLoaded) return; window.__walMyThemeLoaded = true;`），避免被重复执行或与其他 Mod（如 `wal-theme-jira-agent`）冲突。
   - 如需支持**随系统浅/深色自动切换**，可在 `customScript` 中监听 `matchMedia('(prefers-color-scheme: dark)')` 动态写入对应一套 CSS 变量，取代写死的 `colorOverrides`。

### 4.2 标准双 WebView 主题 YAML 骨架

```yaml
id: wal-theme-template
name: 自定义主题模板
description: 覆盖 PC 飞书左侧会话列表与右侧聊天窗口的双 WebView 标准骨架
author: your-name
asarPatches:
  'webcontent/messenger.asar':
    # ==========================================
    # WebView 1: 左侧会话列表 (Feed Panel)
    # 注: 8.9.2 中 runtime~messenger 与 messenger~6 均属于 messenger/zh-CN.html
    # ==========================================
    - subject: messenger~6
      description: 左侧会话列表
      kind: main-script
      enableDevTools: false
      colorOverrides:
        # 画布与基础文字
        '--bg-body': '#ffffff'
        '--bg-float': '#ffffff'
        '--text-title': '#1f2329'
        '--text-caption': '#646a73'
        '--icon-n2': '#646a73'
        '--line-divider-default': 'rgba(31, 35, 41, 0.12)'
        '--fill-hover': 'rgba(31, 35, 41, 0.05)'
        '--fill-active': '#e8f0fe'
        # 品牌主色
        '--primary-content-default': '#1456f0'
        '--primary-fill-default': '#1456f0'
        '--text-link-normal': '#1456f0'
        '--colorful-blue': '#336df4'
        # Feed 专属激活/置顶色
        '--imtoken-feed-bg-body': '#ffffff'
        '--imtoken-feed-fill-active': 'rgba(20, 86, 240, 0.12)'
        '--imtoken-feed-text-pri-selected': '#1456f0'
        '--imtoken-feed-topitem-bg-default': '#f2f3f5'
        '--imtoken-feed-topitem-bg-hover': '#e8e9eb'
      styleOverridesBySelector:
        '.a11y_feed_card_item[data-feed-active="true"] .a11y_feed_card_main div[style]':
          font-weight: '600 !important'

    # ==========================================
    # WebView 2: 右侧聊天窗口 (Chat Panel + 输入框 + 右侧抽屉)
    # 注: 8.9.2 中 runtime~messenger-chat 与 messenger-chat~1 均属于 messenger-chat/zh-CN.html
    # ==========================================
    - subject: messenger-chat~1
      description: 右侧对话窗口
      kind: main-script
      enableDevTools: false
      colorOverrides:
        # 画布与顶栏（同步 -raw 避免半透明顶栏/遮罩偏色）
        '--bg-body': '#ffffff'
        '--bg-content-base': '#f8f9fa'
        '--bg-content-base-raw': '248, 249, 250'
        '--bg-float': '#ffffff'
        '--imtoken-message-bg-chat': '#fcfcfc'
        '--imtoken-message-bg-chat-raw': '252, 252, 252'
        # 文字、图标、分割线
        '--text-title': '#1f2329'
        '--text-caption': '#646a73'
        '--text-placeholder': '#8f959e'
        '--icon-n2': '#646a73'
        '--line-divider-default': 'rgba(31, 35, 41, 0.12)'
        '--line-border-card': '#dee0e3'
        '--N400': '#bbbfc4'
        # 品牌主色 & 选区
        '--primary-content-default': '#1456f0'
        '--primary-fill-default': '#1456f0'
        '--text-link-normal': '#1456f0'
        '--colorful-blue': '#336df4'
        '--fill-hover': 'rgba(31, 35, 41, 0.05)'
        '--fill-active': '#e8f0fe'
        '--bg-text-selection': 'rgba(20, 86, 240, 0.25)'
        # 双方气泡 & 回应 & 已读 & 蓝头卡片
        '--imtoken-message-bg-bubbles-blue': '#d1e3ff'
        '--imtoken-message-bg-bubbles-grey': '#ebeced'
        '--imtoken-message-bg-reaction-blue': 'rgba(20, 86, 240, 0.15)'
        '--imtoken-message-bg-reaction-grey': 'rgba(31, 35, 41, 0.05)'
        '--imtoken-message-icon-read': '#10a893'
        '--udtoken-message-card-bg-blue': '#e0e9ff'
        '--udtoken-message-card-text-blue': '#1456f0'
      styleOverridesBySelector:
        '.chatWindow_chatName':
          font-weight: '600 !important'
        '.richTextContainer':
          line-height: '1.6 !important'
        '.chatEditor .lark__editor--chat.lark__editor--focus':
          border-color: 'var(--primary-content-default) !important'

  # ==========================================
  # 可选扩展 1: 设置页 (独立 ASAR / 独立 WebView)
  # ==========================================
  'webcontent/setting.asar':
    - subject: setting
      description: 设置页
      kind: main-script
      enableDevTools: false
      colorOverrides:
        '--bg-body': '#ffffff'
        '--bg-sub-navigation': '#f5f6f7'
        '--bg-float': '#ffffff'
        '--text-title': '#1f2329'
        '--text-caption': '#646a73'
        '--icon-n1': '#2b2f36'
        '--icon-n2': '#646a73'
        '--line-divider-default': 'rgba(31, 35, 41, 0.12)'
        '--line-border-card': '#dee0e3'
        '--fill-hover': 'rgba(31, 35, 41, 0.05)'
        '--fill-active': '#e8f0fe'
        '--primary-content-default': '#1456f0'
        '--primary-fill-default': '#1456f0'
        '--text-link-normal': '#1456f0'

  # ==========================================
  # 可选扩展 2: 左上角个人菜单 + 点击头像个人资料卡 (独立 ASAR)
  # ==========================================
  'webcontent/main-window.asar':
    - subject: ternantCardModal
      description: 左上角头像个人/租户菜单
      kind: main-script
      enableDevTools: false
      colorOverrides:
        '--bg-float': '#ffffff'
        '--text-title': '#1f2329'
        '--text-caption': '#646a73'
        '--icon-n2': '#646a73'
        '--fill-hover': 'rgba(31, 35, 41, 0.05)'
    - subject: userCardModal
      description: 点击头像个人信息资料卡
      kind: main-script
      enableDevTools: false
      colorOverrides:
        '--bg-float': '#ffffff'
        '--bg-body': '#ffffff'
        '--bg-body-overlay': '#f5f6f7'
        '--text-title': '#1f2329'
        '--text-caption': '#646a73'
        '--text-link-normal': '#1456f0'
        '--icon-n2': '#646a73'
        '--imtoken-profile-bg-normal': '#f5f6f7'
        '--imtoken-profile-bg-hover': '#eff0f1'
        '--imtoken-profile-bg-press': '#eff0f1'
        '--imtoken-profile-icon-normal': '#373c43'
        '--imtoken-profile-text-normal': '#2b2f36'

  # ==========================================
  # 可选扩展 3: 全局搜索命令栏 (独立 ASAR)
  # ==========================================
  'webcontent/search.asar':
    - subject: search-command-bar
      description: 全局搜索面板 (Ctrl+K)
      kind: main-script
      enableDevTools: false
      colorOverrides:
        '--bg-content-base': '#f8f9fa'
        '--bg-body': '#ffffff'
        '--bg-float': '#ffffff'
        '--text-title': '#1f2329'
        '--text-caption': '#646a73'
        '--line-border-card': '#dee0e3'
        '--fill-hover': 'rgba(31, 35, 41, 0.05)'
        '--primary-content-default': '#1456f0'
```
