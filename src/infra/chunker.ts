/**
 * Heading-aware Markdown/text chunker + zero-LLM context prefix,
 * wiki-link parser and inline image placeholder helpers.
 */

import type { KbChunkDraft, KbTocEntry } from '../types.ts'
import { parsePageMarker, parsePdfHeadingLine } from './pdf-cleanup.ts'
import { chunkCodeDocument, codeLanguageOf } from './code-chunker.ts'
import {
  extractImageIds,
  fenceMatch,
  scanObsidianCommentRanges,
  stripImageTokens,
  stripObsidianComments
} from './obsidian-syntax.ts'
import { buildContextPrefix, countChars } from './text-metrics.ts'
import type { ChunkDocumentInput, ChunkDocumentResult } from './text-metrics.ts'

export { buildContextPrefix, countChars, countUtf8Chars } from './text-metrics.ts'
export type { ChunkDocumentInput, ChunkDocumentResult } from './text-metrics.ts'

export const DEFAULT_CHUNK_CHARS = 512
export const DEFAULT_CHUNK_OVERLAP = 80

/** Markdown thematic break: at least three `-`/`*`/`_` of the same char, spaces/tabs allowed between. */
const THEMATIC_BREAK = /^([-*_])(?:[ \t]*\1){2,}$/u

/**
 * True when `text` has at least one non-blank line and every non-blank line is
 * a markdown thematic break (`---`, `***`, `___`, spaced repeats). Such
 * separator-only chunks carry no retrievable content.
 */
export function isSeparatorOnlyText(text: string): boolean {
  let seen = false
  for (const rawLine of text.replace(/\r\n?/gu, '\n').split('\n')) {
    const line = rawLine.trim()
    if (line === '') continue
    if (!THEMATIC_BREAK.test(line)) return false
    seen = true
  }
  return seen
}

export interface WikiLink {
  target: string
  heading?: string
  alias?: string
  raw: string
  index: number
}

export interface InlineImageRef {
  alt: string
  url: string
  raw: string
  index: number
}

/** Remove inline image placeholders so they never reach BM25 or vectors by default. */
export function stripImagePlaceholders(text: string): string {
  return stripImageTokens(text)
}

/** Image ids from valid tokens (specs ignored). */
export function extractImagePlaceholders(text: string): string[] {
  return extractImageIds(text)
}

/** Index text from already document-level comment-stripped chunk content. */
export function chunkIndexTextFromContent(contextPrefix: string, indexContent: string): string {
  const body = stripImagePlaceholders(indexContent).trim()
  return body === '' ? contextPrefix.trim() : `${contextPrefix.trim()}\n${body}`.trim()
}

/**
 * Single-chunk compatibility text fed to BM25/embeddings. Service indexing uses
 * `chunkIndexTextFromContent` with document-level cross-chunk stripping.
 */
export function chunkIndexText(contextPrefix: string, content: string): string {
  return chunkIndexTextFromContent(contextPrefix, stripObsidianComments(content))
}

export function parseWikiLinks(text: string): WikiLink[] {
  const links: WikiLink[] = []
  const lines = text.split('\n')
  let fence: '`' | '~' | null = null
  let offset = 0
  for (const line of lines) {
    const marker = fenceMatch(line)
    if (fence !== null) {
      if (marker === fence) fence = null
      offset += line.length + 1
      continue
    }
    if (marker !== null) {
      fence = marker
      offset += line.length + 1
      continue
    }
    const pattern = /\[\[([^\[\]\n]+)\]\]/gu
    for (const match of line.matchAll(pattern)) {
      const inner = match[1] ?? ''
      if (inner.startsWith('kb-img:')) continue
      if ((match.index ?? 0) > 0 && line[(match.index ?? 0) - 1] === '!') continue
      const pipe = inner.indexOf('|')
      const left = (pipe === -1 ? inner : inner.slice(0, pipe)).trim()
      const alias = pipe === -1 ? '' : inner.slice(pipe + 1).trim()
      const hash = left.indexOf('#')
      const target = (hash === -1 ? left : left.slice(0, hash)).trim()
      const heading = hash === -1 ? '' : left.slice(hash + 1).trim()
      if (target === '' && heading === '') continue
      links.push({
        target,
        ...(heading === '' ? {} : { heading }),
        ...(alias === '' ? {} : { alias }),
        raw: match[0],
        index: offset + (match.index ?? 0)
      })
    }
    offset += line.length + 1
  }
  return links
}

interface LineImageMatch {
  start: number
  end: number
  alt: string
  url: string
}

function scanLineImageMatches(line: string): LineImageMatch[] {
  const matches: LineImageMatch[] = []
  let position = 0
  while (position < line.length) {
    const start = line.indexOf('![', position)
    if (start === -1) break
    const nextOpen = line.indexOf('![', start + 2)
    const limit = nextOpen === -1 ? line.length : nextOpen
    let close = -1
    for (let index = start + 2; index < limit; index += 1) {
      if (line[index] === ']') {
        close = index
        break
      }
    }
    if (close === -1 || line[close + 1] !== '(') {
      position = start + 2
      continue
    }
    let cursor = close + 2
    if (cursor >= limit || line[cursor] === ')' || /\s/u.test(line[cursor] ?? '')) {
      position = start + 2
      continue
    }
    const urlStart = cursor
    while (cursor < limit && line[cursor] !== ')' && !/\s/u.test(line[cursor] ?? '')) cursor += 1
    if (cursor === urlStart) {
      position = start + 2
      continue
    }
    const url = line.slice(urlStart, cursor)
    let end = -1
    if (cursor < limit && line[cursor] === ')') {
      end = cursor + 1
    } else if (cursor < limit && /\s/u.test(line[cursor] ?? '')) {
      while (cursor < limit && /\s/u.test(line[cursor] ?? '')) cursor += 1
      if (line[cursor] !== '"') {
        position = start + 2
        continue
      }
      cursor += 1
      const closeQuote = line.indexOf('"', cursor)
      if (closeQuote === -1 || closeQuote >= limit || line[closeQuote + 1] !== ')') {
        position = start + 2
        continue
      }
      end = closeQuote + 2
    }
    if (end === -1) {
      position = start + 2
      continue
    }
    matches.push({ start, end, alt: line.slice(start + 2, close), url })
    position = end
  }
  return matches
}

export function scanInlineImages(
  text: string,
  options: { skipObsidianComments?: boolean } = {}
): InlineImageRef[] {
  const refs: InlineImageRef[] = []
  const lines = text.split('\n')
  let fence: '`' | '~' | null = null
  const commentRanges = options.skipObsidianComments === true && text.includes('%%')
    ? scanObsidianCommentRanges(text)
    : []
  let rangeIndex = 0
  const overlapsComment = (start: number, end: number): boolean => {
    while (rangeIndex < commentRanges.length && (commentRanges[rangeIndex]?.end ?? 0) <= start) {
      rangeIndex += 1
    }
    const range = commentRanges[rangeIndex]
    return range !== undefined && range.start < end && range.end > start
  }
  let offset = 0
  for (const line of lines) {
    const marker = fenceMatch(line)
    if (fence !== null) {
      if (marker === fence) fence = null
      offset += line.length + 1
      continue
    }
    if (marker !== null) {
      fence = marker
      offset += line.length + 1
      continue
    }
    for (const match of scanLineImageMatches(line)) {
      const start = offset + match.start
      const end = offset + match.end
      if (overlapsComment(start, end)) continue
      refs.push({
        alt: match.alt,
        url: match.url,
        raw: line.slice(match.start, match.end),
        index: start
      })
    }
    offset += line.length + 1
  }
  return refs
}

/** Replace matching inline image markdown with `[[kb-img:<assetId>]]`. */
export function replaceInlineImages(
  text: string,
  resolveAssetId: (url: string, alt: string) => string | undefined,
  options: { skipObsidianComments?: boolean } = {}
): string {
  const refs = scanInlineImages(text, options)
  if (refs.length === 0) return text
  let out = ''
  let cursor = 0
  for (const ref of refs) {
    if (ref.index < cursor) continue
    out += text.slice(cursor, ref.index)
    const assetId = resolveAssetId(ref.url, ref.alt)
    out += assetId === undefined ? ref.raw : `[[kb-img:${assetId}]]`
    cursor = ref.index + ref.raw.length
  }
  out += text.slice(cursor)
  return out
}

interface Section {
  title: string
  level: number
  headingPath: string
  lines: string[]
}

function flushSection(section: Section | undefined, sections: Section[]): void {
  if (section === undefined) return
  sections.push(section)
}

function splitSections(title: string, content: string): Section[] {
  const lines = content.replace(/\r\n?/gu, '\n').split('\n')
  const sections: Section[] = []
  let current: Section | undefined
  let fence: '`' | '~' | null = null
  const stack: { level: number; title: string }[] = []

  for (const line of lines) {
    const marker = fenceMatch(line)
    if (fence !== null) {
      current = current ?? { title, level: 0, headingPath: '', lines: [] }
      current.lines.push(line)
      if (marker === fence) fence = null
      continue
    }
    if (marker !== null) {
      fence = marker
      current = current ?? { title, level: 0, headingPath: '', lines: [] }
      current.lines.push(line)
      continue
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line)
    if (heading === null) {
      current = current ?? { title, level: 0, headingPath: '', lines: [] }
      current.lines.push(line)
      continue
    }
    const level = (heading[1] ?? '#').length
    const headingTitle = (heading[2] ?? '').trim()
    if (headingTitle === '') {
      current = current ?? { title, level: 0, headingPath: '', lines: [] }
      current.lines.push(line)
      continue
    }
    flushSection(current, sections)
    while (stack.length > 0 && (stack[stack.length - 1]?.level ?? 0) >= level) stack.pop()
    stack.push({ level, title: headingTitle })
    current = {
      title: headingTitle,
      level,
      headingPath: stack.map((item) => item.title).join(' > '),
      lines: []
    }
  }
  flushSection(current, sections)
  return sections
}

function splitLongParagraph(paragraph: string, maxChars: number, overlap: number): string[] {
  const pieces: string[] = []
  const step = Math.max(1, maxChars - Math.min(overlap, Math.floor(maxChars / 2)))
  for (let start = 0; start < paragraph.length; start += step) {
    const piece = paragraph.slice(start, start + maxChars).trim()
    if (piece !== '') pieces.push(piece)
    if (start + maxChars >= paragraph.length) break
  }
  return pieces
}

function packParagraphs(body: string, maxChars: number, overlap: number): string[] {
  const paragraphs = body
    .split(/\n{2,}/u)
    .map((part) => part.trim())
    .filter((part) => part !== '' && !isSeparatorOnlyText(part))
  const chunks: string[] = []
  let current = ''
  const flush = (): void => {
    const trimmed = current.trim()
    if (trimmed !== '') chunks.push(trimmed)
    current = ''
  }
  for (const paragraph of paragraphs) {
    if (paragraph.length > maxChars) {
      flush()
      chunks.push(...splitLongParagraph(paragraph, maxChars, overlap))
      continue
    }
    if (current === '') {
      current = paragraph
      continue
    }
    if (current.length + 2 + paragraph.length <= maxChars) {
      current += `\n\n${paragraph}`
      continue
    }
    const tail = overlap > 0 ? current.slice(-overlap) : ''
    flush()
    const next = tail === '' ? paragraph : `${tail}\n\n${paragraph}`
    current = next.length <= maxChars ? next : paragraph
  }
  flush()
  return chunks
}

const PDF_SHORT_CHUNK_CHARS = 40

function hasPdfPageMarkers(content: string): boolean {
  if (!content.includes('<!--')) return false
  let index = 0
  let fence: '`' | '~' | null = null
  while (index < content.length) {
    let end = content.indexOf('\n', index)
    if (end === -1) end = content.length
    let lineEnd = end
    if (lineEnd > index && content.charCodeAt(lineEnd - 1) === 0x0d) lineEnd -= 1
    const line = content.slice(index, lineEnd)
    if (fence !== null) {
      if (fenceMatch(line) === fence) fence = null
    } else {
      const marker = fenceMatch(line)
      if (marker !== null) fence = marker
      else if (parsePageMarker(line) !== null) return true
    }
    index = end + 1
  }
  return false
}

function isPdfChunkInput(input: ChunkDocumentInput): boolean {
  const fileName = input.fileName?.trim().toLowerCase() ?? ''
  if (fileName.endsWith('.pdf')) return true
  return hasPdfPageMarkers(input.content)
}

interface PdfSection {
  title: string
  level: number
  headingPath: string
  headingId: number
  pageIndex: number
  pageNumber: number | null
  lines: string[]
}

interface PdfHeadingFrame {
  level: number
  title: string
  id: number
}

interface PdfChunkDraft {
  content: string
  chars: number
  pageIndex: number
  pageNumber: number | null
  title: string
  level: number
  headingPath: string
  headingId: number
}

interface PdfChunkGroup {
  content: string
  chars: number
  pageIndex: number
  pageNumber: number | null
  title: string
  level: number
  headingPath: string
  headingIds: Set<number>
}

interface PdfHeadingInfo {
  title: string
  level: number
  headingPath: string
  order: number
  chars: number
}

function splitPdfSections(title: string, content: string, fallbackPageNo: number | null): PdfSection[] {
  const lines = content.replace(/\r\n?/gu, '\n').split('\n')
  const sections: PdfSection[] = []
  const stack: PdfHeadingFrame[] = []
  let current: PdfSection | undefined
  let fence: '`' | '~' | null = null
  let pageIndex = 0
  let pageNumber: number | null = fallbackPageNo
  let headingCounter = 0

  const flush = (): void => {
    if (current !== undefined) sections.push(current)
    current = undefined
  }
  const ensureCurrent = (): PdfSection => {
    if (current !== undefined) return current
    const top = stack[stack.length - 1]
    const section: PdfSection =
      top === undefined
        ? { title, level: 0, headingPath: '', headingId: 0, pageIndex, pageNumber, lines: [] }
        : {
            title: top.title,
            level: top.level,
            headingPath: stack.map((item) => item.title).join(' > '),
            headingId: top.id,
            pageIndex,
            pageNumber,
            lines: []
          }
    current = section
    return section
  }

  for (const line of lines) {
    if (fence !== null) {
      ensureCurrent().lines.push(line)
      if (fenceMatch(line) === fence) fence = null
      continue
    }
    const marker = fenceMatch(line)
    if (marker !== null) {
      fence = marker
      ensureCurrent().lines.push(line)
      continue
    }
    const pageMarker = parsePageMarker(line)
    if (pageMarker !== null) {
      flush()
      pageIndex += 1
      pageNumber = pageMarker
      continue
    }
    const heading = parsePdfHeadingLine(line)
    if (heading !== null) {
      if (heading.title === '') continue
      if (!heading.demoted) {
        flush()
        while (stack.length > 0 && (stack[stack.length - 1]?.level ?? 0) >= heading.level) stack.pop()
        headingCounter += 1
        const frame: PdfHeadingFrame = { level: heading.level, title: heading.title, id: headingCounter }
        stack.push(frame)
        current = {
          title: frame.title,
          level: frame.level,
          headingPath: stack.map((item) => item.title).join(' > '),
          headingId: frame.id,
          pageIndex,
          pageNumber,
          lines: []
        }
        continue
      }
      ensureCurrent().lines.push(heading.title)
      continue
    }
    if (line.trim() === '') {
      if (current !== undefined) current.lines.push(line)
      continue
    }
    ensureCurrent().lines.push(line)
  }
  flush()
  return sections
}

function chunkPdfDocument(
  input: ChunkDocumentInput,
  inputTitle: string,
  maxChars: number,
  overlap: number
): ChunkDocumentResult {
  const sections = splitPdfSections(inputTitle, input.content, input.pageNo ?? null)
  const drafts: PdfChunkDraft[] = []
  const headingInfos = new Map<number, PdfHeadingInfo>()
  let nextHeadingOrder = 0

  for (const section of sections) {
    const body = section.lines.join('\n').trim()
    if (body === '') continue
    const pieces = packParagraphs(body, maxChars, overlap)
    if (pieces.length === 0) continue
    for (const piece of pieces) {
      if (isSeparatorOnlyText(piece)) continue
      const chars = countChars(piece)
      drafts.push({
        content: piece,
        chars,
        pageIndex: section.pageIndex,
        pageNumber: section.pageNumber,
        title: section.title,
        level: section.level,
        headingPath: section.headingPath,
        headingId: section.headingId
      })
      if (section.headingId > 0) {
        let info = headingInfos.get(section.headingId)
        if (info === undefined) {
          info = {
            title: section.title,
            level: section.level,
            headingPath: section.headingPath,
            order: nextHeadingOrder,
            chars: 0
          }
          nextHeadingOrder += 1
          headingInfos.set(section.headingId, info)
        }
        info.chars += chars
      }
    }
  }

  const groups: PdfChunkGroup[] = []
  for (const draft of drafts) {
    const last = groups[groups.length - 1]
    if (
      last !== undefined &&
      last.pageIndex === draft.pageIndex &&
      (last.chars < PDF_SHORT_CHUNK_CHARS || draft.chars < PDF_SHORT_CHUNK_CHARS)
    ) {
      const combined = `${last.content}\n\n${draft.content}`
      const combinedChars = countChars(combined)
      if (combinedChars <= maxChars) {
        if (last.chars < PDF_SHORT_CHUNK_CHARS && draft.chars >= PDF_SHORT_CHUNK_CHARS) {
          last.title = draft.title
          last.level = draft.level
          last.headingPath = draft.headingPath
        }
        last.content = combined
        last.chars = combinedChars
        if (draft.headingId > 0) last.headingIds.add(draft.headingId)
        continue
      }
    }
    const headingIds = new Set<number>()
    if (draft.headingId > 0) headingIds.add(draft.headingId)
    groups.push({
      content: draft.content,
      chars: draft.chars,
      pageIndex: draft.pageIndex,
      pageNumber: draft.pageNumber,
      title: draft.title,
      level: draft.level,
      headingPath: draft.headingPath,
      headingIds
    })
  }

  const chunks: KbChunkDraft[] = []
  const headingChunkIndices = new Map<number, number[]>()
  for (const group of groups) {
    const index = chunks.length
    chunks.push({
      section_title: group.title,
      heading_path: group.headingPath,
      heading_level: group.level,
      page_no: group.pageNumber,
      context_prefix: buildContextPrefix(inputTitle, group.headingPath, input.docDate ?? null),
      char_count: group.chars,
      content: group.content
    })
    for (const headingId of group.headingIds) {
      let indices = headingChunkIndices.get(headingId)
      if (indices === undefined) {
        indices = []
        headingChunkIndices.set(headingId, indices)
      }
      indices.push(index)
    }
  }

  const orderedHeadings = [...headingInfos.entries()].sort((left, right) => left[1].order - right[1].order)
  const toc: KbTocEntry[] = []
  for (const [headingId, info] of orderedHeadings) {
    const indices = headingChunkIndices.get(headingId)
    if (indices === undefined || indices.length === 0) continue
    let start = indices[0] ?? 0
    let end = start
    for (const index of indices) {
      if (index < start) start = index
      if (index > end) end = index
    }
    toc.push({
      title: info.title,
      level: info.level,
      heading_path: info.headingPath,
      start_chunk_index: start,
      end_chunk_index: end,
      char_count: info.chars
    })
  }

  return { chunks, toc, charCount: countChars(input.content) }
}

export function chunkDocument(input: ChunkDocumentInput): ChunkDocumentResult {
  const inputTitle = input.title.trim() || 'Untitled'
  const maxChars = Math.max(80, Math.trunc(input.maxChars ?? DEFAULT_CHUNK_CHARS))
  const overlap = Math.max(0, Math.min(Math.trunc(input.overlapChars ?? DEFAULT_CHUNK_OVERLAP), Math.floor(maxChars / 2)))
  const language = codeLanguageOf(input.fileName)
  if (language !== null) {
    const codeResult = chunkCodeDocument(input, inputTitle, language, maxChars, overlap)
    if (codeResult !== null) return codeResult
  }
  if (isPdfChunkInput(input)) return chunkPdfDocument(input, inputTitle, maxChars, overlap)
  const sections = splitSections(inputTitle, input.content)
  const chunks: KbChunkDraft[] = []
  const toc: KbTocEntry[] = []

  for (const section of sections) {
    const body = section.lines.join('\n').trim()
    if (body === '') continue
    const pieces = packParagraphs(body, maxChars, overlap)
    if (pieces.length === 0) continue
    const startChunkIndex = chunks.length
    let sectionChars = 0
    for (const piece of pieces) {
      if (isSeparatorOnlyText(piece)) continue
      const contextPrefix = buildContextPrefix(inputTitle, section.headingPath, input.docDate ?? null)
      const pieceChars = countChars(piece)
      chunks.push({
        section_title: section.title,
        heading_path: section.headingPath,
        heading_level: section.level,
        page_no: input.pageNo ?? null,
        context_prefix: contextPrefix,
        char_count: pieceChars,
        content: piece
      })
      sectionChars += pieceChars
    }
    if (chunks.length === startChunkIndex) continue
    const endChunkIndex = chunks.length - 1
    if (section.level >= 1) {
      toc.push({
        title: section.title,
        level: section.level,
        heading_path: section.headingPath,
        start_chunk_index: startChunkIndex,
        end_chunk_index: endChunkIndex,
        char_count: sectionChars
      })
    }
  }

  return { chunks, toc, charCount: countChars(input.content) }
}
