import { useRef } from 'react'

import { Alert, Button, Dialog } from '@a1knla/cakeui'

import { PortConflict, useModServicesStore } from '../../../store/mod-services'

import './index.scss'

export default function PortConflictDialog() {
  const conflict = useModServicesStore((state) => state.portConflict)
  const confirmReleasePort = useModServicesStore((state) => state.confirmReleasePort)
  const cancelPortConflict = useModServicesStore((state) => state.cancelPortConflict)

  const cancelButton = useRef<HTMLButtonElement>(null)
  // 关闭过渡期间保留最后一次内容，避免对话框消失前文案跳变
  const lastConflict = useRef<PortConflict | null>(null)
  if (conflict) lastConflict.current = conflict
  const current = conflict ?? lastConflict.current

  const busy = Boolean(conflict?.busy)
  const error = conflict?.error ?? null
  const port = current?.port ?? 0
  const modName = current?.modName ?? '本地服务'
  const occupants = current?.occupants ?? []

  return (
    <Dialog
      open={conflict !== null}
      onOpenChange={(open) => !open && cancelPortConflict()}
      title={`端口 ${port} 已被占用`}
      description={`启动「${modName}」需要本机端口 127.0.0.1:${port}。确认后将结束以下占用进程并启动服务。`}
      closeLabel="关闭"
      initialFocus={cancelButton}
      className="port-conflict-dialog"
      footer={
        <>
          <Button ref={cancelButton} onClick={cancelPortConflict} disabled={busy}>
            取消
          </Button>
          <Button variant="danger" loading={busy} onClick={confirmReleasePort}>
            {error ? '重试' : '结束占用并启动'}
          </Button>
        </>
      }
    >
      {occupants.length > 0 ? (
        <ul className="port-conflict-list" aria-label="占用端口的进程列表">
          {occupants.map((item) => (
            <li key={item.pid} className="port-conflict-item">
              <div className="port-conflict-item-head">
                <span className="port-conflict-name">{item.processName || '未知进程'}</span>
                <code className="port-conflict-pid wal-copyable">PID {item.pid}</code>
              </div>
              {item.commandLine && <code className="port-conflict-cmd wal-copyable">{item.commandLine}</code>}
            </li>
          ))}
        </ul>
      ) : (
        <p className="port-conflict-unknown">未能读取占用进程详情，确认后将尝试自动检测并腾退该端口。</p>
      )}
      {error && (
        <Alert tone="danger" className="port-conflict-error">
          <span className="wal-copyable">{error}</span>
        </Alert>
      )}
    </Dialog>
  )
}
