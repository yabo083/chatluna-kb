/**
 * Pure, bounded post-processing for PDF markdown extracted by pdf-inspector.
 *
 * Rules (all linear scans, no external dependencies):
 * 1. Strip layout indentation / collapse 3+ layout spaces outside code and tables.
 * 2. Remove repeated per-page header/footer templates and page-number lines.
 * 3. Join CJK soft line wraps inside a page.
 * 4. Sanitize markdown headings (inline `##` residue, long/numeric demotion).
 * 5. Extract `/URI` links from the raw PDF bytes and append them once.
 */

export interface PdfHeadingLine {
  level: number
  title: string
  demoted: boolean
}

interface PdfPage {
  marker: string | null
  lines: string[]
}

interface FenceRun {
  char: string
  length: number
}

type FenceFlag = 'open' | 'close' | 'inside' | null

interface PageStructure {
  flags: FenceFlag[]
  tableMask: boolean[]
  endFence: FenceRun | null
}

const PAGE_MARKER_RE = /^<!--\s*[Pp]age(?::\s*|\s+)(\d+)\s*-->$/u
const MAX_HEADING_TITLE_CHARS = 60
const MAX_PDF_URI_STRING_BYTES = 2048
const MAX_PDF_URI_LENGTH = 1024
const MAX_PDF_URI_LINKS = 100
const INLINE_CODE_PROTECT_WINDOW = 256
const LINK_DEST_PROTECT_WINDOW = 2048

const utf8Decoder = new TextDecoder('utf-8')
const utf16beDecoder = new TextDecoder('utf-16be')
const utf16leDecoder = new TextDecoder('utf-16le')

/** Parse a `<!-- Page N -->` or `<!-- page: N -->` marker line into its 1-based page number. */
export function parsePageMarker(line: string): number | null {
  const match = PAGE_MARKER_RE.exec(line.trim())
  if (match === null) return null
  const value = Number(match[1])
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

function splitPdfPages(markdown: string): PdfPage[] {
  const lines = markdown.replace(/\r\n?/gu, '\n').split('\n')
  const pages: PdfPage[] = []
  let current: PdfPage = { marker: null, lines: [] }
  let nonEmpty = false
  let fence: FenceRun | null = null
  for (const line of lines) {
    if (fence !== null) {
      current.lines.push(line)
      if (!nonEmpty && line.trim() !== '') nonEmpty = true
      if (isClosingFenceLine(line, fence)) fence = null
      continue
    }
    const opener = parseFenceOpener(line)
    if (opener !== null) {
      current.lines.push(line)
      if (!nonEmpty && line.trim() !== '') nonEmpty = true
      fence = opener
      continue
    }
    if (parsePageMarker(line) !== null) {
      if (current.marker !== null || nonEmpty) pages.push(current)
      current = { marker: line.trim(), lines: [] }
      nonEmpty = false
      continue
    }
    current.lines.push(line)
    if (!nonEmpty && line.trim() !== '') nonEmpty = true
  }
  if (current.marker !== null || nonEmpty) pages.push(current)
  if (pages.length === 0) pages.push({ marker: null, lines: [] })
  return pages
}

function parseFenceOpener(line: string): FenceRun | null {
  const trimmed = line.trimStart()
  const char = trimmed.charAt(0)
  if (char !== '`' && char !== '~') return null
  let length = 0
  while (length < trimmed.length && trimmed.charAt(length) === char) length += 1
  if (length < 3) return null
  return { char, length }
}

function isClosingFenceLine(line: string, state: FenceRun): boolean {
  const trimmed = line.trimStart()
  let count = 0
  while (count < trimmed.length && trimmed.charAt(count) === state.char) count += 1
  if (count < state.length) return false
  for (let index = count; index < trimmed.length; index += 1) {
    const char = trimmed.charAt(index)
    if (char !== ' ' && char !== '\t') return false
  }
  return true
}

function isTableDelimiterLine(trimmed: string): boolean {
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false
  return /^[\s|:\-]+$/u.test(trimmed)
}

function analyzePdfPage(lines: readonly string[], startFence: FenceRun | null): PageStructure {
  const flags: FenceFlag[] = []
  let fence = startFence
  for (const line of lines) {
    if (fence === null) {
      const opener = parseFenceOpener(line)
      if (opener !== null) {
        flags.push('open')
        fence = opener
      } else {
        flags.push(null)
      }
      continue
    }
    if (isClosingFenceLine(line, fence)) {
      flags.push('close')
      fence = null
    } else {
      flags.push('inside')
    }
  }

  const tableMask = new Array<boolean>(lines.length).fill(false)
  for (let index = 0; index < lines.length; index += 1) {
    if (flags[index] !== null) continue
    const line = lines[index]
    if (line === undefined) continue
    const trimmed = line.trim()
    if (trimmed.length > 1 && trimmed.startsWith('|')) tableMask[index] = true
    if (!isTableDelimiterLine(trimmed)) continue
    tableMask[index] = true
    let up = index - 1
    while (up >= 0) {
      if (tableMask[up] === true || flags[up] !== null) break
      const candidate = lines[up]
      const trimmedUp = candidate === undefined ? '' : candidate.trim()
      if (trimmedUp === '' || !trimmedUp.includes('|')) break
      tableMask[up] = true
      up -= 1
    }
    let down = index + 1
    while (down < lines.length) {
      if (tableMask[down] === true || flags[down] !== null) break
      const candidate = lines[down]
      const trimmedDown = candidate === undefined ? '' : candidate.trim()
      if (trimmedDown === '' || !trimmedDown.includes('|')) break
      tableMask[down] = true
      down += 1
    }
  }

  return { flags, tableMask, endFence: fence }
}

function renderPdfPages(pages: readonly PdfPage[]): string {
  const blocks: string[][] = []
  let fence: FenceRun | null = null
  for (const page of pages) {
    const out: string[] = []
    let pendingBlank = false
    for (const line of page.lines) {
      if (fence === null) {
        const opener = parseFenceOpener(line)
        if (opener !== null) {
          if (pendingBlank && out.length > 0) out.push('')
          pendingBlank = false
          out.push(line)
          fence = opener
          continue
        }
        if (line.trim() === '') {
          pendingBlank = true
          continue
        }
        if (pendingBlank && out.length > 0) out.push('')
        pendingBlank = false
        out.push(line)
        continue
      }
      out.push(line)
      if (isClosingFenceLine(line, fence)) fence = null
    }

    if (page.marker !== null) {
      const block = [page.marker]
      if (out.length > 0) block.push('', ...out)
      blocks.push(block)
    } else if (out.length > 0) {
      blocks.push(out)
    }
  }

  if (blocks.length === 0) return ''
  const joined: string[] = []
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index]
    if (block === undefined) continue
    if (joined.length > 0) joined.push('')
    joined.push(...block)
  }
  return joined.join('\n')
}

/** Collapse runs of 3+ layout spaces outside inline code and link destinations. */
function collapseLayoutSpaces(line: string): string {
  const length = line.length
  let out = ''
  let index = 0
  while (index < length) {
    const char = line.charAt(index)
    if (char === '`') {
      let run = 1
      while (index + run < length && line.charAt(index + run) === '`') run += 1
      const marker = '`'.repeat(run)
      const searchLimit = Math.min(length, index + run + INLINE_CODE_PROTECT_WINDOW)
      let close = -1
      for (let cursor = index + run; cursor + run <= searchLimit; cursor += 1) {
        let matched = true
        for (let offset = 0; offset < run; offset += 1) {
          if (line.charAt(cursor + offset) !== '`') {
            matched = false
            break
          }
        }
        if (matched) {
          close = cursor
          break
        }
      }
      if (close !== -1) {
        out += line.slice(index, close + run)
        index = close + run
        continue
      }
      out += marker
      index += run
      continue
    }
    if (char === ']' && line.charAt(index + 1) === '(') {
      const searchLimit = Math.min(length, index + LINK_DEST_PROTECT_WINDOW)
      let cursor = index + 2
      let depth = 1
      let closed = false
      while (cursor < searchLimit && depth > 0) {
        const current = line.charAt(cursor)
        if (current === '\\' && cursor + 1 < searchLimit) {
          cursor += 2
          continue
        }
        if (current === '(') {
          depth += 1
          if (depth > 4) break
        } else if (current === ')') {
          depth -= 1
          if (depth === 0) closed = true
        }
        cursor += 1
      }
      if (closed) {
        out += line.slice(index, cursor)
        index = cursor
        continue
      }
    }
    if (char === ' ') {
      let end = index
      while (end < length && line.charAt(end) === ' ') end += 1
      if (end - index >= 3) {
        out += ' '
        index = end
        continue
      }
      out += line.slice(index, end)
      index = end
      continue
    }
    out += char
    index += 1
  }
  return out
}

function cleanOrdinaryLine(line: string): string {
  let end = line.length
  while (end > 0) {
    const char = line.charAt(end - 1)
    if (char !== ' ' && char !== '\t') break
    end -= 1
  }
  const stripped = line.slice(0, end)
  let start = 0
  while (start < stripped.length) {
    const char = stripped.charAt(start)
    if (char !== ' ' && char !== '\t') break
    start += 1
  }
  if (start >= 2 || (start === 1 && stripped.charAt(0) === '\t')) {
    return collapseLayoutSpaces(stripped.slice(start))
  }
  return collapseLayoutSpaces(stripped)
}

/** Rule 1: strip leading layout indentation and collapse 3+ layout spaces outside code/tables. */
export function stripPdfIndentNoise(markdown: string): string {
  const pages = splitPdfPages(markdown)
  let fence: FenceRun | null = null
  for (const page of pages) {
    const structure = analyzePdfPage(page.lines, fence)
    page.lines = page.lines.map((line, index) => {
      const flag = structure.flags[index] ?? null
      if (flag === 'inside') return line
      if (flag === 'open' || flag === 'close') return line.trimStart().replace(/[ \t]+$/u, '')
      if (structure.tableMask[index] === true) return line.trimStart().replace(/[ \t]+$/u, '')
      return cleanOrdinaryLine(line)
    })
    fence = structure.endFence
  }
  return renderPdfPages(pages)
}

function codePointCount(text: string): number {
  let count = 0
  let index = 0
  while (index < text.length) {
    const code = text.codePointAt(index)
    if (code === undefined) break
    index += code > 0xffff ? 2 : 1
    count += 1
  }
  return count
}

function isNumericColumnNoise(text: string): boolean {
  let hasDigit = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index)
    if (char >= '0' && char <= '9') {
      hasDigit = true
      continue
    }
    switch (char) {
      case ' ':
      case '\t':
      case '.':
      case ',':
      case ':':
      case ';':
      case '/':
      case '|':
      case '-':
      case '–':
      case '—':
      case '_':
      case '·':
      case '\\':
        continue
      default:
        return false
    }
  }
  return hasDigit
}

function isHeadingSpaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    (code >= 0x09 && code <= 0x0d) ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  )
}

/** Remove residual inline `##`/`###` markers from a heading title and collapse whitespace. */
export function sanitizeHeadingTitle(rawTitle: string): string {
  const length = rawTitle.length
  let end = length
  while (end > 0 && isHeadingSpaceCode(rawTitle.charCodeAt(end - 1))) end -= 1
  let hashStart = end
  while (hashStart > 0 && rawTitle.charCodeAt(hashStart - 1) === 0x23) hashStart -= 1
  const trailingHashes = end - hashStart
  if (trailingHashes >= 2) {
    end = hashStart
  } else if (trailingHashes === 1) {
    let before = hashStart
    while (before > 0 && isHeadingSpaceCode(rawTitle.charCodeAt(before - 1))) before -= 1
    if (hashStart === 0 || before < hashStart) end = before
  }

  let start = 0
  while (start < end && isHeadingSpaceCode(rawTitle.charCodeAt(start))) start += 1
  let leadingHashes = start
  while (leadingHashes < end && rawTitle.charCodeAt(leadingHashes) === 0x23) leadingHashes += 1
  if (leadingHashes - start >= 2) {
    start = leadingHashes
    while (start < end && isHeadingSpaceCode(rawTitle.charCodeAt(start))) start += 1
  }

  let out = ''
  let pendingSpace = false
  let index = start
  while (index < end) {
    const code = rawTitle.charCodeAt(index)
    if (isHeadingSpaceCode(code)) {
      if (out.length > 0) pendingSpace = true
      index += 1
      continue
    }
    if (code === 0x23) {
      let runEnd = index + 1
      while (runEnd < end && rawTitle.charCodeAt(runEnd) === 0x23) runEnd += 1
      if (runEnd - index >= 2) {
        if (out.length > 0) pendingSpace = true
        index = runEnd
        continue
      }
      if (pendingSpace) {
        out += ' '
        pendingSpace = false
      }
      out += '#'
      index = runEnd
      continue
    }
    if (pendingSpace) {
      out += ' '
      pendingSpace = false
    }
    out += rawTitle.charAt(index)
    index += 1
  }
  return out
}

/**
 * Parse a markdown heading line for PDF content.
 * Returns null when the line is not a heading; empty titles are returned with `title: ''`
 * so callers can drop them, and noise/long titles are flagged `demoted`.
 */
export function parsePdfHeadingLine(line: string): PdfHeadingLine | null {
  const empty = /^[ \t]{0,3}(#{1,6})[ \t]*$/u.exec(line)
  if (empty !== null) {
    return { level: (empty[1] ?? '#').length, title: '', demoted: false }
  }
  const match = /^[ \t]{0,3}(#{1,6})[ \t]+(.+)$/u.exec(line)
  if (match === null) return null
  const level = (match[1] ?? '#').length
  const title = sanitizeHeadingTitle(match[2] ?? '')
  if (title === '') return { level, title: '', demoted: false }
  const demoted = codePointCount(title) > MAX_HEADING_TITLE_CHARS || isNumericColumnNoise(title)
  return { level, title, demoted }
}

/** Rule 4: sanitize markdown headings outside code/tables; empty headings are removed. */
export function sanitizeMarkdownHeadings(markdown: string): string {
  const pages = splitPdfPages(markdown)
  let fence: FenceRun | null = null
  for (const page of pages) {
    const structure = analyzePdfPage(page.lines, fence)
    page.lines = page.lines.map((line, index) => {
      if ((structure.flags[index] ?? null) !== null || structure.tableMask[index] === true) return line
      const heading = parsePdfHeadingLine(line)
      if (heading === null) return line
      if (heading.title === '') return ''
      if (heading.demoted) return heading.title
      return `${'#'.repeat(heading.level)} ${heading.title}`
    })
    fence = structure.endFence
  }
  return renderPdfPages(pages)
}

function normalizeHeaderTemplate(line: string): string {
  const trimmed = line.trim()
  const withoutHeading = trimmed.replace(/^#{1,6}\s+/u, '')
  return withoutHeading.replace(/[\s\u3000]+/gu, ' ').replace(/\d+/gu, '#')
}

function isPageNumberLine(line: string, allowBare: boolean): boolean {
  const text = line
    .trim()
    .replace(/^#{1,6}\s+/u, '')
    .replace(/[\s\u3000]+/gu, ' ')
  if (text === '') return false
  if (allowBare && /^\d{1,4}$/u.test(text)) return true
  if (/^第\s*\d{1,4}\s*页(?:\s*[/／]?\s*共?\s*\d{1,4}\s*页)?$/u.test(text)) return true
  if (/^(?:page|p\.?)\s*\d{1,4}(?:\s*(?:[/／]|of|共)\s*\d{1,4})?$/iu.test(text)) return true
  if (/^\d{1,4}\s*[/／]\s*\d{1,4}$/u.test(text)) return true
  if (/^[-–—~·•]\s*\d{1,4}\s*[-–—~·•]$/u.test(text)) return true
  return false
}

/** Rule 2: remove repeated per-page headers/footers and standalone page-number lines. */
export function removeRepeatedPageHeadersFooters(markdown: string): string {
  const pages = splitPdfPages(markdown)
  const totalPages = pages.length
  interface EligibleLine {
    index: number
    line: string
    template: string
    candidate: boolean
  }
  interface PageEntries {
    page: PdfPage
    entries: EligibleLine[]
  }

  const pageEntries: PageEntries[] = []
  let fence: FenceRun | null = null
  for (const page of pages) {
    const structure = analyzePdfPage(page.lines, fence)
    fence = structure.endFence
    const eligible: number[] = []
    for (let index = 0; index < page.lines.length; index += 1) {
      if ((structure.flags[index] ?? null) !== null || structure.tableMask[index] === true) continue
      const line = page.lines[index]
      if (line === undefined) continue
      const trimmed = line.trim()
      if (trimmed === '' || trimmed.startsWith('<!--')) continue
      eligible.push(index)
    }
    const candidateSet = new Set<number>()
    for (let offset = 0; offset < 2 && offset < eligible.length; offset += 1) {
      const head = eligible[offset]
      if (head !== undefined) candidateSet.add(head)
      const tail = eligible[eligible.length - 1 - offset]
      if (tail !== undefined) candidateSet.add(tail)
    }
    const entries: EligibleLine[] = []
    for (const index of eligible) {
      const line = page.lines[index]
      if (line === undefined) continue
      entries.push({
        index,
        line,
        template: normalizeHeaderTemplate(line),
        candidate: candidateSet.has(index)
      })
    }
    pageEntries.push({ page, entries })
  }

  const removed = new Set<EligibleLine>()
  for (const { entries } of pageEntries) {
    for (const entry of entries) {
      if (isPageNumberLine(entry.line, entry.candidate)) removed.add(entry)
    }
  }

  const templatePages = new Map<string, Set<number>>()
  for (let pageIndex = 0; pageIndex < pageEntries.length; pageIndex += 1) {
    const pageEntry = pageEntries[pageIndex]
    if (pageEntry === undefined) continue
    for (const entry of pageEntry.entries) {
      if (removed.has(entry) || !entry.candidate) continue
      if (entry.template.length < 2) continue
      let seenPages = templatePages.get(entry.template)
      if (seenPages === undefined) {
        seenPages = new Set<number>()
        templatePages.set(entry.template, seenPages)
      }
      seenPages.add(pageIndex)
    }
  }

  const flagged = new Set<string>()
  for (const [template, seenPages] of templatePages) {
    const count = seenPages.size
    if (count < 2) continue
    if (count >= 3 || (totalPages >= 2 && count * 2 >= totalPages)) flagged.add(template)
  }

  if (flagged.size > 0) {
    for (const { entries } of pageEntries) {
      for (const entry of entries) {
        if (removed.has(entry) || !entry.candidate) continue
        if (flagged.has(entry.template)) removed.add(entry)
      }
    }
  }

  for (const { page, entries } of pageEntries) {
    for (const entry of entries) {
      if (removed.has(entry)) page.lines[entry.index] = ''
    }
  }
  return renderPdfPages(pages)
}

function lastCodePoint(text: string, end: number = text.length): number | undefined {
  if (end <= 0) return undefined
  const lastUnit = text.charCodeAt(end - 1)
  if (lastUnit >= 0xdc00 && lastUnit <= 0xdfff && end >= 2) {
    const prevUnit = text.charCodeAt(end - 2)
    if (prevUnit >= 0xd800 && prevUnit <= 0xdbff) {
      return ((prevUnit - 0xd800) << 10) + (lastUnit - 0xdc00) + 0x10000
    }
  }
  return lastUnit
}

function isHanLetter(code: number): boolean {
  return (
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x20000 && code <= 0x2a6df) ||
    (code >= 0x2a700 && code <= 0x2ebef) ||
    (code >= 0x2f800 && code <= 0x2fa1f)
  )
}

function isCjkLetter(code: number): boolean {
  return (
    isHanLetter(code) ||
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0x31f0 && code <= 0x31ff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0x1100 && code <= 0x11ff)
  )
}

const CJK_CONTINUE_PUNCT: ReadonlySet<number> = new Set([
  0x3001, // 、
  0xff0c, // ，
  0xff1b, // ；
  0x2026, // …
  0x2014, // —
  0x2013, // –
  0xff5e, // ～
  0x301c, // 〜
  0x00b7, // ·
  0x30fb, // ・
  0x300c, // 「
  0x300e, // 『
  0xff08, // （
  0x300a, // 《
  0x3008, // 〈
  0x3010, // 【
  0x3014, // 〔
  0x3016, // 〖
  0x201c, // “
  0x2018, // ‘
  0xff3b, // ［
  0xff5b, // ｛
  0x300d, // 」
  0x300f, // 』
  0xff09, // ）
  0x300b, // 》
  0x3009, // 〉
  0x3011, // 】
  0x3015, // 〕
  0x3017, // 〗
  0x201d, // ”
  0x2019, // ’
  0xff3d, // ］
  0xff5d // ｝
])

function canJoinCjkText(prev: string, next: string): boolean {
  const prevLast = lastCodePoint(prev)
  if (prevLast === undefined) return false
  if (!isCjkLetter(prevLast) && !CJK_CONTINUE_PUNCT.has(prevLast)) return false
  const nextFirst = next.codePointAt(0)
  if (nextFirst === undefined) return false
  return isCjkLetter(nextFirst)
}

function isCjkJoinEnd(text: string): boolean {
  const last = lastCodePoint(text.trimEnd())
  if (last === undefined) return false
  return isCjkLetter(last) || CJK_CONTINUE_PUNCT.has(last)
}

function isStructuralLine(line: string): boolean {
  const trimmed = line.trimStart()
  if (trimmed === '') return true
  if (trimmed.startsWith('<!--') || trimmed.startsWith('>')) return true
  if (/^#{1,6}(?:\s|$)/u.test(trimmed)) return true
  if (/^[-*+•·]\s+/u.test(trimmed)) return true
  if (/^\d{1,3}[.)、]\s+/u.test(trimmed)) return true
  if (/^[A-Za-z][.)]\s+/u.test(trimmed)) return true
  if (/^(?:-{3,}|\*{3,}|_{3,})$/u.test(trimmed)) return true
  return false
}

/** Rule 3: join CJK soft line wraps inside the same page. */
export function joinCjkSoftLines(markdown: string): string {
  const pages = splitPdfPages(markdown)
  let fence: FenceRun | null = null
  for (const page of pages) {
    const structure = analyzePdfPage(page.lines, fence)
    fence = structure.endFence
    const out: string[] = []
    let joinable = false
    for (let index = 0; index < page.lines.length; index += 1) {
      const line = page.lines[index] ?? ''
      if ((structure.flags[index] ?? null) !== null || structure.tableMask[index] === true) {
        out.push(line)
        joinable = false
        continue
      }
      if (line.trim() === '') {
        out.push('')
        joinable = false
        continue
      }
      if (isStructuralLine(line)) {
        out.push(line)
        joinable = false
        continue
      }
      if (joinable && out.length > 0) {
        const previous = out[out.length - 1] ?? ''
        const previousTrimmed = previous.trimEnd()
        const nextTrimmed = line.trimStart()
        if (canJoinCjkText(previousTrimmed, nextTrimmed)) {
          const merged = previousTrimmed + nextTrimmed
          out[out.length - 1] = merged
          joinable = isCjkJoinEnd(merged)
          continue
        }
      }
      out.push(line)
      joinable = isCjkJoinEnd(line.trimEnd())
    }
    page.lines = out
  }
  return renderPdfPages(pages)
}

function protectedMarkdownSpanEnd(line: string, start: number): number {
  const length = line.length
  const first = line.charAt(start)
  if (first === '`') {
    let run = 1
    while (start + run < length && line.charAt(start + run) === '`') run += 1
    const limit = Math.min(length, start + run + INLINE_CODE_PROTECT_WINDOW)
    let cursor = start + run
    while (cursor + run <= limit) {
      let matched = true
      for (let offset = 0; offset < run; offset += 1) {
        if (line.charAt(cursor + offset) !== '`') {
          matched = false
          break
        }
      }
      if (matched) return cursor + run
      cursor += 1
    }
    return start + run
  }
  const bracketStart = first === '[' ? start : first === '!' && line.charAt(start + 1) === '[' ? start + 1 : -1
  if (bracketStart === -1) return start
  const limit = Math.min(length, start + LINK_DEST_PROTECT_WINDOW)
  let cursor = bracketStart + 1
  let depth = 1
  while (cursor < limit && depth > 0) {
    const char = line.charAt(cursor)
    if (char === '\\' && cursor + 1 < limit) {
      cursor += 2
      continue
    }
    if (char === '[') depth += 1
    else if (char === ']') depth -= 1
    cursor += 1
  }
  if (depth !== 0 || line.charAt(cursor) !== '(') return start
  cursor += 1
  let parenDepth = 1
  while (cursor < limit && parenDepth > 0) {
    const char = line.charAt(cursor)
    if (char === '\\' && cursor + 1 < limit) {
      cursor += 2
      continue
    }
    if (char === '(') {
      parenDepth += 1
      if (parenDepth > 4) return start
    } else if (char === ')') {
      parenDepth -= 1
      if (parenDepth === 0) return cursor + 1
    }
    cursor += 1
  }
  return start
}

function normalizeTableCjkSpacingLine(line: string): string {
  const length = line.length
  let out = ''
  let index = 0
  while (index < length) {
    const char = line.charAt(index)
    if (char === '`' || char === '[' || (char === '!' && line.charAt(index + 1) === '[')) {
      const spanEnd = protectedMarkdownSpanEnd(line, index)
      if (spanEnd > index) {
        out += line.slice(index, spanEnd)
        index = spanEnd
        continue
      }
    }
    if (char === ' ' || char === '\t') {
      let runEnd = index + 1
      while (runEnd < length) {
        const nextChar = line.charAt(runEnd)
        if (nextChar !== ' ' && nextChar !== '\t') break
        runEnd += 1
      }
      const previous = lastCodePoint(line, index)
      const next = runEnd < length ? line.codePointAt(runEnd) : undefined
      if (previous !== undefined && next !== undefined && isHanLetter(previous) && isHanLetter(next)) {
        index = runEnd
        continue
      }
      out += line.slice(index, runEnd)
      index = runEnd
      continue
    }
    out += char
    index += 1
  }
  return out
}

/**
 * Remove horizontal whitespace between two CJK Han characters inside markdown
 * table rows (outside fenced code). Links, inline code, `|` boundaries and
 * non-Han spacing are preserved.
 */
export function normalizeTableCjkSpacing(markdown: string): string {
  const pages = splitPdfPages(markdown)
  let fence: FenceRun | null = null
  for (const page of pages) {
    const structure = analyzePdfPage(page.lines, fence)
    fence = structure.endFence
    page.lines = page.lines.map((line, index) => {
      if ((structure.flags[index] ?? null) !== null || structure.tableMask[index] !== true) return line
      return normalizeTableCjkSpacingLine(line)
    })
  }
  return renderPdfPages(pages)
}

function isPdfWhitespaceByte(value: number): boolean {
  return value === 0x00 || value === 0x09 || value === 0x0a || value === 0x0c || value === 0x0d || value === 0x20
}

interface ParsedPdfString {
  value: number[]
  nextIndex: number
  truncated: boolean
}

function parsePdfLiteralString(bytes: Uint8Array, openIndex: number): ParsedPdfString {
  const length = bytes.length
  const value: number[] = []
  let index = openIndex + 1
  let depth = 1
  while (index < length) {
    const byte = bytes[index]
    if (byte === undefined) break
    if (byte === 0x5c) {
      index += 1
      const next = bytes[index]
      if (next === undefined) return { value, nextIndex: length, truncated: true }
      if (next === 0x6e) {
        value.push(0x0a)
        index += 1
      } else if (next === 0x72) {
        value.push(0x0d)
        index += 1
      } else if (next === 0x74) {
        value.push(0x09)
        index += 1
      } else if (next === 0x62) {
        value.push(0x08)
        index += 1
      } else if (next === 0x66) {
        value.push(0x0c)
        index += 1
      } else if (next === 0x28 || next === 0x29 || next === 0x5c) {
        value.push(next)
        index += 1
      } else if (next === 0x0d) {
        index += 1
        if (bytes[index] === 0x0a) index += 1
      } else if (next === 0x0a) {
        index += 1
      } else if (next >= 0x30 && next <= 0x37) {
        let octal = next - 0x30
        index += 1
        for (let digit = 1; digit < 3; digit += 1) {
          const candidate = bytes[index]
          if (candidate === undefined || candidate < 0x30 || candidate > 0x37) break
          octal = octal * 8 + (candidate - 0x30)
          index += 1
        }
        value.push(octal & 0xff)
      } else {
        value.push(next)
        index += 1
      }
      if (value.length > MAX_PDF_URI_STRING_BYTES) return { value: [], nextIndex: index, truncated: true }
      continue
    }
    if (byte === 0x28) {
      depth += 1
      value.push(byte)
    } else if (byte === 0x29) {
      depth -= 1
      if (depth === 0) return { value, nextIndex: index + 1, truncated: false }
      value.push(byte)
    } else {
      value.push(byte)
    }
    index += 1
    if (value.length > MAX_PDF_URI_STRING_BYTES) return { value: [], nextIndex: index, truncated: true }
  }
  return { value: [], nextIndex: length, truncated: true }
}

function hexValue(byte: number): number {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x37
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x57
  return -1
}

function parsePdfHexString(bytes: Uint8Array, openIndex: number): ParsedPdfString {
  const length = bytes.length
  const value: number[] = []
  let high = -1
  let index = openIndex + 1
  while (index < length) {
    const byte = bytes[index]
    if (byte === undefined) break
    if (byte === 0x3e) {
      if (high >= 0) value.push(high << 4)
      return { value, nextIndex: index + 1, truncated: false }
    }
    if (isPdfWhitespaceByte(byte)) {
      index += 1
      continue
    }
    const digit = hexValue(byte)
    if (digit < 0) return { value: [], nextIndex: index, truncated: true }
    if (high < 0) high = digit
    else {
      value.push((high << 4) | digit)
      high = -1
      if (value.length > MAX_PDF_URI_STRING_BYTES) return { value: [], nextIndex: index + 1, truncated: true }
    }
    index += 1
  }
  return { value: [], nextIndex: length, truncated: true }
}

function decodePdfStringBytes(bytes: readonly number[]): string {
  if (bytes.length === 0) return ''
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return utf16beDecoder.decode(Uint8Array.from(bytes.slice(2)))
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return utf16leDecoder.decode(Uint8Array.from(bytes.slice(2)))
  }
  return utf8Decoder.decode(Uint8Array.from(bytes))
}

function validatePdfUrl(raw: string): string | undefined {
  const url = raw.trim()
  if (url.length < 8 || url.length > MAX_PDF_URI_LENGTH) return undefined
  if (url.includes('\ufffd')) return undefined
  if (!/^https?:\/\//iu.test(url)) return undefined
  for (let index = 0; index < url.length; index += 1) {
    const code = url.charCodeAt(index)
    if (code <= 0x20 || code === 0x7f) return undefined
    if (code === 0x3c || code === 0x3e || code === 0x22 || code === 0x60) return undefined
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  if (parsed.hostname === '') return undefined
  return url
}

/** Rule 5a: extract unique http(s) URI links from raw PDF `/URI` strings. */
export function extractPdfUriLinks(rawBytes: Uint8Array): string[] {
  const links: string[] = []
  const seen = new Set<string>()
  const length = rawBytes.length
  let index = 0
  while (index + 4 < length) {
    if (
      !(
        rawBytes[index] === 0x2f &&
        rawBytes[index + 1] === 0x55 &&
        rawBytes[index + 2] === 0x52 &&
        rawBytes[index + 3] === 0x49
      )
    ) {
      index += 1
      continue
    }
    const after = rawBytes[index + 4]
    if (after === undefined) break
    if (after !== 0x28 && after !== 0x3c && !isPdfWhitespaceByte(after)) {
      index += 4
      continue
    }
    let cursor = index + 4
    while (cursor < length) {
      const byte = rawBytes[cursor]
      if (byte === undefined || !isPdfWhitespaceByte(byte)) break
      cursor += 1
    }
    const open = rawBytes[cursor]
    let parsed: ParsedPdfString | undefined
    if (open === 0x28) {
      parsed = parsePdfLiteralString(rawBytes, cursor)
    } else if (open === 0x3c) {
      if (cursor + 1 < length && rawBytes[cursor + 1] === 0x3c) {
        index = cursor + 2
        continue
      }
      parsed = parsePdfHexString(rawBytes, cursor)
    }
    if (parsed === undefined) {
      index = cursor > index ? cursor : index + 4
      continue
    }
    index = parsed.nextIndex > index ? parsed.nextIndex : index + 4
    if (parsed.truncated) continue
    const url = validatePdfUrl(decodePdfStringBytes(parsed.value))
    if (url === undefined || seen.has(url)) continue
    seen.add(url)
    links.push(url)
    if (links.length >= MAX_PDF_URI_LINKS) break
  }
  return links
}

function containsCjk(text: string): boolean {
  let index = 0
  while (index < text.length) {
    const code = text.codePointAt(index)
    if (code === undefined) break
    if (isCjkLetter(code)) return true
    index += code > 0xffff ? 2 : 1
  }
  return false
}

function markdownLinkLine(url: string): string {
  const label = url.replace(/[\[\]\\]/gu, '\\$&')
  const destination = /[()\\]/u.test(url) ? `<${url}>` : url
  return `- [${label}](${destination})`
}

/** Rule 5b: append unique links not already mentioned in the markdown to a trailing links section. */
export function appendPdfUriLinks(markdown: string, links: readonly string[]): string {
  const fresh: string[] = []
  const seen = new Set<string>()
  for (const link of links) {
    if (link === '' || seen.has(link)) continue
    seen.add(link)
    if (markdown.includes(link)) continue
    fresh.push(link)
  }
  if (fresh.length === 0) return markdown
  const heading = containsCjk(markdown) ? '文档外链' : 'Links'
  const lines = fresh.map((link) => markdownLinkLine(link))
  const section = `## ${heading}\n\n${lines.join('\n')}`
  const base = markdown.trimEnd()
  return base === '' ? section : `${base}\n\n${section}`
}

/** True when markdown still has text other than page markers after cleanup. */
export function hasPdfVisibleContent(markdown: string): boolean {
  let index = 0
  const length = markdown.length
  while (index <= length) {
    let end = markdown.indexOf('\n', index)
    if (end === -1) end = length
    let lineEnd = end
    if (lineEnd > index && markdown.charCodeAt(lineEnd - 1) === 0x0d) lineEnd -= 1
    const trimmed = markdown.slice(index, lineEnd).trim()
    if (trimmed !== '' && parsePageMarker(trimmed) === null) return true
    if (end === length) break
    index = end + 1
  }
  return false
}

const MAX_PDF_CLEANUP_PASSES = 6

/** Full PDF markdown cleanup pipeline. Runs to a fixed point; page markers are preserved. */
export function cleanPdfMarkdown(markdown: string, rawBytes?: Uint8Array): string {
  if (markdown === '') return ''
  const links = rawBytes !== undefined && rawBytes.length > 0 ? extractPdfUriLinks(rawBytes) : []
  let text = markdown.replace(/\r\n?/gu, '\n')
  let linksPlaced = false
  for (let pass = 0; pass < MAX_PDF_CLEANUP_PASSES; pass += 1) {
    let next = stripPdfIndentNoise(text)
    next = sanitizeMarkdownHeadings(next)
    next = removeRepeatedPageHeadersFooters(next)
    next = joinCjkSoftLines(next)
    next = normalizeTableCjkSpacing(next)
    if (next !== text) {
      text = next
      continue
    }
    if (!linksPlaced && links.length > 0) {
      const withLinks = appendPdfUriLinks(next, links)
      if (withLinks !== next) {
        text = withLinks
        linksPlaced = true
        continue
      }
    }
    return text
  }
  return text
}
