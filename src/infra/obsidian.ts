/**
 * Pure Obsidian-compatibility helpers shared by server parsing, indexing and export.
 *
 * Kept dependency-light (only `yaml` plus pure local modules) so unit tests can
 * import the helpers directly. Every media token scan goes through
 * `parseImageToken` so spec validation is identical everywhere.
 */

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { normalizeFolderPath } from './folder-path.ts'
import type { KbDocumentRow } from '../types.ts'

export const MAX_IMAGE_TOKEN_DIMENSION = 4096
export const MAX_IMAGE_TOKEN_ALT_CHARS = 200
export const MAX_FRONTMATTER_BYTES = 16 * 1024
export const MAX_FRONTMATTER_META_BYTES = 8 * 1024
export const MAX_FRONTMATTER_TAGS = 20
export const MAX_FRONTMATTER_TAG_CHARS = 64
export const MAX_FRONTMATTER_ALIASES = 20
export const MAX_FRONTMATTER_ALIAS_CHARS = 128
export const MAX_FRONTMATTER_PROPS = 64
export const MAX_FRONTMATTER_PROP_CHARS = 500
export const MAX_OBSIDIAN_COMMENT_CHARS = 8192

export interface ImageTokenSpec {
  spec: string
  width: number | null
  height: number | null
  alt: string
}

export interface ImageToken {
  raw: string
  assetId: string
  spec: string
  width: number | null
  height: number | null
  alt: string
  start: number
  end: number
}

function validDimension(raw: string): number | undefined {
  if (!/^\d{1,4}$/u.test(raw)) return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > MAX_IMAGE_TOKEN_DIMENSION) return undefined
  return value
}

/** Validate a token spec: empty, `width`, `widthxheight`, or alt text (trimmed, <=200, single-line). */
export function parseImageTokenSpec(raw: string | undefined | null): ImageTokenSpec | undefined {
  if (raw === undefined || raw === null) {
    return { spec: '', width: null, height: null, alt: '' }
  }
  if (raw.includes('\n') || raw.includes('\r')) return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return { spec: '', width: null, height: null, alt: '' }
  if (/^\d+$/u.test(trimmed)) {
    const width = validDimension(trimmed)
    if (width === undefined) return undefined
    return { spec: String(width), width, height: null, alt: '' }
  }
  const pair = /^(\d+)x(\d+)$/iu.exec(trimmed)
  if (pair !== null) {
    const width = validDimension(pair[1] ?? '')
    const height = validDimension(pair[2] ?? '')
    if (width === undefined || height === undefined) return undefined
    return { spec: `${width}x${height}`, width, height, alt: '' }
  }
  if (trimmed.length > MAX_IMAGE_TOKEN_ALT_CHARS) return undefined
  if (trimmed.includes('[[') || trimmed.includes(']]')) return undefined
  return { spec: trimmed, width: null, height: null, alt: trimmed }
}

/** Parse `[[kb-img:<assetId>]]` / `[[kb-img:<assetId>|<spec>]]` at `start`. */
export function parseImageToken(text: string, start: number): ImageToken | undefined {
  if (!text.startsWith('[[kb-img:', start)) return undefined
  const close = text.indexOf(']]', start + 9)
  if (close === -1) return undefined
  const inner = text.slice(start + 9, close)
  if (inner.includes('\n') || inner.includes('\r')) return undefined
  const pipe = inner.indexOf('|')
  const assetId = (pipe === -1 ? inner : inner.slice(0, pipe)).trim()
  if (assetId === '') return undefined
  const parsedSpec = parseImageTokenSpec(pipe === -1 ? undefined : inner.slice(pipe + 1))
  if (parsedSpec === undefined) return undefined
  return {
    raw: text.slice(start, close + 2),
    assetId,
    spec: parsedSpec.spec,
    width: parsedSpec.width,
    height: parsedSpec.height,
    alt: parsedSpec.alt,
    start,
    end: close + 2
  }
}

export function scanImageTokens(text: string): ImageToken[] {
  const tokens: ImageToken[] = []
  let index = 0
  while (index < text.length) {
    const start = text.indexOf('[[kb-img:', index)
    if (start === -1) break
    const token = parseImageToken(text, start)
    if (token === undefined) {
      index = start + 1
      continue
    }
    tokens.push(token)
    index = token.end
  }
  return tokens
}

/** Render a valid token; undefined when the asset id is unsafe or a provided spec is invalid. */
export function renderImageToken(assetId: string, spec?: string | null): string | undefined {
  const id = assetId.trim()
  if (id === '' || id.includes('|') || /[\n\r\[\]]/u.test(id)) return undefined
  if (spec === undefined || spec === null) return `[[kb-img:${id}]]`
  const parsed = parseImageTokenSpec(spec)
  if (parsed === undefined) return undefined
  return parsed.spec === '' ? `[[kb-img:${id}]]` : `[[kb-img:${id}|${parsed.spec}]]`
}

export function extractImageIds(text: string): string[] {
  return scanImageTokens(text).map((token) => token.assetId)
}

export function replaceImageTokens(text: string, replacer: (token: ImageToken) => string): string {
  const tokens = scanImageTokens(text)
  if (tokens.length === 0) return text
  let out = ''
  let position = 0
  for (const token of tokens) {
    out += text.slice(position, token.start)
    out += replacer(token)
    position = token.end
  }
  out += text.slice(position)
  return out
}

export function stripImageTokens(text: string): string {
  return replaceImageTokens(text, () => '')
}

function inlineCodeSpanEnd(line: string, tick: number): number {
  let runEnd = tick
  while (runEnd < line.length && line[runEnd] === '`') runEnd += 1
  const runLength = runEnd - tick
  let search = runEnd
  while (search < line.length) {
    const next = line.indexOf('`', search)
    if (next === -1) return -1
    let end = next
    while (end < line.length && line[end] === '`') end += 1
    if (end - next === runLength) return end
    search = end
  }
  return -1
}

export interface ObsidianCommentRange {
  start: number
  end: number
}

/**
 * Linear scan of removable Obsidian `%%comment%%` spans (single- or multi-line).
 * Fenced/inline code, unclosed spans and oversized (>MAX) spans are preserved.
 */
export function scanObsidianCommentRanges(text: string): ObsidianCommentRange[] {
  if (!text.includes('%%')) return []
  const ranges: ObsidianCommentRange[] = []
  let fence: string | null = null
  let inComment = false
  let oversized = false
  let commentStart = -1
  let lineStart = 0
  while (lineStart <= text.length) {
    const nextNl = text.indexOf('\n', lineStart)
    const lineEnd = nextNl === -1 ? text.length : nextNl + 1
    const rawSegment = text.slice(lineStart, lineEnd)
    let line = rawSegment
    let eol = ''
    if (rawSegment.endsWith('\r\n')) {
      line = rawSegment.slice(0, -2)
      eol = '\r\n'
    } else if (rawSegment.endsWith('\n') || rawSegment.endsWith('\r')) {
      eol = rawSegment.slice(-1)
      line = rawSegment.slice(0, -1)
    }
    const marker = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)
    const markerChar = marker?.[1]?.[0] ?? null
    if (fence !== null || (!inComment && markerChar !== null)) {
      if (fence !== null) {
        if (markerChar === fence) fence = null
      } else if (markerChar !== null) {
        fence = markerChar
      }
      if (nextNl === -1) break
      lineStart = lineEnd
      continue
    }
    let index = 0
    while (index < line.length) {
      if (inComment) {
        if (oversized) {
          const close = line.indexOf('%%', index)
          if (close === -1) {
            index = line.length
            break
          }
          inComment = false
          oversized = false
          commentStart = -1
          index = close + 2
          continue
        }
        const close = line.indexOf('%%', index)
        if (close !== -1) {
          const spanEnd = lineStart + close + 2
          if (commentStart >= 0 && spanEnd - commentStart - 4 <= MAX_OBSIDIAN_COMMENT_CHARS) {
            ranges.push({ start: commentStart, end: spanEnd })
          }
          inComment = false
          commentStart = -1
          index = close + 2
          continue
        }
        index = line.length
        break
      }
      const open = line.indexOf('%%', index)
      if (open === -1) break
      const tick = line.indexOf('`', index)
      if (tick !== -1 && tick < open) {
        const spanEnd = inlineCodeSpanEnd(line, tick)
        if (spanEnd !== -1) {
          index = spanEnd
          continue
        }
        index = tick + 1
        continue
      }
      inComment = true
      oversized = false
      commentStart = lineStart + open
      index = open + 2
    }
    if (inComment && !oversized) {
      const endPos = lineStart + line.length + eol.length
      if (commentStart >= 0 && endPos - commentStart - 2 > MAX_OBSIDIAN_COMMENT_CHARS) {
        oversized = true
        commentStart = -1
      }
    }
    if (nextNl === -1) break
    lineStart = lineEnd
  }
  return ranges
}

function firstIntersectingRange(
  ranges: readonly ObsidianCommentRange[],
  start: number
): number {
  let low = 0
  let high = ranges.length - 1
  let found = ranges.length
  while (low <= high) {
    const mid = (low + high) >> 1
    const range = ranges[mid]
    if (range === undefined) break
    if (range.end > start) {
      found = mid
      high = mid - 1
    } else {
      low = mid + 1
    }
  }
  return found
}

function stripRangesFromSlice(
  raw: string,
  start: number,
  ranges: readonly ObsidianCommentRange[]
): string {
  if (ranges.length === 0 || raw === '') return raw
  const end = start + raw.length
  let out = ''
  let cursor = 0
  for (let index = firstIntersectingRange(ranges, start); index < ranges.length; index += 1) {
    const range = ranges[index]
    if (range === undefined || range.start >= end) break
    const from = Math.max(range.start, start) - start
    const to = Math.min(range.end, end) - start
    if (to <= cursor) continue
    if (from > cursor) out += raw.slice(cursor, from)
    cursor = Math.max(cursor, to)
  }
  if (cursor < raw.length) out += raw.slice(cursor)
  return out
}

/** Obsidian `%%comment%%` stripping; fenced/inline code and unclosed/oversized spans stay raw. */
export function stripObsidianComments(text: string): string {
  if (!text.includes('%%')) return text
  const ranges = scanObsidianCommentRanges(text)
  if (ranges.length === 0) return text
  return stripRangesFromSlice(text, 0, ranges)
}

function suffixPrefixOverlap(existing: string, next: string): number {
  if (existing === '' || next === '') return 0
  const maxLength = Math.min(existing.length, next.length)
  const tail = existing.slice(existing.length - maxLength)
  const combined = `${next}\u0000${tail}`
  const prefix = new Array<number>(combined.length).fill(0)
  let matched = 0
  for (let index = 1; index < combined.length; index += 1) {
    const char = combined[index]
    while (matched > 0 && char !== combined[matched]) {
      matched = prefix[matched - 1] ?? 0
    }
    if (char === combined[matched]) matched += 1
    prefix[index] = matched
  }
  return prefix[combined.length - 1] ?? 0
}

/**
 * Document-level comment stripping for ordered chunk contents. Chunks keep raw
 * `%%...%%` storage, while index/BM25/embedding text drops comments across chunk
 * boundaries using one linear mask pass; overlap between adjacent chunks is merged
 * so delimiters shared by overlapping chunks are scanned once.
 */
export function stripObsidianCommentsAcrossChunks(contents: readonly string[]): string[] {
  if (contents.length === 0) return []
  if (contents.length === 1) return [stripObsidianComments(contents[0] ?? '')]
  const offsets: number[] = [0]
  let merged = contents[0] ?? ''
  for (let index = 1; index < contents.length; index += 1) {
    const next = contents[index] ?? ''
    const overlap = suffixPrefixOverlap(merged, next)
    if (overlap > 0) {
      offsets.push(merged.length - overlap)
      merged += next.slice(overlap)
    } else {
      merged += '\n\n'
      offsets.push(merged.length)
      merged += next
    }
  }
  if (!merged.includes('%%')) return contents.slice()
  const ranges = scanObsidianCommentRanges(merged)
  if (ranges.length === 0) return contents.slice()
  return contents.map((raw, index) => {
    const start = offsets[index] ?? 0
    return stripRangesFromSlice(raw, start, ranges)
  })
}

/** Per-chunk stripped texts keyed by chunk id (only entries that differ from raw). */
export function commentStrippedChunkTexts(
  chunks: readonly { id: string; content: string; chunk_index: number }[]
): Map<string, string> {
  const ordered = [...chunks].sort((left, right) => left.chunk_index - right.chunk_index)
  const stripped = stripObsidianCommentsAcrossChunks(ordered.map((chunk) => chunk.content))
  const map = new Map<string, string>()
  for (let index = 0; index < ordered.length; index += 1) {
    const chunk = ordered[index]
    const text = stripped[index]
    if (chunk === undefined || text === undefined) continue
    if (text !== chunk.content) map.set(chunk.id, text)
  }
  return map
}

// ---- Obsidian embeds / relative markdown images -------------------------

export interface ObsidianImageRef {
  kind: 'embed' | 'markdown'
  raw: string
  target: string
  spec: string
  alt: string
  start: number
  end: number
}

interface TextRange {
  start: number
  end: number
}

function inlineCodeRanges(text: string, from: number, to: number): TextRange[] {
  const ranges: TextRange[] = []
  let index = from
  while (index < to) {
    const tick = text.indexOf('`', index)
    if (tick === -1 || tick >= to) break
    let runEnd = tick
    while (runEnd < to && text[runEnd] === '`') runEnd += 1
    const runLength = runEnd - tick
    let search = runEnd
    let closeEnd = -1
    while (search < to) {
      const next = text.indexOf('`', search)
      if (next === -1 || next >= to) break
      let end = next
      while (end < to && text[end] === '`') end += 1
      if (end - next === runLength) {
        closeEnd = end
        break
      }
      search = end
    }
    if (closeEnd !== -1) {
      ranges.push({ start: tick, end: closeEnd })
      index = closeEnd
    } else {
      index = runEnd
    }
  }
  return ranges
}

function codeRanges(text: string): TextRange[] {
  const fenced: TextRange[] = []
  let lineStart = 0
  let fence: string | null = null
  while (lineStart <= text.length) {
    const nextNl = text.indexOf('\n', lineStart)
    const lineEnd = nextNl === -1 ? text.length : nextNl + 1
    const line = text.slice(lineStart, nextNl === -1 ? text.length : nextNl).replace(/\r$/u, '')
    const marker = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)
    const markerChar = marker?.[1]?.[0] ?? null
    if (fence !== null) {
      fenced.push({ start: lineStart, end: lineEnd })
      if (markerChar === fence) fence = null
    } else if (markerChar !== null) {
      fence = markerChar
      fenced.push({ start: lineStart, end: lineEnd })
    }
    if (nextNl === -1) break
    lineStart = lineEnd
  }
  const inline: TextRange[] = []
  let segmentStart = 0
  for (const range of fenced) {
    if (range.start > segmentStart) inline.push(...inlineCodeRanges(text, segmentStart, range.start))
    segmentStart = Math.max(segmentStart, range.end)
  }
  if (segmentStart < text.length) inline.push(...inlineCodeRanges(text, segmentStart, text.length))
  return [...fenced, ...inline].sort((left, right) => left.start - right.start)
}

function normalizeMaskRanges(ranges: readonly TextRange[]): TextRange[] {
  if (ranges.length <= 1) return ranges.map((range) => ({ start: range.start, end: range.end }))
  const sorted = [...ranges].sort((left, right) => left.start - right.start || right.end - left.end)
  const merged: TextRange[] = []
  for (const range of sorted) {
    const last = merged[merged.length - 1]
    if (last !== undefined && range.start <= last.end) {
      if (range.end > last.end) last.end = range.end
    } else {
      merged.push({ start: range.start, end: range.end })
    }
  }
  return merged
}

function makeMaskCheck(ranges: readonly TextRange[]): (start: number, end: number) => boolean {
  const normalized = normalizeMaskRanges(ranges)
  return (start: number, end: number): boolean => {
    let low = 0
    let high = normalized.length - 1
    while (low <= high) {
      const mid = (low + high) >> 1
      const range = normalized[mid]
      if (range === undefined) break
      if (range.end <= start) low = mid + 1
      else if (range.start >= end) high = mid - 1
      else return true
    }
    return false
  }
}

function decodePathSafe(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function isExternalReference(value: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(value) || value.startsWith('/')
}

function collectLineBreaks(text: string): number[] {
  const breaks: number[] = []
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code === 10 || code === 13) breaks.push(index)
  }
  return breaks
}

function nextLineBreak(breaks: readonly number[], from: number): number {
  let low = 0
  let high = breaks.length - 1
  let found = -1
  while (low <= high) {
    const mid = (low + high) >> 1
    const value = breaks[mid]
    if (value === undefined) break
    if (value >= from) {
      found = value
      high = mid - 1
    } else {
      low = mid + 1
    }
  }
  return found === -1 ? Number.POSITIVE_INFINITY : found
}

function nextBoundary(
  text: string,
  from: number,
  nextOpen: number,
  lineBreaks: readonly number[]
): number {
  let limit = nextOpen === -1 ? text.length : nextOpen
  const lineBreak = nextLineBreak(lineBreaks, from)
  if (lineBreak < limit) limit = lineBreak
  return limit
}

function parseObsidianEmbedRef(
  text: string,
  start: number,
  nextOpen: number,
  lineBreaks: readonly number[]
): ObsidianImageRef | undefined {
  const innerStart = start + 3
  const limit = nextBoundary(text, innerStart, nextOpen, lineBreaks)
  let close = -1
  for (let pos = innerStart; pos < limit; pos += 1) {
    const ch = text[pos] ?? ''
    if (ch === ']' && text[pos + 1] === ']') {
      close = pos
      break
    }
    if (ch === '[' || ch === ']') return undefined
  }
  if (close === -1) return undefined
  const inner = text.slice(innerStart, close)
  if (inner === '') return undefined
  const pipe = inner.indexOf('|')
  let target = (pipe === -1 ? inner : inner.slice(0, pipe)).trim()
  const spec = pipe === -1 ? '' : inner.slice(pipe + 1).trim()
  const hash = target.indexOf('#')
  if (hash !== -1) target = target.slice(0, hash).trim()
  if (target === '') return undefined
  const decoded = decodePathSafe(target).replace(/^(?:\.\/)+/u, '')
  if (decoded === '' || isExternalReference(decoded)) return undefined
  return {
    kind: 'embed',
    raw: text.slice(start, close + 2),
    target: decoded,
    spec,
    alt: '',
    start,
    end: close + 2
  }
}

function parseMarkdownImageRef(
  text: string,
  start: number,
  nextOpen: number,
  lineBreaks: readonly number[]
): ObsidianImageRef | undefined {
  const altStart = start + 2
  const bracketLimit = nextBoundary(text, altStart, nextOpen, lineBreaks)
  let closeBracket = -1
  for (let pos = altStart; pos < bracketLimit; pos += 1) {
    if (text[pos] === ']') {
      closeBracket = pos
      break
    }
  }
  if (closeBracket === -1 || text[closeBracket + 1] !== '(') return undefined
  const destStart = closeBracket + 2
  const destLimit = nextBoundary(text, destStart, nextOpen, lineBreaks)
  let destEnd = -1
  for (let pos = destStart; pos < destLimit; pos += 1) {
    if (text[pos] === ')') {
      destEnd = pos
      break
    }
  }
  if (destEnd === -1) return undefined
  const alt = text.slice(altStart, closeBracket)
  let destination = text.slice(destStart, destEnd).trim()
  if (destination === '') return undefined
  if (destination.startsWith('<')) {
    const close = destination.indexOf('>')
    if (close === -1) return undefined
    destination = destination.slice(1, close).trim()
  } else {
    const whitespace = destination.search(/\s/u)
    if (whitespace !== -1) destination = destination.slice(0, whitespace)
  }
  if (destination === '') return undefined
  const hash = destination.indexOf('#')
  if (hash !== -1) destination = destination.slice(0, hash)
  if (destination === '' || isExternalReference(destination)) return undefined
  const decoded = decodePathSafe(destination).replace(/^(?:\.\/)+/u, '')
  if (decoded === '') return undefined
  return {
    kind: 'markdown',
    raw: text.slice(start, destEnd + 1),
    target: decoded,
    spec: '',
    alt,
    start,
    end: destEnd + 1
  }
}

/** Scan `![[target|spec]]` and relative `![alt](path)` references outside code spans (linear). */
export function scanObsidianImageRefs(
  text: string,
  options: { skipObsidianComments?: boolean } = {}
): ObsidianImageRef[] {
  if (!text.includes('![')) return []
  const code = codeRanges(text)
  const skipComments = options.skipObsidianComments !== false
  const maskedRanges = skipComments && text.includes('%%')
    ? [...code, ...scanObsidianCommentRanges(text)].sort((left, right) => left.start - right.start)
    : code
  const masked = makeMaskCheck(maskedRanges)
  const lineBreaks = collectLineBreaks(text)
  const refs: ObsidianImageRef[] = []
  let index = 0
  while (index < text.length) {
    const start = text.indexOf('![', index)
    if (start === -1) break
    if (masked(start, start + 2)) {
      index = start + 2
      continue
    }
    const nextOpen = text.indexOf('![', start + 2)
    const embed = text.startsWith('![[', start)
      ? parseObsidianEmbedRef(text, start, nextOpen, lineBreaks)
      : undefined
    if (embed !== undefined) {
      if (masked(embed.start, embed.end)) {
        index = start + 2
        continue
      }
      refs.push(embed)
      index = embed.end
      continue
    }
    const markdown = text.startsWith('![[', start)
      ? undefined
      : parseMarkdownImageRef(text, start, nextOpen, lineBreaks)
    if (markdown !== undefined && !masked(markdown.start, markdown.end)) {
      refs.push(markdown)
      index = markdown.end
      continue
    }
    index = start + 2
  }
  return refs
}

/** Resolve Obsidian embeds and relative markdown images to `[[kb-img:...]]` tokens (linear). */
export function resolveObsidianImageRefs(
  text: string,
  resolveTarget: (target: string) => string | undefined,
  options: { skipObsidianComments?: boolean } = {}
): string {
  const refs = scanObsidianImageRefs(text, options)
  if (refs.length === 0) return text
  const parts: string[] = []
  let cursor = 0
  for (const ref of refs) {
    if (ref.start < cursor) continue
    parts.push(text.slice(cursor, ref.start))
    const assetId = resolveTarget(ref.target)
    let token: string | undefined
    if (assetId !== undefined) {
      if (ref.kind === 'embed') {
        token = ref.spec === '' ? renderImageToken(assetId) : renderImageToken(assetId, ref.spec)
      } else {
        const alt = ref.alt.trim()
        token = renderImageToken(assetId)
        if (alt !== '') {
          const withAlt = renderImageToken(assetId, alt)
          if (withAlt !== undefined) token = withAlt
        }
      }
    }
    parts.push(token ?? text.slice(ref.start, ref.end))
    cursor = ref.end
  }
  parts.push(text.slice(cursor))
  return parts.join('')
}

// ---- Asset target resolution --------------------------------------------

export interface ObsidianAssetCandidate {
  id: string
  kind: string
  fileName: string
  folderPath: string
  parentDocId: string | null
  sourcePath: string
  obsidianRef: string
}

export interface ObsidianResolveContext {
  docId: string
  docFolderPath: string
  assets: readonly ObsidianAssetCandidate[]
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function obsidianCandidateFromRow(doc: KbDocumentRow): ObsidianAssetCandidate {
  let obsidianRef = ''
  try {
    const parsed: unknown = JSON.parse(doc.meta_json)
    if (isPlainRecord(parsed)) {
      const value = parsed['obsidianRef']
      if (typeof value === 'string') obsidianRef = value
    }
  } catch {
    // malformed meta_json is treated as no reference
  }
  return {
    id: doc.id,
    kind: doc.kind,
    fileName: doc.file_name,
    folderPath: doc.folder_path,
    parentDocId: doc.parent_doc_id,
    sourcePath: doc.source_path,
    obsidianRef
  }
}

function normalizeObsidianPath(raw: string): string {
  let path = raw.replace(/\\/gu, '/').trim()
  while (path.startsWith('./')) path = path.slice(2)
  path = path.replace(/\/+/gu, '/').replace(/^\/+|\/+$/gu, '')
  return path.toLowerCase()
}

function baseNameOf(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash === -1 ? path : path.slice(slash + 1)
}

const CHILD_ASSET_DIRS = ['附件', 'attachments', 'assets'] as const

/**
 * Build a target resolver implementing the frozen priority:
 * 1) doc child file_name / meta_json.obsidianRef
 * 2) doc.folder_path + 附件/attachments/assets (case-insensitive path target suffix)
 * 3) KB-wide unique basename (case-insensitive, URL-decoded)
 * Ambiguous matches at any priority remain unresolved.
 */
export function createObsidianResolver(
  context: ObsidianResolveContext
): (target: string) => string | undefined {
  const docFolder = normalizeObsidianPath(context.docFolderPath)
  const embeddables = context.assets.filter((asset) => asset.kind === 'image' || asset.kind === 'audio')
  const childByFile = new Map<string, Set<string>>()
  const childByRef = new Map<string, Set<string>>()
  for (const asset of embeddables) {
    if (asset.parentDocId !== context.docId) continue
    const fileKey = normalizeObsidianPath(asset.fileName)
    if (fileKey !== '') {
      const set = childByFile.get(fileKey)
      if (set === undefined) childByFile.set(fileKey, new Set([asset.id]))
      else set.add(asset.id)
    }
    const refKey = normalizeObsidianPath(asset.obsidianRef)
    if (refKey !== '') {
      const set = childByRef.get(refKey)
      if (set === undefined) childByRef.set(refKey, new Set([asset.id]))
      else set.add(asset.id)
    }
  }
  const pathEntries = embeddables.map((asset) => {
    const paths: string[] = []
    const joined = normalizeObsidianPath(`${asset.folderPath}/${asset.fileName}`)
    if (joined !== '') paths.push(joined)
    if (asset.sourcePath !== '') {
      const source = normalizeObsidianPath(asset.sourcePath)
      if (source !== '' && !paths.includes(source)) paths.push(source)
    }
    return { asset, paths }
  })
  const suffixes = (targetNorm: string, targetBase: string): Set<string> => {
    const out = new Set<string>()
    if (docFolder !== '') {
      out.add(`${docFolder}/${targetNorm}`)
      for (const dir of CHILD_ASSET_DIRS) {
        out.add(`${docFolder}/${dir}/${targetNorm}`)
        out.add(`${docFolder}/${dir}/${targetBase}`)
      }
    } else {
      out.add(targetNorm)
      for (const dir of CHILD_ASSET_DIRS) out.add(`${dir}/${targetNorm}`)
    }
    return out
  }
  return (target: string): string | undefined => {
    const targetNorm = normalizeObsidianPath(decodePathSafe(target))
    if (targetNorm === '') return undefined
    const targetBase = baseNameOf(targetNorm)

    const priorityOne = new Set<string>()
    for (const id of childByFile.get(targetNorm) ?? []) priorityOne.add(id)
    for (const id of childByFile.get(targetBase) ?? []) priorityOne.add(id)
    for (const id of childByRef.get(targetNorm) ?? []) priorityOne.add(id)
    if (priorityOne.size === 1) return [...priorityOne][0]
    if (priorityOne.size > 1) return undefined

    const candidates = suffixes(targetNorm, targetBase)
    const priorityTwo = new Set<string>()
    for (const entry of pathEntries) {
      if (entry.paths.length === 0) continue
      for (const path of entry.paths) {
        if (candidates.has(path)) {
          priorityTwo.add(entry.asset.id)
          break
        }
        if (docFolder !== '' && targetNorm.includes('/') && path.startsWith(`${docFolder}/`) && path.endsWith(`/${targetNorm}`)) {
          priorityTwo.add(entry.asset.id)
          break
        }
      }
    }
    if (priorityTwo.size === 1) return [...priorityTwo][0]
    if (priorityTwo.size > 1) return undefined

    const priorityThree = new Set<string>()
    for (const asset of embeddables) {
      if (normalizeObsidianPath(asset.fileName) === targetBase) priorityThree.add(asset.id)
    }
    return priorityThree.size === 1 ? [...priorityThree][0] : undefined
  }
}

// ---- Frontmatter --------------------------------------------------------

export interface KbFrontmatterEntry {
  key: string
  value: string | string[]
}

export interface ObsidianFrontmatterMeta {
  tags?: string[]
  aliases?: string[]
  date?: string
  props?: KbFrontmatterEntry[]
}

export interface ParsedObsidianFrontmatter {
  present: boolean
  valid: boolean
  body: string
  meta: ObsidianFrontmatterMeta | null
  entries: KbFrontmatterEntry[]
  raw: Record<string, unknown> | null
}

function clipText(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value
}

function scalarToString(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value)
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString()
  }
  return undefined
}

function propValueOf(value: unknown): string | string[] | undefined {
  const scalar = scalarToString(value)
  if (scalar !== undefined) {
    return clipText(scalar, MAX_FRONTMATTER_PROP_CHARS).trim()
  }
  if (Array.isArray(value)) {
    const items: string[] = []
    for (const item of value) {
      const text = scalarToString(item)
      if (text === undefined) continue
      const clipped = clipText(text, MAX_FRONTMATTER_PROP_CHARS).trim()
      if (clipped !== '') items.push(clipped)
    }
    return items.length === 0 ? undefined : items
  }
  if (isPlainRecord(value)) {
    try {
      const json = JSON.stringify(value)
      if (typeof json === 'string') {
        const clipped = clipText(json, MAX_FRONTMATTER_PROP_CHARS)
        return clipped === '' ? undefined : clipped
      }
    } catch {
      return undefined
    }
  }
  return undefined
}

function stringListOf(raw: unknown, maxItems: number, maxChars: number): string[] {
  const source = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw]
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of source) {
    const scalar = scalarToString(item)
    if (scalar === undefined) continue
    const clipped = clipText(scalar, maxChars).trim()
    if (clipped === '' || seen.has(clipped)) continue
    seen.add(clipped)
    out.push(clipped)
    if (out.length >= maxItems) break
  }
  return out
}

function dateStringOf(raw: unknown): string | undefined {
  const scalar = scalarToString(raw)
  if (scalar === undefined) return undefined
  const match = /^(\d{4}-\d{2}-\d{2})/u.exec(scalar.trim())
  return match?.[1]
}

function boundFrontmatterMeta(meta: ObsidianFrontmatterMeta): ObsidianFrontmatterMeta {
  const bounded: ObsidianFrontmatterMeta = {}
  if (meta.tags !== undefined && meta.tags.length > 0) bounded.tags = meta.tags
  if (meta.aliases !== undefined && meta.aliases.length > 0) bounded.aliases = meta.aliases
  if (meta.date !== undefined && meta.date !== '') bounded.date = meta.date
  if (meta.props !== undefined && meta.props.length > 0) bounded.props = meta.props
  const byteSize = (value: ObsidianFrontmatterMeta): number =>
    new TextEncoder().encode(JSON.stringify(value)).byteLength
  if (byteSize(bounded) <= MAX_FRONTMATTER_META_BYTES) return bounded
  if (bounded.props !== undefined) {
    const props = [...bounded.props]
    while (props.length > 0 && byteSize({ ...bounded, props }) > MAX_FRONTMATTER_META_BYTES) props.pop()
    if (props.length > 0) bounded.props = props
    else delete bounded.props
  }
  if (byteSize(bounded) > MAX_FRONTMATTER_META_BYTES && bounded.aliases !== undefined) delete bounded.aliases
  if (byteSize(bounded) > MAX_FRONTMATTER_META_BYTES && bounded.tags !== undefined) delete bounded.tags
  return bounded
}

/**
 * Parse a single top-level YAML frontmatter block (<=16KB). Invalid or oversized
 * blocks are left untouched in `body` so callers never destroy user content.
 */
export function parseObsidianFrontmatter(content: string): ParsedObsidianFrontmatter {
  const source = content.startsWith('\uFEFF') ? content.slice(1) : content
  const lines = source.split(/\r\n|\r|\n/u)
  let open = 0
  while (open < lines.length && (lines[open] ?? '').trim() === '') open += 1
  if ((lines[open] ?? '').trim() !== '---') {
    return { present: false, valid: false, body: content, meta: null, entries: [], raw: null }
  }
  let close = -1
  for (let index = open + 1; index < lines.length; index += 1) {
    const line = (lines[index] ?? '').trim()
    if (line === '---' || line === '...') {
      close = index
      break
    }
  }
  if (close === -1) {
    return { present: false, valid: false, body: content, meta: null, entries: [], raw: null }
  }
  const yamlText = lines.slice(open + 1, close).join('\n')
  if (new TextEncoder().encode(yamlText).byteLength > MAX_FRONTMATTER_BYTES) {
    return { present: true, valid: false, body: content, meta: null, entries: [], raw: null }
  }
  let parsed: unknown
  try {
    parsed = parseYaml(yamlText)
  } catch {
    return { present: true, valid: false, body: content, meta: null, entries: [], raw: null }
  }
  if (parsed === null || parsed === undefined) {
    parsed = {}
  }
  if (!isPlainRecord(parsed)) {
    return { present: true, valid: false, body: content, meta: null, entries: [], raw: null }
  }
  const raw: Record<string, unknown> = {}
  const props: KbFrontmatterEntry[] = []
  for (const [rawKey, value] of Object.entries(parsed)) {
    if (props.length >= MAX_FRONTMATTER_PROPS) break
    const key = clipText(rawKey.trim(), 128)
    if (key === '') continue
    raw[key] = value
    const normalized = propValueOf(value)
    if (normalized === undefined) continue
    props.push({ key, value: normalized })
  }
  const tags = stringListOf(parsed['tags'], MAX_FRONTMATTER_TAGS, MAX_FRONTMATTER_TAG_CHARS)
  const aliases = stringListOf(parsed['aliases'], MAX_FRONTMATTER_ALIASES, MAX_FRONTMATTER_ALIAS_CHARS)
  const date = dateStringOf(parsed['date'])
  const metaInput: ObsidianFrontmatterMeta = {}
  if (tags.length > 0) metaInput.tags = tags
  if (aliases.length > 0) metaInput.aliases = aliases
  if (date !== undefined) metaInput.date = date
  if (props.length > 0) metaInput.props = props
  const meta = boundFrontmatterMeta(metaInput)
  const body = lines.slice(close + 1).join('\n')
  return {
    present: true,
    valid: true,
    body,
    meta,
    entries: meta.props ?? [],
    raw
  }
}

export function parseObsidianFrontmatterEntries(markdown: string): KbFrontmatterEntry[] {
  return parseObsidianFrontmatter(markdown).entries
}

/** Serialize a frontmatter object plus body as an Obsidian markdown document. */
export function composeObsidianMarkdown(
  frontmatter: Readonly<Record<string, unknown>>,
  body: string
): string {
  const yaml = stringifyYaml(frontmatter, { lineWidth: 0 }).replace(/\n$/u, '')
  const normalizedBody = body.replace(/\r\n?/gu, '\n')
  return `---\n${yaml}\n---\n${normalizedBody}`
}

/** Build the export frontmatter preserving original keys while enforcing identity keys. */
export function buildObsidianExportFrontmatter(
  parsed: ParsedObsidianFrontmatter,
  identity: {
    title: string
    date: string | null
    tags: readonly string[]
    aliases: readonly string[]
    kbId: string
    docId: string
    folderPath: string
    sourcePath: string
  }
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const entry of parsed.entries) out[entry.key] = entry.value
  out['title'] = identity.title
  out['date'] = identity.date ?? parsed.meta?.date ?? ''
  out['tags'] = [...identity.tags]
  out['aliases'] = [...identity.aliases]
  out['kb_id'] = identity.kbId
  out['doc_id'] = identity.docId
  out['folder_path'] = normalizeFolderPath(identity.folderPath)
  out['source_path'] = identity.sourcePath
  return out
}

// ---- Export attachments -------------------------------------------------

export interface ObsidianAttachmentPlanInput {
  id: string
  fileName: string
  folderPath: string
}

function safeAttachmentFileName(fileName: string, assetId: string): string {
  const cleaned = fileName
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .replace(/[\\/:]/gu, '_')
    .trim()
  if (cleaned !== '' && cleaned !== '.' && cleaned !== '..') return cleaned
  return assetId.slice(0, 8) || 'attachment'
}

function safeVaultFolderPath(folderPath: string): string {
  const segments: string[] = []
  for (const rawSegment of normalizeFolderPath(folderPath).split('/')) {
    const cleaned = rawSegment
      .replace(/[\u0000-\u001f\u007f]/gu, '')
      .replace(/:/gu, '_')
      .trim()
    if (cleaned === '' || cleaned === '.' || cleaned === '..') continue
    segments.push(cleaned)
  }
  return segments.join('/')
}

/**
 * Assign Obsidian-relative attachment paths: default `附件/<fileName>`, collisions
 * fall back to `<asset.folder_path>/<fileName>`, then `附件/<assetId8>-<fileName>`.
 * Every segment is sanitized so exported paths can never escape the vault root.
 */
export function planObsidianAttachmentPaths(
  assets: readonly ObsidianAttachmentPlanInput[]
): Map<string, string> {
  const sorted = [...assets].sort((left, right) => left.id.localeCompare(right.id))
  const used = new Set<string>()
  const plan = new Map<string, string>()
  for (const asset of sorted) {
    const fileName = safeAttachmentFileName(asset.fileName, asset.id)
    const folder = safeVaultFolderPath(asset.folderPath)
    const idPrefix = asset.id.slice(0, 8) || 'attachment'
    let path = `附件/${fileName}`
    if (used.has(path.toLowerCase())) {
      const folderCandidate = folder === '' ? '' : `${folder}/${fileName}`
      if (folderCandidate !== '' && !used.has(folderCandidate.toLowerCase())) {
        path = folderCandidate
      } else {
        path = `附件/${idPrefix}-${fileName}`
        let counter = 2
        while (used.has(path.toLowerCase())) {
          path = `附件/${idPrefix}-${counter}-${fileName}`
          counter += 1
        }
      }
    }
    used.add(path.toLowerCase())
    plan.set(asset.id, path)
  }
  return plan
}

/** Rewrite `[[kb-img:<id>|<spec>]]` tokens to `![[<attachmentPath>|<spec>]]`; unknown ids stay raw. */
export function rewriteTokensToObsidianEmbeds(
  text: string,
  pathByAssetId: ReadonlyMap<string, string>
): string {
  return replaceImageTokens(text, (token) => {
    const path = pathByAssetId.get(token.assetId)
    if (path === undefined) return token.raw
    const spec = token.spec === '' ? '' : `|${token.spec}`
    return `![[${path}${spec}]]`
  })
}
