import { describe, expect, it } from 'vitest'

import { adminFailure, healthPath, readNotices, readSettings, settingFields } from './mod-service'

const service = {
  command: 'node',
  healthUrl: 'http://127.0.0.1:${port}/status?brief=1',
  settings: {
    api: '/settings',
    fields: [
      { key: 'region', label: '区域' },
      { key: 'owner', label: '负责人' },
    ],
  },
}

describe('what a Mod declares about its service', () => {
  it('asks for the health path on the port WAL gave the service', () => {
    expect(healthPath(service)).toBe('/status?brief=1')
    expect(healthPath({ command: 'node' })).toBeNull()
    expect(healthPath({ command: 'node', healthUrl: 'http://127.0.0.1:${port}' })).toBeNull()
  })

  it('shows only well-formed notices', () => {
    const warning = { tone: 'warning', text: '需要更新' }
    expect(
      readNotices(JSON.stringify({ notices: [warning, { tone: 'loud', text: 'x' }, null, { tone: 'neutral' }] }))
    ).toEqual([warning])
    expect(readNotices(JSON.stringify({ notices: Array(9).fill(warning) }))).toHaveLength(3)
    for (const body of ['', 'not json', '[]', '{"notices":"x"}', '{"ok":true}']) expect(readNotices(body)).toEqual([])
  })

  it('reads the declared settings and nothing else', () => {
    const fields = settingFields(service)
    expect(readSettings('{"region":"cn","owner":3,"secret":"x"}', fields)).toEqual({ region: 'cn', owner: '' })
  })

  it('ignores settings a YAML declares incompletely', () => {
    expect(settingFields({ command: 'node' })).toEqual([])
    const broken = { command: 'node', settings: { api: '/settings', fields: [{ key: 'a' }, null] } }
    expect(settingFields(broken as never)).toEqual([])
    expect(settingFields({ command: 'node', settings: { fields: [] } } as never)).toEqual([])
  })

  it('says what to do when the service does not take the management token', () => {
    expect(adminFailure(401)).toContain('更新')
    expect(adminFailure(500)).toBe('HTTP 500')
  })
})
