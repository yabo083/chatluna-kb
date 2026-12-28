import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import {
  createParserPool,
  parseJob,
  parseJobSync,
  ParserError,
  DEFAULT_WORKER_CONCURRENCY,
  MAX_PDF_STREAM_BYTES
} from '../src/media/parsers/worker.ts'
import {
  checkZipBomb,
  ZipBombError,
  SecurityError,
  MAX_ZIP_UNCOMPRESSED_BYTES
} from '../src/infra/security.ts'

const encoder = new TextEncoder()

function tinyPNG() {
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
    0x42, 0x60, 0x82
  ])
}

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

function concatBytes(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let cursor = 0
  for (const part of parts) {
    out.set(part, cursor)
    cursor += part.length
  }
  return out
}

/** Minimal valid PDF builder with a real xref table for pdf-inspector WASM. */
function makePdf(objects, trailerExtra = '') {
  const parts = [encoder.encode('%PDF-1.4\n')]
  const offsets = [0]
  let length = parts[0].length
  for (let index = 0; index < objects.length; index += 1) {
    offsets.push(length)
    const object = objects[index]
    const head = encoder.encode(`${index + 1} 0 obj\n`)
    const body = typeof object === 'string' ? encoder.encode(object) : object
    const tail = encoder.encode('\nendobj\n')
    parts.push(head, body, tail)
    length += head.length + body.length + tail.length
  }
  const xrefStart = length
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let index = 1; index <= objects.length; index += 1) {
    xref += `${String(offsets[index]).padStart(10, '0')} 00000 n \n`
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${trailerExtra} >>\nstartxref\n${xrefStart}\n%%EOF\n`
  parts.push(encoder.encode(xref))
  return concatBytes(parts)
}

test('worker Tier-1 parsing runs in parser-worker threads with concurrency 2', async () => {
  assert.equal(DEFAULT_WORKER_CONCURRENCY, 2)
  const pool = createParserPool({ concurrency: 2 })
  try {
    const jobs = [
      {
        fileName: 'notes.md',
        mime: 'text/markdown',
        ext: 'md',
        bytes: encoder.encode('# Title\n\nHello **worker** world.')
      },
      {
        fileName: 'page.html',
        mime: 'text/html',
        ext: 'html',
        bytes: encoder.encode('<html><body><h1>Hello</h1><p>Stripped &amp; clean</p></body></html>')
      },
      {
        fileName: 'data.json',
        mime: 'application/json',
        ext: 'json',
        bytes: encoder.encode('{"alpha": 1, "beta": 2}')
      },
      {
        fileName: 'table.csv',
        mime: 'text/csv',
        ext: 'csv',
        bytes: encoder.encode('name,value\nalpha,1\nbeta,2')
      }
    ]
    const results = await Promise.all(jobs.map((job) => pool.parse(job)))
    assert.equal(results.length, 4)
    for (const result of results) {
      assert.equal(result.status, 'completed')
      assert.equal(result.kind, 'text')
      assert.ok((result.content ?? '').length > 0)
    }
    assert.ok(results[0].content.includes('Hello **worker** world.'))
    assert.ok(results[1].content.includes('Hello') && results[1].content.includes('Stripped & clean'))
    assert.equal(results[1].content.includes('<h1>'), false)
    assert.ok(results[2].content.includes('"alpha": 1'))
    assert.ok(results[3].content.includes('alpha,1'))
    assert.equal(pool.active, 0)
    assert.equal(pool.pending, 0)
  } finally {
    await pool.dispose()
  }
})

test('direct Tier-1 parsing decodes UTF-8 and strips HTML scripts/styles', () => {
  const markdown = parseJobSync({
    fileName: 'doc.md',
    mime: 'text/markdown',
    ext: 'md',
    bytes: encoder.encode('\uFEFF# Heading\n\nContent')
  })
  assert.equal(markdown.status, 'completed')
  assert.equal(markdown.content.startsWith('# Heading'), true)

  const html = parseJobSync({
    fileName: 'doc.html',
    mime: 'text/html',
    ext: 'html',
    bytes: encoder.encode('<style>.x{color:red}</style><script>alert(1)</script><p>Visible</p>')
  })
  assert.equal(html.status, 'completed')
  assert.equal(html.content.includes('alert'), false)
  assert.equal(html.content.includes('color:red'), false)
  assert.ok(html.content.includes('Visible'))
})

test('Tier-2 ZIP+XML parses docx text and rejects Zip-Bomb archives before inflation', () => {
  const docx = buildZip([
    {
      name: 'word/document.xml',
      data: '<w:document><w:body><w:p><w:r><w:t>Hello DOCX world</w:t></w:r></w:p></w:body></w:document>'
    }
  ])
  const parsed = parseJobSync({
    fileName: 'sample.docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ext: 'docx',
    bytes: docx
  })
  assert.equal(parsed.status, 'completed')
  assert.ok(parsed.content.includes('Hello DOCX world'))

  // Patch the central directory's declared uncompressed size to 51MB.
  const bomb = buildZip([{ name: 'word/document.xml', data: '<w:t>small</w:t>' }]).slice()
  const view = new DataView(bomb.buffer)
  let central = -1
  for (let offset = 0; offset + 4 <= bomb.length; offset += 1) {
    if (view.getUint32(offset, true) === 0x02014b50) {
      central = offset
      break
    }
  }
  assert.notEqual(central, -1)
  view.setUint32(central + 24, MAX_ZIP_UNCOMPRESSED_BYTES + 1, true)
  assert.throws(
    () => parseJobSync({ fileName: 'bomb.docx', mime: 'application/octet-stream', ext: 'docx', bytes: bomb }),
    (error) => error instanceof ZipBombError && error.code === 'ZIP_BOMB'
  )
  assert.throws(
    () => checkZipBomb([{ name: 'a', uncompressedSize: 1 }, { name: 'b', uncompressedSize: MAX_ZIP_UNCOMPRESSED_BYTES }]),
    ZipBombError
  )
})

const PDF_FONT_OBJ = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'

function textPdfBytes(text) {
  const content = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`
  return makePdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    PDF_FONT_OBJ,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`
  ])
}

function scannedPdfBytes() {
  const content = 'q 100 0 0 100 10 10 cm /Im1 Do Q'
  return makePdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 1 >>\nstream\n\u0000\nendstream',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`
  ])
}

test('Tier-3 marks images/scanned PDFs pending_transcribe and extracts text PDFs with pdfType', async () => {
  assert.equal(typeof MAX_PDF_STREAM_BYTES, 'number')
  const image = parseJobSync({
    fileName: 'cover.png',
    mime: 'image/png',
    ext: 'png',
    bytes: tinyPNG()
  })
  assert.equal(image.status, 'pending_transcribe')
  assert.equal(image.kind, 'image')

  const textPdf = parseJobSync({
    fileName: 'text.pdf',
    mime: 'application/pdf',
    ext: 'pdf',
    bytes: textPdfBytes('Hello PDF text')
  })
  assert.equal(textPdf.status, 'completed')
  assert.equal(textPdf.kind, 'pdf')
  assert.equal(textPdf.pdfType, 'TextBased')
  assert.equal(textPdf.pageCount, 1)
  assert.ok(textPdf.content.includes('Hello PDF text'))

  const scannedPdf = parseJobSync({
    fileName: 'scan.pdf',
    mime: 'application/pdf',
    ext: 'pdf',
    bytes: scannedPdfBytes()
  })
  assert.equal(scannedPdf.status, 'pending_transcribe')
  assert.equal(scannedPdf.pdfType, 'Scanned')
  assert.deepEqual(scannedPdf.pagesNeedingOcr, [1])
  assert.equal(scannedPdf.pageCount, 1)

  const asyncPdf = await parseJob({
    fileName: 'async.pdf',
    mime: 'application/pdf',
    ext: 'pdf',
    bytes: textPdfBytes('Async PDF text')
  })
  assert.equal(asyncPdf.status, 'completed')
  assert.ok(asyncPdf.content.includes('Async PDF text'))
})

test('PDF Flate streams extract, inflate bombs reject with PDF_BOMB and encrypted PDFs reject', () => {
  const content = 'BT /F1 24 Tf 72 720 Td (Flate PDF text) Tj ET'
  const compressed = deflateSync(Buffer.from(content, 'latin1'))
  const streamObject = concatBytes([
    encoder.encode(`<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`),
    new Uint8Array(compressed),
    encoder.encode('\nendstream')
  ])
  const flatePdf = makePdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    PDF_FONT_OBJ,
    streamObject
  ])
  const parsed = parseJobSync({ fileName: 'flate.pdf', mime: 'application/pdf', ext: 'pdf', bytes: flatePdf })
  assert.equal(parsed.status, 'completed')
  assert.ok(parsed.content.includes('Flate PDF text'))

  const encryptedPdf = makePdf(
    [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
      `<< /Filter /Standard /V 2 /R 3 /Length 128 /O <${'00'.repeat(32)}> /U <${'00'.repeat(32)}> /P -4 >>`
    ],
    ' /Encrypt 4 0 R /ID [<01> <01>]'
  )
  assert.throws(
    () => parseJobSync({ fileName: 'locked.pdf', mime: 'application/pdf', ext: 'pdf', bytes: encryptedPdf }),
    (error) => error instanceof ParserError && error.code === 'PDF_ENCRYPTED'
  )

  const inflated = Buffer.alloc(MAX_PDF_STREAM_BYTES + 2 * 1024 * 1024, 0x41)
  const bombStream = deflateSync(inflated)
  const bombPdf = new Uint8Array(Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${bombStream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
    bombStream,
    Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1')
  ]))
  assert.throws(
    () => parseJobSync({ fileName: 'flate-bomb.pdf', mime: 'application/pdf', ext: 'pdf', bytes: bombPdf }),
    (error) => error instanceof SecurityError && error.code === 'PDF_BOMB'
  )
})

test('unsupported extensions are rejected with a coded SecurityError', () => {
  assert.throws(
    () => parseJobSync({ fileName: 'payload.exe', mime: 'application/octet-stream', ext: 'exe', bytes: new Uint8Array([1, 2]) }),
    (error) => error instanceof SecurityError && error.code === 'UNSUPPORTED_TYPE'
  )
})

test('worker hard timeout terminates a wedged worker and rejects with PARSE_TIMEOUT', async () => {
  const hangUrl = new URL('data:text/javascript,setInterval(()=>{},1000)', import.meta.url)
  const pool = createParserPool({ concurrency: 1, timeoutMs: 150, workerUrl: hangUrl })
  const started = Date.now()
  try {
    await assert.rejects(
      pool.parse({ fileName: 'hang.md', mime: 'text/markdown', ext: 'md', bytes: encoder.encode('hang') }),
      (error) => error instanceof ParserError && error.code === 'PARSE_TIMEOUT'
    )
    assert.ok(Date.now() - started < 2000)
    assert.equal(pool.active, 0)
  } finally {
    await pool.dispose()
  }
})

test('worker propagates parser errors across the postMessage boundary', async () => {
  const pool = createParserPool({ concurrency: 1 })
  try {
    await assert.rejects(
      pool.parse({ fileName: 'bad.exe', mime: 'application/octet-stream', ext: 'exe', bytes: new Uint8Array([1, 2, 3]) }),
      (error) => error instanceof ParserError && error.code === 'UNSUPPORTED_TYPE'
    )
    await assert.rejects(
      pool.parse({ fileName: 'broken.docx', mime: 'application/octet-stream', ext: 'docx', bytes: new Uint8Array([1, 2, 3, 4]) }),
      (error) => error instanceof ParserError && ['PARSE_FAILED', 'ZIP_INVALID', 'ZIP_BOMB'].includes(error.code)
    )
  } finally {
    await pool.dispose()
  }
})
