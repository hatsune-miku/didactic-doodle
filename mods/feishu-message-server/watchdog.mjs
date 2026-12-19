import { execFile, fork } from 'node:child_process'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

import { createRollingLog } from './rolling-log.mjs'

const INTERVAL_MS = 15_000
const TIMEOUT_MS = 5_000
const FAILURE_LIMIT = 3
const STARTUP_MS = 120_000
const STOP_MS = 5_000
const STABLE_MS = 300_000
const run = promisify(execFile)

export async function probeHealth(port, signal) {
  const response = await fetch(`http://127.0.0.1:${port}/health`, {
    signal,
    redirect: 'error',
    headers: { Connection: 'close' },
  })
  if (response.status !== 200) {
    await response.body?.cancel()
    throw new Error('HTTP ' + response.status)
  }
  const health = await response.json()
  if (health.service !== 'feishu-message-server' || health.ok !== true) throw new Error('invalid FMS health')
  return health
}

// 只在曾经正常的桥接持续离线时查询一次。飞书未启动或无法确认状态时，不重启 FMS。
async function isFeishuRunning() {
  const options = { windowsHide: true, timeout: 3000 }
  try {
    if (process.platform === 'win32') {
      const exe = path.join(process.env.SystemRoot, 'System32', 'tasklist.exe')
      const { stdout } = await run(exe, ['/FI', 'IMAGENAME eq Feishu.exe', '/FO', 'CSV', '/NH'], options)
      return /^"Feishu\.exe",/im.test(stdout)
    }
    if (process.platform === 'darwin') {
      const { stdout } = await run('/usr/bin/pgrep', ['-x', 'Feishu|Lark'], options)
      return Boolean(stdout.trim())
    }
  } catch (err) {
    if (err.code !== 1) console.warn('[FMS watchdog] process check failed', err.code)
  }
  return false
}

// 跨子进程保留恢复状态。客户端持续异常时只尝试一次，恢复正常后才能重新触发。
export function createBridgeMonitor(running = isFeishuRunning) {
  let armed = false
  let unhealthySince = null
  let retryAfter = 0
  return async function check(health, now) {
    const status = health.bridgeOnline ? health.subscriptions?.status : 'offline'
    if (status === 'ok') {
      unhealthySince = null
      armed = true
      return
    }
    if (!armed || now < retryAfter) return
    unhealthySince ??= now
    if (now - unhealthySince < 180_000) return
    armed = false
    unhealthySince = null
    if (status === 'offline' && !(await running())) return
    retryAfter = now + 900_000
    return 'bridge ' + (status || 'unknown')
  }
}

function forwardLogs(child, write) {
  const secrets = [process.env.FMS_INGEST_TOKEN, process.env.FMS_ADMIN_TOKEN, process.env.WAL_SERVICE_TOKEN].filter(
    Boolean
  )
  for (const stream of ['stdout', 'stderr']) {
    const lines = createInterface({ input: child[stream], crlfDelay: Infinity })
    lines.on('error', (err) => write(`[${stream}] read failed ${err.code || err.name}`))
    lines.on('line', (line) => {
      let safe = line.replace(/\bfms_[\w-]+|\bBearer\s+\S+/gi, '[redacted]')
      for (const secret of secrets) safe = safe.replaceAll(secret, '[redacted]')
      safe = safe.slice(0, 8192)
      write(`[${stream}] ${safe}`)
      process[stream].write(safe + '\n')
    })
  }
}

function monitor(child, { signal, log, checkBridge, intervalMs, timeoutMs, startupMs, stopMs }) {
  return new Promise((resolve) => {
    let timer
    let port
    let stopping = false
    let failures = 0
    let healthySince = null
    let stable = false
    const controller = new AbortController()

    function finish(code, exitSignal) {
      clearTimeout(timer)
      controller.abort()
      signal.removeEventListener('abort', stop)
      log(`worker pid=${child.pid} exited code=${code} signal=${exitSignal}`)
      resolve(stable)
    }

    function stop() {
      if (stopping) return
      stopping = true
      clearTimeout(timer)
      controller.abort()
      // 只操作自己启动的子进程。等待它退出后才启动下一代，避免两个进程同时写库。
      if (child.connected) {
        child.send('shutdown', (err) => {
          if (err) log('worker shutdown request failed ' + err.code)
        })
      }
      timer = setTimeout(() => {
        log(`worker pid=${child.pid} did not stop, forcing exit`)
        child.kill('SIGKILL')
      }, stopMs)
    }

    async function probe() {
      const start = Date.now()
      try {
        const health = await probeHealth(port, AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]))
        if (controller.signal.aborted) return
        const state = health.bridgeOnline ? health.subscriptions?.status || 'unknown' : 'offline'
        log(`health ok pid=${child.pid} elapsed=${Date.now() - start}ms bridge=${state}`, healthySince === null)
        healthySince ??= Date.now()
        if (Date.now() - healthySince >= STABLE_MS) stable = true
        failures = 0
        const reason = await checkBridge(health, Date.now())
        if (controller.signal.aborted) return
        if (reason) {
          log(reason + ' for 3 minutes, restarting worker once')
          return stop()
        }
      } catch (err) {
        if (controller.signal.aborted) return
        healthySince = null
        failures++
        const reason = err.cause?.code || (err.name === 'Error' ? err.message : err.name)
        log(`health failed pid=${child.pid} ${failures}/${FAILURE_LIMIT} reason=${reason}`)
        if (failures >= FAILURE_LIMIT) return stop()
      }
      timer = setTimeout(probe, Math.max(0, intervalMs - (Date.now() - start)))
    }

    child.once('exit', finish)
    child.on('error', (err) => {
      log('worker error ' + err.code)
      if (!child.pid) finish(null, 'spawn error')
    })
    signal.addEventListener('abort', stop, { once: true })
    timer = setTimeout(() => {
      log(`worker pid=${child.pid} startup timed out`)
      stop()
    }, startupMs)
    child.on('message', (message) => {
      if (stopping || port || message?.type !== 'ready' || !Number.isInteger(message.port)) return
      port = message.port
      clearTimeout(timer)
      log(`worker pid=${child.pid} ready on port ${port}`)
      void probe()
    })
  })
}

export async function runWatchdog({
  entry,
  dataDir,
  signal,
  intervalMs = INTERVAL_MS,
  timeoutMs = TIMEOUT_MS,
  startupMs = STARTUP_MS,
  stopMs = STOP_MS,
}) {
  const write = createRollingLog(path.join(dataDir, 'logs', 'watchdog.log'))
  const serviceLog = createRollingLog(path.join(dataDir, 'logs', 'fms.log'))
  const checkBridge = createBridgeMonitor()
  function log(line, show = true) {
    write(line)
    if (show) console.log('[FMS watchdog] ' + line)
  }

  let backoff = 1000
  let restarts = 0
  log(`started pid=${process.pid} interval=${intervalMs}ms timeout=${timeoutMs}ms`)
  while (!signal.aborted) {
    try {
      const child = fork(entry, ['--fms-worker'], {
        silent: true,
        windowsHide: true,
        env: { ...process.env, FMS_DATA_DIR: dataDir, FMS_WATCHDOG_RESTARTS: String(restarts) },
      })
      forwardLogs(child, serviceLog)
      const stable = await monitor(child, { signal, log, checkBridge, intervalMs, timeoutMs, startupMs, stopMs })
      if (stable) backoff = 1000
    } catch (err) {
      log('worker start failed ' + (err.code || err.name))
    }
    if (signal.aborted) break
    log(`restart #${++restarts} in ${backoff}ms`)
    try {
      await delay(backoff, null, { signal })
    } catch (err) {
      if (!signal.aborted) throw err
    }
    backoff = Math.min(backoff * 2, 60_000)
  }
  log('stopped')
}
