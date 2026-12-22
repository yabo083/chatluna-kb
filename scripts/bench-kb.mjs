#!/usr/bin/env node
/**
 * End-to-end HTTP benchmark for chatluna-kb-v3.
 *
 * Read-only tests (T1/T2) never write into `--read-kb`. Single-KB read tests
 * require `--read-kb`; `--cross-kb` runs independently against `kbId=*` once
 * the overview reports at least one readable KB. Write tests (T3) create a
 * temporary `__perf_bench_<timestamp>` KB, exercise ingest, repeated PATCH
 * saves and keyword search, and always clean up both the temp document and
 * temp KB even on failures.
 *
 * Usage:
 *   node scripts/bench-kb.mjs --base-url http://127.0.0.1:5028 \
 *        (--token <token> | CHATLUNA_TOKEN=<token>) [--read-kb <kbId>] \
 *        [--rounds 5] [--write-sections 80] [--cross-kb] [--out <report.json>]
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const DEFAULT_BASE_URL = 'http://127.0.0.1:5028'
const REQUEST_TIMEOUT_MS = 60_000
const VECTOR_POLL_TIMEOUT_MS = 15_000
const VECTOR_POLL_INTERVAL_MS = 250
const SEARCH_QUERY = '知识库'
const SAVE_COUNT = 3
const SNAKE_RERANK_SCORE = /"rerank_score"\s*:/u
const CAMEL_RERANK_SCORE = /"rerankScore"\s*:/u

function parseArgs(argv) {
  const options = {
    baseUrl: DEFAULT_BASE_URL,
    token: '',
    readKb: '',
    rounds: 5,
    writeSections: 80,
    crossKb: false,
    out: '',
    help: false
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--cross-kb') {
      options.crossKb = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    const eq = arg.indexOf('=')
    const key = eq === -1 ? arg : arg.slice(0, eq)
    const inline = eq === -1 ? undefined : arg.slice(eq + 1)
    if (!['--base-url', '--token', '--read-kb', '--rounds', '--write-sections', '--out'].includes(key)) {
      throw new Error(`unknown argument: ${arg}`)
    }
    const value = inline ?? argv[index + 1]
    if (inline === undefined) index += 1
    if (typeof value !== 'string' || value === '') throw new Error(`${key} requires a value`)
    if (key === '--base-url') options.baseUrl = value
    else if (key === '--token') options.token = value
    else if (key === '--read-kb') options.readKb = value
    else if (key === '--rounds') options.rounds = parsePositiveInt(value, '--rounds')
    else if (key === '--write-sections') options.writeSections = parsePositiveInt(value, '--write-sections')
    else options.out = value
  }
  return options
}

function parsePositiveInt(raw, flag) {
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) throw new Error(`${flag} must be a positive integer`)
  return value
}

function usage() {
  return [
    'Usage: node scripts/bench-kb.mjs [--base-url <url>] [--token <token>] [--read-kb <kbId>]',
    '       [--rounds 5] [--write-sections 80] [--cross-kb] [--out <report.json>]',
    '',
    'Token defaults to CHATLUNA_TOKEN when --token is omitted. Single-KB read-only',
    'tests run against --read-kb when provided; --cross-kb runs independently',
    'against /api/kb/search?kbId=* when the overview lists readable KBs.',
    'Write tests always use a temporary KB and clean it up in finally.'
  ].join('\n')
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function truncate(text, max) {
  const value = typeof text === 'string' ? text : ''
  return value.length <= max ? value : `${value.slice(0, max)}...`
}

function roundMs(value) {
  return Math.round(value * 100) / 100
}

function percentile(sorted, percentileValue) {
  if (sorted.length === 0) return 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((percentileValue / 100) * sorted.length) - 1))
  return sorted[index]
}

function timingStats(samples) {
  const sorted = [...samples].sort((left, right) => left - right)
  return {
    p50Ms: roundMs(percentile(sorted, 50)),
    p95Ms: roundMs(percentile(sorted, 95)),
    maxMs: roundMs(sorted[sorted.length - 1] ?? 0)
  }
}

function sleep(ms) {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms)
  })
}

function buildContent(sections, marker) {
  const parts = [`# 基准测试文档 ${marker}`]
  const filler = '这是用于稳定分块与词法索引基准测试的填充句子，包含 知识库 检索 性能 等词语。'
  for (let index = 0; index < sections; index += 1) {
    parts.push(`## 章节 ${index + 1}\n\n${marker} 第 ${index + 1} 节：${filler}${filler}`)
  }
  return parts.join('\n\n')
}

function readVectorIndexed(detail) {
  if (detail === null || typeof detail !== 'object') return undefined
  if (typeof detail.vectorIndexed === 'boolean') return detail.vectorIndexed
  const doc = detail.doc
  if (doc === null || typeof doc !== 'object') return undefined
  if (typeof doc.vectorIndexed === 'boolean') return doc.vectorIndexed
  if (doc.meta !== null && typeof doc.meta === 'object' && typeof doc.meta.vectorIndexed === 'boolean') {
    return doc.meta.vectorIndexed
  }
  if (typeof doc.meta_json === 'string' && doc.meta_json !== '') {
    try {
      const meta = JSON.parse(doc.meta_json)
      if (meta !== null && typeof meta === 'object' && typeof meta.vectorIndexed === 'boolean') {
        return meta.vectorIndexed
      }
    } catch {
      return undefined
    }
  }
  return undefined
}

async function login(baseUrl, token) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  })
  if (!response.ok) throw new Error(`login failed: HTTP ${response.status}`)
  const text = await response.text()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('login failed: invalid JSON response')
  }
  const session = parsed !== null && typeof parsed === 'object' ? parsed.session : undefined
  if (typeof session !== 'string' || session === '') throw new Error('login response missing session')
  return session
}

function createClient(baseUrl, session) {
  const headers = {
    authorization: `Bearer ${session}`,
    'content-type': 'application/json'
  }

  async function request(method, path, body) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    const text = await response.text()
    let json
    try {
      json = text === '' ? undefined : JSON.parse(text)
    } catch {
      json = undefined
    }
    return {
      status: response.status,
      ok: response.ok,
      bytes: Buffer.byteLength(text),
      text,
      json
    }
  }

  function assertOk(result, label) {
    if (!result.ok) throw new Error(`${label} failed: HTTP ${result.status} ${truncate(result.text, 200)}`)
    if (result.text !== '' && result.json === undefined) throw new Error(`${label} returned invalid JSON`)
    return result
  }

  async function measure(name, path, rounds, extras) {
    const samples = []
    let last
    for (let index = 0; index < rounds; index += 1) {
      const started = performance.now()
      const result = await request('GET', path)
      samples.push(performance.now() - started)
      assertOk(result, name)
      last = result
    }
    const stats = timingStats(samples)
    return {
      name,
      rounds,
      ...stats,
      bytes: last === undefined ? 0 : last.bytes,
      ...(extras === undefined || last === undefined ? {} : extras(last))
    }
  }

  return { request, assertOk, measure }
}

function searchExtras(result) {
  const hits = result.json !== null && typeof result.json === 'object' && Array.isArray(result.json.hits)
    ? result.json.hits.length
    : 0
  return {
    hits,
    hasSnakeRerankScore: SNAKE_RERANK_SCORE.test(result.text),
    hasCamelRerankScore: CAMEL_RERANK_SCORE.test(result.text),
    degraded: result.json !== null && typeof result.json === 'object' && result.json.degraded === true
  }
}

async function runReadBenchmarks(client, report, options) {
  try {
    report.readOnly.overview = await client.measure(
      'overview',
      '/api/kb/overview',
      options.rounds,
      (result) => ({ kbCount: Array.isArray(result.json?.kbs) ? result.json.kbs.length : 0 })
    )
  } catch (error) {
    report.errors.push(`read overview: ${errorMessage(error)}`)
  }

  if (options.readKb !== '') {
    const readKb = options.readKb
    const encodedKb = encodeURIComponent(readKb)
    const encodedQuery = encodeURIComponent(SEARCH_QUERY)
    const documentsPath = `/api/kb/documents?kbId=${encodedKb}&limit=50&offset=0`
    try {
      report.readOnly.folders = await client.measure('folders', `/api/kb/folders?kbId=${encodedKb}`, options.rounds)
      report.readOnly.documents = await client.measure('documents', documentsPath, options.rounds)
      const listResult = client.assertOk(await client.request('GET', documentsPath), 'documents probe')
      const documents = Array.isArray(listResult.json?.documents) ? listResult.json.documents : []
      const doc = documents.find((item) => item !== null && typeof item === 'object' && item.kind === 'text' && item.status === 'completed')
        ?? documents.find((item) => item !== null && typeof item === 'object' && typeof item.id === 'string')
      if (doc !== undefined && typeof doc.id === 'string' && doc.id !== '') {
        report.readOnly.documentDetail = await client.measure(
          'documentDetail',
          `/api/kb/document/${encodeURIComponent(doc.id)}`,
          options.rounds
        )
      } else {
        report.readOnly.documentDetail = { skipped: 'no documents in read KB' }
      }
    } catch (error) {
      report.errors.push(`read list/detail benchmark: ${errorMessage(error)}`)
    }

    try {
      report.readOnly.probe = await client.measure(
        'probe',
        `/api/kb/probe?kbId=${encodedKb}&query=${encodedQuery}`,
        options.rounds
      )
      report.readOnly.searchKeyword = await client.measure(
        'searchKeyword',
        `/api/kb/search?kbId=${encodedKb}&query=${encodedQuery}&k=5&mode=keyword`,
        options.rounds,
        searchExtras
      )
      report.readOnly.searchHybrid = await client.measure(
        'searchHybrid',
        `/api/kb/search?kbId=${encodedKb}&query=${encodedQuery}&k=5&mode=hybrid`,
        options.rounds,
        searchExtras
      )
    } catch (error) {
      report.errors.push(`read search benchmark: ${errorMessage(error)}`)
    }
  }

  if (options.crossKb) {
    try {
      const overview = client.assertOk(await client.request('GET', '/api/kb/overview'), 'cross-kb overview probe')
      const kbs = Array.isArray(overview.json?.kbs) ? overview.json.kbs : []
      if (kbs.length === 0) {
        report.readOnly.searchCrossKb = { skipped: 'no readable knowledge bases' }
      } else {
        const metric = await client.measure(
          'searchCrossKb',
          `/api/kb/search?kbId=*&query=${encodeURIComponent(SEARCH_QUERY)}&k=5&mode=hybrid`,
          options.rounds,
          searchExtras
        )
        if (!(metric.hits > 0)) throw new Error('cross-kb search returned no hits')
        report.readOnly.searchCrossKb = metric
      }
    } catch (error) {
      report.errors.push(`read cross-kb benchmark: ${errorMessage(error)}`)
    }
  }
}

async function pollVectorIndexed(client, docId) {
  const started = Date.now()
  while (Date.now() - started <= VECTOR_POLL_TIMEOUT_MS) {
    const result = client.assertOk(
      await client.request('GET', `/api/kb/document/${encodeURIComponent(docId)}`),
      'document detail poll'
    )
    const state = readVectorIndexed(result.json)
    const waitedMs = roundMs(Date.now() - started)
    if (state === undefined) return { available: false, indexed: null, waitedMs }
    if (state === true) return { available: true, indexed: true, waitedMs }
    await sleep(VECTOR_POLL_INTERVAL_MS)
  }
  return { available: true, indexed: false, waitedMs: roundMs(Date.now() - started), timedOut: true }
}

async function runWriteBenchmark(client, report, options) {
  const kbName = `__perf_bench_${Date.now()}`
  const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const write = {
    kbName,
    kbId: '',
    docId: '',
    timingsMs: { patches: [] },
    markerVerified: false,
    vectorIndexed: null,
    cleanup: {
      attempted: false,
      resolvedKbIdFromOverview: false,
      docDeleted: false,
      kbDeleted: false,
      overviewVerified: false,
      errors: []
    }
  }
  report.write = write
  try {
    let started = performance.now()
    const created = client.assertOk(
      await client.request('POST', '/api/kb', { name: kbName, description: 'temporary perf benchmark' }),
      'create temp kb'
    )
    write.timingsMs.createKb = roundMs(performance.now() - started)
    const kbId = created.json?.id
    if (typeof kbId !== 'string' || kbId === '') throw new Error('create temp kb response missing id')
    write.kbId = kbId

    const ingestMarker = `kbperf${runId}ingest`
    started = performance.now()
    const ingested = client.assertOk(
      await client.request('POST', '/api/kb/ingest/text', {
        kbId,
        title: kbName,
        content: buildContent(options.writeSections, ingestMarker)
      }),
      'ingest temp doc'
    )
    write.timingsMs.ingestText = roundMs(performance.now() - started)
    const docId = ingested.json?.doc?.id
    if (typeof docId !== 'string' || docId === '') throw new Error('ingest response missing doc id')
    write.docId = docId

    let lastMarker = ingestMarker
    for (let index = 1; index <= SAVE_COUNT; index += 1) {
      lastMarker = `kbperf${runId}save${index}`
      const content = buildContent(options.writeSections, lastMarker)
      started = performance.now()
      client.assertOk(
        await client.request('PATCH', `/api/kb/document/${encodeURIComponent(docId)}`, {
          title: `${kbName}-${index}`,
          content
        }),
        `patch save ${index}`
      )
      write.timingsMs.patches.push(roundMs(performance.now() - started))
    }

    started = performance.now()
    const searchResult = client.assertOk(
      await client.request(
        'GET',
        `/api/kb/search?kbId=${encodeURIComponent(kbId)}&query=${encodeURIComponent(lastMarker)}&k=5&mode=keyword`
      ),
      'keyword search after save'
    )
    write.timingsMs.keywordSearch = roundMs(performance.now() - started)
    write.searchBytes = searchResult.bytes
    write.searchHasSnakeRerankScore = SNAKE_RERANK_SCORE.test(searchResult.text)
    const hits = Array.isArray(searchResult.json?.hits) ? searchResult.json.hits : []
    write.markerVerified = hits.length > 0 && searchResult.text.includes(lastMarker)
    if (!write.markerVerified) throw new Error('keyword search did not return the freshly saved marker')

    write.vectorIndexed = await pollVectorIndexed(client, docId)
  } catch (error) {
    report.errors.push(`write benchmark: ${errorMessage(error)}`)
  } finally {
    const cleanup = write.cleanup
    cleanup.attempted = true
    if (write.kbId === '') {
      try {
        const overview = await client.request('GET', '/api/kb/overview')
        if (!overview.ok) {
          cleanup.errors.push(`resolve temp kb failed: HTTP ${overview.status} ${truncate(overview.text, 200)}`)
        } else {
          const kbs = Array.isArray(overview.json?.kbs) ? overview.json.kbs : []
          const found = kbs.find(
            (kb) => kb !== null && typeof kb === 'object' && kb.name === write.kbName
          )
          if (found !== undefined) {
            const id = typeof found.kbId === 'string' && found.kbId !== ''
              ? found.kbId
              : (typeof found.id === 'string' ? found.id : '')
            if (id !== '') {
              write.kbId = id
              cleanup.resolvedKbIdFromOverview = true
            }
          }
        }
      } catch (error) {
        cleanup.errors.push(`resolve temp kb failed: ${errorMessage(error)}`)
      }
    }
    if (write.docId !== '') {
      try {
        const result = await client.request('DELETE', `/api/kb/document/${encodeURIComponent(write.docId)}`)
        if (result.ok || result.status === 404) cleanup.docDeleted = true
        else cleanup.errors.push(`delete temp doc failed: HTTP ${result.status} ${truncate(result.text, 200)}`)
      } catch (error) {
        cleanup.errors.push(`delete temp doc failed: ${errorMessage(error)}`)
      }
    }
    if (write.kbId !== '') {
      try {
        const result = await client.request('DELETE', `/api/kb/${encodeURIComponent(write.kbId)}`)
        if (result.ok) cleanup.kbDeleted = true
        else cleanup.errors.push(`delete temp kb failed: HTTP ${result.status} ${truncate(result.text, 200)}`)
      } catch (error) {
        cleanup.errors.push(`delete temp kb failed: ${errorMessage(error)}`)
      }
      try {
        const result = await client.request('GET', '/api/kb/overview')
        if (!result.ok) {
          cleanup.errors.push(`overview check failed: HTTP ${result.status} ${truncate(result.text, 200)}`)
        } else {
          const kbs = Array.isArray(result.json?.kbs) ? result.json.kbs : []
          const present = kbs.some(
            (kb) => kb !== null && typeof kb === 'object' && (kb.kbId === write.kbId || kb.id === write.kbId)
          )
          if (present) cleanup.errors.push(`temp kb still present in overview: ${write.kbId}`)
          else cleanup.overviewVerified = true
        }
      } catch (error) {
        cleanup.errors.push(`overview check failed: ${errorMessage(error)}`)
      }
    }
    for (const message of cleanup.errors) report.errors.push(`cleanup: ${message}`)
  }
}

export async function benchmark(options) {
  const baseUrlRaw = typeof options.baseUrl === 'string' ? options.baseUrl.trim() : ''
  const baseUrl = (baseUrlRaw === '' ? DEFAULT_BASE_URL : baseUrlRaw).replace(/\/+$/u, '')
  let parsedBase
  try {
    parsedBase = new URL(baseUrl)
  } catch {
    throw new Error(`invalid --base-url: ${baseUrl}`)
  }
  if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
    throw new Error(`invalid --base-url protocol: ${parsedBase.protocol}`)
  }
  const tokenRaw = (typeof options.token === 'string' && options.token !== '')
    ? options.token
    : (process.env.CHATLUNA_TOKEN ?? '')
  const token = tokenRaw.trim()
  if (token === '') throw new Error('authentication token required (--token or CHATLUNA_TOKEN)')
  const rounds = parsePositiveInt(String(options.rounds ?? 5), '--rounds')
  const writeSections = parsePositiveInt(String(options.writeSections ?? 80), '--write-sections')
  const readKb = typeof options.readKb === 'string' ? options.readKb.trim() : ''

  const session = await login(baseUrl, token)
  const client = createClient(baseUrl, session)
  const report = {
    generatedAt: new Date().toISOString(),
    baseUrl,
    args: {
      rounds,
      writeSections,
      readKb: readKb === '' ? null : readKb,
      crossKb: options.crossKb === true
    },
    readOnly: {},
    write: null,
    errors: []
  }

  await runReadBenchmarks(client, report, {
    rounds,
    readKb,
    crossKb: options.crossKb === true
  })
  await runWriteBenchmark(client, report, { writeSections })
  return report
}

function printTable(report) {
  const rows = []
  for (const [name, metric] of Object.entries(report.readOnly)) {
    if (metric !== null && typeof metric === 'object' && typeof metric.p50Ms === 'number') {
      rows.push([name, metric.p50Ms, metric.p95Ms, metric.maxMs, metric.bytes])
    }
  }
  if (report.write !== null && typeof report.write === 'object') {
    const timings = report.write.timingsMs
    rows.push(['t3.createKb', timings.createKb ?? 0, timings.createKb ?? 0, timings.createKb ?? 0, 0])
    rows.push(['t3.ingestText', timings.ingestText ?? 0, timings.ingestText ?? 0, timings.ingestText ?? 0, 0])
    for (const [index, ms] of (timings.patches ?? []).entries()) {
      rows.push([`t3.patch${index + 1}`, ms, ms, ms, 0])
    }
    rows.push(['t3.keywordSearch', timings.keywordSearch ?? 0, timings.keywordSearch ?? 0, timings.keywordSearch ?? 0, report.write.searchBytes ?? 0])
  }
  console.log(`${'test'.padEnd(20)}${'p50'.padStart(10)}${'p95'.padStart(10)}${'max'.padStart(10)}${'bytes'.padStart(12)}`)
  for (const [name, p50, p95, max, bytes] of rows) {
    console.log(
      `${String(name).padEnd(20)}${String(p50).padStart(10)}${String(p95).padStart(10)}${String(max).padStart(10)}${String(bytes).padStart(12)}`
    )
  }
  if (report.write !== null && typeof report.write === 'object') {
    const vector = report.write.vectorIndexed
    console.log(
      `t3 markerVerified=${String(report.write.markerVerified)} cleanup=${JSON.stringify(report.write.cleanup)} vectorIndexed=${JSON.stringify(vector)}`
    )
  }
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(errorMessage(error))
    console.error(usage())
    process.exitCode = 2
    return
  }
  if (options.help) {
    console.log(usage())
    return
  }
  try {
    const report = await benchmark(options)
    if (typeof options.out === 'string' && options.out.trim() !== '') {
      const outPath = resolve(options.out)
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`)
    }
    printTable(report)
    console.log(JSON.stringify(report, null, 2))
    if (report.errors.length > 0) {
      for (const message of report.errors) console.error(message)
      process.exitCode = 1
    }
  } catch (error) {
    console.error(errorMessage(error))
    process.exitCode = 1
  }
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main()
}
