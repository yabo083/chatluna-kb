import test from 'node:test'
import assert from 'node:assert/strict'
import {
  appendPdfUriLinks,
  cleanPdfMarkdown,
  extractPdfUriLinks,
  hasPdfVisibleContent,
  joinCjkSoftLines,
  normalizeTableCjkSpacing,
  parsePdfHeadingLine,
  removeRepeatedPageHeadersFooters,
  sanitizeHeadingTitle,
  sanitizeMarkdownHeadings,
  stripPdfIndentNoise
} from '../src/infra/pdf-cleanup.ts'
import { createParserPool, parseJob, parseJobSync } from '../src/media/parsers/worker.ts'
import { chunkDocument, countChars } from '../src/infra/chunker.ts'

const encoder = new TextEncoder()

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

const PDF_FONT_OBJ = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'

function pdfStream(content) {
  return `<< /Length ${content.length} >>\nstream\n${content}\nendstream`
}

function pageTextContent(header, body, footer) {
  return [
    `BT /F1 10 Tf 72 760 Td (${header}) Tj ET`,
    `BT /F1 12 Tf 72 700 Td (${body}) Tj ET`,
    `BT /F1 10 Tf 72 30 Td (${footer}) Tj ET`
  ].join('\n')
}

function pageNumberOnlyPdfBytes() {
  const contents = [
    'BT /F1 12 Tf 72 720 Td (Page 1 of 2) Tj ET',
    'BT /F1 12 Tf 72 720 Td (Page 2 of 2) Tj ET'
  ]
  return makePdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>',
    PDF_FONT_OBJ,
    pdfStream(contents[0]),
    pdfStream(contents[1])
  ])
}

function syntheticMultiPagePdf() {
  const contents = [
    pageTextContent('PAPER ZHU RESOURCE BOOK 2026 1/3', 'Alpha body text', '- 1 -'),
    pageTextContent('PAPER ZHU RESOURCE BOOK 2026 2/3', 'Beta body text', '- 2 -'),
    pageTextContent('PAPER ZHU RESOURCE BOOK 2026 3/3', 'Gamma body text', '- 3 -')
  ]
  const annot = '<< /Type /Annot /Subtype /Link /Rect [72 700 200 720] /A << /S /URI /URI (https://example.com/docs\\(intro\\)) >> >>'
  return makePdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 6 0 R >> >> /Contents 7 0 R /Annots [10 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 6 0 R >> >> /Contents 8 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 6 0 R >> >> /Contents 9 0 R >>',
    PDF_FONT_OBJ,
    pdfStream(contents[0]),
    pdfStream(contents[1]),
    pdfStream(contents[2]),
    annot
  ])
}

test('fenced code page markers are preserved in place and cleanup is idempotent', () => {
  const source = [
    '<!-- Page 1 -->',
    '',
    '```html',
    '<!-- Page 2 -->',
    '',
    '    keep   spaces',
    '```',
    '',
    '正文'
  ].join('\n')
  const once = cleanPdfMarkdown(source)
  assert.equal(
    once,
    ['<!-- Page 1 -->', '', '```html', '<!-- Page 2 -->', '', '    keep   spaces', '```', '', '正文'].join('\n')
  )
  assert.equal(cleanPdfMarkdown(once), once)
  assert.equal(cleanPdfMarkdown(cleanPdfMarkdown(once)), once)
  assert.equal(once.split('<!-- Page 2 -->').length, 2)

  const multipleFences = [
    '<!-- Page 1 -->',
    '',
    '~~~',
    '<!-- Page 2 -->',
    '~~~',
    '',
    '```ts',
    '    const   x = 1',
    '```',
    '',
    '<!-- Page 3 -->',
    '',
    '内容'
  ].join('\n')
  const multiOnce = cleanPdfMarkdown(multipleFences)
  assert.ok(multiOnce.includes('~~~\n<!-- Page 2 -->\n~~~'))
  assert.ok(multiOnce.includes('```ts\n    const   x = 1\n```'))
  assert.ok(multiOnce.includes('<!-- Page 3 -->'))
  assert.equal(cleanPdfMarkdown(multiOnce), multiOnce)
})

test('heading sanitize is linear on large whitespace runs and cleans glued ## markers', () => {
  const spaces = ' '.repeat(40000)
  const wideSpaces = '\u3000'.repeat(40000)
  const started = Date.now()
  assert.equal(sanitizeHeadingTitle('标题' + spaces), '标题')
  assert.equal(sanitizeHeadingTitle('标题' + wideSpaces), '标题')
  assert.equal(sanitizeHeadingTitle('标题' + spaces + '##'), '标题')
  assert.equal(sanitizeHeadingTitle('标题' + wideSpaces + '#'), '标题')
  assert.equal(sanitizeHeadingTitle('## ' + wideSpaces + '标题' + spaces + '##'), '标题')
  assert.equal(sanitizeHeadingTitle('资源导航##关注'), '资源导航 关注')
  assert.equal(sanitizeHeadingTitle('A###B'), 'A B')
  assert.equal(sanitizeHeadingTitle('A##B##C'), 'A B C')
  assert.equal(sanitizeHeadingTitle('C#'), 'C#')
  const elapsed = Date.now() - started
  assert.ok(elapsed < 1000, `heading sanitize took ${elapsed}ms`)

  const source = ['## 标题' + spaces, '## 资源导航##关注', '## A###B', '## C#'].join('\n')
  const cleaned = sanitizeMarkdownHeadings(source)
  assert.equal(cleaned, ['## 标题', '## 资源导航 关注', '## A B', '## C#'].join('\n'))
  assert.equal(sanitizeMarkdownHeadings(cleaned), cleaned)
  assert.equal(cleanPdfMarkdown('<!-- Page 1 -->\n\n' + source), `<!-- Page 1 -->\n\n${cleaned}`)
  assert.equal(cleanPdfMarkdown(cleaned), cleaned)
})

test('Rule 1 strips layout indentation and collapses 3+ spaces outside code, tables and links', () => {
  const source = [
    '    Four space paragraph line',
    '  Indented bullet line',
    '   -   list   item',
    '  >   quoted text',
    '  single  spaced',
    '  one   two    three',
    '',
    '```ts',
    '    const   code =   1',
    '',
    '  keep   indentation',
    '```',
    '',
    '|  Col A  |  Col B  |',
    '|---------|---------|',
    '|   1     |    2    |',
    '',
    'Use [a link](https://example.com/a  b) and `inline   code` text'
  ].join('\n')
  const cleaned = stripPdfIndentNoise(source)
  const lines = cleaned.split('\n')
  assert.ok(!lines.includes('    Four space paragraph line'))
  assert.ok(lines.includes('Four space paragraph line'))
  assert.ok(lines.includes('- list item'))
  assert.ok(lines.includes('> quoted text'))
  assert.ok(lines.includes('single  spaced'))
  assert.ok(lines.includes('one two three'))
  assert.ok(lines.includes('    const   code =   1'))
  assert.ok(lines.includes('  keep   indentation'))
  assert.ok(lines.includes('|  Col A  |  Col B  |'))
  assert.ok(lines.includes('|---------|---------|'))
  assert.ok(lines.includes('|   1     |    2    |'))
  assert.ok(cleaned.includes('[a link](https://example.com/a  b)'))
  assert.ok(cleaned.includes('`inline   code`'))

  const harmless = stripPdfIndentNoise(' one leading space is kept')
  assert.equal(harmless, ' one leading space is kept')

  const crlf = stripPdfIndentNoise('    alpha\r\n    beta\r\n')
  assert.equal(crlf, 'alpha\nbeta')
})

test('table CJK spacing joins Han characters and preserves pipes, links, code and non-Han spacing', () => {
  const source = [
    '<!-- Page 1 -->',
    '',
    '|01|【…】…V2.0 更新发 布 场景配布|可动大屏自由自定 义！ 可动大屏舞台|',
    '|---|---|---|',
    '| 更新发   布 | 自由自定\t义 | ok |',
    '| Hello world 更新 API v2 | 中文 ABC 中文 | 更新发 布英文 |',
    '| [更新发 布](https://example.com/a  b) | `自由自定 义` | 更新发 布 |',
    '| 更新发 | 布 |'
  ].join('\n')
  const cleaned = normalizeTableCjkSpacing(source)
  assert.ok(cleaned.includes('|01|【…】…V2.0 更新发布场景配布|可动大屏自由自定义！ 可动大屏舞台|'))
  assert.ok(cleaned.includes('| 更新发布 | 自由自定义 | ok |'))
  assert.ok(cleaned.includes('| Hello world 更新 API v2 | 中文 ABC 中文 | 更新发布英文 |'))
  assert.ok(cleaned.includes('| [更新发 布](https://example.com/a  b) | `自由自定 义` | 更新发布 |'))
  assert.ok(cleaned.includes('| 更新发 | 布 |'))
  const sourceRows = source.split('\n').filter((line) => line.startsWith('|'))
  const cleanedRows = cleaned.split('\n').filter((line) => line.startsWith('|'))
  assert.equal(cleanedRows.length, sourceRows.length)
  for (let index = 0; index < sourceRows.length; index += 1) {
    assert.equal(cleanedRows[index].split('|').length, sourceRows[index].split('|').length)
  }
  assert.equal(normalizeTableCjkSpacing(cleaned), cleaned)
  assert.equal(cleanPdfMarkdown(cleaned), cleaned)

  const viaClean = cleanPdfMarkdown(source)
  assert.ok(viaClean.includes('更新发布场景配布'))
  assert.ok(viaClean.includes('| 自由自定义 | ok |'))
  assert.equal(cleanPdfMarkdown(viaClean), viaClean)

  const noLeadingPipe = ['更新发 布 | 自由自定 义', '--- | ---', 'A | B'].join('\n')
  assert.equal(
    normalizeTableCjkSpacing(noLeadingPipe),
    ['更新发布 | 自由自定义', '--- | ---', 'A | B'].join('\n')
  )

  const nonTable = [
    '更新发 布',
    '  - 列表 更新发 布',
    '```',
    '| 更新发 布 | 自由自定 义 |',
    '```',
    '',
    '| 列 | 值 |',
    '|---|---|',
    '| 更新发 | 布 |'
  ].join('\n')
  const untouched = normalizeTableCjkSpacing(nonTable)
  assert.ok(untouched.includes('更新发 布\n'))
  assert.ok(untouched.includes('  - 列表 更新发 布'))
  assert.ok(untouched.includes('```\n| 更新发 布 | 自由自定 义 |\n```'))
  assert.ok(untouched.includes('| 更新发 | 布 |'))
  assert.equal(cleanPdfMarkdown(nonTable).includes('| 更新发 布 | 自由自定 义 |'), true)
})

test('Rule 2 strips repeated headers/footers and page-number lines while preserving markers and body', () => {
  const source = [
    '<!-- page: 1 -->',
    '',
    '## PAPER ZHU / CREATOR RESOURCE BOOK • 2026.12 • 1/7',
    'CONFIDENTIAL FOOTER',
    '',
    'Page one unique body',
    '',
    'CONFIDENTIAL FOOTER',
    '',
    '<!-- page: 2 -->',
    '',
    '## PAPER ZHU / CREATOR RESOURCE BOOK • 2026.12 • 2/7',
    'CONFIDENTIAL FOOTER',
    '',
    'Page two unique body',
    '',
    'CONFIDENTIAL FOOTER',
    '',
    '<!-- page: 3 -->',
    '',
    '## PAPER ZHU / CREATOR RESOURCE BOOK • 2026.12 • 3/7',
    'CONFIDENTIAL FOOTER',
    '',
    'Page three unique body',
    '',
    'CONFIDENTIAL FOOTER'
  ].join('\n')
  const cleaned = removeRepeatedPageHeadersFooters(source)
  assert.ok(cleaned.includes('<!-- page: 1 -->'))
  assert.ok(cleaned.includes('<!-- page: 2 -->'))
  assert.ok(cleaned.includes('<!-- page: 3 -->'))
  assert.ok(!cleaned.includes('PAPER ZHU'))
  assert.ok(!cleaned.includes('CONFIDENTIAL FOOTER'))
  assert.ok(cleaned.includes('Page one unique body'))
  assert.ok(cleaned.includes('Page two unique body'))
  assert.ok(cleaned.includes('Page three unique body'))
})

test('Rule 2 threshold: >=50% pages removes a 2-of-4 template, but 2-of-5 unique pages keep it', () => {
  const half = [
    '<!-- Page 1 -->', 'Repeated Half Header', 'Alpha body',
    '<!-- Page 2 -->', 'Repeated Half Header', 'Beta body',
    '<!-- Page 3 -->', 'Other header three', 'Gamma body',
    '<!-- Page 4 -->', 'Other header four', 'Delta body'
  ].join('\n')
  const halfCleaned = removeRepeatedPageHeadersFooters(half)
  assert.ok(!halfCleaned.includes('Repeated Half Header'))
  for (const body of ['Alpha body', 'Beta body', 'Gamma body', 'Delta body']) assert.ok(halfCleaned.includes(body))

  const under = [
    '<!-- Page 1 -->', 'Shared 2of5 Header', 'Alpha body',
    '<!-- Page 2 -->', 'Shared 2of5 Header', 'Beta body',
    '<!-- Page 3 -->', 'Other header three', 'Gamma body',
    '<!-- Page 4 -->', 'Other header four', 'Delta body',
    '<!-- Page 5 -->', 'Other header five', 'Epsilon body'
  ].join('\n')
  const underCleaned = removeRepeatedPageHeadersFooters(under)
  assert.ok(underCleaned.includes('Shared 2of5 Header'))
  for (const body of ['Alpha body', 'Beta body', 'Gamma body', 'Delta body', 'Epsilon body']) {
    assert.ok(underCleaned.includes(body))
  }

  const twoPages = [
    '<!-- Page 1 -->', 'Two Page Header', 'Alpha', '- 1 -',
    '<!-- Page 2 -->', 'Two Page Header', 'Beta', '- 2 -'
  ].join('\n')
  const twoCleaned = removeRepeatedPageHeadersFooters(twoPages)
  assert.ok(!twoCleaned.includes('Two Page Header'))
  assert.ok(!twoCleaned.includes('- 1 -'))
  assert.ok(!twoCleaned.includes('- 2 -'))
  assert.ok(twoCleaned.includes('Alpha'))
  assert.ok(twoCleaned.includes('Beta'))
})

test('Rule 2 strips page-number patterns and protects code blocks', () => {
  const patterns = [
    '1/7', '3 / 7', '- 3 -', '– 3 –', 'Page 3', 'Page 3 of 7', 'p. 3', '第 3 页', '第3页 / 共7页'
  ]
  const bodyWords = [
    'Alpha body', 'Beta body', 'Gamma body', 'Delta body', 'Epsilon body',
    'Zeta body', 'Eta body', 'Theta body', 'Iota body'
  ]
  const pages = []
  for (let index = 0; index < patterns.length; index += 1) {
    pages.push(`<!-- Page ${index + 1} -->`, bodyWords[index], patterns[index])
  }
  const cleaned = removeRepeatedPageHeadersFooters(pages.join('\n'))
  for (const pattern of patterns) assert.ok(!cleaned.split('\n').includes(pattern), `not stripped: ${pattern}`)
  for (const body of bodyWords) assert.ok(cleaned.includes(body))

  const bare = removeRepeatedPageHeadersFooters(
    ['<!-- Page 1 -->', '5', 'alpha', 'beta', 'gamma', '42', 'delta'].join('\n')
  )
  const bareLines = bare.split('\n')
  assert.ok(!bareLines.includes('5'), 'bare candidate page number stripped')
  assert.ok(!bareLines.includes('42'), 'bare trailing page number stripped')
  assert.ok(bareLines.includes('alpha') && bareLines.includes('delta'))

  const middleNumber = removeRepeatedPageHeadersFooters(
    ['<!-- Page 1 -->', 'First body', 'second body', '42', 'fourth body', 'last body'].join('\n')
  )
  assert.ok(middleNumber.split('\n').includes('42'), 'non-edge bare number kept')

  const code = [
    '<!-- Page 1 -->',
    '```',
    'Page 3',
    '- 1 -',
    'Repeated Header',
    '```',
    'Body'
  ].join('\n')
  const codeCleaned = removeRepeatedPageHeadersFooters(code)
  assert.ok(codeCleaned.includes('Page 3'))
  assert.ok(codeCleaned.includes('- 1 -'))
  assert.ok(codeCleaned.includes('Repeated Header'))
})

test('Rule 3 joins CJK soft wraps inside a page and respects structural lines', () => {
  const source = [
    '更新发',
    '布',
    '',
    '这是一个自由自定',
    '义！',
    '',
    '第一行，',
    '第二行',
    '',
    '句子结束。',
    '下一句',
    '标题结束：',
    '内容',
    '',
    'Hello',
    'world',
    '',
    '中文',
    'ABC',
    '',
    '# 标题',
    '正文',
    '',
    '- 列表项',
    '续行',
    '',
    '上文',
    '- 列表项',
    '',
    '> 引用',
    '续行',
    '',
    '| 表 | 格 |',
    '|---|---|',
    '',
    '```',
    '中文',
    '续行',
    '```',
    '',
    '<!-- Page 1 -->',
    '跨页中',
    '<!-- Page 2 -->',
    '文继续',
    '',
    '中间有',
    '',
    '空行'
  ].join('\n')
  const joined = joinCjkSoftLines(source)
  const lines = joined.split('\n')
  assert.ok(lines.includes('更新发布'))
  assert.ok(lines.includes('这是一个自由自定义！'))
  assert.ok(lines.includes('第一行，第二行'))
  assert.ok(lines.includes('句子结束。'))
  assert.ok(lines.includes('下一句标题结束：'))
  assert.ok(lines.includes('内容'))
  assert.ok(lines.includes('Hello'))
  assert.ok(lines.includes('world'))
  assert.ok(lines.includes('中文'))
  assert.ok(lines.includes('ABC'))
  assert.ok(lines.includes('# 标题'))
  assert.ok(lines.includes('正文'))
  assert.ok(lines.includes('- 列表项'))
  assert.ok(lines.includes('续行'))
  assert.ok(lines.includes('上文'))
  assert.ok(lines.includes('> 引用'))
  assert.ok(lines.includes('| 表 | 格 |'))
  assert.ok(joined.includes('```\n中文\n续行\n```'))
  assert.ok(lines.includes('跨页中'))
  assert.ok(lines.includes('文继续'))
  assert.ok(lines.includes('中间有'))
  assert.ok(lines.includes('空行'))
  // Blank lines between paragraphs are preserved.
  assert.ok(joined.includes('更新发布\n'))
})

test('Rule 3 iterative joins and CJK punctuation continuation', () => {
  const multi = joinCjkSoftLines(['一键制作卡', '渲 MMD', '！'].join('\n'))
  assert.equal(multi, '一键制作卡渲 MMD\n！')
  const iterative = joinCjkSoftLines(['自由自', '定义', '更新'].join('\n'))
  assert.equal(iterative, '自由自定义更新')
  const punct = joinCjkSoftLines(['第一句，', '第二句；', '第三句'].join('\n'))
  assert.equal(punct, '第一句，第二句；第三句')
  const quotes = joinCjkSoftLines(['他说「', '你好」。'].join('\n'))
  assert.equal(quotes, '他说「你好」。')
})

test('Rule 4 sanitizes heading titles, removes inline ## markers, demotes long/numeric headings and drops empty ones', () => {
  assert.equal(sanitizeHeadingTitle('资源导航 / INDEX ## 关注 Paper 朱'), '资源导航 / INDEX 关注 Paper 朱')
  assert.equal(sanitizeHeadingTitle('A ## B ### C'), 'A B C')
  assert.equal(sanitizeHeadingTitle('## Leading'), 'Leading')
  assert.equal(sanitizeHeadingTitle('Trailing ##'), 'Trailing')
  assert.equal(sanitizeHeadingTitle('Keep   spaces'), 'Keep spaces')

  const longTitle = '长'.repeat(61)
  const exactly60 = '长'.repeat(60)
  const source = [
    '## 资源导航 / INDEX ## 关注 Paper 朱',
    '## 28 03 06',
    '## 123 456',
    `## ${longTitle}`,
    `## ${exactly60}`,
    '## ',
    '###',
    '## ##',
    '# C#',
    '##   Collapsed    Heading   ##',
    '```',
    '## code heading stays',
    '```'
  ].join('\n')
  const cleaned = sanitizeMarkdownHeadings(source)
  const lines = cleaned.split('\n')
  assert.ok(lines.includes('## 资源导航 / INDEX 关注 Paper 朱'))
  assert.ok(lines.includes('28 03 06'))
  assert.ok(lines.includes('123 456'))
  assert.ok(lines.includes(longTitle))
  assert.ok(!lines.includes(`## ${longTitle}`))
  assert.ok(lines.includes(`## ${exactly60}`))
  assert.ok(lines.includes('# C#'))
  assert.ok(lines.includes('## Collapsed Heading'))
  assert.ok(lines.includes('## code heading stays'))
  assert.ok(!lines.some((line) => line.trim() === '###' || line.trim() === '## ##'))
  for (const line of lines) {
    if (!line.trimStart().startsWith('#')) continue
    if (line.includes('code heading stays')) continue
    const marker = /^(#{1,6})\s+(.+)$/u.exec(line)
    assert.ok(marker !== null, `unexpected heading line: ${line}`)
    assert.ok(!(marker[2] ?? '').includes('##'), `inline ## leaked: ${line}`)
    assert.ok(line !== '## ##')
  }

  const parsed = parsePdfHeadingLine('###  ## Foo ##  Bar  ')
  assert.deepEqual(parsed, { level: 3, title: 'Foo Bar', demoted: false })
  assert.equal(parsePdfHeadingLine('not heading'), null)
  assert.deepEqual(parsePdfHeadingLine('## 28 03 06'), { level: 2, title: '28 03 06', demoted: true })
})

test('Rule 5 extracts escaped, hex, UTF-16BE and octal /URI links and ignores invalid values', () => {
  const hexUrl = Buffer.from('https://two.example/b', 'utf8').toString('hex')
  const utf16Be = Buffer.from('https://unicode.example/中文', 'utf16le').swap16().toString('hex').toUpperCase()
  const pdfBytes = encoder.encode([
    '%PDF-1.4',
    '1 0 obj << /Type /Annot /A << /S /URI /URI (https://example.com/a\\(b\\)\\(c\\)) >> >>',
    '2 0 obj << /A << /S /URI /URI (javascript:alert(1)) >> >>',
    `3 0 obj << /URI <${hexUrl}> >>`,
    `4 0 obj << /URI <FEFF${utf16Be}> >>`,
    '5 0 obj << /URI (https://example.com/a\\(b\\)\\(c\\)) >>',
    '6 0 obj << /URI (https://example.com/oct\\101l) >>',
    '7 0 obj << /URI (HTTPS://Example.com/upper) >>',
    '8 0 obj << /URI (https://) >>',
    '9 0 obj << /URI (   ) >>',
    '10 0 obj << /URI (https://example.com/bad space) >>',
    '11 0 obj << /URI (https://example.com/trunc',
    '12 0 obj << /URI <zzzz> >>',
    '13 0 obj << /URI (ftp://example.com/file) >>',
    '14 0 obj << /URI (example.com/no-scheme) >>'
  ].join('\n'))
  const links = extractPdfUriLinks(pdfBytes)
  assert.deepEqual(links, [
    'https://example.com/a(b)(c)',
    'https://two.example/b',
    'https://unicode.example/中文',
    'https://example.com/octAl',
    'HTTPS://Example.com/upper'
  ])

  assert.deepEqual(extractPdfUriLinks(new Uint8Array()), [])
  assert.deepEqual(extractPdfUriLinks(encoder.encode('%PDF-1.4 no links here')), [])
})

test('Rule 5 bounds link count and URL length', () => {
  const entries = []
  for (let index = 0; index < 150; index += 1) {
    entries.push(`<< /URI (https://example.com/${index}) >>`)
  }
  const links = extractPdfUriLinks(encoder.encode(entries.join('\n')))
  assert.equal(links.length, 100)
  assert.equal(new Set(links).size, 100)
  assert.equal(links[0], 'https://example.com/0')

  const longUrl = `https://example.com/${'a'.repeat(1100)}`
  const longLinks = extractPdfUriLinks(encoder.encode(`<< /URI (${longUrl}) >>`))
  assert.deepEqual(longLinks, [])
})

test('Rule 5 appendPdfUriLinks is deduped, language-aware, and does not repeat existing URLs', () => {
  const links = ['https://example.com/a(b)', 'https://example.com/plain', 'https://example.com/plain']
  const chinese = appendPdfUriLinks('# 标题\n\n正文 https://example.com/plain 已存在', links)
  assert.ok(chinese.includes('## 文档外链'))
  assert.ok(chinese.includes('[https://example.com/a(b)](<https://example.com/a(b)>)'))
  assert.ok(!chinese.includes('[https://example.com/plain]'))
  assert.equal(chinese.split('https://example.com/plain').length, 2)

  const english = appendPdfUriLinks('# Title\n\nBody', links)
  assert.ok(english.includes('## Links'))
  assert.ok(!english.includes('文档外链'))

  const unchanged = appendPdfUriLinks('Body https://example.com/plain', ['https://example.com/plain'])
  assert.equal(unchanged, 'Body https://example.com/plain')
  assert.equal(appendPdfUriLinks('Body', []), 'Body')
  assert.equal(appendPdfUriLinks('', ['https://example.com/plain']), '## Links\n\n- [https://example.com/plain](https://example.com/plain)')
})

test('cleanPdfMarkdown integrates all rules, preserves markers and is idempotent', () => {
  const rawPdf = encoder.encode(
    '<< /URI (https://example.com/guide) >> << /URI (https://example.com/guide) >>'
  )
  const source = [
    '<!-- Page 1 -->',
    '  BOOK HEADER 2026 • 1/2',
    '    ## 资源导航 / INDEX ## 关注 Paper 朱',
    '  更新发',
    '  布',
    '  一键制作卡',
    '  渲 MMD！',
    '  - 3 -',
    '<!-- Page 2 -->',
    '  BOOK HEADER 2026 • 2/2',
    '  自由自定',
    '  义！',
    '  ## 28 03 06',
    '  - 4 -'
  ].join('\n')
  const cleaned = cleanPdfMarkdown(source, rawPdf)
  assert.ok(cleaned.includes('<!-- Page 1 -->'))
  assert.ok(cleaned.includes('<!-- Page 2 -->'))
  assert.ok(!cleaned.includes('BOOK HEADER'))
  assert.ok(!cleaned.includes('- 3 -'))
  assert.ok(!cleaned.includes('- 4 -'))
  assert.ok(cleaned.includes('## 资源导航 / INDEX 关注 Paper 朱'))
  assert.ok(cleaned.includes('更新发布'))
  assert.ok(cleaned.includes('一键制作卡渲 MMD！'))
  assert.ok(cleaned.includes('自由自定义！'))
  assert.ok(cleaned.includes('28 03 06'))
  assert.ok(cleaned.includes('## 文档外链'))
  assert.ok(cleaned.includes('https://example.com/guide'))
  assert.equal(cleanPdfMarkdown(cleaned, rawPdf), cleaned)
  assert.equal(cleanPdfMarkdown(cleaned), cleaned)
})

test('cleanPdfMarkdown reaches a fixed point on the multi-page URL repro', () => {
  const source = [
    '<!-- page: 1 -->',
    '',
    '## 简介',
    '正文一',
    'https://example.com/x',
    '<!-- page: 2 -->',
    '',
    '第一行',
    '第二行',
    'https://example.com/x',
    '尾部',
    '结尾'
  ].join('\n')
  const once = cleanPdfMarkdown(source)
  const twice = cleanPdfMarkdown(once)
  const thrice = cleanPdfMarkdown(twice)
  assert.equal(twice, once)
  assert.equal(thrice, once)
  assert.ok(once.includes('<!-- page: 1 -->'))
  assert.ok(once.includes('<!-- page: 2 -->'))
  assert.ok(once.includes('正文一'))
  assert.ok(once.includes('第一行第二行'))
  assert.ok(once.includes('尾部结尾'))
})

test('cleanPdfMarkdown is idempotent across deterministic multi-page fuzz cases', () => {
  function mulberry32(seed) {
    let state = seed >>> 0
    return () => {
      state = (state + 0x6d2b79f5) | 0
      let value = Math.imul(state ^ (state >>> 15), 1 | state)
      value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296
    }
  }
  const pool = [
    '## 简介',
    '## 资源导航##关注',
    '## 28 03 06',
    '# 一章',
    '正文内容',
    '短句',
    '第一行',
    '第二行',
    '尾部',
    '结尾',
    'https://example.com/x',
    'https://example.com/y',
    '重复页眉 1/3',
    '重复页眉 2/3',
    '1/3',
    '- 2 -',
    'Page 3',
    '第 3 页',
    '更新发',
    '布',
    '自由自定',
    '义！',
    'Hello',
    'world',
    '  - 列表项',
    '    缩进段落',
    '| A | B |',
    '|---|---|',
    '> 引用',
    '```',
    '    code   x',
    '```',
    '句子结束。',
    '下一句',
    '',
    '',
    '',
    '## ' + '长'.repeat(61),
    'A##B'
  ]
  const rawLinks = encoder.encode(
    '<< /URI (https://example.com/x) >> << /URI (https://example.com/link\\(a\\)) >>'
  )
  for (let seed = 1; seed <= 600; seed += 1) {
    const random = mulberry32(seed)
    const pageCount = 2 + Math.floor(random() * 4)
    const lines = []
    for (let page = 1; page <= pageCount; page += 1) {
      lines.push(page % 2 === 0 ? `<!-- page: ${page} -->` : `<!-- Page ${page} -->`, '')
      const lineCount = 3 + Math.floor(random() * 9)
      for (let index = 0; index < lineCount; index += 1) {
        lines.push(pool[Math.floor(random() * pool.length)])
      }
    }
    const doc = lines.join('\n')
    const bytes = seed % 3 === 0 ? rawLinks : undefined
    const once = cleanPdfMarkdown(doc, bytes)
    const twice = cleanPdfMarkdown(once, bytes)
    assert.equal(twice, once, `fuzz seed ${seed}`)
    if (bytes !== undefined) {
      assert.ok(once.split('## 文档外链').length <= 2, `duplicate Chinese links section at seed ${seed}`)
      assert.ok(once.split('## Links').length <= 2, `duplicate English links section at seed ${seed}`)
      assert.ok(
        once.split('- [https://example.com/link(a)](').length <= 2,
        `duplicate appended link at seed ${seed}`
      )
    }
  }
})

test('cleanPdfMarkdown handles empty input and ignores missing raw bytes', () => {
  assert.equal(cleanPdfMarkdown(''), '')
  const source = '<!-- Page 1 -->\n\n正文'
  assert.equal(cleanPdfMarkdown(source), '<!-- Page 1 -->\n\n正文')
})

test('pdf cleanup remains linear on large and adversarial inputs', () => {
  const pages = []
  for (let index = 0; index < 600; index += 1) {
    const tag = String.fromCharCode(0x4e00 + index)
    pages.push(
      `<!-- Page ${index + 1} -->`,
      '',
      'PAPER ZHU RESOURCE BOOK 2026 ' + (index + 1) + '/600',
      '    这是一段带缩进的正文内容' + tag + '   ，用来验证大文档清洗性能。',
      '更新发' + tag,
      '布' + tag,
      '',
      '|  A  |  B  |',
      '|-----|-----|',
      `|  ${index}  |  ${index + 1}  |`,
      '',
      '- 3 -'
    )
  }
  const large = pages.join('\n')
  const started = Date.now()
  const cleaned = cleanPdfMarkdown(large)
  const elapsed = Date.now() - started
  assert.ok(elapsed < 4000, `large cleanup took ${elapsed}ms`)
  assert.ok(!cleaned.includes('PAPER ZHU RESOURCE BOOK'))
  const firstTag = String.fromCharCode(0x4e00)
  assert.ok(cleaned.includes('更新发' + firstTag + '布' + firstTag))
  assert.equal(cleanPdfMarkdown(cleaned), cleaned)

  const adversarial = [
    '  - 1 -',
    `start ${' '.repeat(50000)} end`,
    `${']( '.repeat(20000)}`,
    `${'` '.repeat(20000)}`,
    `  ${'中文'.repeat(20000)}`,
    '  end'
  ].join('\n')
  const adversarialStarted = Date.now()
  const cleanedAdversarial = cleanPdfMarkdown(adversarial)
  const adversarialElapsed = Date.now() - adversarialStarted
  assert.ok(adversarialElapsed < 2000, `adversarial cleanup took ${adversarialElapsed}ms`)
  assert.ok(cleanedAdversarial.includes('start end'))
})

test('parser-worker returns pending_transcribe when cleanup leaves only page markers', () => {
  const pdf = pageNumberOnlyPdfBytes()
  const parsed = parseJobSync({ fileName: 'numbers.pdf', mime: 'application/pdf', ext: 'pdf', bytes: pdf })
  assert.equal(parsed.status, 'pending_transcribe')
  assert.equal(parsed.kind, 'pdf')
  assert.equal(parsed.content, '')
  assert.equal(parsed.pageCount, 2)
  assert.deepEqual(parsed.pagesNeedingOcr, [1, 2])

  assert.equal(hasPdfVisibleContent('<!-- Page 1 -->\n\n<!-- page: 2 -->'), false)
  assert.equal(hasPdfVisibleContent('<!-- Page 1 -->\n\n正文'), true)
  assert.equal(hasPdfVisibleContent(''), false)
})

test('PDF chunker ignores page markers inside fenced code', () => {
  const markdown = [
    '<!-- Page 1 -->',
    '',
    '## 标题',
    '',
    '```html',
    '<!-- Page 2 -->',
    '',
    '<p>示例</p>',
    '```',
    '',
    '正文内容足够长一些用于保持一个块。'
  ].join('\n')
  const result = chunkDocument({ title: 'PDF', fileName: 'doc.pdf', content: markdown })
  assert.equal(result.chunks.length, 1)
  assert.equal(result.chunks[0]?.page_no, 1)
  assert.equal(result.chunks[0]?.section_title, '标题')
  assert.equal(result.toc.length, 1)
  assert.equal(result.toc[0]?.title, '标题')
  assert.ok(result.chunks.every((chunk) => chunk.page_no !== 2))
  assert.ok(result.chunks[0]?.content.includes('<!-- Page 2 -->'))

  const nonPdf = ['```html', '<!-- Page 2 -->', '```', '', '正文'].join('\n')
  const normal = chunkDocument({ title: 'Doc', content: nonPdf })
  assert.equal(normal.chunks.length, 1)
  assert.equal(normal.chunks[0]?.page_no, null)
})

test('parser-worker enables page markers, cleans PDF markdown and serializes cleaned content', async () => {
  const pdf = syntheticMultiPagePdf()
  const job = { fileName: 'manual.pdf', mime: 'application/pdf', ext: 'pdf', bytes: pdf }
  const syncParsed = parseJobSync(job)
  assert.equal(syncParsed.status, 'completed')
  assert.equal(syncParsed.kind, 'pdf')
  assert.equal(syncParsed.pdfType, 'TextBased')
  assert.equal(syncParsed.pageCount, 3)
  assert.ok(syncParsed.content.includes('<!-- Page 1 -->'))
  assert.ok(syncParsed.content.includes('<!-- Page 2 -->'))
  assert.ok(syncParsed.content.includes('<!-- Page 3 -->'))
  assert.ok(syncParsed.content.includes('Alpha body text'))
  assert.ok(syncParsed.content.includes('Beta body text'))
  assert.ok(syncParsed.content.includes('Gamma body text'))
  assert.ok(!syncParsed.content.includes('PAPER ZHU RESOURCE BOOK'))
  assert.ok(syncParsed.content.includes('## Links'))
  assert.ok(syncParsed.content.includes('https://example.com/docs(intro)'))

  const asyncParsed = await parseJob(job)
  assert.equal(asyncParsed.status, 'completed')
  assert.equal(asyncParsed.content, syncParsed.content)

  const pool = createParserPool({ concurrency: 1 })
  try {
    const pooled = await pool.parse(job)
    assert.equal(pooled.status, 'completed')
    assert.equal(pooled.content, syncParsed.content)
  } finally {
    await pool.dispose()
  }
})

function assertPdfChunkInvariants(result, maxChars, source) {
  assert.equal(result.charCount, countChars(source))
  for (const chunk of result.chunks) {
    assert.equal(chunk.char_count, countChars(chunk.content))
    assert.ok(chunk.char_count <= maxChars, `chunk too large: ${chunk.char_count} > ${maxChars}`)
    assert.ok(chunk.content.trim() !== '')
    assert.ok(!chunk.content.includes('<!-- Page'))
  }
  for (const entry of result.toc) {
    assert.ok(entry.start_chunk_index >= 0)
    assert.ok(entry.end_chunk_index >= entry.start_chunk_index)
    assert.ok(entry.end_chunk_index < result.chunks.length)
    assert.ok(entry.level >= 1)
    assert.ok(!entry.title.includes('##'))
    assert.ok(!entry.heading_path.includes('##'))
  }
}

test('PDF chunker merges consecutive short same-page cover blocks and keeps heading metadata clean', () => {
  const markdown = [
    '<!-- Page 1 -->',
    '',
    '## 资源导航 / INDEX ## 关注 Paper 朱',
    '',
    'INDEX',
    '',
    '## 资源',
    '',
    '创作者的灵感宝库',
    '',
    '## 封面',
    '',
    '短说明',
    '',
    '<!-- Page 2 -->',
    '',
    '## 第二章',
    '',
    '这里是第二章的正文内容，包含足够多的文字来避免被当成短块合并，确保第二页内容独立成块。'
  ].join('\n')
  const result = chunkDocument({
    title: '手册',
    fileName: 'Paper朱_二次元创作者资源手册.PDF',
    content: markdown,
    docDate: '2026-12-22',
    maxChars: 512
  })
  assertPdfChunkInvariants(result, 512, markdown)
  assert.equal(result.chunks.length, 2)
  const first = result.chunks[0]
  assert.equal(first.page_no, 1)
  assert.ok(first.content.includes('INDEX'))
  assert.ok(first.content.includes('创作者的灵感宝库'))
  assert.ok(first.content.includes('短说明'))
  assert.ok(!first.content.includes('这里是第二章'))
  const second = result.chunks[1]
  assert.equal(second.page_no, 2)
  assert.ok(second.content.includes('这里是第二章的正文内容'))
  assert.ok(!second.section_title.includes('##'))
  const titles = result.toc.map((entry) => entry.title)
  assert.ok(titles.includes('资源导航 / INDEX 关注 Paper 朱'))
  assert.ok(titles.includes('第二章'))
  assert.ok(result.toc.some((entry) => entry.start_chunk_index === 0 && entry.end_chunk_index === 0))
  const secondToc = result.toc.find((entry) => entry.title === '第二章')
  assert.ok(secondToc !== undefined)
  assert.equal(secondToc.start_chunk_index, 1)
  assert.equal(secondToc.end_chunk_index, 1)
})

test('PDF chunker detects content page markers and never merges across pages', () => {
  const markdown = ['<!-- Page 1 -->', '', '短内容', '', '<!-- Page 2 -->', '', '也短'].join('\n')
  const result = chunkDocument({ title: 'PDF', content: markdown })
  assert.equal(result.chunks.length, 2)
  assert.equal(result.chunks[0]?.content, '短内容')
  assert.equal(result.chunks[1]?.content, '也短')
  assert.equal(result.chunks[0]?.page_no, 1)
  assert.equal(result.chunks[1]?.page_no, 2)

  const singlePage = ['<!-- page: 4 -->', '', '## 标题', '', '简短正文'].join('\n')
  const single = chunkDocument({ title: 'PDF', content: singlePage })
  assert.equal(single.chunks.length, 1)
  assert.equal(single.chunks[0]?.page_no, 4)
  assert.equal(single.chunks[0]?.content, '简短正文')
  assert.equal(single.chunks[0]?.section_title, '标题')
})

test('PDF chunker sanitizes headings, demotes noise headings and leaves normal markdown unchanged', () => {
  const markdown = [
    '<!-- Page 1 -->',
    '',
    '## 资源导航 / INDEX ## 关注 Paper 朱',
    '',
    '一个足够长的段落内容，用于确认标题清洗不会影响正文内容。',
    '',
    '## 28 03 06',
    '',
    '`### code remains`'
  ].join('\n')
  const result = chunkDocument({ title: 'PDF', fileName: 'doc.pdf', content: markdown })
  assertPdfChunkInvariants(result, 512, markdown)
  const titles = result.toc.map((entry) => entry.title)
  assert.ok(titles.includes('资源导航 / INDEX 关注 Paper 朱'))
  assert.ok(!titles.some((title) => title.includes('##')))
  assert.ok(!titles.some((title) => title.includes('28 03 06')))
  assert.ok(result.chunks.every((chunk) => !chunk.section_title.includes('##')))
  assert.ok(result.chunks.every((chunk) => !chunk.heading_path.includes('##')))
  assert.ok(result.chunks.some((chunk) => chunk.content.includes('28 03 06')))

  const normal = ['# Chapter One', '', 'First paragraph.', '', '## Section A', '', 'Second paragraph.'].join('\n')
  const baseline = chunkDocument({ title: 'Notes', docDate: '2026-12-22', content: normal })
  const withMarkdownName = chunkDocument({ title: 'Notes', docDate: '2026-12-22', fileName: 'NOTES.md', content: normal })
  assert.deepEqual(withMarkdownName, baseline)
  assert.equal(baseline.chunks.length, 2)
})

test('PDF chunker preserves maxChars invariants when merging short blocks', () => {
  const markdown = [
    '<!-- Page 1 -->',
    '',
    '## A',
    '',
    '短一',
    '',
    '## B',
    '',
    '短二',
    '',
    '## C',
    '',
    '短三',
    '',
    '<!-- Page 2 -->',
    '',
    '长段落'.repeat(20)
  ].join('\n')
  const result = chunkDocument({ title: 'PDF', fileName: 'small.pdf', content: markdown, maxChars: 80 })
  assertPdfChunkInvariants(result, 80, markdown)
  assert.ok(result.chunks.length >= 1)
  assert.ok(result.chunks.some((chunk) => chunk.page_no === 2))
  const joinedContent = result.chunks.map((chunk) => chunk.content).join('\n')
  for (const piece of ['短一', '短二', '短三']) assert.ok(joinedContent.includes(piece))
})
