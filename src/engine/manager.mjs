// WeKnora Lite 子进程托管（设计文档 §4.4 / Phase 3）。
//
// 不变量（改代码前先读）：
// - 只管理自己 spawn 的子进程：端口被占用时直接报错，绝不 kill 别人的进程。
// - 日志 ring 同时受行数与字节数约束，单行也先裁剪；输出永远是有界纯文本。
// - 只有非 stopping 状态的意外退出才触发指数退避 + 抖动重启；stop() 之后绝不复活。
// - 父进程 exit/SIGINT/SIGTERM 只注册一次，用同步 kill('SIGKILL') 防止僵尸；
//   所有定时器与 process 监听在 stop() 时清理。
// - start() 幂等：并发调用复用同一个 promise；健康检查超时会杀掉子进程并抛错。
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import net from 'node:net'
import { dirname } from 'node:path'

const HEALTH_INTERVAL_MS = 10_000
const HEALTH_PROBE_TIMEOUT_MS = 2_000
const HEALTH_POLL_INTERVAL_MS = 250

const int = (value, min, max, fallback) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

const clip = (text, max) => {
  const value = typeof text === 'string' ? text : String(text ?? '')
  if (value.length <= max) return value
  return max > 1 ? value.slice(0, max - 1) + '…' : value.slice(0, max)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// CSI/OSC 转义与 C0 控制字符都不该出现在日志或 DOM 里。
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

function sanitizeLine(raw) {
  return String(raw ?? '')
    .replace(ANSI_RE, '')
    .replace(/\r/g, '')
    .replace(CONTROL_RE, '')
    .replace(/\s+$/u, '')
}

// 按 UTF-8 字节裁剪；末尾不完整的多字节字符用 replacement 截断。
function clipToBytes(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  return buf.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/u, '')
}

function readRssBytes(pid) {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8')
    const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status)
    return match ? Number(match[1]) * 1024 : null
  } catch {
    return null
  }
}

function isPortOpen(host, port, timeoutMs = 1_000) {
  return new Promise((resolve) => {
    let settled = false
    const socket = net.createConnection({ host, port })
    const done = (open) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(open)
    }
    socket.setTimeout(timeoutMs, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

export function createEngineManager(ctx, config = {}) {
  const binaryPath = typeof config.binaryPath === 'string' ? config.binaryPath : ''
  const dataDir = typeof config.dataDir === 'string' ? config.dataDir : ''
  const host = config.host ?? '127.0.0.1'
  const port = int(config.port, 1, 65535, 18891)
  const startupTimeoutMs = int(config.startupTimeoutMs, 0, 10 * 60_000, 30_000)
  const shutdownTimeoutMs = int(config.shutdownTimeoutMs, 0, 5 * 60_000, 10_000)
  const restartBaseMs = int(config.restartBaseMs, 0, 10 * 60_000, 1_000)
  const restartMaxMs = int(config.restartMaxMs, restartBaseMs, 60 * 60_000, 30_000)
  const maxLogLines = int(config.maxLogLines, 1, 10_000, 200)
  const maxLogBytes = int(config.maxLogBytes, 64, 8 * 1024 * 1024, 65_536)
  const extraEnv = config.env && typeof config.env === 'object' ? config.env : {}
  // Lite 二进制依赖包根目录下的 config/、migrations/、web/，绝不能继承 ChatLuna 的 CWD。
  const cwd =
    typeof config.cwd === 'string' && config.cwd.trim() !== ''
      ? config.cwd
      : binaryPath !== ''
        ? dirname(binaryPath)
        : undefined

  const baseUrl = `http://${host}:${port}`

  // ---- 有界日志 ring ----
  let logLines = []
  let logBytes = 0

  function addLog(rawLine) {
    let line = sanitizeLine(rawLine)
    if (Buffer.byteLength(line, 'utf8') > maxLogBytes) line = clipToBytes(line, maxLogBytes)
    const bytes = Buffer.byteLength(line, 'utf8')
    logLines.push(line)
    logBytes += bytes
    while (logLines.length > maxLogLines || logBytes > maxLogBytes) {
      const removed = logLines.shift()
      logBytes -= Buffer.byteLength(removed, 'utf8')
      if (logLines.length === 0) {
        logBytes = 0
        break
      }
    }
  }

  function attachStream(stream, owner) {
    if (!stream) return
    stream.setEncoding('utf8')
    let pending = ''
    const emit = (line) => {
      // 旧进程残留输出不写进新进程的 ring 前面。
      if (child === owner || child === null) addLog(line)
    }
    stream.on('data', (chunk) => {
      pending += chunk
      let idx = pending.indexOf('\n')
      while (idx >= 0) {
        emit(pending.slice(0, idx))
        pending = pending.slice(idx + 1)
        idx = pending.indexOf('\n')
      }
      // 没有换行的超长行也不能无限驻留。
      if (Buffer.byteLength(pending, 'utf8') > maxLogBytes) {
        emit(pending)
        pending = ''
      }
    })
    stream.on('end', () => {
      if (pending !== '') {
        emit(pending)
        pending = ''
      }
    })
  }

  // 失败诊断：最近日志压成一行，脱敏并截断，避免令牌随错误外泄。
  const SECRET_ENV_RE =
    /(WEKNORA_LITE_SETUP_TOKEN|WEKNORA_SETUP_TOKEN|JWT_SECRET|SYSTEM_AES_KEY)\s*[=:]\s*\S+/gi
  const BEARER_RE = /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi
  const HEX64_RE = /\b[0-9a-f]{64}\b/gi

  function tailText(maxLines = 10, maxChars = 800) {
    if (logLines.length === 0) return ''
    const text = logLines
      .slice(-maxLines)
      .join(' | ')
      .replace(SECRET_ENV_RE, '$1=[redacted]')
      .replace(BEARER_RE, '$1[redacted]')
      .replace(HEX64_RE, '[redacted]')
    return clip(text, maxChars)
  }

  function withTail(reason) {
    const base = clip(reason, 800)
    if (base.includes('最近日志：')) return base
    const tail = tailText()
    return clip(tail === '' ? base : `${base}｜最近日志：${tail}`, 800)
  }

  // ---- 子进程状态 ----
  let child = null
  let stopping = false
  let disposed = false
  let startedAt = null
  let restarts = 0
  let lastError = null
  let healthy = false

  let restartAttempt = 0
  let restartTimer = null
  let healthTimer = null
  let healthInFlight = false
  let startPromise = null
  let stopPromise = null

  // ---- 父进程退出清理（只注册一次）----
  let parentHandlersAttached = false

  function killChildSync() {
    const proc = child
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return
    try {
      proc.kill('SIGKILL')
    } catch {
      // 进程可能已经消失。
    }
  }

  function onParentExit() {
    killChildSync()
  }

  function onParentSignal() {
    // 只同步杀掉托管子进程；进程退出由宿主 supervisor/CLI 决定，
    // 插件绝不能 process.exit() 抢占优雅关闭。
    killChildSync()
  }

  function attachParentHandlers() {
    if (parentHandlersAttached) return
    parentHandlersAttached = true
    process.once('exit', onParentExit)
    process.once('SIGINT', onParentSignal)
    process.once('SIGTERM', onParentSignal)
  }

  function detachParentHandlers() {
    if (!parentHandlersAttached) return
    parentHandlersAttached = false
    process.off('exit', onParentExit)
    process.off('SIGINT', onParentSignal)
    process.off('SIGTERM', onParentSignal)
  }

  // ---- 健康检查 ----
  function clearHealthLoop() {
    if (healthTimer !== null) {
      clearInterval(healthTimer)
      healthTimer = null
    }
  }

  async function probeHealth() {
    if (!child || healthInFlight) return false
    const owner = child
    healthInFlight = true
    try {
      const res = await fetch(`${baseUrl}/health`, {
        signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS)
      })
      const ok = res.ok
      if (owner === child) {
        healthy = ok
        if (ok) restartAttempt = 0
      }
      return ok
    } catch {
      if (owner === child) healthy = false
      return false
    } finally {
      healthInFlight = false
    }
  }

  function startHealthLoop() {
    clearHealthLoop()
    void probeHealth()
    healthTimer = setInterval(() => {
      void probeHealth()
    }, HEALTH_INTERVAL_MS)
    if (typeof healthTimer.unref === 'function') healthTimer.unref()
  }

  async function waitForHealth(timeoutMs) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (healthy && child) return true
      if (!child) throw new Error(withTail(lastError || '引擎进程已退出'))
      if (await probeHealth()) return true
      if (!child) throw new Error(withTail(lastError || '引擎进程已退出'))
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      await sleep(Math.min(HEALTH_POLL_INTERVAL_MS, remaining))
    }
    if (healthy && child) return true
    throw new Error(
      withTail(`引擎健康检查超时（${timeoutMs}ms）${lastError ? `：${lastError}` : ''}`)
    )
  }

  // ---- 重启退避 ----
  function clearRestartTimer() {
    if (restartTimer !== null) {
      clearTimeout(restartTimer)
      restartTimer = null
    }
  }

  function scheduleRestart() {
    if (stopping || disposed || restartTimer !== null) return
    const attempt = restartAttempt++
    const ceiling = Math.min(restartMaxMs, restartBaseMs * 2 ** Math.min(attempt, 30))
    // 抖动落在 [0.5, 1] 之间，避免多个实例同时重启打满 CPU。
    const delay = Math.max(0, Math.round(ceiling * (0.5 + Math.random() * 0.5)))
    restartTimer = setTimeout(() => {
      restartTimer = null
      if (stopping || disposed) return
      try {
        spawnChild()
        restarts += 1
      } catch (err) {
        lastError = clip(`重启失败：${err?.message ?? err}`, 200)
        scheduleRestart()
      }
    }, delay)
    if (typeof restartTimer.unref === 'function') restartTimer.unref()
  }

  // ---- 启动 / 退出 ----
  function spawnChild() {
    if (!binaryPath) throw new Error('binaryPath 未配置')
    const proc = spawn(binaryPath, [], {
      cwd,
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false
    })
    child = proc
    startedAt = Date.now()
    healthy = false
    attachStream(proc.stdout, proc)
    attachStream(proc.stderr, proc)
    proc.once('error', (err) => {
      if (proc !== child) return
      lastError = clip(`启动失败：${err?.message ?? err}`, 200)
      handleExit(proc, null, null)
    })
    // 'close' 在 stdio 关闭后触发，失败诊断才能拿到完整输出。
    proc.once('close', (code, signal) => {
      handleExit(proc, code, signal)
    })
    startHealthLoop()
    return proc
  }

  function handleExit(proc, code, signal) {
    if (proc.__engineGone) return
    proc.__engineGone = true
    if (proc !== child) return
    child = null
    healthy = false
    clearHealthLoop()
    if (stopping || disposed) return
    lastError = withTail(`引擎退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`)
    scheduleRestart()
  }

  function waitForExit(proc, timeoutMs) {
    return new Promise((resolve) => {
      if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
        resolve(true)
        return
      }
      let done = false
      const finish = (exited) => {
        if (done) return
        done = true
        clearTimeout(timer)
        proc.off('exit', onExit)
        resolve(exited)
      }
      const onExit = () => finish(true)
      const timer = setTimeout(() => finish(false), timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      proc.once('exit', onExit)
    })
  }

  async function terminateProc(proc, signal, timeoutMs) {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return true
    const exited = waitForExit(proc, timeoutMs)
    try {
      proc.kill(signal)
    } catch {
      // 已退出。
    }
    if (await exited) return true
    const hardExited = waitForExit(proc, timeoutMs)
    try {
      proc.kill('SIGKILL')
    } catch {
      // ignore
    }
    return hardExited
  }

  async function killForFailedStart(proc) {
    stopping = true
    clearRestartTimer()
    clearHealthLoop()
    await terminateProc(proc, 'SIGKILL', Math.max(shutdownTimeoutMs, 1_000))
    if (child === proc) child = null
    healthy = false
  }

  async function start(options = {}) {
    if (disposed) throw new Error('engine manager 已释放')
    if (stopPromise) await stopPromise
    if (startPromise) return startPromise
    if (child) {
      if (options.waitForHealth !== false) await waitForHealth(startupTimeoutMs)
      return status()
    }

    startPromise = (async () => {
      if (!binaryPath) throw new Error('engine.binaryPath 未配置')
      if (!dataDir) throw new Error('engine.dataDir 未配置')
      stopping = false
      lastError = null
      restartAttempt = 0
      await mkdir(dataDir, { recursive: true })
      if (stopping) throw new Error('启动已取消')
      clearRestartTimer()
      if (await isPortOpen(host, port)) {
        throw new Error(`端口 ${port} 已被占用，拒绝启动（不会杀掉现有进程）`)
      }
      attachParentHandlers()
      const proc = spawnChild()
      if (options.waitForHealth !== false) {
        try {
          await waitForHealth(startupTimeoutMs)
        } catch (err) {
          lastError = clip(err?.message ?? err, 800)
          await killForFailedStart(proc)
          throw err
        }
      }
      return status()
    })().finally(() => {
      startPromise = null
    })
    return startPromise
  }

  function stop() {
    if (stopPromise) return stopPromise
    stopPromise = (async () => {
      stopping = true
      clearRestartTimer()
      clearHealthLoop()
      healthy = false
      const proc = child
      if (proc) await terminateProc(proc, 'SIGTERM', shutdownTimeoutMs)
      if (child === proc) child = null
      // stop() 可能发生在 mkdir / 端口探测期间，等 start 自己退出。
      if (startPromise) await startPromise.catch(() => {})
      startedAt = null
      restartAttempt = 0
      detachParentHandlers()
    })().finally(() => {
      stopPromise = null
    })
    return stopPromise
  }

  async function restart() {
    await stop()
    return start()
  }

  function status() {
    const proc = child
    const running = Boolean(proc && proc.exitCode === null && proc.signalCode === null)
    return {
      mode: 'managed-lite',
      running,
      pid: running ? proc.pid : null,
      port,
      baseUrl,
      healthy: running ? healthy : false,
      startedAt: running ? startedAt : null,
      uptimeMs: running && startedAt !== null ? Date.now() - startedAt : 0,
      restarts,
      lastError,
      rssBytes: running ? readRssBytes(proc.pid) : null,
      logLines: logLines.length
    }
  }

  // 末尾 limit 行（默认 50）；返回副本，调用方改不动 ring。
  function logs(limit = 50) {
    const count = int(limit, 1, maxLogLines, 50)
    return logLines.slice(-count)
  }

  async function ensureReady() {
    if (child && healthy) return status()
    await start()
    return status()
  }

  if (ctx && typeof ctx.on === 'function') {
    ctx.on('dispose', () => {
      disposed = true
      return stop()
    })
  }

  return { start, stop, restart, status, logs, baseUrl, ensureReady }
}
