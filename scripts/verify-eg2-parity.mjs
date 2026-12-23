#!/usr/bin/env node
/**
 * 校验 Node A（纯文本）与 Node B（多模态）EmbeddingGemma 2 服务的一致性。
 *
 * 检查项：
 *   1. 两个节点 /health 均可用；
 *   2. 同一段中文文本在 A/B 上的 768 维向量一致（维度、有限值、L2 范数、余弦 >= 0.97）；
 *   3. Node A 的“红色苹果”文本查询与 Node B 的三张夹具图片向量做跨模态匹配，apple.png 必须排第一并拉开间隔；
 *   4. Node A 预热后的查询延迟 p50 不超过阈值（默认 80 ms）。
 *
 * 依赖：Node 24+ 内置 fetch，无第三方依赖。API key 只从环境变量或文件读取，绝不打印。
 *
 * 用法：
 *   node scripts/verify-eg2-parity.mjs [--node-a URL] [--node-b URL] \
 *        [--api-key-file PATH] [--fixtures-dir DIR] [--latency-runs N] [--max-p50-ms MS]
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

const DEFAULT_NODE_A = 'http://127.0.0.1:18089'
const DEFAULT_NODE_B = 'http://10.126.126.2:18099'
const DEFAULT_FIXTURES_DIR = '/opt/eg2-server/fixtures'
const DEFAULT_LATENCY_RUNS = 5
const DEFAULT_MAX_P50_MS = 80

const EMBEDDING_DIM = 768
const NORM_TOLERANCE = 1e-3
const TEXT_COSINE_MIN = 0.97
const IMAGE_TOP1_MARGIN = 0.03
const REQUEST_TIMEOUT_MS = 30_000
const HEALTH_TIMEOUT_MS = 10_000

const TEXT_PARITY_PROMPT = 'task: search result | query: 跨模态向量对齐测试'
const IMAGE_QUERY_PROMPT = 'task: search result | query: 红色苹果'

const FIXTURES = [
  { file: 'apple.png', label: '红色苹果' },
  { file: 'ocean.png', label: '蓝色大海' },
  { file: 'code.png', label: '编程代码' }
]

// 运行中解析出的 API key；只用于请求头和输出脱敏，不进入任何日志。
let secret = ''

function redact(value) {
  const text = String(value)
  return secret ? text.split(secret).join('[REDACTED]') : text
}

function printHelp() {
  console.log(`用法：node scripts/verify-eg2-parity.mjs [选项]

选项：
  --node-a <url>         Node A 文本服务地址（默认 ${DEFAULT_NODE_A}）
  --node-b <url>         Node B 多模态服务地址（默认 ${DEFAULT_NODE_B}）
  --api-key-file <path>  Node B 的 API key 文件；未传入时读取环境变量 EGEMMA2_API_KEY
  --fixtures-dir <dir>   图像夹具目录（默认 ${DEFAULT_FIXTURES_DIR}）
  --latency-runs <n>     Node A 延迟测量次数（默认 ${DEFAULT_LATENCY_RUNS}）
  --max-p50-ms <ms>      Node A 延迟 p50 上限（默认 ${DEFAULT_MAX_P50_MS}）
  --help, -h             显示本帮助`)
}

function parsePositiveInteger(value, flag) {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} 必须是正整数`)
  }
  return parsed
}

function parsePositiveNumber(value, flag) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${flag} 必须是正数`)
  }
  return parsed
}

function normalizeBaseUrl(value, flag) {
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`${flag} 不是合法的 URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${flag} 只支持 http/https`)
  }
  return value.replace(/\/+$/u, '')
}

function parseArgs(argv) {
  const options = {
    nodeA: DEFAULT_NODE_A,
    nodeB: DEFAULT_NODE_B,
    apiKeyFile: '',
    fixturesDir: DEFAULT_FIXTURES_DIR,
    latencyRuns: DEFAULT_LATENCY_RUNS,
    maxP50Ms: DEFAULT_MAX_P50_MS,
    help: false
  }
  const valueFlags = new Set([
    '--node-a',
    '--node-b',
    '--api-key-file',
    '--fixtures-dir',
    '--latency-runs',
    '--max-p50-ms'
  ])

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index]
    if (raw === '--help' || raw === '-h') {
      options.help = true
      continue
    }

    const eq = raw.indexOf('=')
    const flag = eq === -1 ? raw : raw.slice(0, eq)
    const inline = eq === -1 ? undefined : raw.slice(eq + 1)
    if (!valueFlags.has(flag)) {
      throw new Error(`未知参数：${flag}`)
    }

    const value = inline ?? argv[index + 1]
    if (inline === undefined) index += 1
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`${flag} 需要一个非空值`)
    }

    if (flag === '--node-a') options.nodeA = value
    else if (flag === '--node-b') options.nodeB = value
    else if (flag === '--api-key-file') options.apiKeyFile = value
    else if (flag === '--fixtures-dir') options.fixturesDir = value
    else if (flag === '--latency-runs') options.latencyRuns = parsePositiveInteger(value, flag)
    else if (flag === '--max-p50-ms') options.maxP50Ms = parsePositiveNumber(value, flag)
  }

  if (options.help) return options

  options.nodeA = normalizeBaseUrl(options.nodeA, '--node-a')
  options.nodeB = normalizeBaseUrl(options.nodeB, '--node-b')
  return options
}

function resolveApiKey(apiKeyFile) {
  const fromEnv = (process.env.EGEMMA2_API_KEY ?? '').trim()
  if (fromEnv) {
    return { key: fromEnv, source: '环境变量 EGEMMA2_API_KEY' }
  }
  if (apiKeyFile) {
    if (!existsSync(apiKeyFile)) {
      throw new Error(`API key 文件不存在：${apiKeyFile}`)
    }
    const fromFile = readFileSync(apiKeyFile, 'utf8').trim()
    if (!fromFile) {
      throw new Error(`API key 文件为空：${apiKeyFile}`)
    }
    return { key: fromFile, source: `文件 ${apiKeyFile}` }
  }
  throw new Error('缺少 API key：请设置环境变量 EGEMMA2_API_KEY 或传入 --api-key-file')
}

function loadFixtures(fixturesDir) {
  return FIXTURES.map((fixture) => {
    const filePath = join(fixturesDir, fixture.file)
    if (!existsSync(filePath)) {
      throw new Error(`缺少夹具文件：${filePath}`)
    }
    const info = statSync(filePath)
    if (!info.isFile() || info.size === 0) {
      throw new Error(`夹具文件无效：${filePath}`)
    }
    const base64 = readFileSync(filePath).toString('base64')
    return {
      ...fixture,
      dataUri: `data:image/png;base64,${base64}`
    }
  })
}

async function requestJson(url, { method = 'GET', headers, body, timeoutMs = REQUEST_TIMEOUT_MS, label = '请求' } = {}) {
  let response
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    })
  } catch (error) {
    const reason = error?.name === 'TimeoutError'
      ? '请求超时'
      : (error?.cause?.code ?? error?.message ?? '网络错误')
    throw new Error(`${label} 网络错误：${reason}`)
  }

  if (!response.ok) {
    // 不输出服务端错误响应体，避免异常回显认证头等敏感信息。
    try {
      await response.arrayBuffer()
    } catch {
      // 忽略清理响应体时的错误
    }
    throw new Error(`${label} HTTP ${response.status}`)
  }

  const text = await response.text()
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${label} 返回的响应不是合法 JSON`)
  }
}

function extractEmbedding(payload) {
  const embedding = payload?.data?.[0]?.embedding
  return Array.isArray(embedding) ? embedding : null
}

async function fetchEmbedding(url, { headers, body, label }) {
  try {
    const payload = await requestJson(url, {
      method: 'POST',
      headers,
      body,
      label
    })
    const embedding = extractEmbedding(payload)
    if (!embedding) {
      return { ok: false, error: `${label} 响应缺少 data[0].embedding` }
    }
    return { ok: true, vector: embedding }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

function assessVector(vector) {
  if (!Array.isArray(vector)) {
    return { ok: false, detail: '不是数组' }
  }
  if (vector.length !== EMBEDDING_DIM) {
    return { ok: false, detail: `维度 ${vector.length}，期望 ${EMBEDDING_DIM}` }
  }
  if (!vector.every((value) => typeof value === 'number' && Number.isFinite(value))) {
    return { ok: false, detail: '包含非数值或 NaN/Infinity' }
  }
  let sumSquares = 0
  for (const value of vector) sumSquares += value * value
  const norm = Math.sqrt(sumSquares)
  const normOk = Math.abs(norm - 1) <= NORM_TOLERANCE
  const detail = `${EMBEDDING_DIM} 维，全部有限，L2 范数=${formatNumber(norm, 6)}${normOk ? '' : `（偏离 1 超过 ${NORM_TOLERANCE}）`}`
  return { ok: normOk, detail }
}

function cosineSimilarity(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
    return Number.NaN
  }
  let dot = 0
  let leftNorm = 0
  let rightNorm = 0
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index] * right[index]
    leftNorm += left[index] * left[index]
    rightNorm += right[index] * right[index]
  }
  if (leftNorm === 0 || rightNorm === 0) return Number.NaN
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm))
}

function formatNumber(value, digits) {
  return Number.isFinite(value) ? value.toFixed(digits) : 'NaN'
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 0) {
    return (sorted[middle - 1] + sorted[middle]) / 2
  }
  return sorted[middle]
}

function summarizeHealth(body) {
  if (!body || typeof body !== 'object') return '响应有效'
  if (typeof body.status === 'string') return `status=${body.status}`
  if (typeof body.ok === 'boolean') return `ok=${body.ok}`
  return '响应有效'
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    printHelp()
    return
  }

  const keyInfo = resolveApiKey(options.apiKeyFile)
  secret = keyInfo.key
  const fixtures = loadFixtures(options.fixturesDir)

  const report = { total: 0, failed: 0 }
  const record = (name, ok, detail = '') => {
    report.total += 1
    if (!ok) report.failed += 1
    const suffix = detail ? ` | ${redact(detail)}` : ''
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${suffix}`)
  }
  const finish = () => {
    console.log('')
    if (report.failed > 0) {
      console.log(`结果：FAIL（${report.failed}/${report.total} 项失败）`)
      process.exitCode = 1
    } else {
      console.log(`结果：PASS（${report.total} 项全部通过）`)
      process.exitCode = 0
    }
  }

  console.log('EG2 跨节点向量一致性校验')
  console.log(`Node A（文本）：${options.nodeA}`)
  console.log(`Node B（多模态）：${options.nodeB}`)
  console.log(`夹具目录：${options.fixturesDir}`)
  console.log(`API key 来源：${keyInfo.source}`)
  console.log('')

  const jsonHeaders = {
    'Content-Type': 'application/json',
    Accept: 'application/json'
  }
  const bearerHeaders = {
    ...jsonHeaders,
    Authorization: `Bearer ${keyInfo.key}`
  }

  const checkHealth = async (url, name) => {
    try {
      const body = await requestJson(url, { timeoutMs: HEALTH_TIMEOUT_MS, label: name })
      record(name, true, `HTTP 200，${summarizeHealth(body)}`)
      return true
    } catch (error) {
      record(name, false, error.message)
      return false
    }
  }

  const reportEmbedding = (name, result) => {
    if (!result.ok) {
      record(name, false, result.error)
      return { vector: null, valid: false }
    }
    const assessment = assessVector(result.vector)
    record(name, assessment.ok, assessment.detail)
    return { vector: assessment.ok ? result.vector : null, valid: assessment.ok }
  }

  // 1. 健康检查
  const healthA = await checkHealth(`${options.nodeA}/health`, 'Node A /health')
  const healthB = await checkHealth(`${options.nodeB}/health`, 'Node B /health')
  if (!healthA || !healthB) {
    finish()
    return
  }

  // 2. 文本一致性
  const [textAResult, textBResult] = await Promise.all([
    fetchEmbedding(`${options.nodeA}/v1/embeddings`, {
      headers: jsonHeaders,
      body: { model: 'eg2-text', input: TEXT_PARITY_PROMPT },
      label: 'Node A 文本请求'
    }),
    fetchEmbedding(`${options.nodeB}/v1/embeddings`, {
      headers: bearerHeaders,
      body: { input: TEXT_PARITY_PROMPT },
      label: 'Node B 文本请求'
    })
  ])
  const textA = reportEmbedding('Node A 文本向量', textAResult)
  const textB = reportEmbedding('Node B 文本向量', textBResult)
  if (textA.vector && textB.vector) {
    const cosine = cosineSimilarity(textA.vector, textB.vector)
    const ok = Number.isFinite(cosine) && cosine >= TEXT_COSINE_MIN
    record(`文本余弦一致性（>= ${TEXT_COSINE_MIN}）`, ok, `cosine=${formatNumber(cosine, 6)}`)
  } else {
    record(`文本余弦一致性（>= ${TEXT_COSINE_MIN}）`, false, '跳过：文本向量不可用')
  }

  // 3. 图像跨模态匹配：Node A 文本查询 vs Node B 图像向量
  const queryResult = await fetchEmbedding(`${options.nodeA}/v1/embeddings`, {
    headers: jsonHeaders,
    body: { model: 'eg2-text', input: IMAGE_QUERY_PROMPT },
    label: 'Node A 图像查询请求'
  })
  const queryVector = reportEmbedding('Node A 查询向量（红色苹果）', queryResult)

  const imageResponses = await Promise.all(
    fixtures.map(async (fixture) => {
      const result = await fetchEmbedding(`${options.nodeB}/v1/embeddings`, {
        headers: bearerHeaders,
        body: { input: [{ image: fixture.dataUri }] },
        label: `Node B 图像请求 ${fixture.file}`
      })
      return { fixture, result }
    })
  )

  const imageVectors = imageResponses.map(({ fixture, result }) => {
    const reported = reportEmbedding(`Node B 图像向量 ${fixture.file}（${fixture.label}）`, result)
    return { fixture, ...reported }
  })

  if (queryVector.vector && imageVectors.every((item) => item.vector)) {
    const scored = imageVectors.map(({ fixture, vector }) => ({
      file: fixture.file,
      label: fixture.label,
      cosine: cosineSimilarity(queryVector.vector, vector)
    }))
    for (const item of scored) {
      console.log(`  cosine(${item.label} / ${item.file}) = ${formatNumber(item.cosine, 6)}`)
    }

    const sorted = [...scored].sort((left, right) => right.cosine - left.cosine)
    const top = sorted[0]
    const second = sorted[1]
    const top1Ok = top.file === 'apple.png' && Number.isFinite(top.cosine)
    record('图像 Top1 命中 apple.png', top1Ok, `top1=${top.file}（cosine=${formatNumber(top.cosine, 6)}）`)

    const margin = top.cosine - second.cosine
    const marginOk = top1Ok && Number.isFinite(margin) && margin >= IMAGE_TOP1_MARGIN
    record(`图像 Top1 领先第二（>= ${IMAGE_TOP1_MARGIN}）`, marginOk, `间隔=${formatNumber(margin, 6)}`)
  } else {
    const skipped = '跳过：查询向量或图像向量不可用'
    record('图像 Top1 命中 apple.png', false, skipped)
    record(`图像 Top1 领先第二（>= ${IMAGE_TOP1_MARGIN}）`, false, skipped)
  }

  // 4. Node A 查询延迟：先预热一次，再连续测量 latencyRuns 次，取 p50
  const warmupResult = await fetchEmbedding(`${options.nodeA}/v1/embeddings`, {
    headers: jsonHeaders,
    body: { model: 'eg2-text', input: IMAGE_QUERY_PROMPT },
    label: 'Node A 延迟预热'
  })
  const warmup = reportEmbedding('Node A 延迟预热', warmupResult)
  if (!warmup.vector) {
    record(`Node A 延迟 p50（<= ${options.maxP50Ms} ms）`, false, '跳过：预热失败')
  } else {
    const timings = []
    for (let run = 1; run <= options.latencyRuns; run += 1) {
      const startedAt = performance.now()
      const result = await fetchEmbedding(`${options.nodeA}/v1/embeddings`, {
        headers: jsonHeaders,
        body: { model: 'eg2-text', input: IMAGE_QUERY_PROMPT },
        label: `Node A 延迟测量 #${run}`
      })
      const elapsedMs = performance.now() - startedAt
      if (!result.ok) {
        record(`Node A 延迟测量 #${run}`, false, result.error)
        continue
      }
      const assessment = assessVector(result.vector)
      if (!assessment.ok) {
        record(`Node A 延迟测量 #${run}`, false, assessment.detail)
        continue
      }
      timings.push(elapsedMs)
    }

    if (timings.length === options.latencyRuns) {
      const p50 = median(timings)
      const p50Ok = p50 <= options.maxP50Ms
      const samples = timings.map((value) => formatNumber(value, 1)).join(', ')
      record(
        `Node A 延迟 p50（<= ${options.maxP50Ms} ms）`,
        p50Ok,
        `p50=${formatNumber(p50, 1)} ms，样本=[${samples}] ms`
      )
    } else {
      record(
        `Node A 延迟 p50（<= ${options.maxP50Ms} ms）`,
        false,
        `测量不完整：${timings.length}/${options.latencyRuns} 次成功`
      )
    }
  }

  finish()
}

main().catch((error) => {
  console.error(`FAIL ${redact(error?.message ?? error)}`)
  process.exitCode = 1
})
