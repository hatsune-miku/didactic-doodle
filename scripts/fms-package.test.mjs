import yaml from 'js-yaml'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const modDir = process.env.WAL_FMS_PACKAGE || fileURLToPath(new URL('../mods/feishu-message-server/', import.meta.url))

test('starts the packaged FMS with no media tools, no login and a fresh data directory', async (t) => {
  const mod = yaml.load(await readFile(path.join(modDir, 'wal-mod-fms.yaml'), 'utf8'))
  const bridge = mod.asarPatches['webcontent/messenger.asar'][0]
  assert.equal(bridge.subject, 'runtime~messenger')
  assert.equal(mod.service.env.WAL_NODE_REQUIRE_FTS5, '1')
  const dir = await mkdtemp(path.join(tmpdir(), 'WAL FMS '))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 6 }))
  const child = spawn(process.execPath, mod.service.args, {
    cwd: modDir,
    windowsHide: true,
    env: { PATH: dir, FMS_PORT: '0', FMS_DATA_DIR: dir, FMS_INGEST_TOKEN: 'test-only' },
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 15000,
    killSignal: 'SIGKILL',
  })
  const closed = once(child, 'close')
  let url
  try {
    const lines = createInterface({ input: child.stdout })
    for await (const line of lines) {
      url = line.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
      if (url) break
    }
    assert.ok(url, 'FMS failed to start from the packaged directory')
    const health = await (await fetch(url + '/health')).json()
    assert.equal(health.ok, true)
    assert.deepEqual(health.watchdog, { enabled: true, restarts: 0 })
    assert.equal(health.version, bridge.customScript.match(/const BRIDGE_VERSION = '([^']+)'/)?.[1])
    assert.equal(health.bridgeOnline, false)
    assert.equal(health.runtime.arch, process.arch)
    assert.equal(health.runtime.ffmpeg, false)
    assert.equal(health.runtime.ffprobe, false)
    assert.ok(health.features.includes('attachments'))
    assert.ok(health.features.includes('events'))
    assert.ok(!health.features.includes('attachment_frames'))
    assert.equal((await fetch(url + '/')).status, 200)
    // 服务面板只按 YAML 的声明访问服务，见 docs/architecture/02-local-service-runtime.md
    const { healthUrl, tokenApi, tokenWriteHint, settings } = mod.service
    const headers = { 'X-WAL-Service-Token': 'test-only' }
    assert.equal(new URL(healthUrl.replace('${port}', '1')).pathname, '/health')
    assert.deepEqual(health.notices, [])
    assert.ok(tokenWriteHint)
    assert.deepEqual(await (await fetch(url + tokenApi, { headers })).json(), { tokens: [] })
    const saved = await (await fetch(url + settings.api, { headers })).json()
    assert.deepEqual(
      Object.keys(saved),
      settings.fields.map((field) => field.key)
    )
    const put = await fetch(url + settings.api, { method: 'PUT', headers, body: JSON.stringify(saved) })
    assert.deepEqual(await put.json(), { ok: true, ...saved })
  } finally {
    child.kill('SIGTERM')
    await closed
    // Windows 直接终止守护进程，工作进程在收到 IPC 断开通知后才关闭端口和 SQLite。
    if (url) {
      const deadline = Date.now() + 6000
      while (true) {
        try {
          const res = await fetch(url + '/health', {
            signal: AbortSignal.timeout(500),
            headers: { Connection: 'close' },
          })
          await res.body?.cancel()
        } catch (err) {
          if (err.cause?.code === 'ECONNREFUSED') break
        }
        if (Date.now() > deadline) assert.fail('FMS is still listening after watchdog exit')
        await delay(50)
      }
    }
  }
})
