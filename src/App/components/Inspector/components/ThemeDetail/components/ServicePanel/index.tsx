import { useEffect, useState } from 'react'

import { Alert, Button, CheckBox, Dot, LogView, Tag, TextBox } from '@a1knla/cakeui'

import { nativeBridge } from '../../../../../../../ports/bridge'
import { useLogsStore } from '../../../../../../../store/logs'
import { useModServicesStore } from '../../../../../../../store/mod-services'
import { LibraryItem } from '../../../../../../../store/theme-library'

import './index.scss'

type TokenScope = 'read' | 'write'

interface AccessTokenInfo {
  id: string
  name: string
  scope?: TokenScope
  tokenPrefix: string
  createdAt: number
  lastUsedAt?: number | null
}

interface CreatedTokenResult {
  id: string
  name: string
  scope: TokenScope
  token: string
  tokenPrefix: string
}

interface ServiceHealthInfo {
  bridgeOnline?: boolean
  bridgeVersion?: string | null
  bridgeOutdated?: boolean
}

export default function ServicePanel({ item }: { item: LibraryItem }) {
  const svc = item.theme?.service
  const modId = item.entry.id
  const status = useModServicesStore((state) => state.statuses[modId])
  const busy = useModServicesStore((state) => Boolean(state.busyIds[modId]))
  const dismissedConflict = useModServicesStore((state) => state.dismissedConflicts[modId])
  const startForItem = useModServicesStore((state) => state.startForItem)
  const stop = useModServicesStore((state) => state.stop)
  const restartForItem = useModServicesStore((state) => state.restartForItem)

  const [showLogs, setShowLogs] = useState(false)
  const [tokens, setTokens] = useState<AccessTokenInfo[]>([])
  const [tokenName, setTokenName] = useState('')
  const [allowWriteScope, setAllowWriteScope] = useState(false)
  const [createdToken, setCreatedToken] = useState<CreatedTokenResult | null>(null)
  const [tokenBusy, setTokenBusy] = useState(false)
  const [tokenError, setTokenError] = useState<string | null>(null)
  const [defaultCardAppId, setDefaultCardAppId] = useState('')
  const [configBusy, setConfigBusy] = useState(false)
  const [configMessage, setConfigMessage] = useState<string | null>(null)
  const [healthInfo, setHealthInfo] = useState<ServiceHealthInfo | null>(null)

  const isRunning = Boolean(status?.running)
  const port = status?.port ?? svc?.port ?? 19533

  async function loadTokens() {
    if (!svc?.tokenApi || !isRunning) return
    try {
      const resp = await nativeBridge.modServiceAdminRequest(modId, 'GET', svc.tokenApi)
      if (resp.status >= 200 && resp.status < 300) {
        const parsed = JSON.parse(resp.body) as { tokens?: AccessTokenInfo[] }
        setTokens(Array.isArray(parsed.tokens) ? parsed.tokens : [])
        setTokenError(null)
      }
    } catch {
      // 服务刚启动监听尚未就绪时静默等待下一次刷新
    }
  }

  async function loadServiceMeta() {
    if (!isRunning) return
    try {
      const [cfgResp, healthResp] = await Promise.all([
        nativeBridge.modServiceAdminRequest(modId, 'GET', '/api/config').catch(() => null),
        nativeBridge.modServiceAdminRequest(modId, 'GET', '/health').catch(() => null),
      ])
      if (cfgResp && cfgResp.status >= 200 && cfgResp.status < 300) {
        const parsed = JSON.parse(cfgResp.body) as { defaultCardAppId?: string }
        setDefaultCardAppId(parsed.defaultCardAppId || '')
      }
      if (healthResp && healthResp.status >= 200 && healthResp.status < 300) {
        const parsed = JSON.parse(healthResp.body) as ServiceHealthInfo
        setHealthInfo(parsed)
      }
    } catch {}
  }

  useEffect(() => {
    setCreatedToken(null)
    setTokenError(null)
    setConfigMessage(null)
    if (isRunning) {
      const timer = setTimeout(() => {
        if (svc?.tokenApi) loadTokens()
        loadServiceMeta()
      }, 350)
      return () => clearTimeout(timer)
    }
    setTokens([])
    setHealthInfo(null)
  }, [isRunning, svc?.tokenApi, modId])

  if (!svc) return null

  async function handleSaveDefaultAppId() {
    setConfigBusy(true)
    setConfigMessage(null)
    try {
      const resp = await nativeBridge.modServiceAdminRequest(
        modId,
        'PUT',
        '/api/config',
        JSON.stringify({ defaultCardAppId: defaultCardAppId.trim() })
      )
      if (resp.status >= 200 && resp.status < 300) {
        const data = JSON.parse(resp.body) as { defaultCardAppId?: string }
        setDefaultCardAppId(data.defaultCardAppId || '')
        setConfigMessage(data.defaultCardAppId ? '已保存默认卡片 App ID' : '已清空默认卡片 App ID')
        useLogsStore.getState().add(`已更新默认卡片 App ID: ${data.defaultCardAppId || '(空)'}`)
      } else {
        setConfigMessage(`保存失败: HTTP ${resp.status}`)
      }
    } catch (error) {
      setConfigMessage(`保存失败: ${String(error)}`)
    } finally {
      setConfigBusy(false)
    }
  }

  async function handleCreateToken() {
    if (!svc?.tokenApi) return
    setTokenBusy(true)
    setTokenError(null)
    try {
      const name = tokenName.trim() || `token-${new Date().toISOString().slice(0, 10)}`
      const scope: TokenScope = allowWriteScope ? 'write' : 'read'
      const resp = await nativeBridge.modServiceAdminRequest(
        modId,
        'POST',
        svc.tokenApi,
        JSON.stringify({ name, scope })
      )
      if (resp.status >= 200 && resp.status < 300) {
        const data = JSON.parse(resp.body) as CreatedTokenResult
        setCreatedToken({ ...data, scope: data.scope === 'write' ? 'write' : 'read' })
        setTokenName('')
        setAllowWriteScope(false)
        useLogsStore.getState().add(`已生成 Access Token: ${data.name} (${scope === 'write' ? '读写' : '只读'})`)
        await loadTokens()
      } else {
        setTokenError(`生成失败: HTTP ${resp.status}`)
      }
    } catch (error) {
      setTokenError(`生成失败: ${String(error)}`)
    } finally {
      setTokenBusy(false)
    }
  }

  async function handleRevokeToken(tokenId: string) {
    if (!svc?.tokenApi) return
    setTokenError(null)
    try {
      const resp = await nativeBridge.modServiceAdminRequest(
        modId,
        'DELETE',
        `${svc.tokenApi.replace(/\/$/, '')}/${encodeURIComponent(tokenId)}`
      )
      if (resp.status >= 200 && resp.status < 300) {
        useLogsStore.getState().add('已吊销 Access Token')
        await loadTokens()
      } else {
        setTokenError(`吊销失败: HTTP ${resp.status}`)
      }
    } catch (error) {
      setTokenError(`吊销失败: ${String(error)}`)
    }
  }

  function handleCopy(text: string, label: string) {
    navigator.clipboard
      ?.writeText(text)
      .then(() => {
        useLogsStore.getState().add(`已复制${label}`)
      })
      .catch(() => {})
  }

  function buildMcpSnippet(token: string) {
    const mcpUrl = `http://127.0.0.1:${port}${svc?.mcpPath || '/mcp'}`
    return JSON.stringify(
      {
        mcpServers: {
          [modId]: {
            url: mcpUrl,
            headers: {
              Authorization: `Bearer ${token}`,
            },
          },
        },
      },
      null,
      2
    )
  }

  return (
    <section className="service-panel" aria-label="本地服务">
      <div className="service-panel-head">
        <div className="service-panel-status">
          <Dot tone={isRunning ? 'success' : 'neutral'} />
          <span className="service-panel-state">{isRunning ? '服务运行中' : '服务已停止'}</span>
          <span className="service-panel-endpoint wal-copyable">
            127.0.0.1:{port}
            {status?.pid ? ` · PID ${status.pid}` : ''}
          </span>
        </div>
        <div className="service-panel-controls">
          {isRunning ? (
            <>
              <Button size="small" variant="ghost" disabled={busy} onClick={() => restartForItem(item)}>
                重启
              </Button>
              <Button size="small" variant="ghost" disabled={busy} onClick={() => stop(modId)}>
                停止
              </Button>
            </>
          ) : (
            <Button size="small" variant="primary" loading={busy} onClick={() => startForItem(item)}>
              启动服务
            </Button>
          )}
        </div>
      </div>

      {!isRunning && dismissedConflict && (
        <Alert tone="warning" className="service-panel-alert">
          <div className="service-panel-conflict-hint">
            <span>
              端口 {dismissedConflict.port} 正被占用
              {dismissedConflict.occupants[0]?.processName
                ? `（${dismissedConflict.occupants[0].processName} · PID ${dismissedConflict.occupants[0].pid}）`
                : ''}
            </span>
            <Button size="small" variant="ghost" disabled={busy} onClick={() => startForItem(item)}>
              腾退并启动
            </Button>
          </div>
        </Alert>
      )}

      {isRunning && healthInfo?.bridgeOutdated && (
        <Alert tone="warning" className="service-panel-alert">
          <span>
            飞书侧补丁为旧版（{healthInfo.bridgeVersion || 'legacy'}），部分新接口不可用；请先同步源文件、重新应用 Mod
            并重启飞书。
          </span>
        </Alert>
      )}

      {status?.lastError && (
        <Alert tone="danger" className="service-panel-alert">
          <span className="wal-copyable">{status.lastError}</span>
        </Alert>
      )}

      <div className="service-panel-tools">
        {status?.dataDir && (
          <Button size="small" variant="ghost" onClick={() => nativeBridge.openDirectory(status.dataDir)}>
            打开数据目录
          </Button>
        )}
        <Button size="small" variant="ghost" onClick={() => setShowLogs((value) => !value)}>
          {showLogs ? '收起服务日志' : '服务日志'}
        </Button>
      </div>

      {svc.tokenApi && isRunning && (
        <div className="service-panel-tokens">
          <div className="service-panel-config-row">
            <TextBox
              className="service-panel-token-input"
              placeholder="默认卡片 App ID，如 cli_xxx（发卡片时可免填）"
              aria-label="默认卡片 App ID"
              value={defaultCardAppId}
              onChange={(event) => setDefaultCardAppId(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !configBusy) handleSaveDefaultAppId()
              }}
            />
            <Button size="small" variant="ghost" loading={configBusy} onClick={handleSaveDefaultAppId}>
              保存 App ID
            </Button>
          </div>
          {configMessage && <p className="service-panel-config-hint">{configMessage}</p>}

          <div className="service-panel-token-create">
            <TextBox
              className="service-panel-token-input"
              placeholder="令牌名称，如 desu-readonly"
              aria-label="新 Access Token 名称"
              value={tokenName}
              onChange={(event) => setTokenName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !tokenBusy) handleCreateToken()
              }}
            />
            <Button size="small" loading={tokenBusy} onClick={handleCreateToken}>
              生成 Token
            </Button>
          </div>
          <CheckBox
            className="service-panel-scope-toggle"
            checked={allowWriteScope}
            onChange={(event) => setAllowWriteScope(event.target.checked)}
          >
            允许写操作（邀请应用机器人 / 发卡片，默认只读）
          </CheckBox>

          {tokenError && (
            <Alert tone="danger" className="service-panel-alert">
              <span className="wal-copyable">{tokenError}</span>
            </Alert>
          )}

          {createdToken && (
            <div className="service-panel-secret">
              <div className="service-panel-secret-head">
                <p className="service-panel-secret-hint">新 Access Token 仅显示一次，请及时保存</p>
                <Tag tone={createdToken.scope === 'write' ? 'warning' : 'neutral'}>
                  {createdToken.scope === 'write' ? '读写' : '只读'}
                </Tag>
              </div>
              <code className="service-panel-secret-value wal-copyable">{createdToken.token}</code>
              <div className="service-panel-secret-actions">
                <Button size="small" onClick={() => handleCopy(createdToken.token, ' Access Token')}>
                  复制 Token
                </Button>
                {svc.mcpPath && (
                  <Button
                    size="small"
                    variant="ghost"
                    onClick={() => handleCopy(buildMcpSnippet(createdToken.token), ' MCP 配置')}
                  >
                    复制 MCP 配置
                  </Button>
                )}
              </div>
            </div>
          )}

          {tokens.length > 0 ? (
            <ul className="service-panel-token-list">
              {tokens.map((tokenItem) => (
                <li key={tokenItem.id} className="service-panel-token-row">
                  <span className="service-panel-token-meta">
                    <Tag tone={tokenItem.scope === 'write' ? 'warning' : 'neutral'}>
                      {tokenItem.scope === 'write' ? '读写' : '只读'}
                    </Tag>
                    <span className="service-panel-token-name">{tokenItem.name}</span>
                    <code className="service-panel-token-prefix wal-copyable">{tokenItem.tokenPrefix}...</code>
                  </span>
                  <Button size="small" variant="ghost" onClick={() => handleRevokeToken(tokenItem.id)}>
                    吊销
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="service-panel-token-empty">暂无已签发的 Access Token</p>
          )}
        </div>
      )}

      {showLogs && (
        <LogView className="service-panel-logs" aria-label="服务输出日志">
          {(status?.logs?.length ?? 0) > 0 ? (
            status!.logs.map((line, index) => (
              <div key={index} className="service-panel-log-line wal-copyable">
                {line}
              </div>
            ))
          ) : (
            <p className="service-panel-log-empty">暂无服务输出</p>
          )}
        </LogView>
      )}
    </section>
  )
}
