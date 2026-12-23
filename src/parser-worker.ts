/**
 * Cross-platform worker_threads parser.
 *
 * Tier 1 (pure JS): .md / .txt / .csv / .json / .yaml / .html / source code.
 * Tier 2 (pure JS ZIP + XML with Zip-Bomb guard): .docx / .xlsx / .pptx / .xmind.
 * Tier 3 (PDF / images): pdf-inspector WASM for text PDFs; scanned PDFs and
 * images are marked `pending_transcribe`. Legacy OLE2 .xls/.ppt parse
 * synchronously via CFB/BIFF8 and PPT record streams; .doc and the extra
 * document formats (epub/odt/ods/odp/rtf/mm/opml/srt/vtt/ass/lrc/eml/ics/ipynb)
 * parse through async `parseJob` using word-extractor and parser-extra.
 *
 * All embedding / VLM calls stay on the main thread — this worker never touches
 * `ctx.chatluna`. Tier-2/3 and legacy binary jobs run in a small reusable worker
 * pool bounded by concurrency (default 2). A hard timeout (30s normal / 180s OCR
 * or PDF) retires only the wedged worker via `worker.terminate()`.
 */

import { parentPort, isMainThread, Worker, type MessagePort } from 'node:worker_threads'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { inflateSync } from 'node:zlib'
import type { PdfProcessResult, ProcessOptions } from '@firecrawl/pdf-inspector-wasm'
import { cleanPdfMarkdown, hasPdfVisibleContent } from './pdf-cleanup.ts'
import {
  decodeTextBytes,
  detectMagic,
  extensionOf,
  extractZipEntry,
  fileTypeOfExtension,
  looksLikeMarkupDocument,
  looksLikeRtfBytes,
  mimeForExtension,
  readZipDirectory,
  SecurityError
} from './security.ts'
import type {
  KbDocKind,
  KbDocStatus,
  KbParseJob,
  KbParseWorkerRequest,
  KbParseWorkerResponse,
  ParsedDocument
} from './types.ts'
import { isRecord, readField, stringField } from './unknown.ts'

export const DEFAULT_WORKER_CONCURRENCY = 2
export const DEFAULT_PARSE_TIMEOUT_MS = 30_000
export const DEFAULT_OCR_TIMEOUT_MS = 180_000
export const DEFAULT_WORKER_IDLE_MS = 60_000
export const MAX_PENDING_JOBS = 64
export const MAX_PDF_STREAM_BYTES = 8 * 1024 * 1024
export const MAX_PDF_TOTAL_INFLATED_BYTES = 32 * 1024 * 1024
const MAX_ZIP_TOTAL_EXTRACTED_BYTES = 50 * 1024 * 1024
const SHEET_MAX_COLUMNS = 512
const SHEET_MAX_ROWS = 50_000
const SHEET_MAX_CELLS = 200_000
const WORKER_RESOURCE_LIMITS = { maxOldGenerationSizeMb: 384, maxYoungGenerationSizeMb: 48, stackSizeMb: 8 }

const nodeRequire = createRequire(import.meta.url)
const utf16leDecoder = new TextDecoder('utf-16le')
const latin1Decoder = new TextDecoder('windows-1252')

export class ParserError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ParserError'
    this.code = code
  }
}

function resolveExt(job: KbParseJob): string {
  return (job.ext || extensionOf(job.fileName)).replace(/^\./u, '').toLowerCase()
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  mdash: '\u2014',
  ndash: '\u2013',
  hellip: '\u2026',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  laquo: '\u00ab',
  raquo: '\u00bb',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  bull: '\u2022',
  middot: '\u00b7',
  deg: '\u00b0',
  plusmn: '\u00b1',
  times: '\u00d7',
  divide: '\u00f7',
  euro: '\u20ac',
  pound: '\u00a3',
  yen: '\u00a5',
  cent: '\u00a2',
  sect: '\u00a7',
  para: '\u00b6',
  larr: '\u2190',
  rarr: '\u2192',
  uarr: '\u2191',
  darr: '\u2193'
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/giu, ' ')
    .replace(/&lt;/giu, '<')
    .replace(/&gt;/giu, '>')
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'")
    .replace(/&#x([0-9a-f]+);/giu, (_match, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);/gu, (_match, decimal: string) => {
      const code = Number.parseInt(decimal, 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&([a-z][a-z0-9]+);/giu, (match, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? match)
    .replace(/&amp;/giu, '&')
}

function restorePlaceholders(text: string, blocks: readonly string[]): string {
  if (blocks.length === 0) return text
  return text.replace(/\uE000(\d+)\uE001/gu, (match, index: string) => blocks[Number(index)] ?? match)
}

const HTML_SKIP_TAGS: Readonly<Record<string, true>> = {
  script: true,
  style: true,
  noscript: true,
  template: true,
  svg: true,
  iframe: true,
  form: true,
  nav: true,
  aside: true,
  footer: true,
  header: true
}
const HTML_SKIP_ROLES: Readonly<Record<string, true>> = {
  navigation: true,
  banner: true,
  contentinfo: true
}
const HTML_VOID_TAGS: Readonly<Record<string, true>> = {
  area: true,
  base: true,
  br: true,
  col: true,
  embed: true,
  hr: true,
  img: true,
  input: true,
  link: true,
  meta: true,
  param: true,
  source: true,
  track: true,
  wbr: true
}

function shouldSkipHtmlElement(tagName: string, attrs: string): boolean {
  if (HTML_SKIP_TAGS[tagName] === true) return true
  const roleMatch = /\brole\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu.exec(attrs)
  if (roleMatch !== null) {
    const role = (roleMatch[1] ?? roleMatch[2] ?? roleMatch[3] ?? '').trim().toLowerCase()
    if (HTML_SKIP_ROLES[role] === true) return true
  }
  const hiddenMatch = /\baria-hidden\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu.exec(attrs)
  if (hiddenMatch !== null) {
    const hidden = (hiddenMatch[1] ?? hiddenMatch[2] ?? hiddenMatch[3] ?? '').trim().toLowerCase()
    if (hidden === 'true' || hidden === '1') return true
  }
  return false
}

const ASCII_UPPER_A = 0x41
const ASCII_UPPER_Z = 0x5a
const ASCII_LOWER_OFFSET = 0x20

function asciiLower(text: string): string {
  let changed = false
  const parts: string[] = []
  let start = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= ASCII_UPPER_A && code <= ASCII_UPPER_Z) {
      parts.push(text.slice(start, index))
      parts.push(String.fromCharCode(code + ASCII_LOWER_OFFSET))
      start = index + 1
      changed = true
    }
  }
  if (!changed) return text
  parts.push(text.slice(start))
  return parts.join('')
}

function isTagNameChar(code: number): boolean {
  return (code >= ASCII_UPPER_A && code <= ASCII_UPPER_Z) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x3a ||
    code === 0x5f ||
    code === 0x2d ||
    code === 0x2e
}

function findTagEnd(html: string, start: number): number {
  let quote = 0
  for (let index = start + 1; index < html.length; index += 1) {
    const code = html.charCodeAt(index)
    if (quote !== 0) {
      if (code === quote) quote = 0
      continue
    }
    if (code === 0x22 || code === 0x27) {
      quote = code
      continue
    }
    if (code === 0x3e) return index
  }
  return -1
}

interface ParsedTag {
  closing: boolean
  name: string
  attrs: string
  selfClosing: boolean
}

function parseTag(raw: string): ParsedTag | undefined {
  let position = 1
  const closing = raw.charCodeAt(position) === 0x2f
  if (closing) position += 1
  const nameStart = position
  while (position < raw.length && isTagNameChar(raw.charCodeAt(position))) position += 1
  if (position === nameStart) return undefined
  const name = raw.slice(nameStart, position).toLowerCase()
  const end = raw.length - 1
  const selfClosing = raw.charCodeAt(end - 1) === 0x2f
  const attrsEnd = selfClosing ? end - 1 : end
  const attrs = position < attrsEnd ? raw.slice(position, attrsEnd) : ''
  return { closing, name, attrs, selfClosing }
}

function isTagBoundary(code: number): boolean {
  return Number.isNaN(code) ||
    code === 0x3e ||
    code === 0x2f ||
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d
}

function findTagStart(lowerHtml: string, tagName: string, from: number, closing: boolean): number {
  const needle = closing ? `</${tagName}` : `<${tagName}`
  let position = from
  while (position < lowerHtml.length) {
    const found = lowerHtml.indexOf(needle, position)
    if (found === -1) return -1
    if (isTagBoundary(lowerHtml.charCodeAt(found + needle.length))) return found
    position = found + 1
  }
  return -1
}

function extractTagBlocks(html: string, tagName: string, transform: (inner: string) => string): string {
  const lower = asciiLower(html)
  const parts: string[] = []
  let pos = 0
  while (pos < html.length) {
    const open = findTagStart(lower, tagName, pos, false)
    if (open === -1) {
      parts.push(html.slice(pos))
      break
    }
    const openEnd = findTagEnd(html, open)
    if (openEnd === -1) {
      parts.push(html.slice(pos))
      break
    }
    const openTag = parseTag(html.slice(open, openEnd + 1))
    if (openTag?.selfClosing === true) {
      parts.push(html.slice(pos, open))
      pos = openEnd + 1
      continue
    }
    const close = findTagStart(lower, tagName, openEnd + 1, true)
    if (close === -1) {
      parts.push(html.slice(pos))
      break
    }
    const closeEnd = findTagEnd(html, close)
    if (closeEnd === -1) {
      parts.push(html.slice(pos))
      break
    }
    parts.push(html.slice(pos, open))
    parts.push(transform(html.slice(openEnd + 1, close)))
    pos = closeEnd + 1
  }
  return parts.join('')
}

function stripTagsLinear(html: string, breakText: string): string {
  const parts: string[] = []
  let pos = 0
  let last = 0
  while (pos < html.length) {
    const lt = html.indexOf('<', pos)
    if (lt === -1) {
      parts.push(html.slice(last))
      break
    }
    if (lt > last) parts.push(html.slice(last, lt))
    const gt = findTagEnd(html, lt)
    if (gt === -1) {
      parts.push(html.slice(lt))
      break
    }
    const raw = html.slice(lt, gt + 1)
    const tag = parseTag(raw)
    if (tag === undefined) parts.push(raw)
    else if (tag.name === 'br') parts.push(breakText)
    last = gt + 1
    pos = gt + 1
  }
  return parts.join('')
}

function collectTagInners(xml: string, tagName: string): string[] {
  const lower = asciiLower(xml)
  const result: string[] = []
  let pos = 0
  while (pos < xml.length) {
    const open = findTagStart(lower, tagName, pos, false)
    if (open === -1) break
    const openEnd = findTagEnd(xml, open)
    if (openEnd === -1) break
    const openTag = parseTag(xml.slice(open, openEnd + 1))
    if (openTag?.selfClosing === true) {
      pos = openEnd + 1
      continue
    }
    const close = findTagStart(lower, tagName, openEnd + 1, true)
    if (close === -1) break
    const closeEnd = findTagEnd(xml, close)
    if (closeEnd === -1) break
    result.push(xml.slice(openEnd + 1, close))
    pos = closeEnd + 1
  }
  return result
}

function collectHtmlCells(rowHtml: string): string[] {
  const lower = asciiLower(rowHtml)
  const cells: string[] = []
  let tdNext = findTagStart(lower, 'td', 0, false)
  let thNext = findTagStart(lower, 'th', 0, false)
  while (tdNext !== -1 || thNext !== -1) {
    let open = -1
    let tagName = 'td'
    if (tdNext !== -1 && (thNext === -1 || tdNext < thNext)) {
      open = tdNext
      tagName = 'td'
    } else if (thNext !== -1) {
      open = thNext
      tagName = 'th'
    }
    if (open === -1) break
    const openEnd = findTagEnd(rowHtml, open)
    if (openEnd === -1) break
    const close = findTagStart(lower, tagName, openEnd + 1, true)
    if (close === -1) break
    const closeEnd = findTagEnd(rowHtml, close)
    if (closeEnd === -1) break
    const cellHtml = rowHtml.slice(openEnd + 1, close)
    cells.push(decodeEntities(stripTagsLinear(cellHtml, ' ')))
    const nextPos = closeEnd + 1
    if (tdNext !== -1 && tdNext < nextPos) tdNext = findTagStart(lower, 'td', nextPos, false)
    if (thNext !== -1 && thNext < nextPos) thNext = findTagStart(lower, 'th', nextPos, false)
  }
  return cells
}

function extractTableRows(tableHtml: string): string[][] {
  const rows: string[][] = []
  for (const rowHtml of collectTagInners(tableHtml, 'tr')) {
    const cells = collectHtmlCells(rowHtml)
    if (cells.length > 0) rows.push(cells)
  }
  return rows
}

const HTML_BLOCK_TAGS: Readonly<Record<string, true>> = {
  p: true,
  div: true,
  section: true,
  article: true,
  blockquote: true,
  ul: true,
  ol: true,
  dl: true,
  dt: true,
  dd: true,
  tr: true,
  table: true,
  main: true,
  figure: true,
  figcaption: true,
  pre: true
}

function headingLevel(tagName: string): number | undefined {
  if (tagName.length !== 2 || tagName.charCodeAt(0) !== 0x68) return undefined
  const level = tagName.charCodeAt(1) - 0x30
  return level >= 1 && level <= 6 ? level : undefined
}

function renderHtmlTags(html: string): string {
  const parts: string[] = []
  let pos = 0
  let last = 0
  while (pos < html.length) {
    const lt = html.indexOf('<', pos)
    if (lt === -1) {
      parts.push(html.slice(last))
      break
    }
    if (lt > last) parts.push(html.slice(last, lt))
    const gt = findTagEnd(html, lt)
    if (gt === -1) {
      parts.push(html.slice(lt))
      break
    }
    const raw = html.slice(lt, gt + 1)
    const tag = parseTag(raw)
    if (tag === undefined) {
      parts.push('<')
      last = lt + 1
      pos = lt + 1
      continue
    }
    const level = headingLevel(tag.name)
    if (level !== undefined) {
      parts.push(tag.closing ? '\n\n' : `\n\n${'#'.repeat(level)} `)
    } else if (tag.name === 'li') {
      parts.push(tag.closing ? '\n' : '\n- ')
    } else if (tag.name === 'br' || tag.name === 'hr') {
      parts.push('\n')
    } else if (!tag.closing && (tag.name === 'td' || tag.name === 'th')) {
      parts.push(' ')
    } else if (HTML_BLOCK_TAGS[tag.name] === true) {
      parts.push('\n')
    }
    last = gt + 1
    pos = gt + 1
  }
  return parts.join('')
}

function stripHiddenHtml(html: string): string {
  const out: string[] = []
  let last = 0
  let pos = 0
  let skipTag: string | undefined
  let skipDepth = 0
  while (pos < html.length) {
    const lt = html.indexOf('<', pos)
    if (lt === -1) {
      if (skipTag === undefined && last < html.length) out.push(html.slice(last))
      break
    }
    if (skipTag === undefined && lt > last) out.push(html.slice(last, lt))
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4)
      pos = end === -1 ? html.length : end + 3
      last = pos
      continue
    }
    if (html.startsWith('<![CDATA[', lt)) {
      const end = html.indexOf(']]>', lt + 9)
      pos = end === -1 ? html.length : end + 3
      last = pos
      continue
    }
    const nextCode = html.charCodeAt(lt + 1)
    if (nextCode === 0x21 || nextCode === 0x3f) {
      const piEnd = nextCode === 0x3f ? html.indexOf('?>', lt + 2) : -1
      let end = piEnd === -1 ? html.indexOf('>', lt + 2) : piEnd + 1
      if (end === -1) end = html.length
      else if (html.charCodeAt(end) === 0x3e) end += 1
      pos = end
      last = pos
      continue
    }
    const gt = findTagEnd(html, lt)
    if (gt === -1) {
      if (skipTag === undefined) out.push(html.slice(lt))
      break
    }
    const raw = html.slice(lt, gt + 1)
    const tag = parseTag(raw)
    if (tag === undefined) {
      if (skipTag === undefined) out.push(raw)
      pos = gt + 1
      last = pos
      continue
    }
    const selfClosing = tag.selfClosing || HTML_VOID_TAGS[tag.name] === true
    if (skipTag !== undefined) {
      if (tag.name === skipTag && !selfClosing) {
        if (tag.closing) skipDepth -= 1
        else skipDepth += 1
      }
      if (skipDepth <= 0) skipTag = undefined
      pos = gt + 1
      last = pos
      continue
    }
    if (!tag.closing && shouldSkipHtmlElement(tag.name, tag.attrs)) {
      if (!selfClosing) {
        skipTag = tag.name
        skipDepth = 1
      }
      pos = gt + 1
      last = pos
      continue
    }
    out.push(raw)
    pos = gt + 1
    last = pos
  }
  return out.join('')
}

function boundedTableRows(rows: readonly (readonly string[])[], maxCells: number): readonly (readonly string[])[] {
  if (rows.length === 0 || maxCells <= 0) return []
  let columns = 0
  for (const row of rows) {
    if (row.length > columns) columns = row.length
  }
  if (columns === 0) return []
  const maxRows = Math.max(1, Math.floor(maxCells / columns))
  const limitedRows = rows.length > maxRows ? rows.slice(0, maxRows) : rows
  let limitedColumns = 0
  for (const row of limitedRows) {
    if (row.length > limitedColumns) limitedColumns = row.length
  }
  if (limitedColumns === 0) return []
  const maxColumns = Math.max(1, Math.floor(maxCells / Math.max(1, limitedRows.length)))
  if (limitedColumns <= maxColumns) return limitedRows
  return limitedRows.map((row) => row.slice(0, maxColumns))
}

function rowsToMarkdownTable(rows: readonly (readonly string[])[]): string {
  const nonEmpty = rows.filter((row) => row.some((cell) => cell.trim() !== ''))
  if (nonEmpty.length === 0) return ''
  let columns = 1
  for (const row of nonEmpty) {
    if (row.length > columns) columns = row.length
  }
  const formatRow = (row: readonly string[]): string => {
    const cells: string[] = []
    for (let index = 0; index < columns; index += 1) {
      const value = (row[index] ?? '').replace(/\s+/gu, ' ').replace(/\|/gu, '\\|').trim()
      cells.push(value)
    }
    return `| ${cells.join(' | ')} |`
  }
  const lines = [
    formatRow(nonEmpty[0] ?? []),
    `| ${Array.from({ length: columns }, () => '---').join(' | ')} |`
  ]
  for (let index = 1; index < nonEmpty.length; index += 1) {
    const row = nonEmpty[index]
    if (row !== undefined) lines.push(formatRow(row))
  }
  return lines.join('\n')
}

function htmlToText(html: string): string {
  const cleaned = stripHiddenHtml(html)
  const blocks: string[] = []
  const storeBlock = (text: string): string => {
    const token = `\uE000${blocks.length}\uE001`
    blocks.push(text)
    return token
  }
  let working = extractTagBlocks(cleaned, 'table', (inner) => {
    const table = rowsToMarkdownTable(boundedTableRows(extractTableRows(inner), SHEET_MAX_CELLS))
    return table === '' ? '' : `\n\n${storeBlock(table)}\n\n`
  })
  working = extractTagBlocks(working, 'pre', (inner) => {
    const code = decodeEntities(stripTagsLinear(inner, '\n'))
      .replace(/\r\n?/gu, '\n')
      .replace(/^\n+|\n+$/gu, '')
    if (code.trim() === '') return ''
    const fence = code.includes('```') ? '````' : '```'
    return `\n\n${storeBlock(`${fence}\n${code}\n${fence}`)}\n\n`
  })
  working = extractTagBlocks(working, 'code', (inner) => {
    const code = decodeEntities(stripTagsLinear(inner, ' ')).replace(/\s+/gu, ' ').trim()
    return code === '' ? '' : storeBlock(`\`${code}\``)
  })
  const rendered = renderHtmlTags(working)
  const normalized = decodeEntities(rendered)
    .replace(/\r\n?/gu, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/gu, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .replace(/\n{2,}(?=- )/gu, '\n')
    .trim()
  return restorePlaceholders(normalized, blocks).trim()
}

const HTML_EXTS: Readonly<Record<string, true>> = { html: true, htm: true, mhtml: true, mht: true }

function parseTier1(job: KbParseJob): ParsedDocument {
  const ext = resolveExt(job)
  const raw = decodeTextBytes(job.bytes).replace(/\r\n?/gu, '\n')
  const content = HTML_EXTS[ext] === true ? htmlToText(raw) : raw
  return {
    status: 'completed',
    kind: 'text',
    mime: job.mime || mimeForExtension(ext),
    content
  }
}

function finishTextDocument(content: string, mime: string, ext: string): ParsedDocument {
  const cleaned = content.replace(/\n{3,}/gu, '\n\n').trim()
  if (cleaned === '') {
    return {
      status: 'failed',
      kind: 'text',
      mime,
      content: '',
      errorMessage: `no extractable text found in ${ext}`
    }
  }
  return { status: 'completed', kind: 'text', mime, content: cleaned }
}

function extractXmlTags(xml: string, tags: readonly string[]): string {
  const escaped = tags.map((tag) => tag.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|')
  const pattern = new RegExp(`<(${escaped})(?:\\s[^>]*)?>([\\s\\S]*?)</\\1>`, 'giu')
  const out: string[] = []
  for (const match of xml.matchAll(pattern)) {
    const inner = (match[2] ?? '').replace(/<[^>]+>/gu, '')
    const text = decodeEntities(inner).trim()
    if (text !== '') out.push(text)
  }
  return out.join('\n')
}

// ---- modern Office (ZIP + XML) -------------------------------------------

function docxParagraphText(inner: string): string {
  const lower = asciiLower(inner)
  const runs: string[] = []
  let pos = 0
  while (pos < inner.length) {
    const lt = inner.indexOf('<', pos)
    if (lt === -1) break
    const gt = findTagEnd(inner, lt)
    if (gt === -1) break
    const tag = parseTag(inner.slice(lt, gt + 1))
    if (tag === undefined || tag.closing) {
      pos = gt + 1
      continue
    }
    if (tag.name === 'w:tab') {
      runs.push('\t')
      pos = gt + 1
      continue
    }
    if (tag.name === 'w:br' || tag.name === 'w:cr') {
      runs.push('\n')
      pos = gt + 1
      continue
    }
    if (tag.name === 'w:t') {
      if (tag.selfClosing) {
        pos = gt + 1
        continue
      }
      const close = findTagStart(lower, 'w:t', gt + 1, true)
      if (close === -1) break
      const closeEnd = findTagEnd(inner, close)
      if (closeEnd === -1) break
      runs.push(decodeEntities(inner.slice(gt + 1, close)))
      pos = closeEnd + 1
      continue
    }
    pos = gt + 1
  }
  return runs.join('').replace(/[ \t]+/gu, ' ').trim()
}

function docxHeadingLevel(inner: string): number | undefined {
  const styleMatch = /<w:pStyle\b[^>]*\bw:val="([^"]*)"/iu.exec(inner)
  if (styleMatch !== null) {
    const level = /^heading\s*([1-6])$/iu.exec((styleMatch[1] ?? '').trim())
    if (level !== null) return Number(level[1])
  }
  const outlineMatch = /<w:outlineLvl\b[^>]*\bw:val="(\d+)"/iu.exec(inner)
  if (outlineMatch !== null) {
    const value = Number(outlineMatch[1])
    if (Number.isInteger(value) && value >= 0 && value <= 5) return value + 1
  }
  return undefined
}

function docxTableToMarkdown(tableXml: string): string {
  const rows: string[][] = []
  for (const rowXml of collectTagInners(tableXml, 'w:tr')) {
    const cells: string[] = []
    for (const cellXml of collectTagInners(rowXml, 'w:tc')) {
      const paragraphs = collectTagInners(cellXml, 'w:p')
        .map((paragraph) => docxParagraphText(paragraph))
        .filter((text) => text !== '')
      cells.push(paragraphs.length > 0 ? paragraphs.join(' ') : docxParagraphText(cellXml))
    }
    if (cells.length > 0) rows.push(cells)
  }
  return rowsToMarkdownTable(boundedTableRows(rows, SHEET_MAX_CELLS))
}

function removeXmlTagBlocks(xml: string, tagName: string): string {
  const lower = asciiLower(xml)
  const parts: string[] = []
  let pos = 0
  while (pos < xml.length) {
    const open = findTagStart(lower, tagName, pos, false)
    if (open === -1) {
      parts.push(xml.slice(pos))
      break
    }
    const openEnd = findTagEnd(xml, open)
    if (openEnd === -1) {
      parts.push(xml.slice(pos))
      break
    }
    const openTag = parseTag(xml.slice(open, openEnd + 1))
    if (openTag?.selfClosing === true) {
      parts.push(xml.slice(pos, open))
      pos = openEnd + 1
      continue
    }
    const close = findTagStart(lower, tagName, openEnd + 1, true)
    if (close === -1) {
      parts.push(xml.slice(pos, open))
      pos = xml.length
      break
    }
    const closeEnd = findTagEnd(xml, close)
    if (closeEnd === -1) {
      parts.push(xml.slice(pos, open))
      pos = xml.length
      break
    }
    parts.push(xml.slice(pos, open))
    pos = closeEnd + 1
  }
  return parts.join('')
}

function docxText(xml: string): string {
  const blocks: string[] = []
  let cleaned = removeXmlTagBlocks(xml, 'w:del')
  cleaned = removeXmlTagBlocks(cleaned, 'w:delText')
  cleaned = removeXmlTagBlocks(cleaned, 'w:instrText')
  cleaned = extractTagBlocks(cleaned, 'w:tbl', (tableXml) => {
    const markdown = docxTableToMarkdown(tableXml)
    if (markdown === '') return ''
    const token = `\uE000${blocks.length}\uE001`
    blocks.push(markdown)
    return `\n\n${token}\n\n`
  })
  const lines: string[] = []
  const lower = asciiLower(cleaned)
  let pos = 0
  while (pos < cleaned.length) {
    const tokenIndex = cleaned.indexOf('\uE000', pos)
    const pOpen = findTagStart(lower, 'w:p', pos, false)
    if (tokenIndex !== -1 && (pOpen === -1 || tokenIndex < pOpen)) {
      const tokenEnd = cleaned.indexOf('\uE001', tokenIndex + 1)
      if (tokenEnd === -1) break
      const block = blocks[Number(cleaned.slice(tokenIndex + 1, tokenEnd))]
      if (block !== undefined) lines.push('', block, '')
      pos = tokenEnd + 1
      continue
    }
    if (pOpen === -1) break
    const openEnd = findTagEnd(cleaned, pOpen)
    if (openEnd === -1) break
    const openTag = parseTag(cleaned.slice(pOpen, openEnd + 1))
    if (openTag === undefined) {
      pos = openEnd + 1
      continue
    }
    if (openTag.selfClosing) {
      pos = openEnd + 1
      continue
    }
    const close = findTagStart(lower, 'w:p', openEnd + 1, true)
    if (close === -1) break
    const closeEnd = findTagEnd(cleaned, close)
    if (closeEnd === -1) break
    const inner = cleaned.slice(openEnd + 1, close)
    const text = docxParagraphText(inner)
    if (text !== '') {
      const level = docxHeadingLevel(inner)
      if (level === undefined) lines.push(text)
      else lines.push('', `${'#'.repeat(level)} ${text}`, '')
    }
    pos = closeEnd + 1
  }
  return lines
    .join('\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/gu, ''))
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

function xlsxSharedStrings(xml: string): string[] {
  const stripped = xml.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/giu, '')
  const values: string[] = []
  for (const match of stripped.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/giu)) {
    values.push(extractXmlTags(match[1] ?? '', ['t']).replace(/\n/gu, ''))
  }
  return values
}

function xlsxColumnIndex(ref: string | undefined): number | undefined {
  if (ref === undefined) return undefined
  const letters = /^([A-Za-z]+)/u.exec(ref)?.[1]
  if (letters === undefined || letters.length > 3) return undefined
  let index = 0
  for (let offset = 0; offset < letters.length; offset += 1) {
    const code = letters.charCodeAt(offset)
    const upper = code >= 0x61 && code <= 0x7a ? code - 0x20 : code
    if (upper < 0x41 || upper > 0x5a) return undefined
    index = index * 26 + (upper - 0x40)
    if (index > 16384) return undefined
  }
  return index - 1
}

function xlsxSheetRows(xml: string, shared: readonly string[]): string[][] {
  const rows: string[][] = []
  let processedRows = 0
  let totalCells = 0
  let slotBudget = 0
  for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/giu)) {
    if (processedRows >= SHEET_MAX_ROWS || totalCells >= SHEET_MAX_CELLS) break
    processedRows += 1
    const rowValues = new Map<number, string>()
    let nextCol = 0
    for (const cell of (rowMatch[1] ?? '').matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/giu)) {
      if (totalCells >= SHEET_MAX_CELLS) break
      const attrs = cell[1] ?? ''
      const body = cell[2] ?? ''
      const colRef = /\br="([^"]*)"/u.exec(attrs)?.[1]
      let colIndex: number
      if (colRef === undefined || colRef === '') {
        colIndex = nextCol
      } else {
        const parsed = xlsxColumnIndex(colRef)
        if (parsed === undefined || parsed < 0 || parsed >= SHEET_MAX_COLUMNS) continue
        colIndex = parsed
      }
      if (colIndex < 0 || colIndex >= SHEET_MAX_COLUMNS) continue
      nextCol = Math.min(colIndex + 1, SHEET_MAX_COLUMNS)
      const type = /\bt="([^"]*)"/u.exec(attrs)?.[1] ?? ''
      let value = ''
      if (type === 's') {
        const index = Number(extractXmlTags(body, ['v'])[0] ?? '')
        value = Number.isInteger(index) && index >= 0 ? (shared[index] ?? '') : ''
      } else if (type === 'inlineStr') {
        value = extractXmlTags(body, ['t']).replace(/\n/gu, ' ')
      } else {
        value = extractXmlTags(body, ['v']).replace(/\n/gu, ' ')
      }
      if (value === '') continue
      rowValues.set(colIndex, value)
      totalCells += 1
    }
    if (rowValues.size === 0) continue
    let rowWidth = 0
    for (const col of rowValues.keys()) {
      if (col + 1 > rowWidth) rowWidth = col + 1
    }
    if (slotBudget + rowWidth > SHEET_MAX_CELLS) break
    const row: string[] = []
    for (let col = 0; col < rowWidth; col += 1) row.push(rowValues.get(col) ?? '')
    rows.push(row)
    slotBudget += rowWidth
    if (rows.length >= SHEET_MAX_ROWS) break
  }
  return rows
}

interface XlsxSheetRef {
  path: string
  name: string
}

function normalizeXlsxTarget(target: string): string {
  const decoded = decodeEntities(target).replace(/\\/gu, '/')
  if (decoded.startsWith('/')) return decoded.replace(/^\/+/u, '').toLowerCase()
  const segments = ['xl', ...decoded.split('/')]
  const resolved: string[] = []
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      resolved.pop()
      continue
    }
    resolved.push(segment)
  }
  return resolved.join('/').toLowerCase()
}

function xlsxFallbackSheetName(path: string): string {
  const match = /sheet(\d+)\.xml$/u.exec(path)
  return match === null ? path : `Sheet${match[1]}`
}

function xlsxSheetRefs(workbookXml: string, relsXml: string): XlsxSheetRef[] {
  const targetsByRid = new Map<string, string>()
  for (const rel of relsXml.matchAll(/<Relationship\b[^>]*>/giu)) {
    const tag = rel[0]
    const id = /\bId="([^"]*)"/iu.exec(tag)?.[1]
    const target = /\bTarget="([^"]*)"/iu.exec(tag)?.[1]
    if (id !== undefined && target !== undefined) targetsByRid.set(id, normalizeXlsxTarget(target))
  }
  const refs: XlsxSheetRef[] = []
  for (const sheet of workbookXml.matchAll(/<sheet\b[^>]*>/giu)) {
    const tag = sheet[0]
    const name = decodeEntities(/\bname="([^"]*)"/iu.exec(tag)?.[1] ?? '').trim()
    const rid = /\br:id="([^"]*)"/iu.exec(tag)?.[1]
    const target = rid === undefined ? undefined : targetsByRid.get(rid)
    if (target !== undefined) refs.push({ path: target, name: name || xlsxFallbackSheetName(target) })
  }
  return refs
}

function pptxText(xml: string): string {
  return decodeEntities(
    xml
      .replace(/<\/a:p>/gu, '\n')
      .replace(/<a:br\s*\/?>/gu, '\n')
      .replace(/<[^>]+>/gu, '')
  )
    .replace(/[ \t]+/gu, ' ')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

function normalizePptxTarget(target: string): string {
  const decoded = decodeEntities(target).replace(/\\/gu, '/')
  const segments = decoded.startsWith('/')
    ? decoded.replace(/^\/+/u, '').split('/')
    : ['ppt', 'slides', ...decoded.split('/')]
  const resolved: string[] = []
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      resolved.pop()
      continue
    }
    resolved.push(segment)
  }
  return resolved.join('/').toLowerCase()
}

function collectXmindStrings(value: unknown, out: string[], depth: number): void {
  if (depth > 12) return
  if (typeof value === 'string') {
    const text = value.trim()
    if (text !== '') out.push(text)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectXmindStrings(item, out, depth + 1)
    return
  }
  if (!isRecord(value)) return
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'title' || key === 'notes' || key === 'plain' || key === 'content') {
      collectXmindStrings(entry, out, depth + 1)
    } else if (key === 'children' || key === 'attached' || key === 'topic' || key === 'rootTopic' || key === 'sheet' || key === 'sheets') {
      collectXmindStrings(entry, out, depth + 1)
    }
  }
}

function isRelevantZipEntry(ext: string, name: string): boolean {
  if (ext === 'docx') return name === 'word/document.xml' || /^word\/(?:header|footer)\d*\.xml$/u.test(name)
  if (ext === 'xlsx') {
    return name === 'xl/workbook.xml' ||
      name === 'xl/_rels/workbook.xml.rels' ||
      name === 'xl/sharedstrings.xml' ||
      /^xl\/worksheets\/sheet\d+\.xml$/u.test(name)
  }
  if (ext === 'pptx') {
    return /^ppt\/slides\/slide\d+\.xml$/u.test(name) ||
      /^ppt\/notesslides\/notesslide\d+\.xml$/u.test(name) ||
      /^ppt\/slides\/_rels\/slide\d+\.xml\.rels$/u.test(name)
  }
  if (ext === 'xmind') return name === 'content.json' || name === 'content.xml' || name === 'manifest.json'
  return false
}

function parseZipOffice(job: KbParseJob): ParsedDocument {
  const ext = resolveExt(job)
  const mime = job.mime || mimeForExtension(ext)
  const archive = readZipDirectory(job.bytes)
  const wanted = new Map<string, Uint8Array>()
  let actualBytes = 0
  for (const entry of archive.entries) {
    if (entry.isDirectory) continue
    const name = entry.name.toLowerCase()
    if (!isRelevantZipEntry(ext, name)) continue
    const data = extractZipEntry(job.bytes, entry)
    actualBytes += data.byteLength
    if (actualBytes > MAX_ZIP_TOTAL_EXTRACTED_BYTES) {
      throw new SecurityError('ZIP_BOMB', 'zip uncompressed size exceeds limit')
    }
    wanted.set(name, data)
  }

  let content = ''
  if (ext === 'docx') {
    const sections: string[] = []
    const headerNames = [...wanted.keys()]
      .filter((name) => /^word\/header\d*\.xml$/u.test(name))
      .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
    const footerNames = [...wanted.keys()]
      .filter((name) => /^word\/footer\d*\.xml$/u.test(name))
      .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
    for (const name of headerNames) {
      const data = wanted.get(name)
      if (data !== undefined) sections.push(docxText(decodeTextBytes(data)))
    }
    const documentXml = wanted.get('word/document.xml')
    if (documentXml !== undefined) sections.push(docxText(decodeTextBytes(documentXml)))
    for (const name of footerNames) {
      const data = wanted.get(name)
      if (data !== undefined) sections.push(docxText(decodeTextBytes(data)))
    }
    content = sections.filter((section) => section !== '').join('\n\n')
  } else if (ext === 'xlsx') {
    const sharedBytes = wanted.get('xl/sharedstrings.xml')
    const shared = sharedBytes === undefined ? [] : xlsxSharedStrings(decodeTextBytes(sharedBytes))
    const workbookBytes = wanted.get('xl/workbook.xml')
    const relsBytes = wanted.get('xl/_rels/workbook.xml.rels')
    const refs = workbookBytes !== undefined && relsBytes !== undefined
      ? xlsxSheetRefs(decodeTextBytes(workbookBytes), decodeTextBytes(relsBytes))
      : []
    const ordered: { name: string; path: string; data: Uint8Array }[] = []
    const used = new Set<string>()
    for (const ref of refs) {
      const data = wanted.get(ref.path)
      if (data === undefined) continue
      used.add(ref.path)
      ordered.push({ name: ref.name, path: ref.path, data })
    }
    const fallback = [...wanted.entries()]
      .filter(([path]) => /^xl\/worksheets\/sheet\d+\.xml$/u.test(path) && !used.has(path))
      .sort(([left], [right]) => left.localeCompare(right, undefined, { numeric: true }))
    for (const [path, data] of fallback) {
      ordered.push({ name: xlsxFallbackSheetName(path), path, data })
    }
    const sections: string[] = []
    for (const sheet of ordered) {
      const table = rowsToMarkdownTable(boundedTableRows(xlsxSheetRows(decodeTextBytes(sheet.data), shared), SHEET_MAX_CELLS))
      if (table !== '') sections.push(`## ${sheet.name}\n\n${table}`)
    }
    content = sections.join('\n\n')
  } else if (ext === 'pptx') {
    const slideEntries = [...wanted.entries()]
      .filter(([name]) => /^ppt\/slides\/slide\d+\.xml$/u.test(name))
      .sort(([left], [right]) => left.localeCompare(right, undefined, { numeric: true }))
    const slides: string[] = []
    for (const [slidePath, slideData] of slideEntries) {
      const slideNumber = /slide(\d+)\.xml$/u.exec(slidePath)?.[1] ?? ''
      const slideText = pptxText(decodeTextBytes(slideData))
      let notesPath: string | undefined
      const relsData = wanted.get(`ppt/slides/_rels/slide${slideNumber}.xml.rels`)
      if (relsData !== undefined) {
        const relsXml = decodeTextBytes(relsData)
        for (const rel of relsXml.matchAll(/<Relationship\b[^>]*>/giu)) {
          const tag = rel[0]
          const type = /\bType="([^"]*)"/iu.exec(tag)?.[1] ?? ''
          if (!/notesslide/iu.test(type)) continue
          const target = /\bTarget="([^"]*)"/iu.exec(tag)?.[1]
          if (target === undefined) continue
          const resolved = normalizePptxTarget(target)
          if (wanted.has(resolved)) {
            notesPath = resolved
            break
          }
        }
      }
      if (notesPath === undefined) {
        const numericNotes = `ppt/notesslides/notesslide${slideNumber}.xml`
        if (wanted.has(numericNotes)) notesPath = numericNotes
      }
      let notesText = ''
      if (notesPath !== undefined) {
        const notesData = wanted.get(notesPath)
        if (notesData !== undefined) notesText = pptxText(decodeTextBytes(notesData))
      }
      const parts: string[] = []
      if (slideText !== '') parts.push(slideText)
      if (notesText !== '') parts.push(`### 备注\n${notesText}`)
      if (parts.length > 0) slides.push(parts.join('\n\n'))
    }
    content = slides.join('\n\n')
  } else if (ext === 'xmind') {
    const jsonBytes = wanted.get('content.json')
    if (jsonBytes !== undefined) {
      const parsed: unknown = JSON.parse(decodeTextBytes(jsonBytes))
      const out: string[] = []
      collectXmindStrings(parsed, out, 0)
      content = out.join('\n')
    } else {
      const xmlBytes = wanted.get('content.xml')
      if (xmlBytes !== undefined) content = extractXmlTags(decodeTextBytes(xmlBytes), ['title', 'plain', 'content'])
    }
  }

  return finishTextDocument(content, mime, ext)
}

// ---- legacy Office (OLE2 / CFB) ------------------------------------------

const OLE2_SIGNATURE: readonly number[] = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]
const ENCRYPTED_OLE_STREAMS: readonly string[] = ['encryptioninfo', 'encryptedpackage', 'encryptedsummary']
const OFFICE_ENCRYPTED_MESSAGE = '文件已加密，请解密后再上传'

function hasOle2Signature(bytes: Uint8Array): boolean {
  if (bytes.length < OLE2_SIGNATURE.length) return false
  for (let index = 0; index < OLE2_SIGNATURE.length; index += 1) {
    if (bytes[index] !== OLE2_SIGNATURE[index]) return false
  }
  return true
}

function sniffLegacyContent(bytes: Uint8Array): 'html' | 'rtf' | undefined {
  if (hasOle2Signature(bytes)) return undefined
  if (looksLikeRtfBytes(bytes)) return 'rtf'
  if (looksLikeMarkupDocument(bytes)) return 'html'
  const sample = decodeTextBytes(bytes.subarray(0, Math.min(bytes.length, 8192))).trimStart().toLowerCase()
  if (sample.startsWith('{\\rtf')) return 'rtf'
  return undefined
}

function cfbEntryBytes(content: unknown): Uint8Array | undefined {
  if (content instanceof Uint8Array) return content
  if (!Array.isArray(content)) return undefined
  const values: readonly unknown[] = content
  const out = new Uint8Array(values.length)
  for (let index = 0; index < values.length; index += 1) {
    const byte = values[index]
    if (typeof byte !== 'number') return undefined
    out[index] = byte & 0xff
  }
  return out
}

function readOleStreams(bytes: Uint8Array): Map<string, Uint8Array> {
  const moduleRaw: unknown = nodeRequire('cfb')
  if (!isRecord(moduleRaw)) throw new ParserError('PARSE_FAILED', 'cfb module unavailable')
  const read = readField(moduleRaw, 'read')
  if (typeof read !== 'function') throw new ParserError('PARSE_FAILED', 'cfb module unavailable')
  let container: unknown
  try {
    container = Reflect.apply(read, moduleRaw, [bytes, { type: 'buffer' }])
  } catch (error) {
    throw new ParserError('PARSE_FAILED', `invalid OLE2 container: ${errorMessage(error).slice(0, 200)}`)
  }
  if (!isRecord(container)) throw new ParserError('PARSE_FAILED', 'invalid OLE2 container')
  const fileIndexRaw = readField(container, 'FileIndex')
  if (!Array.isArray(fileIndexRaw)) throw new ParserError('PARSE_FAILED', 'invalid OLE2 container')
  const fileIndex: readonly unknown[] = fileIndexRaw
  const streams = new Map<string, Uint8Array>()
  for (const rawEntry of fileIndex) {
    if (!isRecord(rawEntry)) continue
    const name = readField(rawEntry, 'name')
    if (typeof name !== 'string') continue
    const data = cfbEntryBytes(readField(rawEntry, 'content'))
    if (data === undefined) continue
    streams.set(name.toLowerCase(), data)
  }
  return streams
}

function assertOleNotEncrypted(streams: ReadonlyMap<string, Uint8Array>): void {
  for (const name of ENCRYPTED_OLE_STREAMS) {
    if (streams.has(name)) throw new ParserError('OFFICE_ENCRYPTED', OFFICE_ENCRYPTED_MESSAGE)
  }
}

function decodeXlUnicodeString(body: Uint8Array, start: number): string {
  if (start + 3 > body.length) return ''
  const cch = (body[start] ?? 0) | ((body[start + 1] ?? 0) << 8)
  const flags = body[start + 2] ?? 0
  let cursor = start + 3
  if ((flags & 0x08) !== 0) cursor += 2
  if ((flags & 0x04) !== 0) cursor += 4
  const highByte = (flags & 0x01) !== 0
  const byteCount = highByte ? cch * 2 : cch
  if (cursor + byteCount > body.length) return ''
  const raw = body.subarray(cursor, cursor + byteCount)
  return highByte ? utf16leDecoder.decode(raw) : latin1Decoder.decode(raw)
}

function decodeShortXlUnicodeString(body: Uint8Array, start: number): string {
  const cch = body[start]
  if (cch === undefined) return ''
  const flags = body[start + 1]
  if (flags !== undefined) {
    const highByte = (flags & 0x01) !== 0
    const dataStart = start + 2
    const byteCount = highByte ? cch * 2 : cch
    if (dataStart + byteCount <= body.length) {
      const raw = body.subarray(dataStart, dataStart + byteCount)
      return highByte ? utf16leDecoder.decode(raw) : latin1Decoder.decode(raw)
    }
  }
  const raw = body.subarray(start + 1, Math.min(body.length, start + 1 + cch))
  return latin1Decoder.decode(raw)
}

interface BiffGlobals {
  sstChunks: Uint8Array[]
  sheets: { name: string; offset: number }[]
}

function scanBiffGlobals(stream: Uint8Array): BiffGlobals {
  const sstChunks: Uint8Array[] = []
  const sheets: { name: string; offset: number }[] = []
  let collectingSst = false
  let offset = 0
  while (offset + 4 <= stream.length) {
    const view = new DataView(stream.buffer, stream.byteOffset + offset, stream.byteLength - offset)
    const id = view.getUint16(0, true)
    const length = view.getUint16(2, true)
    const bodyStart = offset + 4
    const bodyEnd = bodyStart + length
    if (bodyEnd > stream.length) break
    const body = stream.subarray(bodyStart, bodyEnd)
    if (id === 0x002f) throw new ParserError('OFFICE_ENCRYPTED', OFFICE_ENCRYPTED_MESSAGE)
    if (collectingSst) {
      if (id === 0x003c) sstChunks.push(body)
      else collectingSst = false
    }
    if (id === 0x00fc) {
      collectingSst = true
      sstChunks.length = 0
      sstChunks.push(body)
    } else if (id === 0x0085 && body.length >= 7) {
      const sheetOffset = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, true)
      const name = decodeShortXlUnicodeString(body, 6).trim()
      sheets.push({ name: name || `Sheet${sheets.length + 1}`, offset: sheetOffset })
    } else if (id === 0x000a) {
      break
    }
    offset = bodyEnd
  }
  return { sstChunks, sheets }
}

class BiffChunkCursor {
  private readonly chunks: readonly Uint8Array[]
  private chunkIndex = 0
  private position = 0

  constructor(chunks: readonly Uint8Array[]) {
    this.chunks = chunks
  }

  private advanceToData(): Uint8Array | undefined {
    while (this.chunkIndex < this.chunks.length) {
      const chunk = this.chunks[this.chunkIndex]
      if (chunk !== undefined && chunk.length > 0 && this.position < chunk.length) return chunk
      this.chunkIndex += 1
      this.position = 0
    }
    return undefined
  }

  atEnd(): boolean {
    return this.advanceToData() === undefined
  }

  /** Remaining bytes in the current chunk without crossing into a later CONTINUE. */
  remainingInChunk(): number {
    while (this.chunkIndex < this.chunks.length) {
      const chunk = this.chunks[this.chunkIndex]
      const length = chunk === undefined ? 0 : chunk.length
      if (length === 0) {
        this.chunkIndex += 1
        this.position = 0
        continue
      }
      return Math.max(0, length - this.position)
    }
    return 0
  }

  /** Move past the current chunk (used when a CONTINUE record adds a fresh flags byte). */
  nextChunk(): void {
    this.chunkIndex += 1
    this.position = 0
    while (this.chunkIndex < this.chunks.length && (this.chunks[this.chunkIndex]?.length ?? 0) === 0) {
      this.chunkIndex += 1
    }
  }

  byte(): number | undefined {
    const chunk = this.advanceToData()
    if (chunk === undefined) return undefined
    const value = chunk[this.position]
    this.position += 1
    return value
  }

  u16(): number | undefined {
    const low = this.byte()
    if (low === undefined) return undefined
    const high = this.byte()
    if (high === undefined) return undefined
    return low | (high << 8)
  }

  u32(): number | undefined {
    const byte0 = this.byte()
    if (byte0 === undefined) return undefined
    const byte1 = this.byte()
    if (byte1 === undefined) return undefined
    const byte2 = this.byte()
    if (byte2 === undefined) return undefined
    const byte3 = this.byte()
    if (byte3 === undefined) return undefined
    return (byte0 | (byte1 << 8) | (byte2 << 16) | (byte3 << 24)) >>> 0
  }

  bytes(count: number): Uint8Array {
    const out = new Uint8Array(count)
    let written = 0
    while (written < count) {
      const chunk = this.advanceToData()
      if (chunk === undefined) break
      const take = Math.min(count - written, chunk.length - this.position)
      out.set(chunk.subarray(this.position, this.position + take), written)
      this.position += take
      written += take
    }
    return written === count ? out : out.subarray(0, written)
  }

  skip(count: number): void {
    let remaining = count
    while (remaining > 0) {
      const chunk = this.advanceToData()
      if (chunk === undefined) return
      const take = Math.min(remaining, chunk.length - this.position)
      this.position += take
      remaining -= take
    }
  }
}

function decodeBiffChars(raw: Uint8Array, highByte: boolean): string {
  return highByte ? utf16leDecoder.decode(raw) : latin1Decoder.decode(raw)
}

function readBiffSstString(cursor: BiffChunkCursor): string | undefined {
  const cch = cursor.u16()
  if (cch === undefined) return undefined
  const flags = cursor.byte()
  if (flags === undefined) return undefined
  let highByte = (flags & 0x01) !== 0
  const richRuns = (flags & 0x08) !== 0 ? cursor.u16() ?? 0 : 0
  const extBytes = (flags & 0x04) !== 0 ? cursor.u32() ?? 0 : 0
  let text = ''
  let remaining = cch
  while (remaining > 0) {
    if (cursor.remainingInChunk() === 0) {
      cursor.nextChunk()
      const contFlags = cursor.byte()
      if (contFlags === undefined) break
      highByte = (contFlags & 0x01) !== 0
      continue
    }
    const bytesPerChar = highByte ? 2 : 1
    const availableChars = Math.floor(cursor.remainingInChunk() / bytesPerChar)
    if (availableChars === 0) {
      cursor.nextChunk()
      const contFlags = cursor.byte()
      if (contFlags === undefined) break
      highByte = (contFlags & 0x01) !== 0
      continue
    }
    const take = Math.min(remaining, availableChars)
    const raw = cursor.bytes(take * bytesPerChar)
    text += decodeBiffChars(raw, highByte)
    remaining -= Math.floor(raw.length / bytesPerChar)
    if (raw.length < take * bytesPerChar) break
  }
  cursor.skip(richRuns * 4 + extBytes)
  return text
}

function parseBiffSst(chunks: readonly Uint8Array[]): string[] {
  if (chunks.length === 0) return []
  const cursor = new BiffChunkCursor(chunks)
  if (cursor.u32() === undefined) return []
  const unique = cursor.u32()
  if (unique === undefined) return []
  const strings: string[] = []
  const limit = Math.min(unique, 1_048_576)
  while (strings.length < limit && !cursor.atEnd()) {
    const value = readBiffSstString(cursor)
    if (value === undefined) break
    strings.push(value)
  }
  return strings
}

function decodeRkValue(rk: number): number {
  const scaled = (rk & 0x01) !== 0
  if ((rk & 0x02) !== 0) {
    const integer = rk >> 2
    return scaled ? integer / 100 : integer
  }
  const buffer = new ArrayBuffer(8)
  const view = new DataView(buffer)
  view.setUint32(4, rk & 0xfffffffc, true)
  const value = view.getFloat64(0, true)
  return scaled ? value / 100 : value
}

function formatNumberValue(value: number): string {
  if (!Number.isFinite(value)) return ''
  if (Number.isInteger(value)) return String(value)
  return Number.parseFloat(value.toPrecision(15)).toString()
}

const BIFF_ERRORS: Readonly<Record<number, string>> = {
  0x00: '#NULL!',
  0x07: '#DIV/0!',
  0x0f: '#VALUE!',
  0x17: '#REF!',
  0x1d: '#NAME?',
  0x24: '#NUM!',
  0x2a: '#N/A'
}

function parseBiffSheet(stream: Uint8Array, sheetOffset: number, sst: readonly string[]): string {
  const cells = new Map<number, Map<number, string>>()
  let cellCount = 0
  let pendingStringCell: { row: number; col: number } | undefined
  const setCell = (row: number, col: number, value: string): void => {
    if (value === '' || row < 0 || row > 1_048_575 || col < 0 || col >= SHEET_MAX_COLUMNS) return
    if (cellCount >= SHEET_MAX_CELLS) return
    let rowCells = cells.get(row)
    if (rowCells === undefined) {
      if (cells.size >= SHEET_MAX_ROWS) return
      rowCells = new Map<number, string>()
      cells.set(row, rowCells)
    }
    if (!rowCells.has(col)) cellCount += 1
    rowCells.set(col, value)
  }
  let offset = sheetOffset
  while (offset + 4 <= stream.length) {
    const view = new DataView(stream.buffer, stream.byteOffset + offset, stream.byteLength - offset)
    const id = view.getUint16(0, true)
    const length = view.getUint16(2, true)
    const bodyStart = offset + 4
    const bodyEnd = bodyStart + length
    if (bodyEnd > stream.length) break
    if (id === 0x000a) break
    const body = stream.subarray(bodyStart, bodyEnd)
    const bodyView = body.length >= 2 ? new DataView(body.buffer, body.byteOffset, body.byteLength) : undefined
    if (bodyView !== undefined && body.length >= 4) {
      if (id === 0x00fd && body.length >= 10) {
        const row = bodyView.getUint16(0, true)
        const col = bodyView.getUint16(2, true)
        const index = bodyView.getUint32(6, true)
        setCell(row, col, sst[index] ?? '')
      } else if (id === 0x0204 && body.length >= 8) {
        const row = bodyView.getUint16(0, true)
        const col = bodyView.getUint16(2, true)
        setCell(row, col, decodeXlUnicodeString(body, 6))
      } else if (id === 0x0203 && body.length >= 14) {
        const row = bodyView.getUint16(0, true)
        const col = bodyView.getUint16(2, true)
        setCell(row, col, formatNumberValue(bodyView.getFloat64(6, true)))
      } else if (id === 0x027e && body.length >= 10) {
        const row = bodyView.getUint16(0, true)
        const col = bodyView.getUint16(2, true)
        setCell(row, col, formatNumberValue(decodeRkValue(bodyView.getUint32(6, true))))
      } else if (id === 0x00bd && body.length >= 12) {
        const row = bodyView.getUint16(0, true)
        const colFirst = bodyView.getUint16(2, true)
        const count = Math.floor((body.length - 6) / 6)
        for (let index = 0; index < count; index += 1) {
          const entryOffset = 4 + index * 6
          const rk = bodyView.getUint32(entryOffset + 2, true)
          setCell(row, colFirst + index, formatNumberValue(decodeRkValue(rk)))
        }
      } else if (id === 0x0205 && body.length >= 8) {
        const row = bodyView.getUint16(0, true)
        const col = bodyView.getUint16(2, true)
        const raw = body[6] ?? 0
        const isError = body[7] === 1
        setCell(row, col, isError ? (BIFF_ERRORS[raw] ?? '#ERR') : raw === 0 ? 'FALSE' : 'TRUE')
      } else if (id === 0x0006 && body.length >= 14) {
        const row = bodyView.getUint16(0, true)
        const col = bodyView.getUint16(2, true)
        const special = body[12] === 0xff && body[13] === 0xff
        if (!special) {
          setCell(row, col, formatNumberValue(bodyView.getFloat64(6, true)))
        } else {
          const kind = body[6] ?? 0
          const payload = body[8] ?? 0
          if (kind === 0) setCell(row, col, payload === 0 ? 'FALSE' : 'TRUE')
          else if (kind === 1) setCell(row, col, BIFF_ERRORS[payload] ?? '#ERR')
          else if (kind === 2) pendingStringCell = { row, col }
        }
      } else if (id === 0x0207 && pendingStringCell !== undefined) {
        const { row, col } = pendingStringCell
        setCell(row, col, decodeXlUnicodeString(body, 0))
        pendingStringCell = undefined
      } else {
        pendingStringCell = undefined
      }
    }
    offset = bodyEnd
  }
  const rowNumbers = [...cells.keys()].sort((left, right) => left - right)
  const rows: string[][] = []
  let slotBudget = 0
  for (const rowNumber of rowNumbers) {
    const rowCells = cells.get(rowNumber)
    if (rowCells === undefined) continue
    let rowWidth = 0
    for (const col of rowCells.keys()) {
      if (col + 1 > rowWidth) rowWidth = col + 1
    }
    if (slotBudget + rowWidth > SHEET_MAX_CELLS) break
    const row: string[] = []
    for (let col = 0; col < rowWidth; col += 1) row.push(rowCells.get(col) ?? '')
    if (row.some((cell) => cell !== '')) {
      rows.push(row)
      slotBudget += rowWidth
    }
  }
  return rowsToMarkdownTable(boundedTableRows(rows, SHEET_MAX_CELLS))
}

function parseXlsStreams(streams: ReadonlyMap<string, Uint8Array>): string {
  const stream = streams.get('workbook') ?? streams.get('book')
  if (stream === undefined) throw new ParserError('PARSE_FAILED', 'no Workbook stream found in .xls')
  const globals = scanBiffGlobals(stream)
  const sst = parseBiffSst(globals.sstChunks)
  const sections: string[] = []
  for (const sheet of globals.sheets) {
    const table = parseBiffSheet(stream, sheet.offset, sst)
    if (table !== '') sections.push(`## ${sheet.name}\n\n${table}`)
  }
  return sections.join('\n\n')
}

function parsePptStreams(streams: ReadonlyMap<string, Uint8Array>): string {
  const stream = streams.get('powerpoint document')
  if (stream === undefined) throw new ParserError('PARSE_FAILED', 'no PowerPoint Document stream found in .ppt')
  const view = new DataView(stream.buffer, stream.byteOffset, stream.byteLength)
  const paragraphs: string[] = []
  let offset = 0
  while (offset + 8 <= stream.length) {
    const verInstance = view.getUint16(offset, true)
    const recVer = verInstance & 0x0f
    const recType = view.getUint16(offset + 2, true)
    const recLen = view.getUint32(offset + 4, true)
    const bodyStart = offset + 8
    const bodyEnd = bodyStart + recLen
    if (bodyEnd > stream.length) break
    if (recType === 0x2f14) throw new ParserError('OFFICE_ENCRYPTED', OFFICE_ENCRYPTED_MESSAGE)
    if (recVer === 0x0f) {
      offset = bodyStart
      continue
    }
    const body = stream.subarray(bodyStart, bodyEnd)
    if (recType === 0x0fa0) {
      const text = utf16leDecoder.decode(body).replace(/\u0000+$/gu, '')
      if (text.trim() !== '') paragraphs.push(text)
    } else if (recType === 0x0fa8) {
      const text = latin1Decoder.decode(body).replace(/\u0000+$/gu, '')
      if (text.trim() !== '') paragraphs.push(text)
    } else if (recType === 0x0fba) {
      const cch = body.length >= 2 ? (body[0] ?? 0) | ((body[1] ?? 0) << 8) : 0
      const textEnd = 2 + cch * 2
      const text = cch > 0 && textEnd <= body.length
        ? utf16leDecoder.decode(body.subarray(2, textEnd))
        : utf16leDecoder.decode(body).replace(/\u0000+$/gu, '')
      if (text.trim() !== '') paragraphs.push(text)
    }
    offset = bodyEnd
  }
  return paragraphs
    .map((text) => text.replace(/\r\n?/gu, '\n').replace(/[\u000b\u000c]/gu, '\n').trim())
    .filter((text) => text !== '')
    .join('\n')
}

function parseOleLegacyContent(bytes: Uint8Array, ext: string): string {
  if (!hasOle2Signature(bytes)) throw new ParserError('PARSE_FAILED', `unable to parse .${ext}: unsupported content`)
  const streams = readOleStreams(bytes)
  assertOleNotEncrypted(streams)
  if (ext === 'xls') return parseXlsStreams(streams)
  if (ext === 'ppt') return parsePptStreams(streams)
  throw new ParserError('PARSE_FAILED', `unable to parse .${ext}: unsupported content`)
}

async function parseRtfMasquerade(bytes: Uint8Array): Promise<string> {
  // Static import would eagerly load parser-extra for every parser job.
  const module = await import('./parser-extra.ts')
  const rawPayload = looksLikeRtfBytes(bytes)
    ? (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes)
    : new TextEncoder().encode(decodeTextBytes(bytes))
  return module.parseRtfBytes(rawPayload)
}

async function extractWordContent(bytes: Uint8Array): Promise<string> {
  // word-extractor is heavy and only needed for legacy .doc files.
  const module = await import('word-extractor')
  const extractor = new module.default()
  const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const document = await extractor.extract(source)
  const parts = [
    document.getHeaders({ includeFooters: false }),
    document.getBody(),
    document.getFooters()
  ]
    .map((part) => part.replace(/\r\n?/gu, '\n').trim())
    .filter((part) => part !== '')
  return parts.join('\n\n')
}

async function parseLegacyWord(job: KbParseJob, ext: string): Promise<ParsedDocument> {
  const mime = job.mime || mimeForExtension(ext)
  const sniffed = sniffLegacyContent(job.bytes)
  if (sniffed === 'html') return finishTextDocument(htmlToText(decodeTextBytes(job.bytes)), mime, ext)
  if (sniffed === 'rtf') return finishTextDocument(await parseRtfMasquerade(job.bytes), mime, ext)
  if (!hasOle2Signature(job.bytes)) {
    throw new ParserError('PARSE_FAILED', `unable to parse .${ext}: unsupported content`)
  }
  const streams = readOleStreams(job.bytes)
  assertOleNotEncrypted(streams)
  try {
    return finishTextDocument(await extractWordContent(job.bytes), mime, ext)
  } catch (error) {
    if (error instanceof ParserError) throw error
    throw new ParserError('PARSE_FAILED', `unable to parse .${ext}: ${errorMessage(error).slice(0, 200)}`)
  }
}

function parseLegacyOfficeSync(job: KbParseJob, ext: string): ParsedDocument {
  const mime = job.mime || mimeForExtension(ext)
  const sniffed = sniffLegacyContent(job.bytes)
  if (sniffed === 'rtf') throw new ParserError('ASYNC_PARSE_REQUIRED', `.${ext} RTF content requires parseJob()`)
  if (sniffed === 'html') return finishTextDocument(htmlToText(decodeTextBytes(job.bytes)), mime, ext)
  return finishTextDocument(parseOleLegacyContent(job.bytes, ext), mime, ext)
}

async function parseLegacyOfficeAsync(job: KbParseJob, ext: string): Promise<ParsedDocument> {
  const mime = job.mime || mimeForExtension(ext)
  const sniffed = sniffLegacyContent(job.bytes)
  if (sniffed === 'rtf') return finishTextDocument(await parseRtfMasquerade(job.bytes), mime, ext)
  if (sniffed === 'html') return finishTextDocument(htmlToText(decodeTextBytes(job.bytes)), mime, ext)
  return finishTextDocument(parseOleLegacyContent(job.bytes, ext), mime, ext)
}

// ---- extra formats (parser-extra) ----------------------------------------

const EXTRA_FORMAT_EXTS: Readonly<Record<string, true>> = {
  epub: true,
  odt: true,
  ods: true,
  odp: true,
  rtf: true,
  mm: true,
  opml: true,
  srt: true,
  vtt: true,
  ass: true,
  lrc: true,
  eml: true,
  ics: true,
  ipynb: true
}
const EXTRA_TEXT_EXTS: Readonly<Record<string, true>> = {
  mm: true,
  opml: true,
  srt: true,
  vtt: true,
  ass: true,
  lrc: true,
  eml: true,
  ics: true,
  ipynb: true
}

async function parseExtraFormatJob(job: KbParseJob, ext: string): Promise<ParsedDocument> {
  // Extra-format parsers are loaded lazily so common text/Office jobs stay light.
  const module = await import('./parser-extra.ts')
  const mime = job.mime || mimeForExtension(ext)
  const parsed = module.parseExtraFormat({
    ext,
    bytes: job.bytes,
    fileName: job.fileName,
    mime
  })
  if (parsed !== undefined) return parsed
  if (ext === 'rtf') return finishTextDocument(module.parseRtfBytes(job.bytes), mime, ext)
  if (EXTRA_TEXT_EXTS[ext] === true) return parseTier1(job)
  throw new ParserError('PARSE_FAILED', `no parser available for .${ext}`)
}

// ---- PDF (pdf-inspector WASM) --------------------------------------------

interface PdfInspectorModule {
  processPdf(data: Uint8Array, options?: ProcessOptions): PdfProcessResult
}

let cachedPdfInspector: PdfInspectorModule | undefined

function isPdfTypeValue(value: string): value is ParsedDocument['pdfType'] & string {
  return value === 'TextBased' || value === 'Scanned' || value === 'ImageBased' || value === 'Mixed'
}

function isPdfProcessResult(value: unknown): value is PdfProcessResult {
  if (!isRecord(value)) return false
  const pdfType = readField(value, 'pdfType')
  if (typeof pdfType !== 'string' || !isPdfTypeValue(pdfType)) return false
  if (typeof readField(value, 'pageCount') !== 'number') return false
  const markdown = readField(value, 'markdown')
  if (markdown !== undefined && typeof markdown !== 'string') return false
  const pagesNeedingOcr = readField(value, 'pagesNeedingOcr')
  return Array.isArray(pagesNeedingOcr)
}

function loadPdfInspector(): PdfInspectorModule {
  if (cachedPdfInspector !== undefined) return cachedPdfInspector
  const moduleRaw: unknown = nodeRequire('@firecrawl/pdf-inspector-wasm')
  if (!isRecord(moduleRaw)) throw new ParserError('PARSE_FAILED', 'pdf inspector module unavailable')
  const initSync = readField(moduleRaw, 'initSync')
  const processPdf = readField(moduleRaw, 'processPdf')
  if (typeof initSync !== 'function' || typeof processPdf !== 'function') {
    throw new ParserError('PARSE_FAILED', 'pdf inspector module unavailable')
  }
  const entryPath = nodeRequire.resolve('@firecrawl/pdf-inspector-wasm')
  const wasmBytes = readFileSync(join(dirname(entryPath), 'pdf_inspector_wasm_bg.wasm'))
  Reflect.apply(initSync, moduleRaw, [{ module: wasmBytes }])
  cachedPdfInspector = {
    processPdf(data: Uint8Array, options?: ProcessOptions): PdfProcessResult {
      const result: unknown = Reflect.apply(processPdf, moduleRaw, [data, options])
      if (!isPdfProcessResult(result)) {
        throw new ParserError('PARSE_FAILED', 'pdf inspector returned an invalid result')
      }
      return result
    }
  }
  return cachedPdfInspector
}

function assertPdfStreamsBounded(bytes: Uint8Array): void {
  const latin = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1')
  let totalInflated = 0
  let search = 0
  while (search < latin.length) {
    const streamIndex = latin.indexOf('stream', search)
    if (streamIndex === -1) return
    const before = latin.charCodeAt(streamIndex - 1)
    const after = latin.charCodeAt(streamIndex + 6)
    if (before !== 0x0a && before !== 0x0d && before !== 0x20 && before !== 0x09 && before !== 0x3e) {
      search = streamIndex + 1
      continue
    }
    if (after !== 0x0a && after !== 0x0d) {
      search = streamIndex + 1
      continue
    }
    let dataStart = streamIndex + 6
    if (latin.charCodeAt(dataStart) === 0x0d) dataStart += 1
    if (latin.charCodeAt(dataStart) === 0x0a) dataStart += 1
    const endIndex = latin.indexOf('endstream', dataStart)
    if (endIndex === -1) return
    let dataEnd = endIndex
    if (dataEnd > dataStart && latin.charCodeAt(dataEnd - 1) === 0x0a) dataEnd -= 1
    if (dataEnd > dataStart && latin.charCodeAt(dataEnd - 1) === 0x0d) dataEnd -= 1
    const dictStart = latin.lastIndexOf('<<', streamIndex)
    const dictEnd = dictStart === -1 ? -1 : latin.lastIndexOf('>>', streamIndex)
    const dictionary = dictStart !== -1 && dictEnd > dictStart ? latin.slice(dictStart, dictEnd + 2) : ''
    if (dictionary.includes('/FlateDecode')) {
      if (dataEnd <= dataStart) {
        search = endIndex + 9
        continue
      }
      const compressed = Buffer.from(latin.slice(dataStart, dataEnd), 'latin1')
      try {
        const inflated = inflateSync(compressed, { maxOutputLength: MAX_PDF_STREAM_BYTES })
        totalInflated += inflated.byteLength
        if (totalInflated > MAX_PDF_TOTAL_INFLATED_BYTES) {
          throw new SecurityError('PDF_BOMB', `PDF streams exceed ${MAX_PDF_TOTAL_INFLATED_BYTES} total inflated bytes`)
        }
      } catch (error) {
        if (error instanceof SecurityError) throw error
        const code = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined
        if (code === 'ERR_BUFFER_TOO_LARGE' || error instanceof RangeError) {
          throw new SecurityError('PDF_BOMB', `PDF stream exceeds ${MAX_PDF_STREAM_BYTES} inflated bytes`)
        }
      }
    }
    search = endIndex + 9
  }
}

function processPdfBytes(bytes: Uint8Array): PdfProcessResult {
  assertPdfStreamsBounded(bytes)
  try {
    return loadPdfInspector().processPdf(bytes, {
      includePageMarkers: true,
      includeImages: false
    })
  } catch (error) {
    if (error instanceof ParserError) throw error
    const message = errorMessage(error)
    if (/encrypt|password/iu.test(message)) {
      throw new ParserError('PDF_ENCRYPTED', 'PDF 已加密，请解密后再上传')
    }
    throw new ParserError('PARSE_FAILED', message.slice(0, 300))
  }
}

function parsePdfJob(job: KbParseJob): ParsedDocument {
  const ext = resolveExt(job)
  const mime = job.mime || mimeForExtension(ext)
  const result = processPdfBytes(job.bytes)
  const markdown = (result.markdown ?? '').trim()
  const pageCount = result.pageCount
  const pdfType = result.pdfType
  const pagesNeedingOcr = [...result.pagesNeedingOcr]
  if (pdfType === 'Scanned' || pdfType === 'ImageBased' || markdown === '') {
    return {
      status: 'pending_transcribe',
      kind: 'pdf',
      mime,
      content: '',
      pageCount,
      pdfType,
      pagesNeedingOcr
    }
  }
  const cleaned = cleanPdfMarkdown(markdown, job.bytes)
  if (!hasPdfVisibleContent(cleaned)) {
    const allPages: number[] = []
    for (let page = 1; page <= pageCount; page += 1) allPages.push(page)
    return {
      status: 'pending_transcribe',
      kind: 'pdf',
      mime,
      content: '',
      pageCount,
      pdfType,
      pagesNeedingOcr: allPages
    }
  }
  return {
    status: 'completed',
    kind: 'pdf',
    mime,
    content: cleaned,
    pageCount,
    pdfType,
    pagesNeedingOcr
  }
}

// ---- dispatch -------------------------------------------------------------

const IMAGE_EXTS: Readonly<Record<string, true>> = {
  png: true,
  jpg: true,
  jpeg: true,
  gif: true,
  webp: true,
  bmp: true,
  tif: true,
  tiff: true
}
const ZIP_DOC_EXTS: Readonly<Record<string, true>> = { docx: true, xlsx: true, pptx: true, xmind: true }
const LEGACY_OFFICE_EXTS: Readonly<Record<string, true>> = { doc: true, xls: true, ppt: true }

function parseImageJob(job: KbParseJob, ext: string): ParsedDocument {
  const type = fileTypeOfExtension(ext)
  const mime = job.mime || type?.mime || mimeForExtension(ext)
  return { status: 'pending_transcribe', kind: 'image', mime, content: '' }
}

/** Synchronous parser: text, modern Office ZIP docs, legacy .xls/.ppt and PDF WASM. */
export function parseJobSync(job: KbParseJob): ParsedDocument {
  const ext = resolveExt(job)
  const type = fileTypeOfExtension(ext)
  if (type === undefined) {
    throw new SecurityError('UNSUPPORTED_TYPE', `unsupported file type: .${ext || '(none)'}`)
  }
  if (ext === 'doc' || EXTRA_FORMAT_EXTS[ext] === true) {
    throw new ParserError('ASYNC_PARSE_REQUIRED', `.${ext} requires async parseJob()`)
  }
  if (IMAGE_EXTS[ext] === true) return parseImageJob(job, ext)
  if (ext === 'pdf') return parsePdfJob(job)
  if (ZIP_DOC_EXTS[ext] === true) return parseZipOffice(job)
  if (ext === 'xls' || ext === 'ppt') return parseLegacyOfficeSync(job, ext)
  return parseTier1(job)
}

/** Primary async parser used by workers and the main-thread pool. */
export async function parseJob(job: KbParseJob): Promise<ParsedDocument> {
  const ext = resolveExt(job)
  const type = fileTypeOfExtension(ext)
  if (type === undefined) {
    throw new SecurityError('UNSUPPORTED_TYPE', `unsupported file type: .${ext || '(none)'}`)
  }
  if (EXTRA_FORMAT_EXTS[ext] === true) return parseExtraFormatJob(job, ext)
  if (ext === 'doc') return parseLegacyWord(job, ext)
  if (IMAGE_EXTS[ext] === true) return parseImageJob(job, ext)
  if (ext === 'pdf') return parsePdfJob(job)
  if (ZIP_DOC_EXTS[ext] === true) return parseZipOffice(job)
  if (ext === 'xls' || ext === 'ppt') return parseLegacyOfficeAsync(job, ext)
  return parseTier1(job)
}

// ---- worker entry ---------------------------------------------------------

function parseWorkerRequest(raw: unknown): KbParseWorkerRequest | undefined {
  if (!isRecord(raw) || stringField(raw, 'type') !== 'parse') return undefined
  const idRaw = readField(raw, 'id')
  const id = typeof idRaw === 'number' ? idRaw : Number(idRaw)
  const jobRaw = readField(raw, 'job')
  if (!Number.isFinite(id) || !isRecord(jobRaw)) return undefined
  const bytesRaw = readField(jobRaw, 'bytes')
  if (!(bytesRaw instanceof Uint8Array)) return undefined
  return {
    type: 'parse',
    id,
    job: {
      fileName: stringField(jobRaw, 'fileName'),
      mime: stringField(jobRaw, 'mime'),
      ext: stringField(jobRaw, 'ext'),
      bytes: bytesRaw,
      ocr: readField(jobRaw, 'ocr') === true
    }
  }
}

function errorBody(error: unknown): { code: string; message: string } {
  if (error instanceof SecurityError || error instanceof ParserError) {
    return { code: error.code, message: error.message.slice(0, 300) }
  }
  const message = error instanceof Error ? error.message : String(error)
  return { code: 'PARSE_FAILED', message: message.slice(0, 300) }
}

async function handleWorkerRequest(port: MessagePort, request: KbParseWorkerRequest): Promise<void> {
  try {
    const result = await parseJob(request.job)
    const response: KbParseWorkerResponse = { type: 'result', id: request.id, ok: true, result }
    port.postMessage(response)
  } catch (error) {
    const body = errorBody(error)
    const response: KbParseWorkerResponse = { type: 'result', id: request.id, ok: false, error: body }
    port.postMessage(response)
  }
}

if (!isMainThread && parentPort !== null) {
  const port = parentPort
  port.on('message', (raw: unknown) => {
    const request = parseWorkerRequest(raw)
    if (request === undefined) return
    handleWorkerRequest(port, request).catch(() => undefined)
  })
}

// ---- main-thread pool -----------------------------------------------------

export interface ParserPoolOptions {
  concurrency?: number
  timeoutMs?: number
  ocrTimeoutMs?: number
  idleTimeoutMs?: number
  workerUrl?: URL | string
}

export interface ParserPool {
  parse(job: KbParseJob): Promise<ParsedDocument>
  dispose(): Promise<void>
  readonly active: number
  readonly pending: number
  readonly workers: number
}

/** Cast-free status/kind check helpers keep the message boundary validated. */
function isDocStatus(value: string): value is KbDocStatus {
  return value === 'pending' || value === 'processing' || value === 'completed' || value === 'failed' || value === 'pending_transcribe'
}

function isDocKind(value: string): value is KbDocKind {
  return value === 'text' || value === 'image' || value === 'pdf' || value === 'audio'
}

function normalizeWorkerResponse(raw: unknown): KbParseWorkerResponse | undefined {
  if (!isRecord(raw) || stringField(raw, 'type') !== 'result') return undefined
  const idRaw = readField(raw, 'id')
  const id = typeof idRaw === 'number' ? idRaw : Number(idRaw)
  if (!Number.isFinite(id)) return undefined
  if (readField(raw, 'ok') === true) {
    const resultRaw = readField(raw, 'result')
    if (!isRecord(resultRaw)) return undefined
    const status = stringField(resultRaw, 'status')
    const kind = stringField(resultRaw, 'kind')
    if (!isDocStatus(status) || !isDocKind(kind)) return undefined
    const contentRaw = readField(resultRaw, 'content')
    const errorRaw = readField(resultRaw, 'errorMessage')
    const pageCountRaw = readField(resultRaw, 'pageCount')
    const pdfTypeRaw = readField(resultRaw, 'pdfType')
    const pdfType = typeof pdfTypeRaw === 'string' && isPdfTypeValue(pdfTypeRaw) ? pdfTypeRaw : undefined
    const pagesRaw = readField(resultRaw, 'pagesNeedingOcr')
    let pagesNeedingOcr: number[] | undefined
    if (Array.isArray(pagesRaw)) {
      const list: readonly unknown[] = pagesRaw
      const pages: number[] = []
      for (const entry of list) {
        if (typeof entry === 'number' && Number.isFinite(entry)) pages.push(entry)
      }
      pagesNeedingOcr = pages
    }
    const docDateRaw = readField(resultRaw, 'docDate')
    const docDate = typeof docDateRaw === 'string' ? docDateRaw : docDateRaw === null ? null : undefined
    return {
      type: 'result',
      id,
      ok: true,
      result: {
        status,
        kind,
        mime: stringField(resultRaw, 'mime'),
        ...(typeof contentRaw === 'string' ? { content: contentRaw } : {}),
        ...(typeof errorRaw === 'string' ? { errorMessage: errorRaw } : {}),
        ...(typeof pageCountRaw === 'number' ? { pageCount: pageCountRaw } : {}),
        ...(pdfType !== undefined ? { pdfType } : {}),
        ...(pagesNeedingOcr !== undefined ? { pagesNeedingOcr } : {}),
        ...(docDate !== undefined ? { docDate } : {})
      }
    }
  }
  const errorRaw = readField(raw, 'error')
  return {
    type: 'result',
    id,
    ok: false,
    error: {
      code: stringField(errorRaw, 'code') || 'PARSE_FAILED',
      message: stringField(errorRaw, 'message') || 'parser failed'
    }
  }
}

interface QueuedJob {
  job: KbParseJob
  resolve(value: ParsedDocument): void
  reject(reason: unknown): void
}

interface RunningJob {
  item: QueuedJob
  id: number
  timer: NodeJS.Timeout
  settled: boolean
}

interface PoolWorker {
  worker: Worker
  current: RunningJob | undefined
  idleTimer: NodeJS.Timeout | undefined
}

const WORKER_EXTRA_EXTS: Readonly<Record<string, true>> = {
  epub: true,
  odt: true,
  ods: true,
  odp: true
}

function requiresWorker(job: KbParseJob): boolean {
  const ext = resolveExt(job)
  // Pure-image files resolve to an immediate pending_transcribe shell; never wake a worker for them.
  return ext === 'pdf' ||
    ZIP_DOC_EXTS[ext] === true ||
    LEGACY_OFFICE_EXTS[ext] === true ||
    WORKER_EXTRA_EXTS[ext] === true
}

function exclusiveArrayBuffer(bytes: Uint8Array): ArrayBuffer | undefined {
  const buffer = bytes.buffer
  if (!(buffer instanceof ArrayBuffer)) return undefined
  if (bytes.byteOffset !== 0 || bytes.byteLength !== buffer.byteLength) return undefined
  return buffer
}

async function parseInlineJob(job: KbParseJob): Promise<ParsedDocument> {
  try {
    return await parseJob(job)
  } catch (error) {
    const body = errorBody(error)
    throw new ParserError(body.code, body.message)
  }
}

export function createParserPool(options: ParserPoolOptions = {}): ParserPool {
  const concurrency = Math.max(1, Math.trunc(options.concurrency ?? DEFAULT_WORKER_CONCURRENCY))
  const timeoutMs = Math.max(50, Math.trunc(options.timeoutMs ?? DEFAULT_PARSE_TIMEOUT_MS))
  const ocrTimeoutMs = Math.max(50, Math.trunc(options.ocrTimeoutMs ?? DEFAULT_OCR_TIMEOUT_MS))
  const idleTimeoutMs = Math.max(10, Math.trunc(options.idleTimeoutMs ?? DEFAULT_WORKER_IDLE_MS))
  // An explicit workerUrl is a test hook and forces worker execution (e.g. wedged-worker tests).
  const forceWorker = options.workerUrl !== undefined
  const workerUrl = options.workerUrl ?? new URL(import.meta.url)
  const queue: QueuedJob[] = []
  const slots = new Set<PoolWorker>()
  const pendingTerminations = new Set<Promise<void>>()
  let active = 0
  let nextJobId = 1
  let disposed = false

  function trackTermination(worker: Worker): void {
    const done = worker.terminate().then(
      () => undefined,
      () => undefined
    )
    const tracked: Promise<void> = done.then(() => {
      pendingTerminations.delete(tracked)
    })
    pendingTerminations.add(tracked)
  }

  function detachWorker(slot: PoolWorker): void {
    slot.worker.removeAllListeners('message')
    slot.worker.removeAllListeners('exit')
    slot.worker.removeAllListeners('error')
    // Late worker errors must never become uncaught after listeners are removed.
    slot.worker.on('error', () => undefined)
  }

  function removeWorker(slot: PoolWorker): void {
    if (slot.idleTimer !== undefined) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = undefined
    }
    detachWorker(slot)
    if (!slots.delete(slot)) return
    trackTermination(slot.worker)
  }

  function scheduleIdle(slot: PoolWorker): void {
    if (disposed || slot.current !== undefined || slot.idleTimer !== undefined) return
    const timer = setTimeout(() => {
      slot.idleTimer = undefined
      if (slot.current === undefined) removeWorker(slot)
    }, idleTimeoutMs)
    timer.unref()
    slot.idleTimer = timer
  }

  function settleRunning(slot: PoolWorker, current: RunningJob, action: () => void): void {
    if (current.settled) return
    current.settled = true
    clearTimeout(current.timer)
    if (slot.idleTimer !== undefined) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = undefined
    }
    if (slot.current === current) slot.current = undefined
    active -= 1
    action()
  }

  function handleMessage(slot: PoolWorker, raw: unknown): void {
    const current = slot.current
    if (current === undefined) return
    const response = normalizeWorkerResponse(raw)
    if (response === undefined || response.id !== current.id) return
    settleRunning(slot, current, () => {
      if (response.ok) current.item.resolve(response.result)
      else current.item.reject(new ParserError(response.error.code, response.error.message))
    })
    scheduleIdle(slot)
    drain()
  }

  function failWorker(slot: PoolWorker, code: string, message: string): void {
    const current = slot.current
    if (current !== undefined) {
      settleRunning(slot, current, () => {
        current.item.reject(new ParserError(code, message))
      })
    }
    removeWorker(slot)
    drain()
  }

  function handleTimeout(slot: PoolWorker, id: number, budget: number): void {
    const current = slot.current
    if (current === undefined || current.id !== id) return
    settleRunning(slot, current, () => {
      current.item.reject(new ParserError('PARSE_TIMEOUT', `parser exceeded ${budget}ms and was terminated`))
    })
    removeWorker(slot)
    drain()
  }

  function acquireSlot(): PoolWorker {
    for (const slot of slots) {
      if (slot.current === undefined) return slot
    }
    const worker = new Worker(workerUrl, { resourceLimits: WORKER_RESOURCE_LIMITS })
    const slot: PoolWorker = { worker, current: undefined, idleTimer: undefined }
    worker.on('message', (raw: unknown) => {
      handleMessage(slot, raw)
    })
    worker.on('error', (error: unknown) => {
      failWorker(slot, 'PARSE_WORKER_ERROR', errorMessage(error).slice(0, 200))
    })
    worker.on('exit', (code: number) => {
      failWorker(slot, 'PARSE_WORKER_EXIT', `parser worker exited with code ${code}`)
    })
    slots.add(slot)
    return slot
  }

  function dispatch(item: QueuedJob): void {
    let slot: PoolWorker
    try {
      slot = acquireSlot()
    } catch (error) {
      item.reject(new ParserError('PARSE_WORKER_ERROR', errorMessage(error).slice(0, 200)))
      return
    }
    if (slot.idleTimer !== undefined) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = undefined
    }
    const job = item.job
    const ext = resolveExt(job)
    const isOcr = job.ocr === true || IMAGE_EXTS[ext] === true || ext === 'pdf'
    const budget = isOcr ? ocrTimeoutMs : timeoutMs
    const id = nextJobId
    nextJobId += 1
    const timer = setTimeout(() => {
      handleTimeout(slot, id, budget)
    }, budget)
    const current: RunningJob = { item, id, timer, settled: false }
    slot.current = current
    active += 1
    const request: KbParseWorkerRequest = {
      type: 'parse',
      id,
      job: {
        fileName: job.fileName,
        mime: job.mime,
        ext: job.ext,
        bytes: job.bytes,
        ...(job.ocr === true ? { ocr: true } : {})
      }
    }
    // Transfer only caller-owned internal buffers (never borrow or detach caller data).
    const transferBuffer = job.transferBytes === true ? exclusiveArrayBuffer(job.bytes) : undefined
    try {
      if (transferBuffer !== undefined) slot.worker.postMessage(request, [transferBuffer])
      else slot.worker.postMessage(request)
    } catch (error) {
      settleRunning(slot, current, () => {
        item.reject(new ParserError('PARSE_WORKER_ERROR', errorMessage(error).slice(0, 200)))
      })
      removeWorker(slot)
    }
  }

  function drain(): void {
    while (!disposed && active < concurrency && queue.length > 0) {
      const item = queue.shift()
      if (item === undefined) break
      dispatch(item)
    }
  }

  return {
    parse(job: KbParseJob): Promise<ParsedDocument> {
      if (disposed) return Promise.reject(new ParserError('POOL_DISPOSED', 'parser pool is disposed'))
      if (!forceWorker && !requiresWorker(job)) return parseInlineJob(job)
      if (queue.length >= MAX_PENDING_JOBS) {
        return Promise.reject(new ParserError('POOL_BUSY', `parser queue is full (${MAX_PENDING_JOBS} pending)`))
      }
      const { promise, resolve, reject } = Promise.withResolvers<ParsedDocument>()
      queue.push({ job, resolve, reject })
      drain()
      return promise
    },
    async dispose(): Promise<void> {
      disposed = true
      while (queue.length > 0) {
        const item = queue.shift()
        item?.reject(new ParserError('POOL_DISPOSED', 'parser pool is disposed'))
      }
      for (const slot of [...slots]) {
        const current = slot.current
        if (current !== undefined) {
          settleRunning(slot, current, () => {
            current.item.reject(new ParserError('POOL_DISPOSED', 'parser pool is disposed'))
          })
        }
        removeWorker(slot)
      }
      await Promise.allSettled([...pendingTerminations])
    },
    get active(): number {
      return active
    },
    get pending(): number {
      return queue.length
    },
    get workers(): number {
      return slots.size
    }
  }
}
