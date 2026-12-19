import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { createRollingLog } from './rolling-log.mjs'
import { createFmsServer } from './server.mjs'
import { createBridgeMonitor, probeHealth, runWatchdog } from './watchdog.mjs'

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'FMS watchdog '))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

function logText(dir, name = 'watchdog.log') {
  const file = path.join(dir, 'logs', name)
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
}

async function until(check) {
  const deadline = Date.now() + 10000
  do {
    const result = await check()
    if (result) return result
    await delay(25)
  } while (Date.now() < deadline)
  assert.fail('Timed out waiting for ' + check.toString())
}

test('log rotation counts UTF-8 bytes and keeps just two bounded segments across restarts', (t) => {
  const dir = sandbox(t)
  const file = path.join(dir, 'fms.log')
  let write = createRollingLog(file, 256)
  for (let i = 0; i < 8; i++) {
    if (i === 3) write = createRollingLog(file, 256)
    write('消息'.repeat(11) + i)
    assert.ok(fs.statSync(file).size <= 128)
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), ['fms.log', 'fms.log.1'])
  assert.match(fs.readFileSync(file, 'utf8'), /消息7\n$/)
  assert.match(fs.readFileSync(file + '.1', 'utf8'), /消息6\n$/)
  assert.ok(fs.statSync(file + '.1').size <= 128)
})

test('the health endpoint checks SQLite without scanning message types or exposing failures', async () => {
  const fms = createFmsServer({ port: 0, dbPath: ':memory:' })
  try {
    const { port } = await fms.start()
    fms.db.getStats = () => assert.fail('unexpected full aggregation')
    const health = await probeHealth(port, AbortSignal.timeout(3000))
    assert.deepEqual(health.stats, { messages: 0, chats: 0, chatters: 0 })
    assert.equal(health.watchdog.enabled, false)
    fms.db.getHealthStats = () => {
      throw new Error('private database details')
    }
    const response = await fetch('http://127.0.0.1:' + port + '/health')
    assert.equal(response.status, 503)
    assert.equal((await response.json()).ok, false)
    await assert.rejects(probeHealth(port, AbortSignal.timeout(3000)), /HTTP 503/)
  } finally {
    await fms.stop()
  }
})

test('offline startup, closing Feishu and transient faults do not cause restart loops', async () => {
  let running = false
  const check = createBridgeMonitor(async () => running)
  const online = { bridgeOnline: true, subscriptions: { status: 'ok' } }
  const stale = { bridgeOnline: true, subscriptions: { status: 'stale' } }
  const offline = { bridgeOnline: false }
  assert.equal(await check(offline, 0), undefined)
  assert.equal(await check(offline, 200000), undefined)
  await check(online, 210000)
  await check(offline, 220000)
  assert.equal(await check(offline, 400000), undefined)
  running = true
  await check(online, 410000)
  await check(stale, 420000)
  await check(online, 430000)
  await check(offline, 440000)
  assert.equal(await check(offline, 619999), undefined)
  assert.equal(await check(offline, 620000), 'bridge offline')
  assert.equal(await check(offline, 1700000), undefined)
  await check(online, 1800000)
  await check(stale, 1800001)
  assert.equal(await check(stale, 1980001), 'bridge stale')
  await check(online, 1980002)
  assert.equal(await check(stale, 1980003), undefined)
  assert.equal(await check(stale, 2180000), undefined)
})

test('unhealthy replies and a stuck HTTP body trigger recovery only after three consecutive failures', async (t) => {
  const dir = sandbox(t)
  const entry = path.join(dir, 'fixture.mjs')
  fs.writeFileSync(
    entry,
    `
    import http from 'node:http'
    let count = 0
    const restarted = Number(process.env.FMS_WATCHDOG_RESTARTS)
    const server = http.createServer((req, res) => {
      if(req.url !== '/health') return res.writeHead(404).end()
      if (!restarted) {
        count++
        if(count === 1) return res.writeHead(503).end()
        if(count === 2) return res.end('not JSON')
        if(count === 4) return res.end(JSON.stringify({ok:true, service:'other'}))
        if(count === 5) return res.end(JSON.stringify({ok:false, service:'feishu-message-server'}))
        if(count === 6) return res.write('{"ok":')
      }
      res.end(JSON.stringify({ ok:true,service:'feishu-message-server',bridgeOnline:false }))
    })
    process.on('message', () => { if(restarted) process.exit(0) })
    process.on('disconnect', () => process.exit(0))
    server.listen(0,'127.0.0.1',() => {
      console.log('[FMS] fixture fms_testtoken')
      process.send({type:'ready',port:server.address().port})
    })
  `
  )
  const controller = new AbortController()
  const done = runWatchdog({
    entry,
    dataDir: dir,
    signal: controller.signal,
    intervalMs: 40,
    timeoutMs: 350,
    stopMs: 150,
  })
  try {
    await until(() => logText(dir).match(/restart #1[\s\S]*health ok/))
    const log = logText(dir)
    assert.deepEqual(
      Array.from(log.matchAll(/(\d)\/3 reason=/g), (m) => m[1]),
      ['1', '2', '1', '2', '3']
    )
    assert.match(log, /TimeoutError/)
    assert.match(log, /forcing exit/)
    assert.doesNotMatch(log, /fixture|fms_testtoken/)
    assert.match(logText(dir, 'fms.log'), /fixture \[redacted\]/)
    assert.doesNotMatch(logText(dir, 'fms.log'), /health failed|fms_testtoken/)
  } finally {
    controller.abort()
    await done
  }
  assert.match(logText(dir), /stopped/)
})

test('startup deadline terminates an unresponsive worker and shutdown cancels the pending restart', async (t) => {
  const dir = sandbox(t)
  const entry = path.join(dir, 'silent.mjs')
  fs.writeFileSync(entry, 'setInterval(() => {}, 1000)')
  const controller = new AbortController()
  const done = runWatchdog({ entry, dataDir: dir, signal: controller.signal, startupMs: 300, stopMs: 100 })
  try {
    await until(() => logText(dir).includes('restart #1'))
    assert.match(logText(dir), /startup timed out/)
  } finally {
    controller.abort()
    await done
  }
  assert.doesNotMatch(logText(dir), /restart #2/)
})

test('real FMS worker restarts after a crash and exits when its watchdog is stopped', async (t) => {
  const dir = sandbox(t)
  const entry = fileURLToPath(new URL('./server.mjs', import.meta.url))
  const proc = spawn(process.execPath, [entry], {
    env: { PATH: dir, FMS_DATA_DIR: dir, FMS_PORT: '0', FMS_INGEST_TOKEN: 'test-only' },
    windowsHide: true,
    stdio: 'ignore',
  })
  const closed = once(proc, 'close')
  function ready() {
    return Array.from(logText(dir).matchAll(/worker pid=(\d+) ready on port (\d+)/g))
  }
  let port
  try {
    const [, pid, originalPort] = await until(() => ready()[0])
    const first = 'http://127.0.0.1:' + originalPort
    const response = await fetch(first + '/ingest', {
      method: 'POST',
      headers: { 'X-FMS-Ingest-Token': 'test-only', 'Content-Type': 'application/json', Origin: 'file://' },
      body: JSON.stringify({
        messages: [
          { id: 'm', chatId: 'c', fromId: 'u', type: 4, createTime: 1765000000, content: { text: 'private message' } },
        ],
      }),
    })
    assert.equal(response.status, 200)
    await response.json()
    process.kill(Number(pid), 'SIGKILL')
    const restarted = await until(() => ready()[1])
    port = Number(restarted[2])
    const health = await probeHealth(port, AbortSignal.timeout(2000))
    assert.deepEqual(health.watchdog, { enabled: true, restarts: 1 })
    assert.equal(health.stats.messages, 1)
    assert.match(logText(dir, 'fms.log'), /ingested messages=1/)
    assert.doesNotMatch(logText(dir, 'fms.log') + logText(dir), /test-only|private message/)
  } finally {
    proc.kill('SIGTERM')
    await closed
  }
  await until(async () => {
    try {
      await probeHealth(port, AbortSignal.timeout(1000))
      return false
    } catch (err) {
      return err.cause?.code === 'ECONNREFUSED'
    }
  })
})
