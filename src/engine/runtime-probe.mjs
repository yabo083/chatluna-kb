// 运行环境只读探测（安装向导 kb.detect 与状态快照共用）。
//
// 不变量：
// - 只读：只执行 --version/-v 探测与文件 stat/readdir，不安装、不写盘、不启动服务。
// - 每次外部命令都有超时；命令不存在（ENOENT）视为未安装，绝不抛给调用方。
// - 探测结果有界：语言列表最多 32 项，版本/路径按固定长度截断。
// - 缓存由调用方负责（本模块每次调用都重新探测）。
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { platformInfo } from './installer.mjs'

const DEFAULT_TIMEOUT_MS = 2_000
const MAX_LANGUAGES = 32
const PATH_MAX = 300

const clip = (value, max = PATH_MAX) => {
  const text = typeof value === 'string' ? value : String(value ?? '')
  return text.length <= max ? text : text.slice(0, max - 1) + '…'
}

function int(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

// 命令存在但参数/版本输出非零（如 pdftoppm -v）仍算已安装；只有 ENOENT 才算缺失。
function commandAvailable(command, args, timeoutMs, env) {
  return new Promise((resolvePromise) => {
    if (typeof command !== 'string' || command.trim() === '') {
      resolvePromise(false)
      return
    }
    const options = {
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024,
      windowsHide: true
    }
    if (env && typeof env === 'object') options.env = env
    try {
      execFile(command, args, options, (err) => {
        resolvePromise(!err || err.code !== 'ENOENT')
      })
    } catch {
      resolvePromise(false)
    }
  })
}

function readVersionFile(dir) {
  try {
    const text = readFileSync(join(dir, 'VERSION'), 'utf8')
    const line = text.split(/\r?\n/, 1)[0].trim()
    return line ? clip(line, 64) : null
  } catch {
    return null
  }
}

function inspectBinary(binaryPath, platform = process.platform) {
  const path = resolve(String(binaryPath ?? ''))
  const info = statSync(path, { throwIfNoEntry: false })
  if (!info || !info.isFile()) {
    return { path: clip(path), installed: false, executable: false, version: null }
  }
  let executable = false
  if (platform === 'win32') {
    // Windows 没有执行位：已存在的 .exe 即可执行。
    executable = path.toLowerCase().endsWith('.exe')
  } else {
    try {
      // 只判断权限位，不执行二进制。
      executable = (info.mode & 0o111) !== 0
    } catch {}
  }
  return {
    path: clip(path),
    installed: true,
    executable,
    version: readVersionFile(dirname(path))
  }
}

function inspectTessdata(candidates) {
  for (const candidate of candidates) {
    const dir = resolve(candidate)
    if (!existsSync(dir)) continue
    let languages = []
    try {
      languages = readdirSync(dir)
        .filter((name) => name.endsWith('.traineddata'))
        .map((name) => name.slice(0, -'.traineddata'.length))
        .filter((name) => name !== '')
        .sort()
        .slice(0, MAX_LANGUAGES)
    } catch {}
    return {
      dir: clip(dir),
      ready: languages.length > 0,
      languages
    }
  }
  const fallback = candidates.length > 0 ? resolve(candidates[0]) : ''
  return { dir: fallback ? clip(fallback) : '', ready: false, languages: [] }
}

/**
 * @param {{
 *   platform?: string,
 *   arch?: string,
 *   binaryPath?: string,
 *   dataDir?: string,
 *   tessdataDir?: string,
 *   timeoutMs?: number,
 *   env?: NodeJS.ProcessEnv
 * }} config
 */
export async function detectEnvironment(config = {}) {
  const os = config.platform ?? process.platform
  const arch = config.arch ?? process.arch
  const { key, supported } = platformInfo(os, arch)
  const timeoutMs = int(config.timeoutMs, 200, 30_000, DEFAULT_TIMEOUT_MS)
  const binary = inspectBinary(config.binaryPath ?? '', os)

  const tessdataCandidates = []
  const explicitTessdata = String(config.tessdataDir ?? '').trim()
  if (explicitTessdata !== '') tessdataCandidates.push(explicitTessdata)
  const binaryDir = dirname(resolve(String(config.binaryPath ?? '')))
  tessdataCandidates.push(join(binaryDir, 'tessdata'))
  const dataDir = String(config.dataDir ?? '').trim()
  if (dataDir !== '') {
    tessdataCandidates.push(join(dataDir, 'weknora-lite', 'tessdata'))
    tessdataCandidates.push(join(dataDir, 'tessdata'))
  }
  const tessdata = inspectTessdata(tessdataCandidates)

  const env = config.env && typeof config.env === 'object' ? config.env : null
  const [tesseractFound, pdftoppmFound] = await Promise.all([
    commandAvailable('tesseract', ['--version'], timeoutMs, env),
    commandAvailable('pdftoppm', ['-v'], timeoutMs, env)
  ])

  return {
    platform: os,
    arch,
    platformKey: key,
    supported,
    binary,
    engineInstalled: binary.installed,
    tesseractFound,
    pdftoppmFound,
    tessdataDir: tessdata.dir,
    tessdataReady: tessdata.ready,
    tessdataLanguages: tessdata.languages,
    ocr: {
      ready: tesseractFound && pdftoppmFound && tessdata.ready,
      engine: 'tesseract',
      tessdataDir: tessdata.dir,
      tesseractFound,
      pdftoppmFound
    }
  }
}
