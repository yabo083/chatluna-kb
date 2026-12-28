import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import {
  createParserPool,
  parseJob,
  parseJobSync,
  ParserError
} from '../src/media/parsers/worker.ts'
import {
  assertSafeUpload,
  extensionOf,
  fileTypeOfExtension,
  MAX_ZIP_UNCOMPRESSED_BYTES,
  SecurityError,
  ZipBombError
} from '../src/infra/security.ts'

const require = createRequire(import.meta.url)
const CFB = require('cfb')
const encoder = new TextEncoder()

// ---- shared fixtures ------------------------------------------------------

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

/** Minimal stored (method 0) ZIP builder. */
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
    localView.setUint16(8, 0, true)
    localView.setUint32(18, data.length, true)
    localView.setUint32(22, data.length, true)
    localView.setUint16(26, name.length, true)
    local.set(name, 30)
    local.set(data, 30 + name.length)

    const central = new Uint8Array(46 + name.length)
    const centralView = new DataView(central.buffer)
    centralView.setUint32(0, 0x02014b50, true)
    centralView.setUint16(4, 20, true)
    centralView.setUint16(6, 20, true)
    centralView.setUint32(20, data.length, true)
    centralView.setUint32(24, data.length, true)
    centralView.setUint16(28, name.length, true)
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
  const out = new Uint8Array(centralOffset + centralSize + eocd.length)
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

function patchCentralUncompressedSize(zip, size) {
  const patched = zip.slice()
  const view = new DataView(patched.buffer)
  for (let offset = 0; offset + 4 <= patched.length; offset += 1) {
    if (view.getUint32(offset, true) === 0x02014b50) {
      view.setUint32(offset + 24, size, true)
      return patched
    }
  }
  throw new Error('central directory not found')
}

/** Minimal valid PDF with a real xref table for pdf-inspector WASM. */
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

function encryptedPdfBytes() {
  return makePdf(
    [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
      `<< /Filter /Standard /V 2 /R 3 /Length 128 /O <${'00'.repeat(32)}> /U <${'00'.repeat(32)}> /P -4 >>`
    ],
    ' /Encrypt 4 0 R /ID [<01> <01>]'
  )
}

function cjkPdfBytes() {
  const cmap = `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<0000> <FFFF>
endcodespacerange
2 beginbfchar
<0001> <4F60>
<0002> <597D>
endbfchar
endcmap
CMapName currentdict /CMap defineresource pop
end
end`
  const content = 'BT /F1 24 Tf 72 720 Td <00010002> Tj ET'
  return makePdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /SimSun /Encoding /Identity-H /DescendantFonts [6 0 R] /ToUnicode 7 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /SimSun /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 1000 >>',
    `<< /Length ${cmap.length} >>\nstream\n${cmap}\nendstream`
  ])
}

function sampleDocxBytes() {
  return buildZip([
    {
      name: 'word/header1.xml',
      data: '<w:hdr><w:p><w:r><w:t>Confidential Header</w:t></w:r></w:p></w:hdr>'
    },
    {
      name: 'word/document.xml',
      data: `<w:document><w:body>
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Report Title</w:t></w:r></w:p>
        <w:p><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:r><w:t>Section Two</w:t></w:r></w:p>
        <w:p><w:r><w:t>Visible </w:t></w:r><w:del><w:r><w:delText>DeletedSecret</w:delText></w:r></w:del><w:r><w:instrText>InstrSecret</w:instrText><w:t>text</w:t></w:r></w:p>
        <w:tbl>
          <w:tr><w:tc><w:p><w:r><w:t>ColA</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>ColB</w:t></w:r></w:p></w:tc></w:tr>
          <w:tr><w:tc><w:p><w:r><w:t>V1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>V2</w:t></w:r></w:p></w:tc></w:tr>
        </w:tbl>
        <w:p><w:r><w:t>After table</w:t></w:r></w:p>
      </w:body></w:document>`
    },
    {
      name: 'word/footer1.xml',
      data: '<w:ftr><w:p><w:r><w:t>Footer Line</w:t></w:r></w:p></w:ftr>'
    }
  ])
}

// ---- legacy Office helpers ------------------------------------------------

function u16(value) {
  return [value & 0xff, (value >>> 8) & 0xff]
}

function u32(value) {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff]
}

function utf16leBytes(text) {
  const out = new Uint8Array(text.length * 2)
  const view = new DataView(out.buffer)
  for (let index = 0; index < text.length; index += 1) {
    view.setUint16(index * 2, text.charCodeAt(index), true)
  }
  return out
}

function biffRecord(id, body) {
  const data = body instanceof Uint8Array ? body : Uint8Array.from(body)
  return Uint8Array.from([...u16(id), ...u16(data.length), ...data])
}

function oleWith(entries) {
  const container = CFB.utils.cfb_new()
  for (const [name, data] of entries) {
    CFB.utils.cfb_add(container, name, Buffer.from(data))
  }
  return new Uint8Array(CFB.write(container, { fileType: 'cfb', type: 'buffer' }))
}

function sampleXlsBytes() {
  const sheetName = '账单'
  const bofGlobals = biffRecord(0x0809, [...u16(0x0600), ...u16(0x0005), ...u16(0), ...u32(0), ...u32(0)])
  const eofGlobals = biffRecord(0x000a, [])
  const nameBytes = [...utf16leBytes(sheetName)]
  const boundsheetPrefix = [...u32(0), ...u16(0), sheetName.length, 0x01]
  const boundsheetLength = biffRecord(0x0085, [...boundsheetPrefix, ...nameBytes]).length

  const header = [...u32(2), ...u32(2)]
  const sstFirst = Uint8Array.from([
    ...header,
    ...u16(5),
    0,
    ...Array.from('Hello', (char) => char.charCodeAt(0)),
    ...u16(4),
    1,
    ...u16('你'.charCodeAt(0)),
    ...u16('好'.charCodeAt(0))
  ])
  const sstSecond = Uint8Array.from([
    1,
    ...u16('世'.charCodeAt(0)),
    ...u16('界'.charCodeAt(0))
  ])
  const sstRecord = biffRecord(0x00fc, sstFirst)
  const continueRecord = biffRecord(0x003c, sstSecond)

  const sheetOffset = bofGlobals.length + boundsheetLength + sstRecord.length + continueRecord.length + eofGlobals.length
  const boundsheet = biffRecord(0x0085, [...u32(sheetOffset), ...u16(0), sheetName.length, 0x01, ...nameBytes])

  const sheetBof = biffRecord(0x0809, [...u16(0x0600), ...u16(0x0010), ...u16(0), ...u32(0), ...u32(0)])
  const label = (row, col, text) => biffRecord(0x0204, [
    ...u16(row), ...u16(col), ...u16(0), ...u16(text.length), 0,
    ...Array.from(text, (char) => char.charCodeAt(0))
  ])
  const numberRecord = new Uint8Array(8)
  new DataView(numberRecord.buffer).setFloat64(0, 12.5, true)
  const formulaRecord = new Uint8Array(8)
  new DataView(formulaRecord.buffer).setFloat64(0, 7.5, true)
  const rk42 = ((42 << 2) | 2) >>> 0
  const rk15 = ((150 << 2) | 3) >>> 0
  const rk2 = ((2 << 2) | 2) >>> 0
  const sheetRecords = [
    label(0, 0, 'Name'),
    label(0, 1, 'Amount'),
    biffRecord(0x00fd, [...u16(1), ...u16(0), ...u16(0), ...u32(0)]),
    biffRecord(0x00fd, [...u16(1), ...u16(1), ...u16(0), ...u32(1)]),
    biffRecord(0x0203, [...u16(2), ...u16(0), ...u16(0), ...numberRecord]),
    biffRecord(0x027e, [...u16(2), ...u16(1), ...u16(0), ...u32(rk42)]),
    biffRecord(0x00bd, [...u16(3), ...u16(0), ...u16(0), ...u32(rk15), ...u16(0), ...u32(rk2), ...u16(1)]),
    biffRecord(0x0205, [...u16(4), ...u16(0), ...u16(0), 1, 0]),
    biffRecord(0x0205, [...u16(4), ...u16(1), ...u16(0), 0, 0]),
    biffRecord(0x0006, [...u16(5), ...u16(0), ...u16(0), ...formulaRecord, ...u16(0), ...u32(0), ...u16(0)]),
    biffRecord(0x000a, [])
  ]
  const workbook = concatBytes([
    bofGlobals,
    boundsheet,
    sstRecord,
    continueRecord,
    eofGlobals,
    sheetBof,
    ...sheetRecords
  ])
  return oleWith([['Workbook', workbook]])
}

function pptRecord(type, body, ver = 0, instance = 0) {
  const data = body instanceof Uint8Array ? body : Uint8Array.from(body)
  const header = Uint8Array.from([...u16((instance << 4) | (ver & 0x0f)), ...u16(type), ...u32(data.length)])
  return concatBytes([header, data])
}

function pptContainer(type, children) {
  return pptRecord(type, concatBytes(children), 0x0f)
}

function samplePptBytes() {
  const stream = concatBytes([
    pptContainer(0x03e8, [
      pptRecord(0x0fa0, utf16leBytes('第一页标题')),
      pptRecord(0x0fa8, Array.from('Body line', (char) => char.charCodeAt(0))),
      pptRecord(0x0fba, Uint8Array.from([...u16(11), ...utf16leBytes('CString 备注')]))
    ]),
    pptRecord(0x0002, [])
  ])
  return oleWith([['PowerPoint Document', stream]])
}

function sparseXlsBytes(rowCount) {
  const sheetName = 'Sparse'
  const bofGlobals = biffRecord(0x0809, [...u16(0x0600), ...u16(0x0005), ...u16(0), ...u32(0), ...u32(0)])
  const eofGlobals = biffRecord(0x000a, [])
  const nameBytes = Array.from(sheetName, (char) => char.charCodeAt(0))
  const boundsheetLength = biffRecord(0x0085, [...u32(0), ...u16(0), sheetName.length, 0, ...nameBytes]).length
  const sheetOffset = bofGlobals.length + boundsheetLength + eofGlobals.length
  const boundsheet = biffRecord(0x0085, [...u32(sheetOffset), ...u16(0), sheetName.length, 0, ...nameBytes])
  const sheetBof = biffRecord(0x0809, [...u16(0x0600), ...u16(0x0010), ...u16(0), ...u32(0), ...u32(0)])
  const label = (row, col, text) => biffRecord(0x0204, [
    ...u16(row), ...u16(col), ...u16(0), ...u16(text.length), 0,
    ...Array.from(text, (char) => char.charCodeAt(0))
  ])
  const records = []
  for (let row = 0; row < rowCount; row += 1) {
    records.push(label(row, 0, `row${row}`))
    records.push(label(row, 16383, 'WideHidden'))
  }
  const stream = concatBytes([bofGlobals, boundsheet, eofGlobals, sheetBof, ...records, biffRecord(0x000a, [])])
  return oleWith([['Workbook', stream]])
}

// ---- tests ----------------------------------------------------------------

test('text decoding: BOMs, BOM-less UTF-16, GBK fallback and CRLF normalization', () => {
  const utf8Bom = concatBytes([Uint8Array.from([0xef, 0xbb, 0xbf]), encoder.encode('# 标题\r\nline')])
  const utf8Parsed = parseJobSync({ fileName: 'bom.md', mime: '', ext: 'md', bytes: utf8Bom })
  assert.equal(utf8Parsed.content, '# 标题\nline')

  const leText = 'Hello UTF16 LE\r\nSecond line'
  const leWithBom = concatBytes([Uint8Array.from([0xff, 0xfe]), utf16leBytes(leText)])
  const leParsed = parseJobSync({ fileName: 'le.txt', mime: '', ext: 'txt', bytes: leWithBom })
  assert.equal(leParsed.content, 'Hello UTF16 LE\nSecond line')
  assert.equal(leParsed.content.charCodeAt(0), 'H'.charCodeAt(0))

  const beText = 'Hello UTF16 BE\r\nSecond line'
  const beUnits = utf16leBytes(beText)
  const beBytes = new Uint8Array(beUnits.length + 2)
  beBytes[0] = 0xfe
  beBytes[1] = 0xff
  for (let index = 0; index < beUnits.length; index += 2) {
    beBytes[2 + index] = beUnits[index + 1]
    beBytes[3 + index] = beUnits[index]
  }
  const beParsed = parseJobSync({ fileName: 'be.txt', mime: '', ext: 'txt', bytes: beBytes })
  assert.equal(beParsed.content, 'Hello UTF16 BE\nSecond line')

  const lePlain = parseJobSync({ fileName: 'le-plain.txt', mime: '', ext: 'txt', bytes: utf16leBytes('BOM-less UTF16LE text') })
  assert.equal(lePlain.content, 'BOM-less UTF16LE text')
  const bePlain = new Uint8Array(utf16leBytes('BOM-less UTF16BE text').length)
  const lePlainUnits = utf16leBytes('BOM-less UTF16BE text')
  for (let index = 0; index < lePlainUnits.length; index += 2) {
    bePlain[index] = lePlainUnits[index + 1]
    bePlain[index + 1] = lePlainUnits[index]
  }
  assert.equal(parseJobSync({ fileName: 'be-plain.txt', mime: '', ext: 'txt', bytes: bePlain }).content, 'BOM-less UTF16BE text')

  const gbkText = parseJobSync({
    fileName: 'cn.txt',
    mime: '',
    ext: 'txt',
    bytes: Uint8Array.from([0xc4, 0xe3, 0xba, 0xc3])
  })
  assert.equal(gbkText.content, '你好')

  const gbkCsv = parseJobSync({
    fileName: 'bill.csv',
    mime: '',
    ext: 'csv',
    bytes: Uint8Array.from([0xc4, 0xe3, 0x2c, 0xba, 0xc3, 0x0d, 0x0a, 0xd6, 0xd0, 0x2c, 0xce, 0xc4])
  })
  assert.equal(gbkCsv.content, '你,好\n中,文')
})

test('HTML cleaner strips hidden blocks, converts headings/lists/tables and keeps code', () => {
  const html = encoder.encode(`<!doctype html><html><head><style>.hidden{color:red}</style><script>EvilScript()</script></head>
<body>
<nav>NavSecret<div>NestedNavSecret</div></nav>
<aside>AsideSecret</aside>
<footer>FooterSecret</footer>
<header>HeaderSecret</header>
<div role="navigation">NavRoleSecret</div>
<div role="banner">BannerRoleSecret</div>
<div role="contentinfo">InfoRoleSecret</div>
<div aria-hidden="true">AriaHiddenSecret</div>
<form>FormSecret</form>
<iframe>IFrameSecret</iframe>
<noscript>NoScriptSecret</noscript>
<template>TemplateSecret</template>
<svg><text>SvgSecret</text></svg>
<h1>Main Title</h1>
<h2>Sub Heading</h2>
<ul><li>First item</li><li>Second item</li></ul>
<table><tr><th>Name</th><th>Val</th></tr><tr><td>alpha</td><td>1</td></tr></table>
<pre>const x = 1;
  if (x &lt; 2) {}</pre>
<p>Inline <code>foo()</code> &amp; done</p>
</body></html>`)
  const parsed = parseJobSync({ fileName: 'page.html', mime: 'text/html', ext: 'html', bytes: html })
  assert.equal(parsed.status, 'completed')
  const content = parsed.content
  assert.ok(content.includes('# Main Title'))
  assert.ok(content.includes('## Sub Heading'))
  assert.ok(content.includes('- First item'))
  assert.ok(content.includes('- Second item'))
  assert.ok(content.includes('| Name | Val |'))
  assert.ok(content.includes('| alpha | 1 |'))
  assert.ok(content.includes('const x = 1;'))
  assert.ok(content.includes('if (x < 2) {}'))
  assert.ok(content.includes('Inline `foo()` & done'))
  for (const secret of [
    'EvilScript',
    'color:red',
    'NavSecret',
    'NestedNavSecret',
    'AsideSecret',
    'FooterSecret',
    'HeaderSecret',
    'NavRoleSecret',
    'BannerRoleSecret',
    'InfoRoleSecret',
    'AriaHiddenSecret',
    'FormSecret',
    'IFrameSecret',
    'NoScriptSecret',
    'TemplateSecret',
    'SvgSecret'
  ]) {
    assert.equal(content.includes(secret), false, `expected ${secret} to be stripped`)
  }
})

test('DOCX extracts headings, markdown tables, headers/footers and skips deletions/field codes', async () => {
  const bytes = sampleDocxBytes()
  const sync = parseJobSync({ fileName: 'report.docx', mime: '', ext: 'docx', bytes })
  const asyncResult = await parseJob({ fileName: 'report.docx', mime: '', ext: 'docx', bytes })
  for (const parsed of [sync, asyncResult]) {
    assert.equal(parsed.status, 'completed')
    const content = parsed.content
    assert.ok(content.includes('Confidential Header'))
    assert.ok(content.includes('Footer Line'))
    assert.ok(content.includes('# Report Title'))
    assert.ok(content.includes('## Section Two'))
    assert.ok(content.includes('Visible text'))
    assert.ok(content.includes('| ColA | ColB |'))
    assert.ok(content.includes('| V1 | V2 |'))
    assert.ok(content.includes('After table'))
    assert.equal(content.includes('DeletedSecret'), false)
    assert.equal(content.includes('InstrSecret'), false)
    assert.ok(content.indexOf('Confidential Header') < content.indexOf('# Report Title'))
    assert.ok(content.indexOf('# Report Title') < content.indexOf('Footer Line'))
  }
})

test('XLSX maps workbook sheet names via rels and falls back to sorted sheetN names', async () => {
  const bytes = buildZip([
    {
      name: 'xl/workbook.xml',
      data: '<workbook><sheets><sheet name="Revenue" sheetId="1" r:id="rId1"/><sheet name="Summary" sheetId="2" r:id="rId2"/></sheets></workbook>'
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: '<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId2" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>'
    },
    {
      name: 'xl/sharedStrings.xml',
      data: '<sst><si><t>Alpha</t></si><si><r><t>Beta</t></r><r><t>Gamma</t></r></si></sst>'
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>Inline</t></is></c></row><row r="2"><c r="A2"><f>SUM(B1:B1)</f><v>42</v></c><c r="B2" t="s"><v>1</v></c></row></sheetData></worksheet>'
    },
    {
      name: 'xl/worksheets/sheet2.xml',
      data: '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="A2"><v>100</v></c></row></sheetData></worksheet>'
    }
  ])
  const parsed = await parseJob({ fileName: 'book.xlsx', mime: '', ext: 'xlsx', bytes })
  assert.equal(parsed.status, 'completed')
  const content = parsed.content
  assert.ok(content.includes('## Revenue'))
  assert.ok(content.includes('## Summary'))
  assert.ok(content.indexOf('## Revenue') < content.indexOf('## Summary'))
  assert.ok(content.includes('| Alpha |'))
  assert.ok(content.includes('| 100 |'))
  assert.ok(content.includes('| Alpha | Inline |'))
  assert.ok(content.includes('| 42 | BetaGamma |'))

  const fallback = buildZip([
    { name: 'xl/worksheets/sheet2.xml', data: '<worksheet><sheetData><row r="1"><c r="A1"><v>2</v></c></row></sheetData></worksheet>' },
    { name: 'xl/worksheets/sheet1.xml', data: '<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>' }
  ])
  const fallbackParsed = parseJobSync({ fileName: 'plain.xlsx', mime: '', ext: 'xlsx', bytes: fallback })
  assert.ok(fallbackParsed.content.includes('## Sheet1'))
  assert.ok(fallbackParsed.content.includes('## Sheet2'))
  assert.ok(fallbackParsed.content.indexOf('## Sheet1') < fallbackParsed.content.indexOf('## Sheet2'))
})

test('PPTX merges slide notes via rels and numeric fallback under ### 备注', async () => {
  const bytes = buildZip([
    {
      name: 'ppt/slides/slide1.xml',
      data: '<p:sld><p:txBody><a:p><a:r><a:t>Slide One Text</a:t></a:r></a:p></p:txBody></p:sld>'
    },
    {
      name: 'ppt/notesSlides/notesSlide1.xml',
      data: '<p:notes><p:txBody><a:p><a:r><a:t>Speaker Note One</a:t></a:r></a:p></p:txBody></p:notes>'
    },
    {
      name: 'ppt/slides/_rels/slide1.xml.rels',
      data: '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>'
    },
    {
      name: 'ppt/slides/slide2.xml',
      data: '<p:sld><p:txBody><a:p><a:r><a:t>Slide Two Text</a:t></a:r></a:p></p:txBody></p:sld>'
    },
    {
      name: 'ppt/notesSlides/notesSlide2.xml',
      data: '<p:notes><p:txBody><a:p><a:r><a:t>Numeric Note Two</a:t></a:r></a:p></p:txBody></p:notes>'
    }
  ])
  const parsed = await parseJob({ fileName: 'deck.pptx', mime: '', ext: 'pptx', bytes })
  assert.equal(parsed.status, 'completed')
  const content = parsed.content
  assert.ok(content.includes('Slide One Text'))
  assert.ok(content.includes('Speaker Note One'))
  assert.ok(content.includes('Slide Two Text'))
  assert.ok(content.includes('Numeric Note Two'))
  assert.ok(content.includes('### 备注'))
  assert.ok(content.indexOf('Slide One Text') < content.indexOf('Speaker Note One'))
  assert.ok(content.indexOf('Speaker Note One') < content.indexOf('Slide Two Text'))
})

test('legacy XLS parses BIFF8 sheet names, SST+CONTINUE and cached cell records', async () => {
  const bytes = sampleXlsBytes()
  const sync = parseJobSync({ fileName: 'bill.xls', mime: 'application/vnd.ms-excel', ext: 'xls', bytes })
  const asyncResult = await parseJob({ fileName: 'bill.xls', mime: '', ext: 'xls', bytes })
  for (const parsed of [sync, asyncResult]) {
    assert.equal(parsed.status, 'completed')
    const content = parsed.content
    assert.ok(content.includes('## 账单'))
    assert.ok(content.includes('| Name | Amount |'))
    assert.ok(content.includes('| Hello | 你好世界 |'))
    assert.ok(content.includes('| 12.5 | 42 |'))
    assert.ok(content.includes('| 1.5 | 2 |'))
    assert.ok(content.includes('| TRUE | FALSE |'))
    assert.ok(content.includes('| 7.5 |'))
  }
})

test('legacy PPT extracts text records from the PowerPoint Document stream', async () => {
  const bytes = samplePptBytes()
  const sync = parseJobSync({ fileName: 'deck.ppt', mime: 'application/vnd.ms-powerpoint', ext: 'ppt', bytes })
  const asyncResult = await parseJob({ fileName: 'deck.ppt', mime: '', ext: 'ppt', bytes })
  for (const parsed of [sync, asyncResult]) {
    assert.equal(parsed.status, 'completed')
    const content = parsed.content
    assert.ok(content.includes('第一页标题'))
    assert.ok(content.includes('Body line'))
    assert.ok(content.includes('CString 备注'))
  }
})

test('legacy Office detects encryption via OLE streams and BIFF FILEPASS', async () => {
  const filepassStream = concatBytes([
    biffRecord(0x0809, [...u16(0x0600), ...u16(0x0005), ...u16(0), ...u32(0), ...u32(0)]),
    biffRecord(0x002f, [1, 2, 3, 4]),
    biffRecord(0x000a, [])
  ])
  const encryptedXls = oleWith([['Workbook', filepassStream]])
  assert.throws(
    () => parseJobSync({ fileName: 'locked.xls', mime: '', ext: 'xls', bytes: encryptedXls }),
    (error) => error instanceof ParserError && error.code === 'OFFICE_ENCRYPTED' && error.message === '文件已加密，请解密后再上传'
  )
  await assert.rejects(
    parseJob({ fileName: 'locked.xls', mime: '', ext: 'xls', bytes: encryptedXls }),
    (error) => error instanceof ParserError && error.code === 'OFFICE_ENCRYPTED'
  )

  const encryptedDoc = oleWith([
    ['EncryptionInfo', Uint8Array.from([1, 2, 3])],
    ['EncryptedPackage', Uint8Array.from([4, 5, 6])]
  ])
  await assert.rejects(
    parseJob({ fileName: 'locked.doc', mime: '', ext: 'doc', bytes: encryptedDoc }),
    (error) => error instanceof ParserError && error.code === 'OFFICE_ENCRYPTED'
  )

  const encryptedPpt = oleWith([
    ['EncryptedSummary', Uint8Array.from([1, 2, 3])],
    ['PowerPoint Document', Uint8Array.from([1, 2, 3])]
  ])
  await assert.rejects(
    parseJob({ fileName: 'locked.ppt', mime: '', ext: 'ppt', bytes: encryptedPpt }),
    (error) => error instanceof ParserError && error.code === 'OFFICE_ENCRYPTED'
  )
})

test('masqueraded HTML and RTF .doc/.xls parse through async parseJob', async () => {
  const htmlBytes = encoder.encode('<!DOCTYPE html><html><body><h1>Masked Doc</h1><p>Html body</p></body></html>')
  assert.throws(
    () => parseJobSync({ fileName: 'masked.doc', mime: '', ext: 'doc', bytes: htmlBytes }),
    (error) => error instanceof ParserError && error.code === 'ASYNC_PARSE_REQUIRED'
  )
  const htmlDoc = await parseJob({ fileName: 'masked.doc', mime: '', ext: 'doc', bytes: htmlBytes })
  assert.equal(htmlDoc.status, 'completed')
  assert.ok(htmlDoc.content.includes('# Masked Doc'))
  assert.ok(htmlDoc.content.includes('Html body'))

  const htmlTable = encoder.encode('<!DOCTYPE html><html><body><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Pen</td><td>3</td></tr></table></body></html>')
  const htmlXlsSync = parseJobSync({ fileName: 'masked.xls', mime: '', ext: 'xls', bytes: htmlTable })
  assert.equal(htmlXlsSync.status, 'completed')
  assert.ok(htmlXlsSync.content.includes('| Item | Qty |'))
  assert.ok(htmlXlsSync.content.includes('| Pen | 3 |'))
  const htmlXls = await parseJob({ fileName: 'masked.xls', mime: '', ext: 'xls', bytes: htmlTable })
  assert.ok(htmlXls.content.includes('| Pen | 3 |'))

  const rtfBytes = encoder.encode('{\\rtf1\\ansi Masked RTF world\\par Second line}')
  assert.throws(
    () => parseJobSync({ fileName: 'masked-xls.xls', mime: '', ext: 'xls', bytes: rtfBytes }),
    (error) => error instanceof ParserError && error.code === 'ASYNC_PARSE_REQUIRED'
  )
  const rtfDoc = await parseJob({ fileName: 'masked.doc', mime: '', ext: 'doc', bytes: rtfBytes })
  assert.equal(rtfDoc.status, 'completed')
  assert.ok(rtfDoc.content.includes('Masked RTF world'))
  assert.ok(rtfDoc.content.includes('Second line'))

  const rtfXls = await parseJob({ fileName: 'masked.xls', mime: '', ext: 'xls', bytes: rtfBytes })
  assert.equal(rtfXls.status, 'completed')
  assert.ok(rtfXls.content.includes('Masked RTF world'))
})

test('extra formats parse asynchronously: RTF, SRT, ICS docDate and pool dispatch', async () => {
  const rtfBytes = encoder.encode('{\\rtf1\\ansi Hello RTF world\\par Second line}')
  assert.throws(
    () => parseJobSync({ fileName: 'note.rtf', mime: '', ext: 'rtf', bytes: rtfBytes }),
    (error) => error instanceof ParserError && error.code === 'ASYNC_PARSE_REQUIRED'
  )
  const rtf = await parseJob({ fileName: 'note.rtf', mime: '', ext: 'rtf', bytes: rtfBytes })
  assert.equal(rtf.status, 'completed')
  assert.equal(rtf.mime, 'application/rtf')
  assert.ok(rtf.content.includes('Hello RTF world'))

  const srtBytes = encoder.encode('1\n00:00:01,000 --> 00:00:02,000\nHello subtitle\n\n2\n00:00:03,000 --> 00:00:04,000\nSecond line\n')
  const srt = await parseJob({ fileName: 'a.srt', mime: '', ext: 'srt', bytes: srtBytes })
  assert.equal(srt.status, 'completed')
  assert.equal(srt.mime, 'application/x-subrip')
  assert.ok(srt.content.includes('Hello subtitle'))
  assert.ok(srt.content.includes('Second line'))

  const icsBytes = encoder.encode('BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:1\r\nDTSTART:20260102T030000Z\r\nSUMMARY:Meeting\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n')
  const ics = await parseJob({ fileName: 'event.ics', mime: '', ext: 'ics', bytes: icsBytes })
  assert.equal(ics.status, 'completed')
  assert.equal(ics.docDate, '2026-01-02')
  assert.ok(ics.content.includes('Meeting'))

  const pool = createParserPool({ concurrency: 1 })
  try {
    const pooledSrt = await pool.parse({ fileName: 'a.srt', mime: '', ext: 'srt', bytes: srtBytes })
    assert.equal(pooledSrt.status, 'completed')
    assert.equal(pool.workers, 0)
    const pooledDocx = await pool.parse({ fileName: 'report.docx', mime: '', ext: 'docx', bytes: sampleDocxBytes() })
    assert.equal(pooledDocx.status, 'completed')
    assert.ok(pooledDocx.content.includes('# Report Title'))
    assert.equal(pool.workers, 1)
    const pooledMaskedDoc = await pool.parse({ fileName: 'masked.doc', mime: '', ext: 'doc', bytes: rtfBytes })
    assert.equal(pooledMaskedDoc.status, 'completed')
    assert.ok(pooledMaskedDoc.content.includes('Hello RTF world'))
  } finally {
    await pool.dispose()
  }
})

test('worker response normalization preserves pdfType, pagesNeedingOcr and docDate', async () => {
  const workerCode = [
    "import { parentPort } from 'node:worker_threads'",
    "parentPort.on('message', (request) => {",
    "  parentPort.postMessage({",
    "    type: 'result',",
    '    id: request.id,',
    "    ok: true,",
    "    result: { status: 'completed', kind: 'text', mime: 'text/plain', content: 'ok', pdfType: 'Mixed', pagesNeedingOcr: [2, 3], docDate: '2026-01-02' }",
    '  })',
    '})'
  ].join('\n')
  const workerUrl = new URL(`data:text/javascript,${encodeURIComponent(workerCode)}`)
  const pool = createParserPool({ concurrency: 1, workerUrl })
  try {
    const parsed = await pool.parse({ fileName: 'note.txt', mime: 'text/plain', ext: 'txt', bytes: encoder.encode('x') })
    assert.equal(parsed.status, 'completed')
    assert.equal(parsed.pdfType, 'Mixed')
    assert.deepEqual(parsed.pagesNeedingOcr, [2, 3])
    assert.equal(parsed.docDate, '2026-01-02')
  } finally {
    await pool.dispose()
  }
})

test('PDF text, scanned, CJK and encrypted PDFs report pdfType and OCR pages', async () => {
  const textPdf = textPdfBytes('Hello PDF text')
  const text = parseJobSync({ fileName: 'text.pdf', mime: 'application/pdf', ext: 'pdf', bytes: textPdf })
  assert.equal(text.status, 'completed')
  assert.equal(text.kind, 'pdf')
  assert.equal(text.pdfType, 'TextBased')
  assert.equal(text.pageCount, 1)
  assert.deepEqual(text.pagesNeedingOcr, [1])
  assert.ok(text.content.includes('Hello PDF text'))
  const asyncText = await parseJob({ fileName: 'text.pdf', mime: '', ext: 'pdf', bytes: textPdf })
  assert.equal(asyncText.status, 'completed')
  assert.ok(asyncText.content.includes('Hello PDF text'))

  const scanned = await parseJob({ fileName: 'scan.pdf', mime: '', ext: 'pdf', bytes: scannedPdfBytes() })
  assert.equal(scanned.status, 'pending_transcribe')
  assert.equal(scanned.kind, 'pdf')
  assert.equal(scanned.pdfType, 'Scanned')
  assert.equal(scanned.pageCount, 1)
  assert.deepEqual(scanned.pagesNeedingOcr, [1])

  const cjk = parseJobSync({ fileName: 'cjk.pdf', mime: 'application/pdf', ext: 'pdf', bytes: cjkPdfBytes() })
  assert.equal(cjk.status, 'completed')
  assert.equal(cjk.pdfType, 'TextBased')
  assert.ok(cjk.content.includes('你好'))

  await assert.rejects(
    parseJob({ fileName: 'locked.pdf', mime: '', ext: 'pdf', bytes: encryptedPdfBytes() }),
    (error) => error instanceof ParserError &&
      error.code === 'PDF_ENCRYPTED' &&
      error.message === 'PDF 已加密，请解密后再上传'
  )
})

test('zip bomb guard rejects oversized central directory before extraction', () => {
  const healthy = buildZip([
    { name: 'word/document.xml', data: '<w:document><w:body><w:p><w:r><w:t>small</w:t></w:r></w:p></w:body></w:document>' }
  ])
  assert.equal(parseJobSync({ fileName: 'ok.docx', mime: '', ext: 'docx', bytes: healthy }).status, 'completed')
  const bomb = patchCentralUncompressedSize(healthy, MAX_ZIP_UNCOMPRESSED_BYTES + 1)
  assert.throws(
    () => parseJobSync({ fileName: 'bomb.docx', mime: '', ext: 'docx', bytes: bomb }),
    (error) => error instanceof ZipBombError && error.code === 'ZIP_BOMB'
  )
})

test('security whitelist accepts basenames/programming types and rejects credentials and plain-text .doc', () => {
  const textBytes = encoder.encode('plain text')
  const expectedBasenames = {
    Dockerfile: 'dockerfile',
    Containerfile: 'dockerfile',
    Makefile: 'makefile',
    README: 'readme',
    readme: 'readme',
    LICENSE: 'license',
    '.gitignore': 'gitignore',
    '.dockerignore': 'dockerignore'
  }
  for (const [name, ext] of Object.entries(expectedBasenames)) {
    assert.equal(extensionOf(name), ext)
    const resolved = assertSafeUpload(name, textBytes)
    assert.equal(resolved.ext, ext)
    assert.equal(resolved.mime, 'text/plain')
    assert.equal(resolved.kind, 'text')
    assert.equal(fileTypeOfExtension(ext).kind, 'text')
  }

  for (const name of ['.env', '.env.local', '.env.production', 'secret.pem', 'server.key', 'id_rsa', 'id_ed25519', '.env.txt']) {
    assert.throws(
      () => assertSafeUpload(name, encoder.encode('SECRET=1')),
      (error) => error instanceof SecurityError,
      `expected ${name} to be rejected`
    )
  }

  for (const name of ['plain.doc', 'plain.xls', 'plain.ppt']) {
    assert.throws(
      () => assertSafeUpload(name, textBytes),
      (error) => error instanceof SecurityError && error.code === 'FILE_SIGNATURE_MISMATCH',
      `expected ${name} to reject arbitrary text`
    )
  }

  const htmlBytes = encoder.encode('<!DOCTYPE html><html><body>legacy</body></html>')
  assert.equal(assertSafeUpload('masked.doc', htmlBytes).mime, 'application/msword')
  assert.equal(assertSafeUpload('masked.xls', encoder.encode('<?xml version="1.0"?><Workbook/>')).mime, 'application/vnd.ms-excel')
  assert.equal(assertSafeUpload('masked.ppt', htmlBytes).mime, 'application/vnd.ms-powerpoint')
  const rtfBytes = encoder.encode('{\\rtf1\\ansi legacy}')
  assert.equal(assertSafeUpload('masked.doc', rtfBytes).mime, 'application/msword')
  assert.equal(assertSafeUpload('note.rtf', rtfBytes).mime, 'application/rtf')
  assert.throws(
    () => assertSafeUpload('fake.rtf', textBytes),
    (error) => error instanceof SecurityError && error.code === 'FILE_SIGNATURE_MISMATCH'
  )
  const oleBytes = oleWith([['WordDocument', Uint8Array.from([1, 2, 3])]])
  assert.equal(assertSafeUpload('real.doc', oleBytes).mime, 'application/msword')

  const zipMagic = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0])
  assert.throws(
    () => assertSafeUpload('archive.zip', zipMagic),
    (error) => error instanceof SecurityError && error.code === 'UNSUPPORTED_TYPE'
  )
  for (const [name, mime] of [
    ['book.epub', 'application/epub+zip'],
    ['doc.odt', 'application/vnd.oasis.opendocument.text'],
    ['sheet.ods', 'application/vnd.oasis.opendocument.spreadsheet'],
    ['deck.odp', 'application/vnd.oasis.opendocument.presentation']
  ]) {
    assert.equal(assertSafeUpload(name, zipMagic).mime, mime)
  }

  const extraTextExts = [
    'cs', 'csx', 'kt', 'kts', 'swift', 'rb', 'php', 'lua', 'r', 'dart', 'scala', 'sc', 'zig',
    'ps1', 'psm1', 'bat', 'cmd', 'proto', 'graphql', 'gql', 'prisma', 'tf', 'tfvars', 'hcl',
    'nix', 'service', 'diff', 'patch', 'tex', 'rst', 'typ', 'mm', 'opml', 'srt', 'vtt', 'ass',
    'lrc', 'eml', 'ics', 'ipynb'
  ]
  for (const ext of extraTextExts) {
    const spec = fileTypeOfExtension(ext)
    assert.ok(spec, `missing spec for .${ext}`)
    assert.equal(spec.kind, 'text')
    assert.equal(spec.magic, 'text')
    assert.notEqual(spec.mime, 'application/octet-stream')
    assert.equal(assertSafeUpload(`sample.${ext}`, textBytes).ext, ext)
  }
})

test('security: GBK/GB18030 text uploads pass text magic while binary and executables are rejected', () => {
  const gbkBytes = Uint8Array.from([0xc4, 0xe3, 0xba, 0xc3, 0x2c, 0xd6, 0xd0, 0xce, 0xc4, 0x0a])
  assert.equal(assertSafeUpload('gbk.txt', gbkBytes).mime, 'text/plain')
  assert.equal(assertSafeUpload('gbk.csv', gbkBytes).mime, 'text/csv')
  assert.equal(assertSafeUpload('gbk.md', gbkBytes).mime, 'text/markdown')

  const binarySamples = [
    Uint8Array.from([0x00, 0x01, 0x02, 0x03]),
    Uint8Array.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c]),
    Uint8Array.from([0x80, 0x81, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87]),
    Uint8Array.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01])
  ]
  for (const sample of binarySamples) {
    assert.throws(
      () => assertSafeUpload('binary.txt', sample),
      (error) => error instanceof SecurityError && error.code === 'FILE_SIGNATURE_MISMATCH'
    )
  }
  const executable = Uint8Array.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00])
  assert.throws(
    () => assertSafeUpload('evil.txt', executable),
    (error) => error instanceof SecurityError && error.code === 'FILE_SIGNATURE_MISMATCH'
  )
  assert.throws(
    () => assertSafeUpload('plain.doc', gbkBytes),
    (error) => error instanceof SecurityError && error.code === 'FILE_SIGNATURE_MISMATCH'
  )
})

test('HTML cleaner handles 128KB malformed comments, scripts and tags in linear time', () => {
  const visible = '<p>Visible HTML text</p>'
  const payloads = [
    visible + '<!--'.repeat(32_768),
    visible + '<script>' + 'x'.repeat(131_000),
    visible + '<div'.repeat(32_768),
    visible + '<table><tr><td>'.repeat(8192),
    visible + '<pre>'.repeat(32_768)
  ]
  const started = Date.now()
  for (const payload of payloads) {
    const parsed = parseJobSync({
      fileName: 'evil.html',
      mime: 'text/html',
      ext: 'html',
      bytes: encoder.encode(payload)
    })
    assert.equal(parsed.status, 'completed')
    assert.ok(parsed.content.includes('Visible HTML text'))
  }
  assert.ok(Date.now() - started < 1500, 'malformed HTML cleaning should stay linear')
})

test('DOCX malformed deletion, instrText and table blocks finish linearly', () => {
  const payloads = [
    '<w:del>'.repeat(18_000),
    '<w:instrText>'.repeat(18_000),
    '<w:tbl>'.repeat(18_000)
  ]
  const started = Date.now()
  for (const payload of payloads) {
    const xml = `<w:document><w:body><w:p><w:r><w:t>Visible DOCX text</w:t></w:r></w:p>${payload}</w:body></w:document>`
    const bytes = buildZip([{ name: 'word/document.xml', data: xml }])
    const parsed = parseJobSync({ fileName: 'malformed.docx', mime: '', ext: 'docx', bytes })
    assert.equal(parsed.status, 'completed')
    assert.ok(parsed.content.includes('Visible DOCX text'))
  }
  assert.ok(Date.now() - started < 1500, 'malformed DOCX XML should not backtrack quadratically')
})

test('XLSX ignores out-of-range column refs and keeps output bounded', () => {
  const longRef = `${'A'.repeat(20_000)}1`
  const manyCells = Array.from({ length: 1000 }, (_, index) => `<c><v>${index}</v></c>`).join('')
  const sheet = `<worksheet><sheetData>
    <row r="1"><c r="ZZZZ1"><v>999</v></c><c r="${longRef}"><v>888</v></c><c r="A1"><v>7</v></c></row>
    <row r="2"><c r="XFD2"><v>666</v></c><c r="B2"><v>8</v></c></row>
    <row r="3">${manyCells}</row>
  </sheetData></worksheet>`
  const bytes = buildZip([{ name: 'xl/worksheets/sheet1.xml', data: sheet }])
  const started = Date.now()
  const parsed = parseJobSync({ fileName: 'hostile.xlsx', mime: '', ext: 'xlsx', bytes })
  assert.equal(parsed.status, 'completed')
  assert.ok(Date.now() - started < 1500)
  assert.ok(parsed.content.includes('| 7 |'))
  assert.ok(parsed.content.includes('| 8 |'))
  assert.equal(parsed.content.includes('999'), false)
  assert.equal(parsed.content.includes('888'), false)
  assert.equal(parsed.content.includes('666'), false)
  assert.ok(parsed.content.length < 50_000)
})

test('legacy XLS ignores sparse columns beyond the cap and keeps output bounded', () => {
  const bytes = sparseXlsBytes(500)
  const started = Date.now()
  const parsed = parseJobSync({ fileName: 'sparse.xls', mime: '', ext: 'xls', bytes })
  assert.equal(parsed.status, 'completed')
  assert.ok(Date.now() - started < 1500)
  assert.ok(parsed.content.includes('## Sparse'))
  assert.ok(parsed.content.includes('row0'))
  assert.ok(parsed.content.includes('row499'))
  assert.equal(parsed.content.includes('WideHidden'), false)
  assert.ok(parsed.content.length < 20_000)
})
