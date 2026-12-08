#!/usr/bin/env node
// 为 OCR 组件发布清单生成 detached Ed25519 签名（`<manifest>.sig`，base64 文本）。
//
// 密钥只从环境变量读取，绝不回退到仓库内文件：
//   OCR_SIGNING_KEY_FILE=/path/to/private-key.pem
//   OCR_SIGNING_KEY="$(cat private-key.pem)"        # 或 base64 的 PKCS#8 DER
//
// 用法：
//   node scripts/sign-ocr-manifest.mjs path/to/ocr-release.json [out.sig]
//
// 输出文件权限 0600；任何错误只打印脱敏的一行，不输出密钥或清单内容。
import { readFile, writeFile, chmod } from 'node:fs/promises'
import { createPrivateKey } from 'node:crypto'

import { signManifest } from '../src/engine/ocr-pack.mjs'

function fail(message) {
  console.error(`sign-ocr-manifest: ${message}`)
  process.exit(1)
}

function loadKeyMaterial() {
  const file = String(process.env.OCR_SIGNING_KEY_FILE ?? '').trim()
  if (file !== '') return readFile(file)
  const inline = String(process.env.OCR_SIGNING_KEY ?? '').trim()
  if (inline !== '') return Promise.resolve(inline)
  return null
}

async function main() {
  const manifestPath = process.argv[2]
  if (typeof manifestPath !== 'string' || manifestPath.trim() === '') {
    fail('用法：sign-ocr-manifest.mjs <manifest.json> [out.sig]（密钥用 OCR_SIGNING_KEY_FILE 或 OCR_SIGNING_KEY）')
  }
  const outPath = process.argv[3] && process.argv[3].trim() !== '' ? process.argv[3] : `${manifestPath}.sig`

  const material = await loadKeyMaterial()
  if (material === null) fail('未设置 OCR_SIGNING_KEY_FILE 或 OCR_SIGNING_KEY')

  let key
  try {
    const text = typeof material === 'string' ? material : material.toString('utf8')
    if (text.includes('-----BEGIN')) {
      key = createPrivateKey({ key: text })
    } else {
      key = createPrivateKey({ key: Buffer.from(text.replace(/\s+/g, ''), 'base64'), format: 'der', type: 'pkcs8' })
    }
  } catch {
    fail('私钥无法解析')
  }

  let bytes
  try {
    bytes = await readFile(manifestPath)
  } catch {
    fail('无法读取清单文件')
  }

  let signature
  try {
    signature = signManifest(bytes, key)
  } catch {
    fail('签名失败')
  }

  try {
    await writeFile(outPath, `${signature}\n`, { mode: 0o600 })
    await chmod(outPath, 0o600)
  } catch {
    fail('无法写入签名文件')
  }
  console.log(`已写入签名：${outPath}`)
}

main().catch(() => fail('签名失败'))
