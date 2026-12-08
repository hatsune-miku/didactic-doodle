import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

export type LarkSessionId = string

export interface SubmitPatchPayload {
  asarPath: string
  innerPath: string
  script: string
}

export interface SubmitMainScriptPatchPayload {
  asarPath: string
  subject: string
  script: string
}

export interface PickedTheme {
  /** YAML 未提供 id 时回退使用的标识（源文件名去扩展名）。 */
  suggestedId: string
  content: string
  /** 源 YAML 完整路径，用于检测源文件是否更新。 */
  sourcePath?: string | null
  /** 源 YAML 所在目录，供带本地服务的 Mod 解析相对脚本路径。 */
  sourceDir?: string | null
}

export interface ThemeSourceStatus {
  hasSource: boolean
  sourcePath?: string | null
  sourceNewer: boolean
  contentChanged: boolean
}

export interface ServiceRuntimeConfig {
  port: number
  token: string
  dataDir: string
}

export interface StartServiceRequest {
  modId: string
  command: string
  args: string[]
  cwd?: string
  env: Record<string, string>
  port?: number
  sourceDir?: string
}

export interface ServiceStatus {
  modId: string
  running: boolean
  pid?: number | null
  port: number
  dataDir: string
  startedAt?: number | null
  lastError?: string | null
  logs: string[]
}

export interface ServiceLogEvent {
  modId: string
  stream: string
  line: string
}

export interface LocalHttpResponse {
  status: number
  body: string
}

export interface PortOccupant {
  pid: number
  processName?: string | null
  commandLine?: string | null
}

export interface PortStatus {
  port: number
  inUse: boolean
  occupants: PortOccupant[]
}

export class LarkSession {
  private readonly id: LarkSessionId
  private readonly nativeBridge: NativeBridge

  constructor(id: LarkSessionId, nativeBridge: NativeBridge) {
    this.id = id
    this.nativeBridge = nativeBridge
  }

  submitPatch(payload: SubmitPatchPayload): Promise<void> {
    return this.nativeBridge.invokeLarkSession(this.id, 'submit_patch', [
      payload.asarPath,
      payload.innerPath,
      payload.script,
    ])
  }

  submitMainScriptPatch(payload: SubmitMainScriptPatchPayload): Promise<void> {
    return this.nativeBridge.invokeLarkSession(this.id, 'submit_main_script_patch', [
      payload.asarPath,
      payload.subject,
      payload.script,
    ])
  }

  applyPatches(): Promise<void> {
    return this.nativeBridge.invokeLarkSession(this.id, 'apply_patches', [])
  }

  async backupExists(path: string): Promise<boolean> {
    return (await this.nativeBridge.invokeLarkSession(this.id, 'backup_exists', [path])) === 'true'
  }

  restoreBackup(path: string): Promise<void> {
    return this.nativeBridge.invokeLarkSession(this.id, 'restore_backup', [path])
  }

  createBackup(path: string): Promise<void> {
    return this.nativeBridge.invokeLarkSession(this.id, 'create_backup', [path])
  }

  async findBackups(): Promise<string[]> {
    const raw = await this.nativeBridge.invokeLarkSession<string>(this.id, 'find_backups', [])
    return raw.split(',')
  }

  restoreAllBackups(): Promise<void> {
    return this.nativeBridge.invokeLarkSession(this.id, 'restore_all_backups', [])
  }

  close(): Promise<void> {
    return this.nativeBridge.closeLarkSession(this.id)
  }
}

export class NativeBridge {
  createLarkSession(): Promise<LarkSession> {
    return invoke<string>('create_lark_session').then((id) => new LarkSession(id, this))
  }

  closeLarkSession(id: LarkSessionId): Promise<void> {
    return invoke('close_lark_session', { id })
  }

  invokeLarkSession<T>(id: LarkSessionId, command: string, args: string[]): Promise<T> {
    return invoke<T>('invoke_lark_session', { id, command, args })
  }

  async withLarkSession<T>(callback: (session: LarkSession) => Promise<T>): Promise<T> {
    const session = await this.createLarkSession()
    try {
      return await callback(session)
    } finally {
      await session.close()
    }
  }

  isLarkRunning(): Promise<boolean> {
    return invoke<boolean>('is_lark_running')
  }

  killLark(): Promise<void> {
    return invoke('kill_lark')
  }

  waitUntilLarkEnded(): Promise<void> {
    return invoke('wait_until_lark_ended')
  }

  getLarkBasePath(): Promise<string> {
    return invoke<string>('get_lark_base_path')
  }

  launchLark(): Promise<void> {
    return invoke('launch_lark')
  }

  openLarkInstallDirectory(): Promise<void> {
    return invoke('open_lark_install_directory')
  }

  openDirectory(path: string): Promise<void> {
    return invoke('open_directory', { path })
  }

  getOrInitServiceConfig(modId: string, defaultPort?: number): Promise<ServiceRuntimeConfig> {
    return invoke<ServiceRuntimeConfig>('get_or_init_service_config', {
      modId,
      defaultPort: defaultPort ?? null,
    })
  }

  startModService(request: StartServiceRequest): Promise<ServiceStatus> {
    return invoke<ServiceStatus>('start_mod_service', { request })
  }

  stopModService(modId: string): Promise<void> {
    return invoke('stop_mod_service', { modId })
  }

  listModServices(): Promise<ServiceStatus[]> {
    return invoke<ServiceStatus[]>('list_mod_services')
  }

  checkModServicePort(modId: string, defaultPort?: number): Promise<PortStatus> {
    return invoke<PortStatus>('check_mod_service_port', {
      modId,
      defaultPort: defaultPort ?? null,
    })
  }

  releaseModServicePort(port: number, pids: number[]): Promise<number[]> {
    return invoke<number[]>('release_mod_service_port', { port, pids })
  }

  modServiceAdminRequest(modId: string, method: string, path: string, body?: string): Promise<LocalHttpResponse> {
    return invoke<LocalHttpResponse>('mod_service_admin_request', {
      modId,
      method,
      path,
      body: body ?? null,
    })
  }

  subscribeToServiceLogs(callback: (event: ServiceLogEvent) => void): ReturnType<typeof listen<ServiceLogEvent>> {
    return listen<ServiceLogEvent>('service-log', (event) => {
      callback(event.payload)
    })
  }

  subscribeToServiceStatus(callback: (modId: string) => void): ReturnType<typeof listen<string>> {
    return listen<string>('service-status-changed', (event) => {
      callback(event.payload)
    })
  }

  checkLarkWriteAccess(): Promise<void> {
    return invoke('check_lark_write_access')
  }

  openAppManagementSettings(): Promise<void> {
    return invoke('open_app_management_settings')
  }

  // 弹出文件选择框并读取选中 YAML 的内容（不写盘）。返回内容与回退 id；取消时返回 null。
  pickThemeFile(): Promise<PickedTheme | null> {
    return invoke<PickedTheme | null>('pick_theme_file')
  }

  checkThemeSource(
    modId: string,
    fileName: string,
    sourcePath?: string,
    sourceDir?: string
  ): Promise<ThemeSourceStatus> {
    return invoke<ThemeSourceStatus>('check_theme_source', {
      modId,
      fileName,
      sourcePath: sourcePath ?? null,
      sourceDir: sourceDir ?? null,
    })
  }

  readSourceThemeFile(sourcePath: string): Promise<PickedTheme> {
    return invoke<PickedTheme>('read_source_theme_file', { sourcePath })
  }

  // 按 id 派生文件名写入托管目录（同名覆盖），返回实际文件名。
  saveTheme(id: string, content: string): Promise<string> {
    return invoke<string>('save_theme', { id, content })
  }

  // 从托管目录新鲜读取一个主题文件。始终读盘，外部编辑后立即生效（绕开 webview 文件缓存）。
  readTheme(fileName: string): Promise<string> {
    return invoke<string>('read_theme', { fileName })
  }

  deleteTheme(fileName: string): Promise<void> {
    return invoke('delete_theme', { fileName })
  }

  readThemeManifest(): Promise<string> {
    return invoke<string>('read_theme_manifest')
  }

  writeThemeManifest(content: string): Promise<void> {
    return invoke('write_theme_manifest', { content })
  }

  subscribeToLogEvents(callback: (message: string) => void): ReturnType<typeof listen<string>> {
    return listen<string>('log-events', (event) => {
      callback(event.payload)
    })
  }
}

export function getAppVersion(): Promise<string> {
  return getVersion()
}

export const nativeBridge = new NativeBridge()
