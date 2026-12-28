import { create } from 'zustand'

import { useLogsStore } from './logs'

import { ThemeSourceStatus, nativeBridge } from '../ports/bridge'
import { decodeTheme } from '../theme'
import { ThemeEntry, ThemeManifest, WalTheme } from '../theme/types'

/** 库中的一条主题：清单条目 + 用于展示/预览的已解析内容（应用时一律重新读盘）。 */
export interface LibraryItem {
  entry: ThemeEntry
  theme: WalTheme | null
  parseError: boolean
  error?: string
}

interface ThemeLibraryStore {
  items: LibraryItem[]
  loaded: boolean
  staleSources: Record<string, ThemeSourceStatus>
  /** 从清单加载主题库，并读取各文件用于展示。 */
  load: () => Promise<void>
  /** 检查所有 Mod 的源 YAML 文件是否比托管副本更新。 */
  checkSourceFreshness: () => Promise<void>
  /** 从源 YAML 文件一键同步更新托管副本。 */
  syncFromSource: (id: string) => Promise<void>
  /** 弹框选择一个主题文件，校验通过后按 id 入库（同 id 覆盖，保留启用状态与位置）。 */
  importTheme: () => Promise<void>
  removeTheme: (id: string) => Promise<void>
  toggleEnabled: (id: string) => Promise<void>
  /** 按给定 id 顺序重排（顶部优先级最高）。 */
  reorder: (orderedIds: string[]) => Promise<void>
  /** 按优先级（顶部最高）从磁盘新鲜读取所有启用项；任何读取或解析失败都停止应用。 */
  collectEnabledThemes: () => Promise<WalTheme[]>
}

function log(message: string) {
  useLogsStore.getState().add(message)
}

/** 主题的展示名：优先 YAML 的 name，回退到 id。 */
export function themeDisplayName(item: LibraryItem): string {
  return item.theme?.name?.trim() || item.entry.id
}

function interpolateServicePlaceholders(
  theme: WalTheme,
  modId: string,
  port: number,
  token: string,
  dataDir: string
): WalTheme {
  const nextAsarPatches: WalTheme['asarPatches'] = {}
  for (const [asar, patches] of Object.entries(theme.asarPatches || {})) {
    nextAsarPatches[asar] = (patches || []).map((patch) => {
      if (!patch.customScript) {
        return patch
      }
      const script = patch.customScript
        .replace(/\{\{WAL_SERVICE_PORT\}\}/g, String(port))
        .replace(/\{\{WAL_SERVICE_TOKEN\}\}/g, token)
        .replace(/\{\{WAL_SERVICE_DATA_DIR\}\}/g, dataDir.replace(/\\/g, '\\\\'))
        .replace(/\{\{WAL_MOD_ID\}\}/g, modId)
      return { ...patch, customScript: script }
    })
  }
  return { ...theme, asarPatches: nextAsarPatches }
}

async function persist(items: LibraryItem[]) {
  const manifest: ThemeManifest = { themes: items.map((item) => item.entry) }
  await nativeBridge.writeThemeManifest(JSON.stringify(manifest, null, 2))
}

export const useThemeLibraryStore = create<ThemeLibraryStore>((set, get) => ({
  items: [],
  loaded: false,
  staleSources: {},

  async checkSourceFreshness() {
    const items = get().items
    const next: Record<string, ThemeSourceStatus> = {}
    await Promise.all(
      items.map(async (item) => {
        if (!item.entry.sourcePath && !item.entry.sourceDir) {
          return
        }
        try {
          const status = await nativeBridge.checkThemeSource(
            item.entry.id,
            item.entry.fileName,
            item.entry.sourcePath,
            item.entry.sourceDir
          )
          if (status.hasSource && status.contentChanged) {
            next[item.entry.id] = status
          }
        } catch {}
      })
    )
    set({ staleSources: next })
  },

  async syncFromSource(id) {
    const items = get().items
    const index = items.findIndex((item) => item.entry.id === id)
    if (index < 0) return
    const target = items[index]
    const knownPath = get().staleSources[id]?.sourcePath || target.entry.sourcePath
    if (!knownPath) {
      throw new Error('未找到此 Mod 的源 YAML 文件路径，请点击重新导入')
    }
    const picked = await nativeBridge.readSourceThemeFile(knownPath)
    const theme = decodeTheme(picked.content)
    const fileName = await nativeBridge.saveTheme(id, picked.content)
    const entry: ThemeEntry = {
      ...target.entry,
      fileName,
      sourcePath: picked.sourcePath ?? target.entry.sourcePath,
      sourceDir: picked.sourceDir ?? target.entry.sourceDir,
    }
    const nextItems = items.map((item, i) => (i === index ? { entry, theme, parseError: false } : item))
    await persist(nextItems)
    const nextStale = { ...get().staleSources }
    delete nextStale[id]
    set({ items: nextItems, staleSources: nextStale })
    log(`已从源文件同步 Mod: ${theme.name?.trim() || id}（请重新应用补丁并重启飞书生效）`)
  },

  async load() {
    const manifest = JSON.parse(await nativeBridge.readThemeManifest()) as ThemeManifest
    if (
      !Array.isArray(manifest.themes) ||
      !manifest.themes.every(
        (entry) =>
          entry !== null &&
          typeof entry === 'object' &&
          typeof entry.id === 'string' &&
          typeof entry.fileName === 'string' &&
          typeof entry.enabled === 'boolean'
      )
    ) {
      throw new Error('Mod 清单格式错误：需要包含 id、fileName 和 enabled 的 themes 列表。')
    }
    const entries = manifest.themes
    const items = await Promise.all(
      entries.map(async (entry): Promise<LibraryItem> => {
        try {
          const content = await nativeBridge.readTheme(entry.fileName)
          const theme = decodeTheme(content)
          return { entry, theme, parseError: false }
        } catch (error) {
          const message = `读取 ${entry.fileName} 失败: ${String(error)}`
          log(message)
          return { entry, theme: null, parseError: true, error: message }
        }
      })
    )

    set({ items, loaded: true })
    await get().checkSourceFreshness()
  },

  async importTheme() {
    const picked = await nativeBridge.pickThemeFile()
    if (!picked) {
      // 用户取消
      return
    }

    const theme = decodeTheme(picked.content)

    // 以 YAML 的 id 作为唯一标识，缺省时回退源文件名
    const id = theme.id?.trim() || picked.suggestedId
    const fileName = await nativeBridge.saveTheme(id, picked.content)

    const items = get().items
    const index = items.findIndex((item) => item.entry.id === id)
    const sourcePath = picked.sourcePath || undefined
    const sourceDir = picked.sourceDir || undefined
    let nextItems: LibraryItem[]
    if (index >= 0) {
      // 同 id 覆盖：保留原有启用状态与列表位置，更新文件名、内容与源路径
      const entry: ThemeEntry = {
        ...items[index].entry,
        fileName,
        sourcePath: sourcePath ?? items[index].entry.sourcePath,
        sourceDir: sourceDir ?? items[index].entry.sourceDir,
      }
      nextItems = items.map((item, i) => (i === index ? { entry, theme, parseError: false } : item))
    } else {
      const entry: ThemeEntry = {
        id,
        fileName,
        enabled: true,
        ...(sourcePath ? { sourcePath } : {}),
        ...(sourceDir ? { sourceDir } : {}),
      }
      nextItems = [...items, { entry, theme, parseError: false }]
    }

    await persist(nextItems)
    const nextStale = { ...get().staleSources }
    delete nextStale[id]
    set({ items: nextItems, staleSources: nextStale })
    log(`已${index >= 0 ? '更新' : '导入'} Mod: ${theme.name?.trim() || id}`)
  },

  async removeTheme(id) {
    const target = get().items.find((item) => item.entry.id === id)
    if (!target) {
      return
    }
    const items = get().items.filter((item) => item.entry.id !== id)
    await persist(items)
    try {
      await nativeBridge.deleteTheme(target.entry.fileName)
    } catch (error) {
      throw new Error(`清理 ${target.entry.fileName} 失败: ${String(error)}`)
    }
    set({ items })
  },

  async toggleEnabled(id) {
    const items = get().items.map((item) =>
      item.entry.id === id ? { ...item, entry: { ...item.entry, enabled: !item.entry.enabled } } : item
    )
    await persist(items)
    set({ items })
  },

  async reorder(orderedIds) {
    const items = get().items
    const byId = new Map(items.map((item) => [item.entry.id, item]))
    const next = orderedIds.map((id) => byId.get(id)).filter((item): item is LibraryItem => Boolean(item))
    // 防御：数量对不上时不动，避免丢条目
    if (next.length !== items.length || new Set(orderedIds).size !== items.length) {
      return
    }
    await persist(next)
    set({ items: next })
  },

  async collectEnabledThemes() {
    await get().checkSourceFreshness()
    const staleMap = get().staleSources
    const enabled = get().items.filter((item) => item.entry.enabled)
    const themes: WalTheme[] = []
    for (const item of enabled) {
      const stale = staleMap[item.entry.id]
      if (stale?.contentChanged) {
        log(
          `提示：Mod「${themeDisplayName(item)}」的源文件${stale.sourceNewer ? '比托管副本更新' : '与托管副本不一致'}，建议在 Mod 详情中点击「同步源文件」后再重新应用补丁`
        )
      }
      try {
        const content = await nativeBridge.readTheme(item.entry.fileName)
        const decoded = decodeTheme(content)
        if (decoded.service) {
          const cfg = await nativeBridge.getOrInitServiceConfig(item.entry.id, decoded.service.port)
          themes.push(interpolateServicePlaceholders(decoded, item.entry.id, cfg.port, cfg.token, cfg.dataDir))
        } else {
          themes.push(decoded)
        }
      } catch (error) {
        throw new Error(`读取启用的 Mod ${themeDisplayName(item)} 失败: ${String(error)}`)
      }
    }
    return themes
  },
}))
