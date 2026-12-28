import test from 'node:test'
import assert from 'node:assert/strict'
import { parseExtraFormat, parseRtfBytes } from '../src/media/parsers/extra.ts'
import { SecurityError, ZipBombError, MAX_ZIP_UNCOMPRESSED_BYTES } from '../src/infra/security.ts'

const encoder = new TextEncoder()

/** Minimal stored (method 0) ZIP builder for container parser tests. */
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

function patchFirstCentralUncompressedSize(zipBytes, size) {
  const patched = zipBytes.slice()
  const view = new DataView(patched.buffer)
  for (let offset = 0; offset + 4 <= patched.length; offset += 1) {
    if (view.getUint32(offset, true) === 0x02014b50) {
      view.setUint32(offset + 24, size, true)
      return patched
    }
  }
  throw new Error('central directory not found')
}

async function parseFormat(ext, bytes, mime = '') {
  const doc = await parseExtraFormat({ ext, bytes, fileName: `sample.${ext}`, mime })
  assert.ok(doc, `expected a ParsedDocument for .${ext}`)
  return doc
}

// ---------------------------------------------------------------------------
// RTF
// ---------------------------------------------------------------------------

test('RTF handles unicode escapes, GBK hex escapes, cp1252 and skipped destinations', async () => {
  const unicode = '{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}{\\colortbl;\\red0\\green0\\blue0;}\\pard \\uc1\\u20320?\\u22909?\\uc2\\u-28711?? \\par Second\\line Line\\tab Tab}'
  const out = parseRtfBytes(encoder.encode(unicode))
  assert.ok(out.includes('你好'))
  assert.ok(out.includes('这'))
  assert.ok(out.includes('Second'))
  assert.ok(out.includes('\tTab'))
  assert.equal(out.includes('Arial'), false)

  const gbk = parseRtfBytes(
    encoder.encode("{\\rtf1\\ansi\\ansicpg936\\deff0\\pard \\'D6\\'D0\\'CE\\'C4\\par \\'B2\\'E2\\'CA\\'D4}")
  )
  assert.ok(gbk.includes('中文'))
  assert.ok(gbk.includes('测试'))

  const cp1252 = parseRtfBytes(encoder.encode("{\\rtf1\\ansi caf\\'e9}"))
  assert.ok(cp1252.includes('café'))

  const skipped = parseRtfBytes(
    encoder.encode('{\\rtf1\\ansi {\\pict\\wmetafile8 deadbeef}{\\stylesheet{\\s0 StyleName;}}Live \\{\\*\\generator test\\}text}')
  )
  assert.ok(skipped.includes('Live'))
  assert.ok(skipped.includes('text'))
  assert.equal(skipped.includes('deadbeef'), false)
  assert.equal(skipped.includes('StyleName'), false)
  assert.equal(skipped.includes('generator'), false)

  const doc = await parseFormat('rtf', encoder.encode('{\\rtf1\\ansi Hello RTF}'), 'application/rtf')
  assert.equal(doc.status, 'completed')
  assert.equal(doc.kind, 'text')
  assert.equal(doc.mime, 'application/rtf')
  assert.ok(doc.content.includes('Hello RTF'))

  const empty = await parseFormat('rtf', encoder.encode('{\\rtf1\\ansi}'))
  assert.equal(empty.status, 'failed')
  assert.ok((empty.errorMessage ?? '').length > 0)

  const mathType = parseRtfBytes(
    encoder.encode('{\\rtf1\\ansi {\\mmathPr MathTypeSecret}{\\*\\mmathPr AlsoSecret}{\\mmathPr\\mmathPict DEAD}Visible}')
  )
  assert.ok(mathType.includes('Visible'))
  for (const leaked of ['MathTypeSecret', 'AlsoSecret', 'DEAD', 'mmathPr']) {
    assert.equal(mathType.includes(leaked), false, `did not expect ${leaked}`)
  }
})

// ---------------------------------------------------------------------------
// EPUB
// ---------------------------------------------------------------------------

function buildEpub({ encrypted = false, encryptionXml = '' } = {}) {
  const entries = [
    { name: 'mimetype', data: 'application/epub+zip' },
    {
      name: 'META-INF/container.xml',
      data: '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'
    },
    {
      name: 'OEBPS/content.opf',
      data: '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/><item id="bad" href="../../evil.xhtml" media-type="application/xhtml+xml"/><item id="font1" href="fonts/font.otf" media-type="font/otf"/><item id="font2" href="fonts/font.bin" media-type="font/otf"/></manifest><spine><itemref idref="c1"/><itemref idref="bad"/><itemref idref="c2"/></spine></package>'
    },
    {
      name: 'OEBPS/ch1.xhtml',
      data: '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title><style>.x{color:red}</style></head><body><nav>toc secret</nav><h1>Chapter One</h1><p>First &amp; best</p><script>bad()</script><aside>hidden aside</aside><footer>hidden footer</footer></body></html>'
    },
    {
      name: 'OEBPS/text/ch2.xhtml',
      data: '<html><body><h2>Chapter Two</h2><p>Second text</p></body></html>'
    },
    {
      name: 'evil.xhtml',
      data: '<html><body><p>EVIL CONTENT</p></body></html>'
    },
    {
      name: 'OEBPS/fonts/font.otf',
      data: new Uint8Array([0, 1, 2, 3])
    }
  ]
  if (encrypted) {
    entries.push({
      name: 'META-INF/encryption.xml',
      data: '<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/><enc:CipherData><enc:CipherReference URI="OEBPS/ch1.xhtml"/></enc:CipherData></enc:EncryptedData></encryption>'
    })
  }
  if (encryptionXml !== '') {
    entries.push({ name: 'META-INF/encryption.xml', data: encryptionXml })
  }
  return buildZip(entries)
}

function fontEncryptionXml(algorithm = 'http://www.idpf.org/2008/embedding', uri = 'OEBPS/fonts/font.otf') {
  return `<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData><enc:EncryptionMethod Algorithm="${algorithm}"/><enc:CipherData><enc:CipherReference URI="${uri}"/></enc:CipherData></enc:EncryptedData></encryption>`
}

test('EPUB reads spine order, resolves relative paths safely and strips boilerplate', async () => {
  const doc = await parseFormat('epub', buildEpub(), 'application/epub+zip')
  assert.equal(doc.status, 'completed')
  assert.equal(doc.kind, 'text')
  assert.ok(doc.content.includes('# Chapter One'))
  assert.ok(doc.content.includes('First & best'))
  assert.ok(doc.content.includes('## Chapter Two'))
  assert.ok(doc.content.includes('Second text'))
  assert.ok(doc.content.indexOf('Chapter One') < doc.content.indexOf('Chapter Two'))
  assert.equal(doc.content.includes('EVIL CONTENT'), false)
  assert.equal(doc.content.includes('toc secret'), false)
  assert.equal(doc.content.includes('hidden aside'), false)
  assert.equal(doc.content.includes('hidden footer'), false)
  assert.equal(doc.content.includes('color:red'), false)
  assert.equal(doc.content.includes('bad()'), false)
})

test('EPUB rejects DRM encryption.xml and zip bombs', async () => {
  await assert.rejects(
    parseFormat('epub', buildEpub({ encrypted: true })),
    (error) => error instanceof SecurityError && error.code === 'EPUB_ENCRYPTED'
  )
  await assert.rejects(
    parseFormat('epub', buildEpub({ encryptionXml: fontEncryptionXml('http://www.idpf.org/2008/embedding', 'OEBPS/ch1.xhtml') })),
    (error) => error instanceof SecurityError && error.code === 'EPUB_ENCRYPTED'
  )
  await assert.rejects(
    parseFormat('epub', buildEpub({ encryptionXml: fontEncryptionXml('http://www.w3.org/2001/04/xmlenc#aes128-cbc', 'OEBPS/fonts/font.otf') })),
    (error) => error instanceof SecurityError && error.code === 'EPUB_ENCRYPTED'
  )
  const bomb = patchFirstCentralUncompressedSize(buildEpub(), MAX_ZIP_UNCOMPRESSED_BYTES + 1)
  await assert.rejects(
    parseFormat('epub', bomb),
    (error) => error instanceof ZipBombError && error.code === 'ZIP_BOMB'
  )
})

test('EPUB allows standard font obfuscation for font resources', async () => {
  const idpf = await parseFormat('epub', buildEpub({ encryptionXml: fontEncryptionXml() }))
  assert.equal(idpf.status, 'completed')
  assert.ok(idpf.content.includes('# Chapter One'))
  const adobe = await parseFormat(
    'epub',
    buildEpub({ encryptionXml: fontEncryptionXml('http://ns.adobe.com/pdf/enc#RC', 'OEBPS/fonts/font.otf') })
  )
  assert.equal(adobe.status, 'completed')
  const manifestFont = await parseFormat(
    'epub',
    buildEpub({ encryptionXml: fontEncryptionXml('http://www.idpf.org/2008/embedding', 'OEBPS/fonts/font.bin') })
  )
  assert.equal(manifestFont.status, 'completed')
})

// ---------------------------------------------------------------------------
// ODF: ODT / ODS / ODP
// ---------------------------------------------------------------------------

function buildOdf(contentXml, { encrypted = false } = {}) {
  const manifest = encrypted
    ? '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/><manifest:encryption-data manifest:checksum="abc"/></manifest:manifest>'
    : '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>'
  return buildZip([
    { name: 'mimetype', data: 'application/vnd.oasis.opendocument.text' },
    { name: 'META-INF/manifest.xml', data: manifest },
    { name: 'content.xml', data: contentXml }
  ])
}

test('ODT extracts headings, paragraphs, nested lists and table cells', async () => {
  const contentXml = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0">
<office:body><office:text>
<text:h text:outline-level="1">主标题 / Main Title</text:h>
<text:p>Intro paragraph with <text:span>inline</text:span> text.</text:p>
<text:list>
 <text:list-item><text:p>Item A</text:p>
  <text:list><text:list-item><text:p>Nested B</text:p></text:list-item></text:list>
 </text:list-item>
 <text:list-item><text:p>Item C</text:p></text:list-item>
</text:list>
<table:table>
 <table:table-row><table:table-cell><text:p>Cell 1</text:p></table:table-cell><table:table-cell><text:p>Cell 2</text:p></table:table-cell></table:table-row>
</table:table>
</office:text></office:body>
</office:document-content>`
  const doc = await parseFormat('odt', buildOdf(contentXml))
  assert.equal(doc.status, 'completed')
  assert.ok(doc.content.includes('# 主标题 / Main Title'))
  assert.ok(doc.content.includes('Intro paragraph with inline text.'))
  assert.ok(doc.content.includes('- Item A'))
  assert.ok(doc.content.includes('  - Nested B'))
  assert.ok(doc.content.includes('- Item C'))
  assert.ok(doc.content.includes('Cell 1 | Cell 2'))
})

test('ODF rejects encrypted manifests and empty content fails friendly', async () => {
  await assert.rejects(
    parseFormat('odt', buildOdf('<office:document-content/>', { encrypted: true })),
    (error) => error instanceof SecurityError && error.code === 'OFFICE_ENCRYPTED'
  )
  const empty = await parseFormat('odt', buildOdf('<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"><office:body><office:text/></office:body></office:document-content>'))
  assert.equal(empty.status, 'failed')
  assert.ok((empty.errorMessage ?? '').length > 0)
})

test('ODS renders sheet headings and tab-separated rows', async () => {
  const contentXml = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0">
<office:body><office:spreadsheet>
<table:table table:name="Sales">
 <table:table-row><table:table-cell><text:p>Name</text:p></table:table-cell><table:table-cell><text:p>Q1</text:p></table:table-cell></table:table-row>
 <table:table-row><table:table-cell><text:p>Widget</text:p></table:table-cell><table:table-cell office:value="10"/></table:table-row>
</table:table>
<table:table table:name="Summary">
 <table:table-row><table:table-cell><text:p>Total</text:p></table:table-cell><table:table-cell><text:p>10</text:p></table:table-cell></table:table-row>
</table:table>
</office:spreadsheet></office:body>
</office:document-content>`
  const doc = await parseFormat('ods', buildOdf(contentXml))
  assert.equal(doc.status, 'completed')
  assert.ok(doc.content.includes('## Sales'))
  assert.ok(doc.content.includes('Name\tQ1'))
  assert.ok(doc.content.includes('Widget\t10'))
  assert.ok(doc.content.includes('## Summary'))
  assert.ok(doc.content.indexOf('## Sales') < doc.content.indexOf('## Summary'))
})

test('ODP renders pages, text boxes and speaker notes', async () => {
  const contentXml = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0">
<office:body><office:presentation>
<draw:page draw:name="Intro">
 <draw:frame><draw:text-box><text:p>Slide body</text:p></draw:text-box></draw:frame>
 <presentation:notes><draw:frame><draw:text-box><text:p>Speaker note</text:p></draw:text-box></draw:frame></presentation:notes>
</draw:page>
<draw:page draw:name="Next">
 <draw:frame><draw:text-box><text:p>Second slide</text:p></draw:text-box></draw:frame>
</draw:page>
</office:presentation></office:body>
</office:document-content>`
  const doc = await parseFormat('odp', buildOdf(contentXml))
  assert.equal(doc.status, 'completed')
  assert.ok(doc.content.includes('## Intro'))
  assert.ok(doc.content.includes('Slide body'))
  assert.ok(doc.content.includes('### Notes'))
  assert.ok(doc.content.includes('Speaker note'))
  assert.ok(doc.content.includes('## Next'))
  assert.ok(doc.content.includes('Second slide'))
  assert.ok(doc.content.indexOf('Slide body') < doc.content.indexOf('## Next'))
})

// ---------------------------------------------------------------------------
// Outlines: MM / OPML
// ---------------------------------------------------------------------------

test('FreeMind and OPML render indented markdown outlines', async () => {
  const mm = `<?xml version="1.0"?>
<map version="1.0.1">
<node TEXT="Root">
 <node TEXT="Branch A"><node TEXT="Leaf A1"/></node>
 <node TEXT="Branch B"/>
</node>
</map>`
  const mmDoc = await parseFormat('mm', encoder.encode(mm))
  assert.equal(mmDoc.status, 'completed')
  const mmLines = mmDoc.content.split('\n')
  assert.deepEqual(mmLines, ['- Root', '  - Branch A', '    - Leaf A1', '  - Branch B'])

  const opml = `<?xml version="1.0"?>
<opml version="2.0"><head><title>Ignored</title></head><body>
<outline text="Tech"><outline title="JavaScript"><outline text="Node"/></outline></outline>
<outline _title="Fallback"/>
</body></opml>`
  const opmlDoc = await parseFormat('opml', encoder.encode(opml))
  assert.equal(opmlDoc.status, 'completed')
  assert.deepEqual(opmlDoc.content.split('\n'), [
    '- Tech',
    '  - JavaScript',
    '    - Node',
    '- Fallback'
  ])
})

// ---------------------------------------------------------------------------
// Subtitles
// ---------------------------------------------------------------------------

test('SRT decodes GBK and UTF-16LE input through shared text sniffing', async () => {
  const gbkBytes = Buffer.concat([
    Buffer.from('1\r\n00:00:01,000 --> 00:00:02,000\r\n', 'latin1'),
    Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xca, 0xc0, 0xbd, 0xe7]),
    Buffer.from('\r\n', 'latin1')
  ])
  const gbkDoc = await parseFormat('srt', new Uint8Array(gbkBytes))
  assert.equal(gbkDoc.status, 'completed')
  assert.ok(gbkDoc.content.includes('你好世界'))
  assert.equal(gbkDoc.content.includes('-->'), false)
  assert.equal(gbkDoc.content.includes('00:00:01'), false)

  const utf16Text = '1\r\n00:00:01,000 --> 00:00:02,000\r\nHello UTF16\r\n'
  const utf16Bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16Text, 'utf16le')])
  const utf16Doc = await parseFormat('srt', new Uint8Array(utf16Bytes))
  assert.equal(utf16Doc.status, 'completed')
  assert.ok(utf16Doc.content.includes('Hello UTF16'))
  assert.equal(utf16Doc.content.includes('00:00:01'), false)
})

test('subtitle cleanup preserves plain braces while stripping override tags', async () => {
  const srt = '1\r\n00:00:01,000 --> 00:00:02,000\r\nUse {curly} braces and {\\an8}tag\r\n'
  const srtDoc = await parseFormat('srt', encoder.encode(srt))
  assert.equal(srtDoc.status, 'completed')
  assert.ok(srtDoc.content.includes('Use {curly} braces and tag'))
  assert.equal(srtDoc.content.includes('{\\an8}'), false)

  const vtt = 'WEBVTT\r\n\r\n00:00:01.000 --> 00:00:02.000\r\nKeep {vtt} text {\\an8}fine\r\n'
  const vttDoc = await parseFormat('vtt', encoder.encode(vtt))
  assert.equal(vttDoc.status, 'completed')
  assert.ok(vttDoc.content.includes('Keep {vtt} text fine'))
  assert.equal(vttDoc.content.includes('{\\an8}'), false)

  const lrc = '[00:00:01.00]Keep {lrc} lyric {\\an8}clean\r\n'
  const lrcDoc = await parseFormat('lrc', encoder.encode(lrc))
  assert.equal(lrcDoc.status, 'completed')
  assert.ok(lrcDoc.content.includes('Keep {lrc} lyric clean'))
  assert.equal(lrcDoc.content.includes('{\\an8}'), false)
})

test('SRT strips timestamps/tags, decodes entities and dedupes adjacent duplicates', async () => {
  const srt = `1
00:00:01,000 --> 00:00:02,000
<i>Hello</i> &amp; welcome

2
00:00:02,500 --> 00:00:03,000
<i>Hello</i> &amp; welcome

3
00:00:04,000 --> 00:00:05,000
Second cue.
`
  const doc = await parseFormat('srt', encoder.encode(srt))
  assert.equal(doc.status, 'completed')
  assert.ok(doc.content.includes('Hello & welcome'))
  assert.ok(doc.content.includes('Second cue.'))
  assert.equal(doc.content.includes('-->'), false)
  assert.equal(doc.content.includes('00:00'), false)
  assert.equal(doc.content.split('Hello & welcome').length - 1, 1)
  assert.equal(doc.content.includes('<i>'), false)
})

test('VTT strips header, NOTE blocks, voice tags and timestamps', async () => {
  const vtt = `WEBVTT

NOTE this is a note

cue-1
00:00:01.000 --> 00:00:02.000 align:start
<v Speaker>Visible <c.highlight>caption</c></v>

00:00:03.000 --> 00:00:04.000
Next line &amp; more
`
  const doc = await parseFormat('vtt', encoder.encode(vtt))
  assert.equal(doc.status, 'completed')
  assert.ok(doc.content.includes('Visible caption'))
  assert.ok(doc.content.includes('Next line & more'))
  for (const forbidden of ['WEBVTT', 'NOTE', 'cue-1', '-->', 'align', '<v', 'this is a note']) {
    assert.equal(doc.content.includes(forbidden), false, `did not expect ${forbidden}`)
  }
})

test('ASS keeps only Dialogue text from Events and strips override tags', async () => {
  const ass = `[Script Info]
Title: Should not appear

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\an8}Hello\\NWorld
Comment: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hidden comment
Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,Second, with comma
`
  const doc = await parseFormat('ass', encoder.encode(ass))
  assert.equal(doc.status, 'completed')
  assert.ok(doc.content.includes('Hello World'))
  assert.ok(doc.content.includes('Second, with comma'))
  for (const forbidden of ['Hidden comment', 'Title', '{', '}', '0:00']) {
    assert.equal(doc.content.includes(forbidden), false, `did not expect ${forbidden}`)
  }
})

test('LRC sorts timed lines, handles inline timestamps and drops metadata', async () => {
  const lrc = `[ti:My Song]
[ar:Artist]
[00:00:01.00]First line
[00:00:03.00][00:00:05.00]Repeated chorus
[00:00:02.00]Second line
`
  const doc = await parseFormat('lrc', encoder.encode(lrc))
  assert.equal(doc.status, 'completed')
  assert.ok(doc.content.includes('First line'))
  assert.ok(doc.content.includes('Second line'))
  assert.ok(doc.content.includes('Repeated chorus'))
  assert.ok(doc.content.indexOf('First line') < doc.content.indexOf('Second line'))
  assert.ok(doc.content.indexOf('Second line') < doc.content.indexOf('Repeated chorus'))
  assert.equal(doc.content.split('Repeated chorus').length - 1, 1)
  assert.equal(doc.content.includes('[00:'), false)
  assert.equal(doc.content.includes('ti:'), false)
})

// ---------------------------------------------------------------------------
// EML
// ---------------------------------------------------------------------------

test('EML decodes multipart, base64 GBK, RFC2047 headers and skips attachments', async () => {
  const subject = `=?UTF-8?B?${Buffer.from('测试邮件', 'utf8').toString('base64')}?=`
  const gbkBody = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x2c, 0xca, 0xc0, 0xbd, 0xe7]).toString('base64')
  const htmlBody = Buffer.from('<html><body><p>HTML fallback</p><script>evil()</script></body></html>', 'utf8').toString('base64')
  const eml = [
    `Subject: ${subject}`,
    'From: =?utf-8?Q?Alice_=E2=9C=93?= <alice@example.com>',
    'To: Bob <bob@example.com>',
    'Date: Tue, 5 Mar 2024 09:30:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="outer"',
    '',
    '--outer',
    'Content-Type: multipart/alternative; boundary="inner"',
    '',
    '--inner',
    'Content-Type: text/plain; charset=gbk',
    'Content-Transfer-Encoding: base64',
    '',
    gbkBody,
    '--inner',
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    htmlBody,
    '--inner--',
    '--outer',
    'Content-Type: application/octet-stream; name="a.txt"',
    'Content-Disposition: attachment; filename="a.txt"',
    'Content-Transfer-Encoding: base64',
    '',
    'U0VDUkVUQVRUQUNITUVOVA==',
    '--outer--',
    ''
  ].join('\r\n')
  const doc = await parseFormat('eml', encoder.encode(eml), 'message/rfc822')
  assert.equal(doc.status, 'completed')
  assert.ok(doc.content.includes('Subject: 测试邮件'))
  assert.ok(doc.content.includes('From: Alice ✓'))
  assert.ok(doc.content.includes('To: Bob'))
  assert.ok(doc.content.includes('Date: Tue, 5 Mar 2024'))
  assert.ok(doc.content.includes('你好,世界'))
  assert.equal(doc.content.includes('HTML fallback'), false)
  assert.equal(doc.content.includes('SECRETATTACHMENT'), false)
  assert.equal(doc.content.includes('evil()'), false)
})

test('EML decodes quoted-printable GB18030 bodies and falls back to HTML', async () => {
  const eml = [
    'Subject: =?utf-8?Q?Hello_=E4=B8=96=E7=95=8C?=',
    'Content-Type: text/plain; charset=gb18030',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    '=C4=E3=BA=C3=',
    '=CA=C0=BD=E7'
  ].join('\r\n')
  const doc = await parseFormat('eml', encoder.encode(eml))
  assert.equal(doc.status, 'completed')
  assert.ok(doc.content.includes('Subject: Hello 世界'))
  assert.ok(doc.content.includes('你好世界'))

  const htmlOnly = [
    'Subject: HTML only',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<html><body><h1>Heading</h1><p>Body &amp; text</p></body></html>'
  ].join('\r\n')
  const htmlDoc = await parseFormat('eml', encoder.encode(htmlOnly))
  assert.equal(htmlDoc.status, 'completed')
  assert.ok(htmlDoc.content.includes('# Heading'))
  assert.ok(htmlDoc.content.includes('Body & text'))
})

// ---------------------------------------------------------------------------
// ICS
// ---------------------------------------------------------------------------

test('ICS unfolds lines, formats dates, skips VALARM and sets docDate', async () => {
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'SUMMARY:团队会',
    ' 议',
    'DTSTART:20240305T093000Z',
    'DTEND:20240305T103000Z',
    'LOCATION:Room A',
    'DESCRIPTION:Line one\\nLine two',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'DESCRIPTION:Reminder secret',
    'TRIGGER:-PT15M',
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n')
  const doc = await parseFormat('ics', encoder.encode(ics), 'text/calendar')
  assert.equal(doc.status, 'completed')
  assert.ok(doc.content.includes('## 团队会议'))
  assert.ok(doc.content.includes('2024-03-05 09:30 UTC'))
  assert.ok(doc.content.includes('2024-03-05 10:30 UTC'))
  assert.ok(doc.content.includes('Location: Room A'))
  assert.ok(doc.content.includes('Line one'))
  assert.ok(doc.content.includes('Line two'))
  assert.equal(doc.content.includes('Reminder secret'), false)
  assert.equal(doc.docDate, '2024-03-05')
})

// ---------------------------------------------------------------------------
// IPYNB
// ---------------------------------------------------------------------------

test('IPYNB renders markdown, fenced code, outputs, errors and omits image base64', async () => {
  const notebook = {
    cells: [
      {
        cell_type: 'markdown',
        metadata: {},
        source: ['# Demo\n', 'Some **desc**']
      },
      {
        cell_type: 'code',
        metadata: {},
        execution_count: 1,
        source: ['print("hi")\n'],
        outputs: [
          { output_type: 'stream', name: 'stdout', text: ['hi\n', 'there\n'] },
          { output_type: 'execute_result', data: { 'text/plain': ['42'] }, metadata: {} },
          {
            output_type: 'error',
            ename: 'ValueError',
            evalue: 'bad',
            traceback: ['\u001b[31mTraceback line\u001b[0m', 'ValueError: bad']
          },
          { output_type: 'display_data', data: { 'image/png': 'iVBORw0KGgoAAAANSUhEUg==' }, metadata: {} }
        ]
      }
    ]
  }
  const doc = await parseFormat('ipynb', encoder.encode(JSON.stringify(notebook)))
  assert.equal(doc.status, 'completed')
  assert.ok(doc.content.includes('# Demo'))
  assert.ok(doc.content.includes('Some **desc**'))
  assert.ok(doc.content.includes('```\nprint("hi")\n```'))
  assert.ok(doc.content.includes('hi\nthere'))
  assert.ok(doc.content.includes('42'))
  assert.ok(doc.content.includes('Traceback line'))
  assert.ok(doc.content.includes('ValueError: bad'))
  assert.ok(doc.content.includes('[图像输出已省略]'))
  assert.equal(doc.content.includes('iVBORw0KGgo'), false)
  assert.equal(doc.content.includes('\u001b['), false)
})

test('IPYNB caps long outputs and invalid notebooks fail friendly', async () => {
  const notebook = {
    cells: [
      {
        cell_type: 'code',
        metadata: {},
        source: ['pass\n'],
        outputs: [{ output_type: 'stream', name: 'stdout', text: 'B'.repeat(50_000) }]
      }
    ]
  }
  const doc = await parseFormat('ipynb', encoder.encode(JSON.stringify(notebook)))
  assert.equal(doc.status, 'completed')
  assert.ok(doc.content.includes('… [已截断 / truncated]'))
  assert.equal(doc.content.includes('B'.repeat(20_050)), false)

  const broken = await parseFormat('ipynb', encoder.encode('{ not json'))
  assert.equal(broken.status, 'failed')
  assert.ok((broken.errorMessage ?? '').includes('IPYNB'))
})

// ---------------------------------------------------------------------------
// Pathological input bounds
// ---------------------------------------------------------------------------

test('HTML cleanup stays linear on unclosed script and tag floods', async () => {
  const scriptHtml = '<p>Visible</p>' + '<script>'.repeat(20_000) + 'tail'
  const startedScript = Date.now()
  const scriptDoc = await parseFormat(
    'eml',
    encoder.encode('Subject: a\r\nContent-Type: text/html; charset=utf-8\r\n\r\n' + scriptHtml)
  )
  const scriptElapsed = Date.now() - startedScript
  assert.equal(scriptDoc.status, 'completed')
  assert.ok(scriptDoc.content.includes('Visible'))
  assert.ok(scriptElapsed < 1000, `unclosed script took ${scriptElapsed}ms`)

  const tagHtml = '<p>Still</p>' + '<a '.repeat(50_000) + 'unclosed'
  const startedTags = Date.now()
  const tagDoc = await parseFormat(
    'eml',
    encoder.encode('Subject: b\r\nContent-Type: text/html; charset=utf-8\r\n\r\n' + tagHtml)
  )
  const tagElapsed = Date.now() - startedTags
  assert.equal(tagDoc.status, 'completed')
  assert.ok(tagDoc.content.includes('Still'))
  assert.ok(tagElapsed < 1000, `unclosed tag flood took ${tagElapsed}ms`)

  const srtFlood = '1\r\n00:00:01,000 --> 00:00:02,000\r\n' + '<a '.repeat(50_000) + 'tail text\r\n'
  const startedSrt = Date.now()
  const srtDoc = await parseFormat('srt', encoder.encode(srtFlood))
  const srtElapsed = Date.now() - startedSrt
  assert.equal(srtDoc.status, 'completed')
  assert.ok(srtDoc.content.includes('tail text'))
  assert.ok(srtElapsed < 1000, `subtitle tag flood took ${srtElapsed}ms`)
})

test('XML attribute parsing is linear on a 160KB attribute without equals', async () => {
  const huge = 'J'.repeat(160_000)
  const mm = `<map><node TEXT="Root" ${huge}><node TEXT="Child"/></node></map>`
  const started = Date.now()
  const doc = await parseFormat('mm', encoder.encode(mm))
  const elapsed = Date.now() - started
  assert.equal(doc.status, 'completed')
  assert.ok(doc.content.includes('- Root'))
  assert.ok(doc.content.includes('  - Child'))
  assert.ok(elapsed < 1000, `malformed attr took ${elapsed}ms`)

  const valid = '<map><node TEXT="Root" ID="123"><node TEXT="Child"/></node></map>'
  const validDoc = await parseFormat('mm', encoder.encode(valid))
  assert.equal(validDoc.status, 'completed')
  assert.ok(validDoc.content.includes('- Root'))
  assert.ok(validDoc.content.includes('  - Child'))
})

// ---------------------------------------------------------------------------
// Dispatch edges
// ---------------------------------------------------------------------------

test('unsupported extensions return undefined and empty recognized formats fail', async () => {
  assert.equal(await parseExtraFormat({ ext: 'exe', bytes: new Uint8Array([1, 2]), fileName: 'a.exe', mime: '' }), undefined)
  assert.equal(await parseExtraFormat({ ext: 'md', bytes: encoder.encode('# hi'), fileName: 'a.md', mime: '' }), undefined)

  const emptySrt = await parseFormat('srt', encoder.encode(''))
  assert.equal(emptySrt.status, 'failed')
  assert.ok((emptySrt.errorMessage ?? '').length > 0)

  const missingContent = await parseFormat(
    'odt',
    buildZip([
      { name: 'mimetype', data: 'application/vnd.oasis.opendocument.text' },
      { name: 'META-INF/manifest.xml', data: '<manifest:manifest/>' }
    ])
  )
  assert.equal(missingContent.status, 'failed')
})
