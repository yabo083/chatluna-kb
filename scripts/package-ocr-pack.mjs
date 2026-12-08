#!/usr/bin/env node
// Package a staged OCR tools directory into a signed OCR release manifest.
//
// This script does not build Tesseract/Poppler. Point it at a directory that
// already contains the platform-native binaries and the required tessdata:
//
//   OCR_PACK_PLATFORM=linux-amd64 \
//   OCR_PACK_VERSION=2026.12.0 \
//   OCR_PACK_SOURCE_DIR=/tmp/ocr-tools \
//   OCR_PACK_URL_BASE=https://example.invalid/releases/download/ocr-2026.12.0 \
//   OCR_PACK_OUT=/tmp/ocr-dist \
//   OCR_SIGNING_KEY_FILE=/path/to/ocr-signing-key.pem \
//     node scripts/package-ocr-pack.mjs
//
// Layout expected in OCR_PACK_SOURCE_DIR (the top-level directory name is
// preserved in the archive; the manager accepts exactly one top-level dir):
//   bin/tesseract[.exe]
//   bin/pdftoppm[.exe]
//   tessdata/chi_sim.traineddata
//   tessdata/eng.traineddata
//   LICENSE | NOTICE | LICENSES/... | third-party/...
//
// The script merges an existing <out>/ocr-release.json platform entry, writes
// <out>/ocr-tools-<platform>.tar.gz, and signs the manifest when
// OCR_SIGNING_KEY_FILE or OCR_SIGNING_KEY is set.
import { createHash, createPrivateKey, sign as signBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createReadStream, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

const REQUIRED_LANGUAGES = ['chi_sim', 'eng']
const MAX_VERSION = 64

function die(message) {
  console.error(`error: ${message}`)
  process.exit(1)
}

function env(name) {
  return String(process.env[name] ?? '').trim()
}

function platformName(platform) {
  if (platform === 'win32-amd64') return 'win32-amd64'
  if (platform === 'linux-amd64') return 'linux-amd64'
  if (platform === 'linux-arm64') return 'linux-arm64'
  die(`unsupported OCR_PACK_PLATFORM: ${platform || '(empty)'}`)
}

function binary(platform, name) {
  return platform.startsWith('win32-') ? `${name}.exe` : name
}

function sha256File(path) {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolvePromise(hash.digest('hex')))
  })
}

function runTar(args) {
  return new Promise((resolvePromise, reject) => {
    execFile('tar', args, { maxBuffer: 256 * 1024 }, (err) => {
      if (err) reject(err)
      else resolvePromise()
    })
  })
}

function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function hasLicense(root) {
  const names = readdirSync(root)
  if (names.some((name) => /^(licen[cs]e|notice|copying|third[-_]?party)/i.test(name))) return true
  for (const name of names) {
    if (!/^(licen[cs]es?|third[-_]?party)$/i.test(name)) continue
    let nested = []
    try {
      nested = readdirSync(join(root, name))
    } catch {
      nested = []
    }
    if (nested.some((entry) => /^(licen[cs]e|notice|copying)/i.test(entry))) return true
  }
  return false
}

async function main() {
  const platform = platformName(env('OCR_PACK_PLATFORM'))
  const version = env('OCR_PACK_VERSION')
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(version) || version === '.' || version === '..' || version.length > MAX_VERSION) {
    die('OCR_PACK_VERSION must be a safe single path segment')
  }
  const source = resolve(env('OCR_PACK_SOURCE_DIR') || die('OCR_PACK_SOURCE_DIR is required'))
  if (!existsSync(source) || !statSync(source).isDirectory()) die(`source dir not found: ${source}`)
  for (const tool of ['tesseract', 'pdftoppm']) {
    if (!isFile(join(source, 'bin', binary(platform, tool)))) {
      die(`missing bin/${binary(platform, tool)}`)
    }
  }
  for (const language of REQUIRED_LANGUAGES) {
    if (!isFile(join(source, 'tessdata', `${language}.traineddata`))) {
      die(`missing tessdata/${language}.traineddata`)
    }
  }
  if (!hasLicense(source)) die('missing LICENSE/NOTICE/COPYING')

  const out = resolve(env('OCR_PACK_OUT') || 'dist/ocr')
  const urlBase = env('OCR_PACK_URL_BASE').replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(urlBase)) die('OCR_PACK_URL_BASE must be http(s)')
  await mkdir(out, { recursive: true })

  const archiveName = `ocr-tools-${platform}.tar.gz`
  const archivePath = join(out, archiveName)
  await rm(archivePath, { force: true })
  await runTar(['-czf', archivePath, '-C', resolve(source, '..'), basename(source)])
  const size = (await stat(archivePath)).size
  const sha256 = await sha256File(archivePath)
  const languages = readdirSync(join(source, 'tessdata'))
    .filter((name) => name.endsWith('.traineddata'))
    .map((name) => name.slice(0, -'.traineddata'.length))
    .filter(Boolean)
    .sort()

  const manifestPath = join(out, 'ocr-release.json')
  let manifest = { schema: 1, version, generatedAt: new Date().toISOString(), platforms: {} }
  if (existsSync(manifestPath)) {
    try {
      const previous = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (previous && typeof previous === 'object' && previous.schema === 1) manifest = previous
    } catch {
      die(`existing manifest is not valid JSON: ${manifestPath}`)
    }
  }
  manifest.version = version
  manifest.generatedAt = new Date().toISOString()
  manifest.platforms = manifest.platforms && typeof manifest.platforms === 'object' ? manifest.platforms : {}
  manifest.platforms[platform] = {
    url: `${urlBase}/${archiveName}`,
    sha256,
    size,
    archive: 'tar.gz',
    languages
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o644 })

  const keyFile = env('OCR_SIGNING_KEY_FILE')
  const inlineKey = env('OCR_SIGNING_KEY')
  if (keyFile !== '' || inlineKey !== '') {
    const privateKey = createPrivateKey(inlineKey !== '' ? inlineKey : readFileSync(keyFile))
    const bytes = readFileSync(manifestPath)
    const signature = signBytes(null, bytes, privateKey).toString('base64')
    writeFileSync(`${manifestPath}.sig`, signature + '\n', { mode: 0o600 })
  }

  console.log(JSON.stringify({ archivePath, manifestPath, sha256, size, platform, version }, null, 2))
}

main().catch((err) => die(err?.message || String(err)))
