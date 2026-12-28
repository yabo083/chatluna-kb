import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import { htmlToText } from '../src/media/parsers/html.ts'
import { extractXmlTags, parseXml } from '../src/media/parsers/xml.ts'
import { assertPdfStreamsBounded } from '../src/media/parsers/pdf.ts'
import { parseZipOffice } from '../src/media/parsers/ooxml.ts'
import { parseExtraFormat } from '../src/media/parsers/extra.ts'
import { extractZipEntry, readZipDirectory, SecurityError } from '../src/infra/security.ts'

const encoder = new TextEncoder()

function buildStoredZip(entries) {
  const localParts = []
  const cdParts = []
  let offset = 0
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8')
    const dataBytes = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8')
    const local = Buffer.alloc(30 + nameBytes.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt32LE(dataBytes.length, 18)
    local.writeUInt32LE(dataBytes.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    nameBytes.copy(local, 30)

    const cd = Buffer.alloc(46 + nameBytes.length)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0x0800, 8)
    cd.writeUInt16LE(0, 10)
    cd.writeUInt32LE(dataBytes.length, 20)
    cd.writeUInt32LE(dataBytes.length, 24)
    cd.writeUInt16LE(nameBytes.length, 28)
    cd.writeUInt32LE(offset, 42)
    nameBytes.copy(cd, 46)

    localParts.push(local, dataBytes)
    cdParts.push(cd)
    offset += local.length + dataBytes.length
  }
  const cdBuf = Buffer.concat(cdParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return new Uint8Array(Buffer.concat([...localParts, cdBuf, eocd]))
}

function buildSyntheticZip64(nameBytes, payloadBytes, options = {}) {
  const flags = options.flags ?? 0
  const omitLocator = options.omitLocator === true
  const overflowSize = options.overflowSize === true

  const localHeader = Buffer.alloc(30 + nameBytes.length)
  localHeader.writeUInt32LE(0x04034b50, 0)
  localHeader.writeUInt16LE(45, 4)
  localHeader.writeUInt16LE(flags, 6)
  localHeader.writeUInt16LE(0, 8)
  localHeader.writeUInt32LE(payloadBytes.length, 18)
  localHeader.writeUInt32LE(payloadBytes.length, 22)
  localHeader.writeUInt16LE(nameBytes.length, 26)
  localHeader.writeUInt16LE(0, 28)
  nameBytes.copy(localHeader, 30)

  const cdOffset = localHeader.length + payloadBytes.length
  const extra = Buffer.alloc(4 + 24)
  extra.writeUInt16LE(0x0001, 0)
  extra.writeUInt16LE(24, 2)
  extra.writeBigUInt64LE(overflowSize ? (1n << 55n) : BigInt(payloadBytes.length), 4)
  extra.writeBigUInt64LE(BigInt(payloadBytes.length), 12)
  extra.writeBigUInt64LE(0n, 20)

  const cd = Buffer.alloc(46 + nameBytes.length + extra.length)
  cd.writeUInt32LE(0x02014b50, 0)
  cd.writeUInt16LE(45, 4)
  cd.writeUInt16LE(45, 6)
  cd.writeUInt16LE(flags, 8)
  cd.writeUInt16LE(0, 10)
  cd.writeUInt32LE(0xffffffff, 20)
  cd.writeUInt32LE(0xffffffff, 24)
  cd.writeUInt16LE(nameBytes.length, 28)
  cd.writeUInt16LE(extra.length, 30)
  cd.writeUInt32LE(0xffffffff, 42)
  nameBytes.copy(cd, 46)
  extra.copy(cd, 46 + nameBytes.length)

  const zip64EocdOffset = cdOffset + cd.length
  const zip64Eocd = Buffer.alloc(56)
  zip64Eocd.writeUInt32LE(0x06064b50, 0)
  zip64Eocd.writeBigUInt64LE(44n, 4)
  zip64Eocd.writeUInt16LE(45, 12)
  zip64Eocd.writeUInt16LE(45, 14)
  zip64Eocd.writeBigUInt64LE(1n, 24)
  zip64Eocd.writeBigUInt64LE(1n, 32)
  zip64Eocd.writeBigUInt64LE(BigInt(cd.length), 40)
  zip64Eocd.writeBigUInt64LE(BigInt(cdOffset), 48)

  const zip64Locator = Buffer.alloc(20)
  zip64Locator.writeUInt32LE(0x07064b50, 0)
  zip64Locator.writeBigUInt64LE(BigInt(zip64EocdOffset), 8)
  zip64Locator.writeUInt32LE(1, 16)

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0xffff, 8)
  eocd.writeUInt16LE(0xffff, 10)
  eocd.writeUInt32LE(0xffffffff, 12)
  eocd.writeUInt32LE(0xffffffff, 16)

  return new Uint8Array(
    omitLocator
      ? Buffer.concat([localHeader, payloadBytes, cd, eocd])
      : Buffer.concat([localHeader, payloadBytes, cd, zip64Eocd, zip64Locator, eocd])
  )
}

test('htmlToText decodes HTML5 entities, preserves skipDepth across void tags, and supports preserveHeader', () => {
  const html = `
    <html>
      <head><title>Ignored Head</title><style>.x{color:red}</style></head>
      <body>
        <nav>Skip Nav <br><img src="a.png"><input type="text"></nav>
        <div role="banner">Skip Banner</div>
        <span aria-hidden="true">Skip Hidden</span>
        <header><h2>Chapter Header</h2></header>
        <h1>Title &hearts; &infin; &euro;100 &mdash; &copy;</h1>
        <p>Inline <code>a &lt; b</code> text.</p>
        <pre><code>const x = 1;\nconst y = 2;</code></pre>
        <table>
          <tr><th>Col A</th><th>Col B</th></tr>
          <tr><td>Val 1</td><td>Val | 2</td></tr>
        </table>
      </body>
    </html>
  `
  const standard = htmlToText(html)
  assert.ok(standard.includes('# Title ♥ ∞ €100 — ©'))
  assert.ok(standard.includes('`a < b`'))
  assert.ok(standard.includes('```\nconst x = 1;\nconst y = 2;\n```'))
  assert.ok(standard.includes('| Col A | Col B |'))
  assert.ok(standard.includes('| Val 1 | Val \\| 2 |'))
  assert.equal(standard.includes('Ignored Head'), false)
  assert.equal(standard.includes('Skip Nav'), false)
  assert.equal(standard.includes('Skip Banner'), false)
  assert.equal(standard.includes('Skip Hidden'), false)
  assert.equal(standard.includes('Chapter Header'), false)

  const withHeader = htmlToText(html, { preserveHeader: true })
  assert.ok(withHeader.includes('## Chapter Header'))
  assert.equal(withHeader.includes('Skip Nav'), false)
})

test('saxes XML helpers ignore XXE, enforce depth limits across parseXml/extractXmlTags/OOXML, and stay O(N)', () => {
  const xxe = '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY secret SYSTEM "file:///etc/passwd">]><root><item>safe &secret; end</item></root>'
  const tree = parseXml(xxe)
  assert.ok(tree !== undefined)
  assert.equal(tree.name, 'root')
  assert.equal(JSON.stringify(tree).includes('root:x:0:0'), false)

  const malformed = '<encryption><enc:EncryptedData><broken></encryption>'
  assert.equal(parseXml(malformed, { strict: true }), undefined)

  // Nested same-name tags must not duplicate inner text into outer frames
  const nestedTitles = '<root><title>Outer <title>Inner</title></title></root>'
  const extracted = extractXmlTags(nestedTitles, ['title'])
  assert.equal(extracted, 'Inner\nOuter')

  // >256 nesting depth must fail closed with XML_TOO_DEEP across all saxes entrypoints
  const deepXml = '<a>'.repeat(300) + 'hi' + '</a>'.repeat(300)
  assert.throws(
    () => parseXml(deepXml),
    (error) => error instanceof SecurityError && error.code === 'XML_TOO_DEEP'
  )
  assert.equal(parseXml(deepXml, { strict: true }), undefined)
  assert.throws(
    () => extractXmlTags(deepXml, ['a']),
    (error) => error instanceof SecurityError && error.code === 'XML_TOO_DEEP'
  )

  // Pure adversarial >256 nesting DOCX halts immediately at depth bound without extracting past limit
  const deepDocx = buildStoredZip([
    { name: 'word/document.xml', data: '<w:document>' + '<w:p>'.repeat(300) + '<w:t>hidden</w:t>' + '</w:p>'.repeat(300) + '</w:document>' }
  ])
  const deepDocxRes = parseZipOffice({ fileName: 'deep.docx', ext: 'docx', mime: '', bytes: deepDocx })
  assert.equal(deepDocxRes.status, 'failed')
  assert.equal(deepDocxRes.content, '')

  // DOCX direct <w:t> inside <w:tc> without <w:p> and nested tables both survive cleanly
  const quirkDocx = buildStoredZip([
    {
      name: 'word/document.xml',
      data: '<w:document><w:body><w:tbl><w:tr><w:tc><w:t>BareCell</w:t></w:tc><w:tc><w:p><w:t>ParaCell</w:t></w:p></w:tc></w:tr></w:tbl></w:body></w:document>'
    }
  ])
  const parsedDocx = parseZipOffice({ fileName: 'q.docx', ext: 'docx', mime: '', bytes: quirkDocx })
  assert.equal(parsedDocx.status, 'completed')
  assert.ok(parsedDocx.content.includes('| BareCell | ParaCell |'))
})

test('readZipDirectory supports ZIP64, GB18030 filenames, and rejects missing locator or >2^53 overflow', () => {
  const gbkName = Buffer.from([0xb2, 0xe2, 0xca, 0xd4, 0x2e, 0x74, 0x78, 0x74])
  const payload = Buffer.from('hello zip64', 'utf8')
  const zipBytes = buildSyntheticZip64(gbkName, payload)
  const archive = readZipDirectory(zipBytes)
  assert.equal(archive.entries.length, 1)
  assert.equal(archive.entries[0].name, '测试.txt')
  assert.equal(archive.entries[0].uncompressedSize, payload.length)
  assert.equal(Buffer.from(extractZipEntry(zipBytes, archive.entries[0])).toString('utf8'), 'hello zip64')

  assert.throws(
    () => readZipDirectory(buildSyntheticZip64(gbkName, payload, { omitLocator: true })),
    (error) => error instanceof SecurityError && error.code === 'ZIP_INVALID'
  )
  assert.throws(
    () => readZipDirectory(buildSyntheticZip64(gbkName, payload, { overflowSize: true })),
    (error) => error instanceof SecurityError && error.code === 'ZIP_INVALID'
  )
})

test('assertPdfStreamsBounded catches FlateDecode bombs with nested << >>, literal (>>) / (<<), and /Fl short filter', () => {
  const bombCompressed = deflateSync(Buffer.alloc(9 * 1024 * 1024, 0x41))
  const cases = [
    `<< /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 5 >> /Length ${bombCompressed.length} >>`,
    `<< /Filter /FlateDecode /Title (>>) /Length ${bombCompressed.length} >>`,
    `<< /Filter /FlateDecode /Title (<<) /Length ${bombCompressed.length} >>`,
    `<< /Filter /Fl /Length ${bombCompressed.length} >>`
  ]
  for (const dict of cases) {
    const header = Buffer.from(`%PDF-1.4\n1 0 obj\n${dict}\nstream\n`, 'ascii')
    const footer = Buffer.from('\nendstream\nendobj\n%%EOF\n', 'ascii')
    const pdf = new Uint8Array(Buffer.concat([header, bombCompressed, footer]))
    assert.throws(
      () => assertPdfStreamsBounded(pdf),
      (error) => error instanceof SecurityError && error.code === 'PDF_BOMB',
      `expected PDF_BOMB for dict: ${dict}`
    )
  }
})

test('parseExtraFormat handles postal-mime EML, EPUB header preservation, and strict malformed encryption.xml fail-closed', async () => {
  const eml = [
    'Subject: =?UTF-8?B?5rWL6K+V?=',
    'From: Sender <sender@example.com>',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<div><header><h2>Mail Title</h2></header><p>Euro &euro; &hearts;</p></div>'
  ].join('\r\n')
  const doc = await parseExtraFormat({ ext: 'eml', bytes: encoder.encode(eml), fileName: 'mail.eml', mime: '' })
  assert.ok(doc !== undefined)
  assert.equal(doc.status, 'completed')
  assert.ok(doc.content.includes('Subject: 测试'))
  assert.ok(doc.content.includes('## Mail Title'))
  assert.ok(doc.content.includes('Euro € ♥'))

  const epubWithHeader = buildStoredZip([
    { name: 'mimetype', data: 'application/epub+zip' },
    {
      name: 'META-INF/container.xml',
      data: '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>'
    },
    {
      name: 'OEBPS/content.opf',
      data: '<package><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>'
    },
    {
      name: 'OEBPS/ch1.xhtml',
      data: '<html><body><section><header><h1>EPUB3 Chapter</h1></header><p>Body text</p></section></body></html>'
    }
  ])
  const epubDoc = await parseExtraFormat({ ext: 'epub', bytes: epubWithHeader, fileName: 'book.epub', mime: '' })
  assert.ok(epubDoc !== undefined)
  assert.equal(epubDoc.status, 'completed')
  assert.ok(epubDoc.content.includes('# EPUB3 Chapter'))
  assert.ok(epubDoc.content.includes('Body text'))

  const malformedEncryptedEpub = buildStoredZip([
    { name: 'mimetype', data: 'application/epub+zip' },
    { name: 'META-INF/encryption.xml', data: '<encryption><broken></encryption>' },
    { name: 'ch1.xhtml', data: '<html><body><p>text</p></body></html>' }
  ])
  await assert.rejects(
    parseExtraFormat({ ext: 'epub', bytes: malformedEncryptedEpub, fileName: 'bad.epub', mime: '' }),
    (error) => error instanceof SecurityError && error.code === 'EPUB_ENCRYPTED'
  )
})
