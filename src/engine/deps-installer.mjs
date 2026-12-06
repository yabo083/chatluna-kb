// 本地 OCR 系统依赖补齐（向导安装步骤 / 引擎状态页「一键补齐」共用）。
//
// 不变量（改代码前先读）：
// - 全程 execFile + 固定白名单参数数组：绝不使用 shell 字符串拼接，命令与参数都由本模块常量给出。
// - 绝不 throw：无权限、未知发行版、未知平台、无包管理器、断网、包管理器失败、超时/取消
//   一律返回 { ok:false, ... } 的非阻塞降级结果，由调用方继续推进核心引擎安装。
// - 有界执行：每次外部命令都有超时，整体硬超时默认 180s；每一步都按剩余预算设置 timeout，
//   并透传 AbortSignal（向导「取消安装」），超时只降级不重试。
// - 提权最小化：仅 Linux 非 root 时探测 `sudo -n true`；失败即放弃，绝不尝试交互式 sudo 或密码。
// - 先探测后安装：tesseract / pdftoppm 已就绪直接跳过；安装成功后重新探测，以探测结果为准。
// - 日志只记录阶段与包管理器名称：绝不打印环境变量、命令输出或任何凭据。
import { execFile } from 'node:child_process'

import { detectEnvironment } from './runtime-probe.mjs'

const DEFAULT_TIMEOUT_MS = 180_000
const COMMAND_EXISTS_TIMEOUT_MS = 2_000
const SUDO_CHECK_TIMEOUT_MS = 5_000
const MAX_BUFFER_BYTES = 256 * 1024

const DEP_LABELS = ['tesseract', 'pdftoppm']

// 白名单：命令 + 参数数组。env 只用于强制非交互，绝不从外部输入拼接。
const MANAGERS = {
  'apt-get': {
    label: 'apt-get',
    manual: 'sudo apt-get update && sudo apt-get install -y --no-install-recommends tesseract-ocr poppler-utils',
    steps: () => [
      { args: ['update'], env: { DEBIAN_FRONTEND: 'noninteractive' } },
      {
        args: ['install', '-y', '--no-install-recommends', 'tesseract-ocr', 'poppler-utils'],
        env: { DEBIAN_FRONTEND: 'noninteractive' }
      }
    ]
  },
  apk: {
    label: 'apk',
    manual: 'sudo apk add --no-cache tesseract-ocr poppler-utils',
    steps: () => [{ args: ['add', '--no-cache', 'tesseract-ocr', 'poppler-utils'] }]
  },
  dnf: {
    label: 'dnf',
    manual: 'sudo dnf install -y tesseract poppler-utils',
    steps: () => [{ args: ['install', '-y', 'tesseract', 'poppler-utils'] }]
  },
  yum: {
    label: 'yum',
    manual: 'sudo yum install -y tesseract poppler-utils',
    steps: () => [{ args: ['install', '-y', 'tesseract', 'poppler-utils'] }]
  },
  pacman: {
    label: 'pacman',
    manual: 'sudo pacman -Sy --noconfirm --needed tesseract poppler',
    steps: () => [{ args: ['-Sy', '--noconfirm', '--needed', 'tesseract', 'poppler'] }]
  },
  brew: {
    label: 'brew',
    manual: 'brew install tesseract poppler',
    steps: () => [{ args: ['install', 'tesseract', 'poppler'] }]
  }
}

const LINUX_MANAGER_ORDER = ['apt-get', 'apk', 'dnf', 'yum', 'pacman']

function int(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function safeLog(logger, level, message) {
  try {
    const fn = logger?.[level]
    if (typeof fn === 'function') fn.call(logger, message)
  } catch {
    // 日志失败绝不影响安装流程。
  }
}

function result({ ok, skipped, ready, missing, manager, message, code }) {
  return { ok, skipped, ready, missing, manager, message, code }
}

// 探测结果归一化：接受 detectEnvironment 的完整快照或最小 { tesseractFound, pdftoppmFound }。
function normalizeProbe(value) {
  const tesseractFound = value?.tesseractFound === true || value?.ocr?.tesseractFound === true
  const pdftoppmFound = value?.pdftoppmFound === true || value?.ocr?.pdftoppmFound === true
  const missing = []
  if (!tesseractFound) missing.push('tesseract')
  if (!pdftoppmFound) missing.push('pdftoppm')
  return { ready: missing.length === 0, missing }
}

function createRunCommand(execFileImpl, deadline, externalSignal) {
  return function runCommand(command, args, { timeoutMs, env } = {}) {
    const remaining = Math.min(timeoutMs ?? DEFAULT_TIMEOUT_MS, deadline - Date.now())
    return new Promise((resolvePromise) => {
      const signal = externalSignal
      if (signal?.aborted) {
        resolvePromise({ ok: false, code: 'ABORTED' })
        return
      }
      if (remaining <= 0) {
        resolvePromise({ ok: false, code: 'TIMEOUT' })
        return
      }

      const options = {
        timeout: remaining,
        killSignal: 'SIGKILL',
        maxBuffer: MAX_BUFFER_BYTES,
        windowsHide: true
      }
      if (env && typeof env === 'object') options.env = env
      if (signal) options.signal = signal

      let settled = false
      let timer = null
      const finish = (outcome) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort)
        }
        resolvePromise(outcome)
      }
      function onAbort() {
        finish({ ok: false, code: 'ABORTED' })
      }
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true })
      }
      timer = setTimeout(() => finish({ ok: false, code: 'TIMEOUT' }), remaining)
      timer.unref?.()

      try {
        execFileImpl(command, args, options, (err, stdout, stderr) => {
          if (!err) {
            finish({ ok: true, code: 'OK', stdout, stderr })
            return
          }
          const code = err.code === 'ENOENT' ? 'ENOENT' : 'FAILED'
          finish({ ok: false, code, error: err, stdout, stderr })
        })
      } catch (err) {
        finish({ ok: false, code: err?.code === 'ENOENT' ? 'ENOENT' : 'FAILED', error: err })
      }
    })
  }
}

function baseEnv(env) {
  if (env && typeof env === 'object') return env
  return process.env
}

function stepEnv(step, env) {
  if (!step.env) return env && typeof env === 'object' ? env : undefined
  return { ...baseEnv(env), ...step.env }
}

function isRoot(getuid) {
  try {
    return typeof getuid === 'function' && getuid() === 0
  } catch {
    return false
  }
}

export async function ensureLocalOcrDeps(options = {}) {
  const execFileImpl = typeof options.execFileImpl === 'function' ? options.execFileImpl : execFile
  const platform = options.platform ?? process.platform
  const getuid = options.getuid === undefined ? process.getuid : options.getuid
  const logger = options.logger ?? null
  const timeoutMs = int(options.timeoutMs, 100, 3_600_000, DEFAULT_TIMEOUT_MS)
  const force = options.force === true
  const externalSignal = options.signal ?? null
  const env = options.env && typeof options.env === 'object' ? options.env : undefined

  let initialMissing = [...DEP_LABELS]
  let manager = null
  let useSudo = false

  try {
    if (externalSignal?.aborted) {
      return result({
        ok: false,
        skipped: false,
        ready: false,
        missing: initialMissing,
        manager: null,
        message: '已取消本地 OCR 组件安装',
        code: 'CANCELLED'
      })
    }

    const deadline = Date.now() + timeoutMs
    const runCommand = createRunCommand(execFileImpl, deadline, externalSignal)

    const probe =
      typeof options.probe === 'function'
        ? options.probe
        : () => detectEnvironment({ platform, env })

    const probeOnce = async () => normalizeProbe(await probe())
    const first = await probeOnce()
    initialMissing = first.missing

    if (first.ready && !force) {
      return result({
        ok: true,
        skipped: true,
        ready: true,
        missing: [],
        manager: null,
        message: '本地 OCR 组件已就绪（tesseract / pdftoppm）',
        code: 'ALREADY_READY'
      })
    }

    const commandExists = async (command) => {
      const res = await runCommand(command, ['--version'], { timeoutMs: COMMAND_EXISTS_TIMEOUT_MS })
      return res.code !== 'ENOENT' && res.code !== 'ABORTED' && res.code !== 'TIMEOUT'
        ? res.ok || res.code === 'FAILED'
        : false
    }

    if (platform === 'linux') {
      for (const candidate of LINUX_MANAGER_ORDER) {
        if (await commandExists(candidate)) {
          manager = candidate
          break
        }
      }
    } else if (platform === 'darwin') {
      if (await commandExists('brew')) manager = 'brew'
    } else {
      return result({
        ok: false,
        skipped: false,
        ready: false,
        missing: initialMissing,
        manager: null,
        message: `当前平台（${platform}）不支持自动安装本地 OCR 组件，如需扫描件 OCR 请手动安装 tesseract 与 poppler`,
        code: 'UNSUPPORTED_PLATFORM'
      })
    }

    if (externalSignal?.aborted) {
      return result({
        ok: false,
        skipped: false,
        ready: false,
        missing: initialMissing,
        manager,
        message: '已取消本地 OCR 组件安装',
        code: 'CANCELLED'
      })
    }

    if (manager === null) {
      return result({
        ok: false,
        skipped: false,
        ready: false,
        missing: initialMissing,
        manager: null,
        message: '未检测到受支持的包管理器（apt-get / apk / dnf / yum / pacman / brew），如需扫描件 OCR 请手动安装 tesseract 与 poppler',
        code: 'NO_PACKAGE_MANAGER'
      })
    }

    if (platform === 'linux' && !isRoot(getuid)) {
      let sudoOk
      if (typeof options.sudoCheck === 'boolean') {
        sudoOk = options.sudoCheck
      } else if (typeof options.sudoCheck === 'function') {
        try {
          sudoOk = (await options.sudoCheck()) === true
        } catch {
          sudoOk = false
        }
      } else {
        const check = await runCommand('sudo', ['-n', 'true'], { timeoutMs: SUDO_CHECK_TIMEOUT_MS })
        sudoOk = check.ok
      }
      if (!sudoOk) {
        const hint = MANAGERS[manager].manual
        return result({
          ok: false,
          skipped: false,
          ready: false,
          missing: initialMissing,
          manager,
          message: `本地 OCR 系统组件未能自动安装（原因：无系统包管理权限）；如需扫描件 OCR，请手动运行：${hint}`,
          code: 'NO_PERMISSION'
        })
      }
      useSudo = true
    }

    safeLog(logger, 'info', `正在补齐本地 OCR 组件（${MANAGERS[manager].label}）…`)

    const steps = MANAGERS[manager].steps()
    for (const step of steps) {
      if (externalSignal?.aborted) {
        return result({
          ok: false,
          skipped: false,
          ready: false,
          missing: initialMissing,
          manager,
          message: '已取消本地 OCR 组件安装',
          code: 'CANCELLED'
        })
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        safeLog(logger, 'warn', `补齐本地 OCR 组件超时（${MANAGERS[manager].label}）`)
        return result({
          ok: false,
          skipped: false,
          ready: false,
          missing: initialMissing,
          manager,
          message: `本地 OCR 系统组件安装超时（${Math.round(timeoutMs / 1000)}s），已跳过，不影响文本 / Markdown / Office 解析`,
          code: 'TIMEOUT'
        })
      }
      const command = useSudo ? 'sudo' : manager
      const args = useSudo ? ['-n', manager, ...step.args] : step.args
      const res = await runCommand(command, args, {
        timeoutMs: remaining,
        env: stepEnv(step, env)
      })
      if (res.code === 'ABORTED') {
        return result({
          ok: false,
          skipped: false,
          ready: false,
          missing: initialMissing,
          manager,
          message: '已取消本地 OCR 组件安装',
          code: 'CANCELLED'
        })
      }
      if (res.code === 'TIMEOUT') {
        safeLog(logger, 'warn', `补齐本地 OCR 组件超时（${MANAGERS[manager].label}）`)
        return result({
          ok: false,
          skipped: false,
          ready: false,
          missing: initialMissing,
          manager,
          message: `本地 OCR 系统组件安装超时（${Math.round(timeoutMs / 1000)}s），已跳过，不影响文本 / Markdown / Office 解析`,
          code: 'TIMEOUT'
        })
      }
      if (!res.ok) {
        safeLog(logger, 'warn', `补齐本地 OCR 组件失败（${MANAGERS[manager].label}）`)
        return result({
          ok: false,
          skipped: false,
          ready: false,
          missing: initialMissing,
          manager,
          message: `本地 OCR 系统组件安装失败（${MANAGERS[manager].label}），已跳过，不影响文本 / Markdown / Office 解析；如需扫描件 OCR，请手动运行：${MANAGERS[manager].manual}`,
          code: 'INSTALL_FAILED'
        })
      }
    }

    const after = await probeOnce()
    if (after.ready) {
      safeLog(logger, 'info', `本地 OCR 组件已安装（${MANAGERS[manager].label}）`)
      return result({
        ok: true,
        skipped: false,
        ready: true,
        missing: [],
        manager,
        message: '本地 OCR 组件已安装（tesseract / pdftoppm）',
        code: 'INSTALLED'
      })
    }

    safeLog(logger, 'warn', '本地 OCR 组件安装命令已执行，但重新探测仍未就绪')
    return result({
      ok: false,
      skipped: false,
      ready: false,
      missing: after.missing,
      manager,
      message: `安装命令已执行，但仍未检测到 ${after.missing.join(' / ')}，请手动检查；文本 / Markdown / Office 解析不受影响`,
      code: 'VERIFY_FAILED'
    })
  } catch (err) {
    safeLog(logger, 'warn', '补齐本地 OCR 组件时发生内部错误，已降级跳过')
    return result({
      ok: false,
      skipped: false,
      ready: false,
      missing: initialMissing,
      manager,
      message: '本地 OCR 系统组件补齐过程发生内部错误，已跳过，不影响文本 / Markdown / Office 解析',
      code: 'INTERNAL_ERROR'
    })
  }
}
