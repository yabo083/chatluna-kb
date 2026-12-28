import test from 'node:test'
import assert from 'node:assert/strict'
import { BroadcastChannel } from 'node:worker_threads'
import { setTimeout as delay } from 'node:timers/promises'
import {
  createParserPool,
  parseJobSync,
  ParserError,
  MAX_PENDING_JOBS
} from '../src/media/parsers/worker.ts'

const encoder = new TextEncoder()

/** Minimal stored (method 0) ZIP builder for parser tests. */
function buildZip(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const entry of entries) {
    const name = encoder.encode(entry.name)
    const data = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data
    const local = new Uint8Array(30 + name.length + data.length)
    const localView = new DataView(local.buffer)
    localView.setUint32(0, 0x04034b50, true)
    localView.setUint16(4, 20, true)
    localView.setUint16(6, 0, true)
    localView.setUint16(8, 0, true)
    localView.setUint16(10, 0, true)
    localView.setUint32(14, 0, true)
    localView.setUint32(18, data.length, true)
    localView.setUint32(22, data.length, true)
    localView.setUint16(26, name.length, true)
    localView.setUint16(28, 0, true)
    local.set(name, 30)
    local.set(data, 30 + name.length)

    const central = new Uint8Array(46 + name.length)
    const centralView = new DataView(central.buffer)
    centralView.setUint32(0, 0x02014b50, true)
    centralView.setUint16(4, 20, true)
    centralView.setUint16(6, 20, true)
    centralView.setUint16(8, 0, true)
    centralView.setUint16(10, 0, true)
    centralView.setUint32(16, 0, true)
    centralView.setUint32(20, data.length, true)
    centralView.setUint32(24, data.length, true)
    centralView.setUint16(28, name.length, true)
    centralView.setUint16(30, 0, true)
    centralView.setUint16(32, 0, true)
    centralView.setUint32(42, offset, true)
    central.set(name, 46)

    localParts.push(local)
    centralParts.push(central)
    offset += local.length
  }
  const centralOffset = offset
  let centralSize = 0
  for (const part of centralParts) centralSize += part.length
  const eocd = new Uint8Array(22)
  const eocdView = new DataView(eocd.buffer)
  eocdView.setUint32(0, 0x06054b50, true)
  eocdView.setUint16(8, entries.length, true)
  eocdView.setUint16(10, entries.length, true)
  eocdView.setUint32(12, centralSize, true)
  eocdView.setUint32(16, centralOffset, true)
  eocdView.setUint16(20, 0, true)

  const total = centralOffset + centralSize + eocd.length
  const out = new Uint8Array(total)
  let cursor = 0
  for (const part of localParts) {
    out.set(part, cursor)
    cursor += part.length
  }
  for (const part of centralParts) {
    out.set(part, cursor)
    cursor += part.length
  }
  out.set(eocd, cursor)
  return out
}

function docxJob(text) {
  return {
    fileName: 'sample.docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ext: 'docx',
    bytes: buildZip([
      {
        name: 'word/document.xml',
        data: `<w:document><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`
      }
    ])
  }
}

function dataWorkerUrl(lines) {
  return new URL(`data:text/javascript,${encodeURIComponent(lines.join('\n'))}`)
}

function realParserWorkerUrl(channelName) {
  const parserUrl = new URL('../src/media/parsers/worker.ts', import.meta.url).href
  return dataWorkerUrl([
    `import { BroadcastChannel } from 'node:worker_threads'`,
    `new BroadcastChannel(${JSON.stringify(channelName)}).postMessage('spawn')`,
    `await import(${JSON.stringify(parserUrl)})`
  ])
}

function keyedWorkerUrl(wedgeName) {
  return dataWorkerUrl([
    `import { parentPort } from 'node:worker_threads'`,
    `parentPort.on('message', (request) => {`,
    `  if (request.job.fileName === ${JSON.stringify(wedgeName)}) return`,
    `  parentPort.postMessage({`,
    `    type: 'result',`,
    `    id: request.id,`,
    `    ok: true,`,
    `    result: { status: 'completed', kind: 'text', mime: 'text/plain', content: 'ok:' + request.job.fileName }`,
    `  })`,
    `})`
  ])
}

test('Tier-1 parsing runs inline and matches parseJobSync exactly', async () => {
  const pool = createParserPool({ concurrency: 2 })
  try {
    const jobs = [
      {
        fileName: 'crlf.md',
        mime: 'text/markdown',
        ext: 'md',
        bytes: encoder.encode('\uFEFF# Title\r\n\r\nLine &amp; two\r\n')
      },
      {
        fileName: 'page.html',
        mime: 'text/html',
        ext: 'html',
        bytes: encoder.encode('<style>.x{color:red}</style><script>alert(1)</script><p>Hello&nbsp;world</p>\r\n')
      },
      {
        fileName: 'table.csv',
        mime: 'text/csv',
        ext: 'csv',
        bytes: encoder.encode('name,value\r\nalpha,1\r\n')
      },
      {
        fileName: 'notes.txt',
        mime: 'text/plain',
        ext: 'txt',
        bytes: encoder.encode('plain\r\ntext')
      }
    ]
    const parsed = await Promise.all(jobs.map((job) => pool.parse(job)))
    for (const [index, job] of jobs.entries()) {
      assert.deepEqual(parsed[index], parseJobSync(job))
    }
    assert.equal(parsed[1].content.includes('<script'), false)
    assert.equal(parsed[0].content.includes('\r'), false)
    assert.equal(pool.workers, 0)
    assert.equal(pool.active, 0)
    assert.equal(pool.pending, 0)
  } finally {
    await pool.dispose()
  }
})

test('pending queue is bounded and rejects overflow with POOL_BUSY', async () => {
  const pool = createParserPool({
    concurrency: 1,
    timeoutMs: 5_000,
    workerUrl: dataWorkerUrl([`setInterval(() => {}, 1000)`])
  })
  const job = { fileName: 'queued.md', mime: 'text/markdown', ext: 'md', bytes: encoder.encode('queued') }
  const accepted = []
  for (let index = 0; index < MAX_PENDING_JOBS + 1; index += 1) {
    accepted.push(pool.parse(job).then(() => undefined, (error) => error))
  }
  assert.equal(pool.active, 1)
  assert.equal(pool.pending, MAX_PENDING_JOBS)
  await assert.rejects(
    pool.parse(job),
    (error) => error instanceof ParserError && error.code === 'POOL_BUSY'
  )
  await pool.dispose()
  const outcomes = await Promise.all(accepted)
  assert.equal(outcomes.length, MAX_PENDING_JOBS + 1)
  for (const outcome of outcomes) {
    assert.ok(outcome instanceof ParserError)
    assert.equal(outcome.code, 'POOL_DISPOSED')
  }
  assert.equal(pool.workers, 0)
  assert.equal(pool.active, 0)
  assert.equal(pool.pending, 0)
})

test('pooled worker is reused across sequential Tier-2 docx jobs', async () => {
  const channelName = `parser-pool-reuse-${process.pid}-${Date.now()}`
  const channel = new BroadcastChannel(channelName)
  let spawns = 0
  channel.onmessage = () => {
    spawns += 1
  }
  const pool = createParserPool({ concurrency: 2, workerUrl: realParserWorkerUrl(channelName) })
  try {
    const first = await pool.parse(docxJob('First DOCX'))
    assert.equal(first.status, 'completed')
    assert.ok(first.content.includes('First DOCX'))
    assert.equal(pool.workers, 1)
    assert.equal(pool.active, 0)
    assert.equal(pool.pending, 0)
    const second = await pool.parse(docxJob('Second DOCX'))
    assert.equal(second.status, 'completed')
    assert.ok(second.content.includes('Second DOCX'))
    assert.equal(pool.workers, 1)
    assert.equal(pool.active, 0)
    await delay(50)
    assert.equal(spawns, 1)
  } finally {
    channel.close()
    await pool.dispose()
  }
})

test('hard timeout retires the wedged worker and the next job succeeds', async () => {
  const pool = createParserPool({
    concurrency: 1,
    timeoutMs: 300,
    workerUrl: keyedWorkerUrl('wedge.md')
  })
  try {
    await assert.rejects(
      pool.parse({ fileName: 'wedge.md', mime: 'text/markdown', ext: 'md', bytes: encoder.encode('hang') }),
      (error) => error instanceof ParserError && error.code === 'PARSE_TIMEOUT'
    )
    assert.equal(pool.active, 0)
    assert.equal(pool.workers, 0)
    const recovered = await pool.parse({ fileName: 'next.md', mime: 'text/markdown', ext: 'md', bytes: encoder.encode('next') })
    assert.equal(recovered.status, 'completed')
    assert.ok(recovered.content.includes('ok:next.md'))
    assert.equal(pool.active, 0)
    assert.equal(pool.workers, 1)
  } finally {
    await pool.dispose()
  }
  assert.equal(pool.workers, 0)
})

test('idle workers terminate after idleTimeoutMs and dispose releases workers', async () => {
  const pool = createParserPool({ concurrency: 2, idleTimeoutMs: 50 })
  try {
    const parsed = await pool.parse(docxJob('Idle DOCX'))
    assert.equal(parsed.status, 'completed')
    assert.equal(pool.workers, 1)
    assert.equal(pool.active, 0)
    await delay(250)
    assert.equal(pool.workers, 0)
    const again = await pool.parse(docxJob('Again DOCX'))
    assert.equal(again.status, 'completed')
    assert.equal(pool.workers, 1)
  } finally {
    await pool.dispose()
  }
  assert.equal(pool.workers, 0)
  assert.equal(pool.active, 0)
  assert.equal(pool.pending, 0)
})
