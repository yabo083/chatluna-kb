/**
 * Pure Obsidian syntax helpers shared by the server (`obsidian.ts`, `chunker.ts`)
 * and the browser markdown renderer (`client/doc-markdown.tsx`).
 *
 * This module must stay dependency-free — no `node:*` imports and no third-party
 * packages — because the client bundle imports it directly.
 */

export const IMAGE_TOKEN_PREFIX = 'kb-img:'
export const MAX_IMAGE_TOKEN_DIMENSION = 4096
export const MAX_IMAGE_TOKEN_ALT_CHARS = 200
export const MAX_OBSIDIAN_COMMENT_CHARS = 8192

const IMAGE_TOKEN_OPEN = `[[${IMAGE_TOKEN_PREFIX}`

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

export interface ParsedImageTokenInner {
  assetId: string
  spec: ImageTokenSpec
}

/** Optional-field display spec consumed by the browser renderer. */
export interface ImageSpecProjection {
  width?: number
  height?: number
  alt?: string
}

function validImageDimension(raw: string): number | undefined {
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
    const width = validImageDimension(trimmed)
    if (width === undefined) return undefined
    return { spec: String(width), width, height: null, alt: '' }
  }
  const pair = /^(\d+)x(\d+)$/iu.exec(trimmed)
  if (pair !== null) {
    const width = validImageDimension(pair[1] ?? '')
    const height = validImageDimension(pair[2] ?? '')
    if (width === undefined || height === undefined) return undefined
    return { spec: `${width}x${height}`, width, height, alt: '' }
  }
  if (trimmed.length > MAX_IMAGE_TOKEN_ALT_CHARS) return undefined
  if (trimmed.includes('[[') || trimmed.includes(']]')) return undefined
  return { spec: trimmed, width: null, height: null, alt: trimmed }
}

/**
 * Parse the inner text of a media token: `kb-img:<assetId>[|<spec>]` (the
 * `kb-img:` prefix is optional so callers that already sliced past `[[` can
 * pass either form). Returns the asset id plus the validated display spec.
 */
export function parseImageTokenInner(inner: string): ParsedImageTokenInner | undefined {
  const body = inner.startsWith(IMAGE_TOKEN_PREFIX) ? inner.slice(IMAGE_TOKEN_PREFIX.length) : inner
  if (body.includes('\n') || body.includes('\r')) return undefined
  const pipe = body.indexOf('|')
  const assetId = (pipe === -1 ? body : body.slice(0, pipe)).trim()
  if (assetId === '') return undefined
  const spec = parseImageTokenSpec(pipe === -1 ? undefined : body.slice(pipe + 1))
  if (spec === undefined) return undefined
  return { assetId, spec }
}

/** Project a parsed spec onto optional width/height/alt fields (empty spec -> `{}`). */
export function projectImageSpec(spec: ImageTokenSpec): ImageSpecProjection {
  const projected: ImageSpecProjection = {}
  if (spec.width !== null) projected.width = spec.width
  if (spec.height !== null) projected.height = spec.height
  if (spec.alt !== '') projected.alt = spec.alt
  return projected
}

/** Parse `[[kb-img:<assetId>]]` / `[[kb-img:<assetId>|<spec>]]` at `start`. */
export function parseImageToken(text: string, start: number): ImageToken | undefined {
  if (!text.startsWith(IMAGE_TOKEN_OPEN, start)) return undefined
  const close = text.indexOf(']]', start + IMAGE_TOKEN_OPEN.length)
  if (close === -1) return undefined
  const parsed = parseImageTokenInner(text.slice(start + 2, close))
  if (parsed === undefined) return undefined
  return {
    raw: text.slice(start, close + 2),
    assetId: parsed.assetId,
    spec: parsed.spec.spec,
    width: parsed.spec.width,
    height: parsed.spec.height,
    alt: parsed.spec.alt,
    start,
    end: close + 2
  }
}

export function scanImageTokens(text: string): ImageToken[] {
  const tokens: ImageToken[] = []
  let index = 0
  while (index < text.length) {
    const start = text.indexOf(IMAGE_TOKEN_OPEN, index)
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
  if (spec === undefined || spec === null) return `[[${IMAGE_TOKEN_PREFIX}${id}]]`
  const parsed = parseImageTokenSpec(spec)
  if (parsed === undefined) return undefined
  return parsed.spec === ''
    ? `[[${IMAGE_TOKEN_PREFIX}${id}]]`
    : `[[${IMAGE_TOKEN_PREFIX}${id}|${parsed.spec}]]`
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

// ---- Markdown code fences / inline code ---------------------------------

export type FenceChar = '`' | '~'

export interface FenceState {
  char: FenceChar
  length: number
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/u
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/u

function fenceCharOf(marker: string): FenceChar | undefined {
  const char = marker.charAt(0)
  return char === '`' || char === '~' ? char : undefined
}

/** Opening fence of a markdown line, if any (backtick info strings containing ` are not fences). */
export function openingFenceOf(line: string): FenceState | undefined {
  const match = FENCE_OPEN.exec(line)
  if (match === null) return undefined
  const marker = match[1] ?? ''
  const char = fenceCharOf(marker)
  if (char === undefined) return undefined
  if (char === '`' && (match[2] ?? '').includes('`')) return undefined
  return { char, length: marker.length }
}

/** Closing fence of a markdown line, if any (marker only, no info string). */
export function closingFenceOf(line: string): FenceState | undefined {
  const match = FENCE_CLOSE.exec(line)
  if (match === null) return undefined
  const marker = match[1] ?? ''
  const char = fenceCharOf(marker)
  if (char === undefined) return undefined
  return { char, length: marker.length }
}

/**
 * Lenient fence marker char at the start of a line: any line whose first
 * non-indented token is ``` or ~~~ toggles the chunker's fence state.
 */
export function fenceMatch(line: string): FenceChar | null {
  const match = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)
  const char = match?.[1]?.[0]
  return char === '`' || char === '~' ? char : null
}

/** Advance fence state over `markdown` lines, returning the still-open fence (if any). */
export function scanFenceState(markdown: string, initial: FenceState | undefined): FenceState | undefined {
  let fence = initial
  for (const line of markdown.split(/\r\n|\r|\n/u)) {
    if (fence !== undefined) {
      const closing = closingFenceOf(line)
      if (closing !== undefined && closing.char === fence.char && closing.length >= fence.length) {
        fence = undefined
      }
      continue
    }
    const opening = openingFenceOf(line)
    if (opening !== undefined) fence = opening
  }
  return fence
}

/** Closing index (after the closing backtick run) for an inline span starting at `tick`, or -1. */
export function inlineCodeSpanEnd(line: string, tick: number): number {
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

// ---- Obsidian %%comment%% scanning --------------------------------------

export interface ObsidianCommentRange {
  start: number
  end: number
}

/** Strip leading blockquote markers so fences quoted inside `> ` blocks are still recognized. */
function unquoteFenceView(line: string): string {
  let view = line
  while (true) {
    const quote = /^ {0,3}> ?/u.exec(view)
    if (quote === null) break
    view = view.slice(quote[0].length)
  }
  return view
}

/**
 * Linear scan of removable Obsidian `%%comment%%` spans (single- or multi-line).
 * Fenced/inline code, unclosed spans and oversized (>MAX) spans are preserved.
 * Once a comment opens, fences and inline code no longer mask its closing `%%`.
 */
export function scanObsidianCommentRanges(text: string): ObsidianCommentRange[] {
  if (!text.includes('%%')) return []
  const ranges: ObsidianCommentRange[] = []
  let fence: FenceState | undefined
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
    const fenceView = unquoteFenceView(line)
    if (fence !== undefined) {
      const closing = closingFenceOf(fenceView)
      if (closing !== undefined && closing.char === fence.char && closing.length >= fence.length) {
        fence = undefined
      }
      if (nextNl === -1) break
      lineStart = lineEnd
      continue
    }
    if (!inComment) {
      const opening = openingFenceOf(fenceView)
      if (opening !== undefined) {
        fence = opening
        if (nextNl === -1) break
        lineStart = lineEnd
        continue
      }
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
  if (!contents.some((content) => content.includes('%%'))) return contents.slice()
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
  const ranges = scanObsidianCommentRanges(merged)
  if (ranges.length === 0) return contents.slice()
  return contents.map((raw, index) => {
    const start = offsets[index] ?? 0
    return stripRangesFromSlice(raw, start, ranges)
  })
}

/**
 * Document-level comment stripping for adjacent, non-overlapping segments such
 * as reading-view sections. Unlike chunk mode, boundary text is never merged:
 * segments are joined with a single newline so fence lines at a seam stay on
 * separate lines and offsets map back exactly.
 */
export function stripObsidianCommentsAcrossSegments(contents: readonly string[]): string[] {
  if (contents.length === 0) return []
  if (!contents.some((content) => content.includes('%%'))) return contents.slice()
  if (contents.length === 1) return [stripObsidianComments(contents[0] ?? '')]
  const offsets: number[] = [0]
  let merged = contents[0] ?? ''
  for (let index = 1; index < contents.length; index += 1) {
    merged += '\n'
    offsets.push(merged.length)
    merged += contents[index] ?? ''
  }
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
