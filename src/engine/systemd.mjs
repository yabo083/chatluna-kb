// 独立 systemd 单元控制器（Phase A2）。
//
// 不变量（改代码前先读）：
// - 只操作白名单内的 unit：名字必须匹配严格正则且落在 allowedUnits 中；参数永远以
//   execFile 数组形式传递，绝不经过 shell，也绝不把 unit 拼进命令行字符串。
// - 本进程只读状态、看日志、按管理员显式操作 start/stop/restart；boot/dispose 绝不
//   自动启停服务（dispose 无 stop 副作用）。
// - status() 永不抛出：systemctl 失败或健康探测失败都折叠成 running:false + lastError。
// - 日志与错误文本有界：去 ANSI/C0 控制字符、单行 ≤500 字、总数 ≤200 行 / 64KB。
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'

const UNIT_RE = /^[a-zA-Z0-9_.@][a-zA-Z0-9_.@-]*\.service$/
const SHOW_FIELDS = [
  'ActiveState',
  'SubState',
  'MainPID',
  'MemoryCurrent',
  'TasksCurrent',
  'NRestarts',
  'ActiveEnterTimestamp',
  'UnitFileState'
].join(',')

const MAX_LOG_LINE = 500
const MAX_LOG_LINES = 200
const MAX_LOG_BYTES = 65_536
const SHOW_TIMEOUT_MS = 5_000
const ACTION_TIMEOUT_MS = 30_000
const JOURNAL_TIMEOUT_MS = 5_000

// CSI/OSC 转义与 C0 控制字符都不该出现在日志或状态里。
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

const int = (value, min, max, fallback) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function sanitizeLine(raw) {
  return String(raw ?? '')
    .replace(ANSI_RE, '')
    .replace(/\r/g, '')
    .replace(CONTROL_RE, '')
    .replace(/\s+$/u, '')
}

function clipLine(line) {
  if (line.length <= MAX_LOG_LINE) return line
  return line.slice(0, MAX_LOG_LINE - 1) + '…'
}

const oneLine = (err) => {
  const text = (err instanceof Error ? err.message : String(err ?? ''))
    .replace(ANSI_RE, '')
    .replace(CONTROL_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length <= 200 ? text : text.slice(0, 199) + '…'
}

// 兼容注入 runner 可能返回字符串或 { stdout } 两种形态。
const readStdout = (value) => {
  if (typeof value === 'string') return value
  if (value !== null && typeof value === 'object' && typeof value.stdout === 'string') return value.stdout
  return String(value ?? '')
}

// systemd's MemoryCurrent is the cgroup charge, which excludes reclaimable
// executable file pages. The UI labels this metric RSS, so prefer the
// process's own VmRSS when /proc is readable and fall back to the cgroup.
async function readProcessRSS(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null
  try {
    const text = await readFile(`/proc/${pid}/status`, 'utf8')
    const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(text)
    if (!match) return null
    const kb = Number(match[1])
    return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null
  } catch {
    return null
  }
}

// 默认 runner：stdout 以字符串返回；失败保留 code/stdout 供调用方判断，但绝不外传。
const execFileImpl = (file, args, options = {}) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { encoding: 'utf8', maxBuffer: 256 * 1024, timeout: options.timeout, windowsHide: true },
      (err, stdout) => {
        if (err) reject(err)
        else resolve(String(stdout ?? ''))
      }
    )
  })

function parseShow(text) {
  const values = {}
  for (const line of String(text ?? '').split('\n')) {
    const at = line.indexOf('=')
    if (at <= 0) continue
    values[line.slice(0, at).trim()] = line.slice(at + 1).trim()
  }
  const toCount = (raw) => {
    if (raw === undefined || raw === '' || raw === '[not set]') return null
    const n = Number(raw)
    // 未设置时 systemd 会打印 2^64-1 之类的哨兵，直接当 null。
    if (!Number.isFinite(n) || n < 0 || n > Number.MAX_SAFE_INTEGER) return null
    return Math.trunc(n)
  }
  // systemd 输出形如 "Sat 2026-12-05 23:52:06 CST"；Date.parse 会把 CST 误认成
  // 美国中部时间。丢掉星期与短时区名，按本机时区解析日期时间部分。
  const parseTimestamp = (raw) => {
    if (!raw) return null
    const match = /^(?:\w{3}\s+)?(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\s+\S+)?$/.exec(
      raw.trim()
    )
    const ms = Date.parse(match ? `${match[1]}T${match[2]}` : raw)
    return Number.isFinite(ms) ? ms : null
  }
  const pid = toCount(values.MainPID)
  return {
    activeState: values.ActiveState || 'unknown',
    subState: values.SubState || 'unknown',
    pid: pid !== null && pid > 0 ? pid : null,
    memoryBytes: toCount(values.MemoryCurrent),
    tasks: toCount(values.TasksCurrent),
    restarts: toCount(values.NRestarts),
    startedAt: parseTimestamp(values.ActiveEnterTimestamp),
    unitFileState: values.UnitFileState || ''
  }
}

export function createSystemdController(config = {}, options = {}) {
  const run = typeof options.run === 'function' ? options.run : execFileImpl
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch
  const logger = options.logger

  const unit = typeof config.unit === 'string' ? config.unit.trim() : ''
  const baseUrl = String(config.baseUrl ?? '').trim().replace(/\/+$/, '')
  const healthTimeoutMs = int(config.healthTimeoutMs, 100, 30_000, 3_000)
  const logsLimit = int(config.logsLimit, 1, MAX_LOG_LINES, 100)
  const allowedUnits = new Set(
    (Array.isArray(config.allowedUnits) ? config.allowedUnits : ['weknora-lite-kb.service'])
      .map((value) => String(value ?? '').trim())
      .filter((value) => value !== '')
  )

  let disposed = false

  function isAllowed() {
    return UNIT_RE.test(unit) && allowedUnits.has(unit)
  }

  function assertAllowed() {
    if (!isAllowed()) throw new Error('拒绝的 systemd unit（不在白名单或格式非法）')
    if (disposed) throw new Error('systemd controller 已释放')
  }

  function describe(verb, err) {
    const code = typeof err?.code === 'string' ? err.code : ''
    const detail = code === 'ENOENT' ? 'systemctl 不存在' : oneLine(err)
    return new Error(`systemctl ${verb} ${unit} 失败${detail !== '' ? `：${detail}` : ''}`)
  }

  async function probeHealth() {
    if (!/^https?:\/\//i.test(baseUrl)) return { ok: false, status: 0 }
    try {
      const res = await fetchImpl(`${baseUrl}/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(healthTimeoutMs)
      })
      return { ok: res?.ok === true, status: Number(res?.status) || 0 }
    } catch {
      return { ok: false, status: 0 }
    }
  }

  async function runVerb(verb) {
    assertAllowed()
    try {
      await run('/bin/systemctl', [verb, unit], { timeout: ACTION_TIMEOUT_MS })
    } catch (err) {
      throw describe(verb, err)
    }
    return { ok: true, action: verb, unit }
  }

  function start() {
    return runVerb('start')
  }

  function stop() {
    return runVerb('stop')
  }

  function restart() {
    return runVerb('restart')
  }

  async function logs(limit = logsLimit) {
    if (!isAllowed()) return []
    const count = int(limit, 1, MAX_LOG_LINES, logsLimit)
    let output
    try {
      output = await run(
        'journalctl',
        ['-u', unit, '-n', String(count), '--no-pager', '-o', 'cat'],
        { timeout: JOURNAL_TIMEOUT_MS }
      )
    } catch {
      return []
    }
    const raw = readStdout(output).split('\n')
    if (raw.length > 0 && raw[raw.length - 1] === '') raw.pop()
    const cleaned = []
    for (const line of raw) {
      const text = clipLine(sanitizeLine(line))
      if (text !== '') cleaned.push(text)
      if (cleaned.length > MAX_LOG_LINES) cleaned.shift()
    }
    // 从尾部往前保留，总量同时受行数与字节数约束。
    const kept = []
    let bytes = 0
    for (let i = cleaned.length - 1; i >= 0; i -= 1) {
      const line = cleaned[i]
      const size = Buffer.byteLength(line, 'utf8') + 1
      if (bytes + size > MAX_LOG_BYTES) break
      kept.unshift(line)
      bytes += size
    }
    return kept
  }

  async function status() {
    const result = {
      mode: 'systemd',
      unit,
      active: false,
      activeState: 'unknown',
      subState: 'unknown',
      pid: null,
      running: false,
      memoryBytes: null,
      rssBytes: null,
      tasks: null,
      restarts: null,
      startedAt: null,
      uptimeMs: 0,
      healthy: false,
      baseUrl,
      unitFileState: '',
      logs: [],
      lastError: ''
    }
    try {
      assertAllowed()
      const output = await run(
        '/bin/systemctl',
        ['show', unit, '-p', SHOW_FIELDS, '--no-pager'],
        { timeout: SHOW_TIMEOUT_MS }
      )
      const parsed = parseShow(readStdout(output))
      Object.assign(result, parsed)
      result.active = parsed.activeState === 'active'
      result.running = result.active && parsed.pid !== null
      result.uptimeMs =
        result.running && parsed.startedAt !== null ? Math.max(0, Date.now() - parsed.startedAt) : 0
      if (result.running) {
        result.rssBytes = await readProcessRSS(parsed.pid)
        const health = await probeHealth()
        result.healthy = health.ok === true
        result.health = health
      }
      result.logs = await logs(50)
    } catch (err) {
      result.active = false
      result.running = false
      result.healthy = false
      result.uptimeMs = 0
      result.lastError = oneLine(err)
    }
    return result
  }

  // 释放只标记不再接受动作；绝不调用 systemctl stop（服务生命周期归 systemd）。
  function dispose() {
    disposed = true
    try {
      logger?.debug?.('systemd: controller disposed (service left running)')
    } catch {}
  }

  return { start, stop, restart, status, logs, dispose, unit, baseUrl }
}
