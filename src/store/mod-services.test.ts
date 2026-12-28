import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useModServicesStore } from './mod-services'
import { LibraryItem } from './theme-library'

import { nativeBridge } from '../ports/bridge'

function makeServiceItem(id = 'sample-service', port = 18080): LibraryItem {
  return {
    entry: {
      id,
      fileName: `${id}.yaml`,
      enabled: true,
      sourceDir: '/tmp/sample',
    },
    theme: {
      id,
      name: 'Sample service',
      description: 'test',
      asarPatches: {},
      service: {
        command: 'node',
        args: ['server.mjs'],
        port,
        autoStart: true,
      },
    },
    parseError: false,
  }
}

describe('useModServicesStore port conflict flow', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    useModServicesStore.setState({
      statuses: {},
      busyIds: {},
      portConflict: null,
      dismissedConflicts: {},
      autoStarted: false,
      eventsBound: false,
    })
  })

  it('starts directly when target port is free', async () => {
    const checkSpy = vi.spyOn(nativeBridge, 'checkModServicePort').mockResolvedValue({
      port: 18080,
      inUse: false,
      occupants: [],
    })
    const startSpy = vi.spyOn(nativeBridge, 'startModService').mockResolvedValue({
      modId: 'sample-service',
      running: true,
      pid: 4200,
      port: 18080,
      dataDir: '/tmp/data',
      logs: [],
    })

    await useModServicesStore.getState().startForItem(makeServiceItem())

    expect(checkSpy).toHaveBeenCalledWith('sample-service', 18080)
    expect(startSpy).toHaveBeenCalledTimes(1)
    expect(useModServicesStore.getState().portConflict).toBeNull()
    expect(useModServicesStore.getState().statuses['sample-service']?.running).toBe(true)
  })

  it('opens confirmation dialog on port conflict and releases + starts after confirm', async () => {
    vi.spyOn(nativeBridge, 'checkModServicePort').mockResolvedValue({
      port: 18080,
      inUse: true,
      occupants: [{ pid: 8888, processName: 'node.exe', commandLine: 'node server.mjs' }],
    })
    const releaseSpy = vi.spyOn(nativeBridge, 'releaseModServicePort').mockResolvedValue([8888])
    const startSpy = vi.spyOn(nativeBridge, 'startModService').mockResolvedValue({
      modId: 'sample-service',
      running: true,
      pid: 9999,
      port: 18080,
      dataDir: '/tmp/data',
      logs: [],
    })

    await useModServicesStore.getState().startForItem(makeServiceItem())

    // Should NOT start before user confirms
    expect(startSpy).not.toHaveBeenCalled()
    expect(useModServicesStore.getState().portConflict?.port).toBe(18080)
    expect(useModServicesStore.getState().portConflict?.occupants[0]?.pid).toBe(8888)

    await useModServicesStore.getState().confirmReleasePort()

    expect(releaseSpy).toHaveBeenCalledWith(18080, [8888])
    expect(startSpy).toHaveBeenCalledTimes(1)
    expect(useModServicesStore.getState().portConflict).toBeNull()
    expect(useModServicesStore.getState().statuses['sample-service']?.pid).toBe(9999)
  })

  it('keeps dialog open with real error when port release fails, and records dismissed conflict on cancel', async () => {
    vi.spyOn(nativeBridge, 'checkModServicePort').mockResolvedValue({
      port: 18080,
      inUse: true,
      occupants: [{ pid: 7777, processName: 'node.exe', commandLine: 'node server.mjs' }],
    })
    vi.spyOn(nativeBridge, 'releaseModServicePort').mockRejectedValue(new Error('端口 18080 仍被占用'))
    const startSpy = vi.spyOn(nativeBridge, 'startModService')

    await useModServicesStore.getState().startForItem(makeServiceItem())
    await useModServicesStore.getState().confirmReleasePort()

    expect(startSpy).not.toHaveBeenCalled()
    expect(useModServicesStore.getState().portConflict?.error).toContain('端口 18080 仍被占用')
    expect(useModServicesStore.getState().portConflict?.busy).toBe(false)

    useModServicesStore.getState().cancelPortConflict()
    expect(useModServicesStore.getState().portConflict).toBeNull()
    expect(useModServicesStore.getState().dismissedConflicts['sample-service']?.port).toBe(18080)
  })
})
