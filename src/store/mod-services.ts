import { create } from 'zustand'

import { useLogsStore } from './logs'
import { LibraryItem } from './theme-library'

import { PortOccupant, ServiceStatus, nativeBridge } from '../ports/bridge'

const MAX_CLIENT_LOGS = 200

export interface PortConflict {
  item: LibraryItem
  modId: string
  modName: string
  port: number
  occupants: PortOccupant[]
  busy: boolean
  error: string | null
}

interface ModServicesStore {
  statuses: Record<string, ServiceStatus>
  busyIds: Record<string, boolean>
  portConflict: PortConflict | null
  dismissedConflicts: Record<string, PortConflict>
  autoStarted: boolean
  eventsBound: boolean
  refresh: () => Promise<void>
  bindEvents: () => Promise<() => void>
  startForItem: (item: LibraryItem) => Promise<void>
  confirmReleasePort: () => Promise<void>
  cancelPortConflict: () => void
  stop: (modId: string) => Promise<void>
  restartForItem: (item: LibraryItem) => Promise<void>
  autoStartEnabled: (items: LibraryItem[]) => Promise<void>
}

function log(message: string) {
  useLogsStore.getState().add(message)
}

async function launchServiceDirect(
  item: LibraryItem,
  set: (partial: (state: ModServicesStore) => Partial<ModServicesStore>) => void
) {
  const svc = item.theme?.service
  if (!svc) {
    return
  }
  const modId = item.entry.id
  const status = await nativeBridge.startModService({
    modId,
    command: svc.command,
    args: svc.args ?? [],
    cwd: svc.cwd,
    env: svc.env ?? {},
    port: svc.port,
    sourceDir: item.entry.sourceDir,
  })
  set((state) => {
    const nextDismissed = { ...state.dismissedConflicts }
    delete nextDismissed[modId]
    return {
      statuses: { ...state.statuses, [modId]: status },
      dismissedConflicts: nextDismissed,
    }
  })
}

export const useModServicesStore = create<ModServicesStore>((set, get) => ({
  statuses: {},
  busyIds: {},
  portConflict: null,
  dismissedConflicts: {},
  autoStarted: false,
  eventsBound: false,

  async refresh() {
    try {
      const list = await nativeBridge.listModServices()
      const next: Record<string, ServiceStatus> = {}
      for (const s of list) {
        next[s.modId] = s
      }
      set({ statuses: next })
    } catch {}
  },

  async bindEvents() {
    if (get().eventsBound) {
      return () => {}
    }
    set({ eventsBound: true })
    const unlistenLog = await nativeBridge.subscribeToServiceLogs((evt) => {
      set((state) => {
        const prev = state.statuses[evt.modId]
        if (!prev) {
          return state
        }
        const nextLogs = [...prev.logs, evt.line].slice(-MAX_CLIENT_LOGS)
        return {
          statuses: {
            ...state.statuses,
            [evt.modId]: { ...prev, logs: nextLogs },
          },
        }
      })
    })
    const unlistenStatus = await nativeBridge.subscribeToServiceStatus(() => {
      get().refresh()
    })
    return () => {
      unlistenLog()
      unlistenStatus()
      set({ eventsBound: false })
    }
  },

  async startForItem(item) {
    const svc = item.theme?.service
    if (!svc) {
      return
    }
    const modId = item.entry.id
    const modName = item.theme?.name || modId
    set((state) => ({ busyIds: { ...state.busyIds, [modId]: true } }))
    try {
      const portStatus = await nativeBridge.checkModServicePort(modId, svc.port)
      if (portStatus.inUse) {
        const conflict: PortConflict = {
          item,
          modId,
          modName,
          port: portStatus.port,
          occupants: portStatus.occupants,
          busy: false,
          error: null,
        }
        log(`端口 ${portStatus.port} 已被占用，等待确认是否腾退 (${modName})`)
        set((state) => {
          const nextDismissed = { ...state.dismissedConflicts }
          delete nextDismissed[modId]
          return { portConflict: conflict, dismissedConflicts: nextDismissed }
        })
        return
      }
      await launchServiceDirect(item, set)
    } catch (error) {
      log(`启动服务失败 (${modId}): ${String(error)}`)
    } finally {
      set((state) => ({ busyIds: { ...state.busyIds, [modId]: false } }))
    }
  },

  async confirmReleasePort() {
    const conflict = get().portConflict
    if (!conflict || conflict.busy) {
      return
    }
    const { modId, modName, port, occupants, item } = conflict
    set((state) => ({
      busyIds: { ...state.busyIds, [modId]: true },
      portConflict: state.portConflict ? { ...state.portConflict, busy: true, error: null } : null,
    }))
    try {
      const pids = occupants.map((o) => o.pid)
      await nativeBridge.releaseModServicePort(port, pids)
      log(`已腾退端口 ${port}，正在启动 ${modName}`)
      set({ portConflict: null })
      await launchServiceDirect(item, set)
    } catch (error) {
      const message = String(error)
      log(`腾退端口 ${port} 失败 (${modName}): ${message}`)
      set((state) => ({
        portConflict: state.portConflict ? { ...state.portConflict, busy: false, error: message } : null,
      }))
    } finally {
      set((state) => ({ busyIds: { ...state.busyIds, [modId]: false } }))
    }
  },

  cancelPortConflict() {
    const conflict = get().portConflict
    if (!conflict || conflict.busy) {
      return
    }
    log(`已取消腾退端口 ${conflict.port} (${conflict.modName})`)
    set((state) => ({
      portConflict: null,
      dismissedConflicts: {
        ...state.dismissedConflicts,
        [conflict.modId]: { ...conflict, busy: false, error: null },
      },
    }))
  },

  async stop(modId) {
    set((state) => ({ busyIds: { ...state.busyIds, [modId]: true } }))
    try {
      await nativeBridge.stopModService(modId)
      await get().refresh()
    } catch (error) {
      log(`停止服务失败 (${modId}): ${String(error)}`)
    } finally {
      set((state) => ({ busyIds: { ...state.busyIds, [modId]: false } }))
    }
  },

  async restartForItem(item) {
    await get().stop(item.entry.id)
    await get().startForItem(item)
  },

  async autoStartEnabled(items) {
    if (get().autoStarted) {
      return
    }
    set({ autoStarted: true })
    await get().refresh()
    const current = get().statuses
    for (const item of items) {
      const svc = item.theme?.service
      if (!svc || !item.entry.enabled || svc.autoStart === false) {
        continue
      }
      if (current[item.entry.id]?.running) {
        continue
      }
      await get().startForItem(item)
    }
  },
}))
