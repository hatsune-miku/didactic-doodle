import { WalModServiceConfig, WalModServiceSettingField } from '../theme/types'

// WAL 与 Mod 本地服务之间的约定，见 docs/architecture/02-local-service-runtime.md。
// 这里不认识任何具体的 Mod：服务需要什么，由它的 YAML 声明；要告诉用户什么，由它的健康检查给出。

export interface ServiceNotice {
  tone: 'neutral' | 'warning' | 'danger'
  text: string
}

const NOTICE_TONES = ['neutral', 'warning', 'danger']
const MAX_NOTICES = 3

function parseObject(body: string): Record<string, unknown> {
  try {
    const data: unknown = JSON.parse(body)
    return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** 健康检查的路径。管理请求只发往服务自己的端口，所以声明里的地址和端口不使用。 */
export function healthPath(service: WalModServiceConfig): string | null {
  const match = /^https?:\/\/[^/]+(\/.*)$/.exec(service.healthUrl ?? '')
  return match ? match[1] : null
}

export function readNotices(body: string): ServiceNotice[] {
  const { notices } = parseObject(body)
  if (!Array.isArray(notices)) return []
  return notices
    .filter(
      (notice): notice is ServiceNotice =>
        NOTICE_TONES.includes(notice?.tone) && typeof notice.text === 'string' && notice.text.trim() !== ''
    )
    .slice(0, MAX_NOTICES)
}

/** YAML 由用户导入，声明不完整的设置项直接忽略。 */
export function settingFields(service: WalModServiceConfig): WalModServiceSettingField[] {
  const { settings } = service
  if (typeof settings?.api !== 'string' || !Array.isArray(settings.fields)) return []
  return settings.fields.filter((field) => typeof field?.key === 'string' && typeof field.label === 'string')
}

export function readSettings(body: string, fields: WalModServiceSettingField[]): Record<string, string> {
  const data = parseObject(body)
  return Object.fromEntries(fields.map(({ key }) => [key, typeof data[key] === 'string' ? data[key] : '']))
}

export function adminFailure(status: number): string {
  return status === 401
    ? '服务拒绝了 WAL 的管理请求（HTTP 401）。请把这个 Mod 更新到最新版本，再重启服务'
    : `HTTP ${status}`
}
