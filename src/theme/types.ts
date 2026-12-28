export interface WalAsarPatchBase {
  styleOverridesBySelector: Record<string, Record<string, string>>
  colorOverrides: Record<string, string>
  enableDevTools: boolean
  customScript?: string
  description?: string
}

export interface WalAsarPatchMainScript extends WalAsarPatchBase {
  kind: 'main-script'
  subject: string
}

export interface WalAsarPatchFile extends WalAsarPatchBase {
  kind: 'file'
  path: string
}

export type WalAsarPatch = WalAsarPatchMainScript | WalAsarPatchFile

/** 服务的一项文字设置，由 WAL 的服务面板代为读写。 */
export interface WalModServiceSettingField {
  /** 在设置接口返回的 JSON 对象里的键 */
  key: string
  label: string
  placeholder?: string
}

export interface WalModServiceConfig {
  /** 可执行命令，如 node / python / 可执行文件路径 */
  command: string
  /** 启动参数，支持占位符 ${port} ${token} ${dataDir} ${modDir} ${modId} */
  args?: string[]
  /** 工作目录，默认使用导入时的源目录 */
  cwd?: string
  /** 附加环境变量，值支持占位符 */
  env?: Record<string, string>
  /** 建议本地监听端口，不写时由 WAL 分配一个空闲端口并一直沿用 */
  port?: number
  /** 健康检查地址（支持 ${port}）。返回的 notices 会显示在服务面板上 */
  healthUrl?: string
  /** 随 WAL 启动且该 Mod 已启用时自动拉起，默认 true */
  autoStart?: boolean
  /** 可选：对外 Access Token 管理接口路径，如 /api/tokens */
  tokenApi?: string
  /** 可选：可写令牌能做的事，显示在生成令牌的选项里 */
  tokenWriteHint?: string
  /** 可选：服务设置。GET 返回以 key 为键的 JSON 对象，PUT 提交同样的对象 */
  settings?: { api: string; fields: WalModServiceSettingField[] }
  /** 可选：对外 MCP HTTP 端点路径，如 /mcp */
  mcpPath?: string
  /** 服务说明 */
  description?: string
}

export interface WalTheme {
  /** Mod 唯一标识。导入时同 id 直接覆盖；缺省时回退用源文件名。 */
  id?: string
  /** 显示名称。 */
  name?: string
  /** 描述。 */
  description?: string
  /** 作者。 */
  author?: string
  /** 可选：配套常驻本地服务声明。 */
  service?: WalModServiceConfig
  asarPatches: Record<string, WalAsarPatch[]>
}

/** Mod 库中的一条记录（持久化在 themes.json 的清单里）。 */
export interface ThemeEntry {
  /** 唯一标识：Mod YAML 的 id，缺省时回退源文件名。 */
  id: string
  /** 托管目录中的文件名（由 id 派生）。 */
  fileName: string
  /** 是否启用——启用的 Mod 会在应用时合并生效。 */
  enabled: boolean
  /** 源 YAML 完整路径，用于检测源文件更新并一键同步。 */
  sourcePath?: string
  /** 源 YAML 所在目录，供带本地服务的 Mod 解析 ${modDir}。 */
  sourceDir?: string
}

/** themes.json 的结构。数组顺序即优先级，顶部最高（冲突时覆盖下面的）。 */
export interface ThemeManifest {
  themes: ThemeEntry[]
}
