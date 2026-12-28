import { useEffect, useId, useState } from 'react'

import { Button, Field, TextBox } from '@a1knla/cakeui'

import { adminFailure, readSettings } from '../../../../../../../../../helper/mod-service'
import { nativeBridge } from '../../../../../../../../../ports/bridge'
import { useLogsStore } from '../../../../../../../../../store/logs'
import { WalModServiceSettingField } from '../../../../../../../../../theme/types'

import './index.scss'

interface ServiceSettingsProps {
  modId: string
  api: string
  fields: WalModServiceSettingField[]
}

export default function ServiceSettings({ modId, api, fields }: ServiceSettingsProps) {
  const formId = useId()
  // 读到之前为 null，此时不允许保存，否则会用空值覆盖服务里的设置
  const [values, setValues] = useState<Record<string, string> | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

  async function load() {
    setBusy(true)
    setMessage(null)
    try {
      const resp = await nativeBridge.modServiceAdminRequest(modId, 'GET', api)
      if (resp.status < 200 || resp.status >= 300) throw new Error(adminFailure(resp.status))
      setValues(readSettings(resp.body, fields))
    } catch (error) {
      setMessage(`读取设置失败: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    // 服务刚启动时可能还没有开始监听
    const timer = setTimeout(load, 350)
    return () => clearTimeout(timer)
  }, [modId, api])

  async function save() {
    if (!values) return
    setBusy(true)
    setMessage(null)
    try {
      const body = Object.fromEntries(fields.map(({ key }) => [key, values[key].trim()]))
      const resp = await nativeBridge.modServiceAdminRequest(modId, 'PUT', api, JSON.stringify(body))
      if (resp.status < 200 || resp.status >= 300) throw new Error(adminFailure(resp.status))
      setValues(readSettings(resp.body, fields))
      setMessage('已保存')
      useLogsStore.getState().add(`已更新服务设置: ${fields.map((field) => field.label).join('、')}`)
    } catch (error) {
      setMessage(`保存失败: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="service-settings">
      <div className="service-settings-row">
        <div className="service-settings-fields">
          {fields.map((field) => (
            <Field key={field.key} label={field.label} htmlFor={`${formId}-${field.key}`}>
              <TextBox
                id={`${formId}-${field.key}`}
                placeholder={field.placeholder}
                disabled={!values}
                value={values?.[field.key] ?? ''}
                onChange={(event) => setValues({ ...values, [field.key]: event.target.value })}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !busy) save()
                }}
              />
            </Field>
          ))}
        </div>
        <Button size="small" variant="ghost" loading={busy} onClick={values ? save : load}>
          {values ? '保存设置' : '重新读取'}
        </Button>
      </div>
      {message && <p className="service-settings-message wal-copyable">{message}</p>}
    </div>
  )
}
