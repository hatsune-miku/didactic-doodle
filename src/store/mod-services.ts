import { create } from 'zustand'

import { useLogsStore } from './logs'
import { LibraryItem } from './theme-library'

import { ServiceStatus, nativeBridge } from '../ports/bridge'

const MAX_CLIENT_LOGS = 200

interface ModServicesStore {
  statuses: Record<string, ServiceStatus>
  busyIds: Record<string, boolean>
  autoStarted: boolean
  eventsBound: boolean
  refresh: () => Promise<void>
  bindEvents: () => Promise<() => void>
  startForItem: (item: LibraryItem) => Promise<void>
  stop: (modId: string) => Promise<void>
  restartForItem: (item: LibraryItem) => Promise<void>
  autoStartEnabled: (items: LibraryItem[]) => Promise<void>
}

function log(message: string) {
  useLogsStore.getState().add(message)
}

export const useModServicesStore = create<ModServicesStore>((set, get) => ({
  statuses: {},
  busyIds: {},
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
    set((state) => ({ busyIds: { ...state.busyIds, [modId]: true } }))
    try {
      const status = await nativeBridge.startModService({
        modId,
        command: svc.command,
        args: svc.args ?? [],
        cwd: svc.cwd,
        env: svc.env ?? {},
        port: svc.port,
        sourceDir: item.entry.sourceDir,
      })
      set((state) => ({
        statuses: { ...state.statuses, [modId]: status },
      }))
    } catch (error) {
      log(`启动服务失败 (${modId}): ${String(error)}`)
    } finally {
      set((state) => ({ busyIds: { ...state.busyIds, [modId]: false } }))
    }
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
