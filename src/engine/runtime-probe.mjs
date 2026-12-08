// 运行环境只读探测（安装向导 kb.detect 与状态快照共用）。
//
// 不变量：
// - 只读：只执行 --version/-v 探测与文件 stat/readdir，不安装、不写盘、不启动服务。
// - 每次外部命令都有超时；命令不存在（ENOENT）视为未安装，绝不抛给调用方。
// - OCR 组件包模式（ocrMode='pack'）只检查包内 bin/，绝不回退到 PATH；
//   系统模式（ocrMode='system'）沿用 PATH，且不会设置 tessdata 环境。
// - 探测结果有界：语言列表最多 32 项，版本/路径按固定长度截断。
// - 缓存由调用方负责（本模块每次调用都重新探测）。
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { platformInfo } from './installer.mjs'

const DEFAULT_TIMEOUT_MS = 2_000
const MAX_LANGUAGES = 32
const PATH_MAX = 300
const REQUIRED_LANGUAGES = ['chi_sim', 'eng']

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

function commandOutput(command, args, timeoutMs, env) {
  return new Promise((resolvePromise) => {
    if (typeof command !== 'string' || command.trim() === '') {
      resolvePromise({ ok: false, text: '' })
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
      execFile(command, args, options, (err, stdout, stderr) => {
        if (err !== null && err !== undefined) {
          resolvePromise({ ok: false, text: String(stderr ?? '') })
          return
        }
        resolvePromise({ ok: true, text: `${String(stdout ?? '')}\n${String(stderr ?? '')}` })
      })
    } catch {
      resolvePromise({ ok: false, text: '' })
    }
  })
}

function parseLanguageList(text) {
  const names = new Set()
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/)
    if (fields.length !== 1) continue
    const name = fields[0]
    if (name === '' || name.includes(':') || name.includes('/') || name.includes('\\')) continue
    names.add(name)
  }
  return [...names].sort().slice(0, MAX_LANGUAGES)
}

function withTessdataEnv(env, tessdataDir) {
  if (tessdataDir === '') return env
  const base = env && typeof env === 'object' ? env : process.env
  const next = { ...base }
  delete next.TESSDATA_PREFIX
  next.TESSDATA_PREFIX = tessdataDir
  return next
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

function packToolPath(binDir, name, platform) {
  if (typeof binDir !== 'string' || binDir.trim() === '') return null
  const suffix = platform === 'win32' ? '.exe' : ''
  return join(resolve(binDir), `${name}${suffix}`)
}

function packToolState(binDir, name, platform) {
  const path = packToolPath(binDir, name, platform)
  if (path === null) return { found: false, path: null, executable: false }
  const info = statSync(path, { throwIfNoEntry: false })
  if (!info || !info.isFile()) return { found: false, path: clip(path), executable: false }
  let executable = true
  if (platform !== 'win32') {
    try {
      executable = (info.mode & 0o111) !== 0
    } catch {
      executable = false
    }
  }
  return { found: true, path: clip(path), executable }
}

/**
 * @param {{
 *   platform?: string,
 *   arch?: string,
 *   binaryPath?: string,
 *   dataDir?: string,
 *   tessdataDir?: string,
 *   ocrBinDir?: string,
 *   ocrMode?: 'pack' | 'system',
 *   ocrSource?: 'pack' | 'system' | 'none',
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
  const mode = config.ocrMode === 'pack' ? 'pack' : 'system'
  const env = config.env && typeof config.env === 'object' ? config.env : null

  const explicitTessdata = String(config.tessdataDir ?? '').trim()
  const commandEnv = withTessdataEnv(env, explicitTessdata)
  let tesseractFound = false
  let pdftoppmFound = false
  let tesseractPath = null
  let pdftoppmPath = null
  let languages = []
  let tessdataDir = explicitTessdata
  let broken = false

  if (mode === 'pack') {
    const binDir = String(config.ocrBinDir ?? '').trim()
    const tess = packToolState(binDir, 'tesseract', os)
    const pdf = packToolState(binDir, 'pdftoppm', os)
    tesseractPath = tess.path
    pdftoppmPath = pdf.path
    if (tess.found && tess.executable) {
      tesseractFound = await commandAvailable(tess.path, ['--version'], timeoutMs, commandEnv)
      broken = tess.found && !tesseractFound
    }
    if (pdf.found && pdf.executable) {
      pdftoppmFound = await commandAvailable(pdf.path, ['-v'], timeoutMs, commandEnv)
    }
    // Pack layout is fixed: <packRoot>/bin and <packRoot>/tessdata.
    if (binDir !== '') {
      tessdataDir = explicitTessdata || join(dirname(resolve(binDir)), 'tessdata')
      languages = inspectTessdata([tessdataDir]).languages
    }
  } else {
    ;[tesseractFound, pdftoppmFound] = await Promise.all([
      commandAvailable('tesseract', ['--version'], timeoutMs, commandEnv),
      commandAvailable('pdftoppm', ['-v'], timeoutMs, commandEnv)
    ])
    tesseractPath = tesseractFound ? 'tesseract' : null
    pdftoppmPath = pdftoppmFound ? 'pdftoppm' : null
    if (tesseractFound) {
      const listed = await commandOutput('tesseract', ['--list-langs'], timeoutMs, commandEnv)
      if (listed.ok) languages = parseLanguageList(listed.text)
      else broken = true
    }
    // System mode never guesses a project-local tessdata directory: only an
    // explicit override or tesseract's own --list-langs is authoritative.
    if (explicitTessdata !== '' && languages.length === 0) {
      languages = inspectTessdata([explicitTessdata]).languages
    }
  }

  const tessdata = {
    dir: clip(tessdataDir),
    ready: languages.length > 0,
    languages
  }
  const missingLanguages = REQUIRED_LANGUAGES.filter((language) => !languages.includes(language))
  const ready = tesseractFound && missingLanguages.length === 0
  const state = broken
    ? 'broken'
    : !tesseractFound
      ? 'not_installed'
      : ready && pdftoppmFound
        ? 'ready'
        : 'partial'
  const source =
    config.ocrSource === 'pack' || config.ocrSource === 'system'
      ? config.ocrSource
      : mode === 'pack'
        ? tesseractFound || pdftoppmFound
          ? 'pack'
          : 'none'
        : tesseractFound || pdftoppmFound
          ? 'system'
          : 'none'
  const binDir = mode === 'pack' ? String(config.ocrBinDir ?? '') : ''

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
      ready,
      engine: 'tesseract',
      mode,
      source,
      state,
      binDir,
      tessdataDir: tessdata.dir,
      tesseractFound,
      pdftoppmFound,
      tesseractPath,
      pdftoppmPath,
      languages: tessdata.languages,
      missingLanguages
    }
  }
}
