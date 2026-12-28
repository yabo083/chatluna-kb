/**
 * Heading-aware Markdown/text chunker + zero-LLM context prefix,
 * wiki-link parser and inline image placeholder helpers.
 */

import type { KbChunkDraft, KbTocEntry } from '../types.ts'
import { parsePageMarker, parsePdfHeadingLine } from './pdf-cleanup.ts'
import {
  extractImageIds,
  scanObsidianCommentRanges,
  stripImageTokens,
  stripObsidianComments
} from './obsidian.ts'

export const DEFAULT_CHUNK_CHARS = 512
export const DEFAULT_CHUNK_OVERLAP = 80

/** Unicode code-point count used consistently for documents, chunks and thresholds. */
export function countChars(text: string): number {
  let count = 0
  let index = 0
  while (index < text.length) {
    const code = text.codePointAt(index) ?? 0
    index += code > 0xffff ? 2 : 1
    count += 1
  }
  return count
}

/** Count Unicode code points in UTF-8 bytes without allocating a full string. */
export function countUtf8Chars(bytes: Uint8Array): number {
  const start = bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0
  let count = 0
  for (let index = start; index < bytes.byteLength; index += 1) {
    const byte = bytes[index] ?? 0
    if ((byte & 0xc0) !== 0x80) count += 1
  }
  return count
}

export interface ChunkDocumentInput {
  title: string
  content: string
  docDate?: string | null
  fileName?: string | null
  maxChars?: number
  overlapChars?: number
  pageNo?: number | null
}

export interface ChunkDocumentResult {
  chunks: KbChunkDraft[]
  toc: KbTocEntry[]
  charCount: number
}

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

export function buildContextPrefix(
  title: string,
  headingPath: string,
  docDate?: string | null
): string {
  const parts = [title.trim(), headingPath.trim(), (docDate ?? '').trim()].filter((part) => part !== '')
  return `[${parts.join(' | ')}]`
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

type CodeLanguage =
  | 'js'
  | 'python'
  | 'go'
  | 'rust'
  | 'jvm'
  | 'csharp'
  | 'swift'
  | 'dart'
  | 'c'
  | 'ruby'
  | 'php'
  | 'lua'
  | 'r'
  | 'zig'
  | 'shell'
  | 'powershell'
  | 'batch'
  | 'sql'
  | 'proto'
  | 'graphql'
  | 'prisma'
  | 'hcl'
  | 'nix'
  | 'dockerfile'
  | 'makefile'

const CODE_LANGUAGE_BY_EXT: Readonly<Record<string, CodeLanguage>> = {
  js: 'js',
  mjs: 'js',
  cjs: 'js',
  ts: 'js',
  tsx: 'js',
  jsx: 'js',
  vue: 'js',
  svelte: 'js',
  py: 'python',
  go: 'go',
  rs: 'rust',
  java: 'jvm',
  kt: 'jvm',
  kts: 'jvm',
  scala: 'jvm',
  cs: 'csharp',
  swift: 'swift',
  dart: 'dart',
  c: 'c',
  cc: 'c',
  cpp: 'c',
  h: 'c',
  hpp: 'c',
  rb: 'ruby',
  php: 'php',
  lua: 'lua',
  r: 'r',
  zig: 'zig',
  ps1: 'powershell',
  psm1: 'powershell',
  bat: 'batch',
  cmd: 'batch',
  sql: 'sql',
  proto: 'proto',
  graphql: 'graphql',
  gql: 'graphql',
  prisma: 'prisma',
  tf: 'hcl',
  tfvars: 'hcl',
  hcl: 'hcl',
  nix: 'nix',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  mk: 'makefile'
}

const BLOCK_COMMENT_LANGUAGES: Readonly<Partial<Record<CodeLanguage, true>>> = {
  js: true,
  go: true,
  rust: true,
  jvm: true,
  csharp: true,
  swift: true,
  dart: true,
  c: true,
  php: true,
  zig: true,
  sql: true,
  proto: true,
  graphql: true,
  prisma: true,
  hcl: true,
  nix: true,
  dockerfile: true
}

const AT_DECORATOR_LANGUAGES: Readonly<Partial<Record<CodeLanguage, true>>> = {
  js: true,
  python: true,
  jvm: true,
  swift: true,
  dart: true
}

function codeLanguageOf(fileName: string | null | undefined): CodeLanguage | null {
  if (fileName === undefined || fileName === null) return null
  const clean = fileName.replace(/[?#].*$/u, '').replace(/\\/gu, '/')
  const slash = clean.lastIndexOf('/')
  const base = (slash === -1 ? clean : clean.slice(slash + 1)).toLowerCase()
  if (base === '') return null
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile'
  if (base === 'makefile' || base === 'gnumakefile') return 'makefile'
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return null
  const ext = base.slice(dot + 1)
  if (!Object.hasOwn(CODE_LANGUAGE_BY_EXT, ext)) return null
  return CODE_LANGUAGE_BY_EXT[ext] ?? null
}

const LINE_COMMENT_PREFIXES: Readonly<Partial<Record<CodeLanguage, readonly string[]>>> = {
  js: ['//'],
  go: ['//'],
  rust: ['//'],
  jvm: ['//'],
  csharp: ['//'],
  swift: ['//'],
  dart: ['//'],
  c: ['//'],
  php: ['//', '#'],
  lua: ['--'],
  r: ['#'],
  zig: ['//'],
  shell: ['#'],
  powershell: ['#'],
  sql: ['--', '#'],
  proto: ['//'],
  graphql: ['#'],
  prisma: ['//'],
  hcl: ['#', '//'],
  nix: ['#'],
  python: ['#'],
  ruby: ['#'],
  dockerfile: ['#'],
  makefile: ['#']
}

function isLineCommentStart(language: CodeLanguage, line: string): boolean {
  const trimmed = line.trimStart()
  if (trimmed === '') return false
  if (language === 'batch') return /^(?:rem\b|::)/iu.test(trimmed)
  const prefixes = LINE_COMMENT_PREFIXES[language]
  if (prefixes === undefined) return false
  for (const prefix of prefixes) {
    if (trimmed.startsWith(prefix)) return true
  }
  return false
}

function bracketDelta(line: string): number {
  let delta = 0
  let quote: string | null = null
  for (let index = 0; index < line.length; index += 1) {
    const char = line.charAt(index)
    if (quote !== null) {
      if (char === '\\') {
        index += 1
        continue
      }
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char
      continue
    }
    if (char === '(' || char === '[' || char === '{') delta += 1
    else if (char === ')' || char === ']' || char === '}') delta -= 1
  }
  return delta
}

interface DecoratorPrefix {
  rest: string
  openBalance: number
}

interface BalancedScan {
  end: number
  closed: boolean
  balance: number
}

function scanBalancedFrom(line: string, start: number): BalancedScan {
  let depth = 0
  let quote: string | null = null
  let index = start
  while (index < line.length) {
    const char = line.charAt(index)
    if (quote !== null) {
      if (char === '\\') {
        index += 2
        continue
      }
      if (char === quote) quote = null
      index += 1
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char
      index += 1
      continue
    }
    if (char === '(' || char === '[' || char === '{') {
      depth += 1
    } else if (char === ')' || char === ']' || char === '}') {
      depth -= 1
      if (depth === 0) return { end: index + 1, closed: true, balance: 0 }
      if (depth < 0) return { end: index + 1, closed: false, balance: 0 }
    }
    index += 1
  }
  return { end: line.length, closed: false, balance: depth }
}

function stripDecoratorPrefixes(language: CodeLanguage, line: string): DecoratorPrefix | null {
  const supportsAt = AT_DECORATOR_LANGUAGES[language] === true
  const supportsRust = language === 'rust'
  const supportsCsharp = language === 'csharp'
  if (!supportsAt && !supportsRust && !supportsCsharp) return null
  const firstChar = line.charAt(0)
  if (supportsAt && firstChar !== '@') return null
  if (supportsRust && !line.startsWith('#[')) return null
  if (supportsCsharp && firstChar !== '[') return null

  let index = 0
  let hadDecorator = false
  while (index < line.length) {
    while (index < line.length && (line.charAt(index) === ' ' || line.charAt(index) === '\t')) index += 1
    if (index >= line.length) break
    const char = line.charAt(index)
    if (supportsAt && char === '@') {
      if (/^@interface\b/u.test(line.slice(index))) break
      const match = /^@([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/u.exec(line.slice(index))
      if (match === null) break
      hadDecorator = true
      index += match[0].length
      let probe = index
      while (probe < line.length && (line.charAt(probe) === ' ' || line.charAt(probe) === '\t')) probe += 1
      if (line.charAt(probe) === '(') {
        const scan = scanBalancedFrom(line, probe)
        if (!scan.closed) return { rest: '', openBalance: scan.balance }
        index = scan.end
      }
      continue
    }
    if (supportsRust && char === '#' && line.charAt(index + 1) === '[') {
      hadDecorator = true
      const scan = scanBalancedFrom(line, index + 1)
      if (!scan.closed) return { rest: '', openBalance: scan.balance }
      index = scan.end
      continue
    }
    if (supportsCsharp && char === '[') {
      hadDecorator = true
      const scan = scanBalancedFrom(line, index)
      if (!scan.closed) return { rest: '', openBalance: scan.balance }
      index = scan.end
      continue
    }
    break
  }
  if (!hadDecorator) return null
  return { rest: line.slice(index), openBalance: 0 }
}

function scanBacktickState(line: string, inside: boolean, allowEscape: boolean): boolean {
  let index = 0
  let inTemplate = inside
  while (index < line.length) {
    const char = line.charAt(index)
    if (inTemplate) {
      if (allowEscape && char === '\\') {
        index += 2
        continue
      }
      if (char === '`') {
        inTemplate = false
        index += 1
        continue
      }
      index += 1
      continue
    }
    if (char === '`') {
      inTemplate = true
      index += 1
      continue
    }
    if (char === '"' || char === "'") {
      const quote = char
      index += 1
      while (index < line.length) {
        const inner = line.charAt(index)
        if (inner === '\\') {
          index += 2
          continue
        }
        index += 1
        if (inner === quote) break
      }
      continue
    }
    if (char === '/' && line.charAt(index + 1) === '/') break
    if (char === '/' && line.charAt(index + 1) === '*') {
      const close = line.indexOf('*/', index + 2)
      if (close === -1) break
      index = close + 2
      continue
    }
    index += 1
  }
  return inTemplate
}

type PythonTripleQuote = '"""' | "'''"

function scanPythonTripleState(line: string, state: PythonTripleQuote | null): PythonTripleQuote | null {
  let current = state
  let index = 0
  while (index < line.length) {
    const char = line.charAt(index)
    if (current !== null) {
      if (char === '\\') {
        index += 2
        continue
      }
      if (line.startsWith(current, index)) {
        current = null
        index += 3
        continue
      }
      index += 1
      continue
    }
    if (char === '#') break
    if (char === '"' || char === "'") {
      if (line.startsWith(char.repeat(3), index)) {
        current = char === '"' ? '"""' : "'''"
        index += 3
        continue
      }
      const quote = char
      index += 1
      while (index < line.length) {
        const inner = line.charAt(index)
        if (inner === '\\') {
          index += 2
          continue
        }
        index += 1
        if (inner === quote) break
      }
      continue
    }
    index += 1
  }
  return current
}

function findHclHeredocStart(line: string): string | null {
  let index = 0
  let quote: string | null = null
  while (index < line.length) {
    const char = line.charAt(index)
    if (quote !== null) {
      if (char === '\\') {
        index += 2
        continue
      }
      if (char === quote) quote = null
      index += 1
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      index += 1
      continue
    }
    if (char === '#') break
    if (char === '/' && line.charAt(index + 1) === '/') break
    if (char === '/' && line.charAt(index + 1) === '*') {
      const close = line.indexOf('*/', index + 2)
      if (close === -1) break
      index = close + 2
      continue
    }
    if (char === '<' && line.charAt(index + 1) === '<') {
      const match = /^<<-?"?([A-Za-z_][\w-]*)"?/u.exec(line.slice(index))
      if (match !== null && match[1] !== undefined) return match[1]
    }
    index += 1
  }
  return null
}

interface ShellHeredocStart {
  terminator: string
  stripTabs: boolean
}

function findShellHeredocStart(line: string): ShellHeredocStart | null {
  let index = 0
  let quote: string | null = null
  while (index < line.length) {
    const char = line.charAt(index)
    if (quote !== null) {
      if (quote === '"' && char === '\\') {
        index += 2
        continue
      }
      if (char === quote) quote = null
      index += 1
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      index += 1
      continue
    }
    if (char === '#') {
      const previous = line.charAt(index - 1)
      if (index === 0 || previous === ' ' || previous === '\t') break
      index += 1
      continue
    }
    if (char === '$' && line.charAt(index + 1) === '(' && line.charAt(index + 2) === '(') {
      const scan = scanBalancedFrom(line, index + 1)
      if (!scan.closed) break
      index = scan.end
      continue
    }
    if (char === '(' && line.charAt(index + 1) === '(') {
      const scan = scanBalancedFrom(line, index)
      if (!scan.closed) break
      index = scan.end
      continue
    }
    if (char === '<' && line.charAt(index + 1) === '<') {
      if (line.charAt(index + 2) === '<') {
        index += 3
        continue
      }
      const match = /^<<(-?)\s*(?:(['"])([A-Za-z_][\w-]*)\2|([A-Za-z_][\w-]*))/u.exec(line.slice(index))
      if (match !== null) {
        const terminator = match[3] ?? match[4]
        if (terminator !== undefined && terminator !== '') {
          return { terminator, stripTabs: match[1] === '-' }
        }
      }
    }
    index += 1
  }
  return null
}

function stripSqlStringsAndComments(line: string): string {
  let cleaned = ''
  let index = 0
  while (index < line.length) {
    const char = line.charAt(index)
    if (char === "'" || char === '"' || char === '`') {
      const quote = char
      index += 1
      while (index < line.length) {
        const inner = line.charAt(index)
        if (inner === quote) {
          if (line.charAt(index + 1) === quote) {
            index += 2
            continue
          }
          index += 1
          break
        }
        index += 1
      }
      cleaned += ' '
      continue
    }
    if (char === '-' && line.charAt(index + 1) === '-') break
    if (char === '#') break
    if (char === '/' && line.charAt(index + 1) === '*') {
      const close = line.indexOf('*/', index + 2)
      if (close === -1) break
      cleaned += ' '
      index = close + 2
      continue
    }
    cleaned += char
    index += 1
  }
  return cleaned
}

interface SqlRoutineDepth {
  beginDepth: number
  caseDepth: number
}

function sqlDepthStep(cleaned: string, beginDepth: number, caseDepth: number): SqlRoutineDepth {
  let begin = beginDepth
  let cases = caseDepth
  for (const match of cleaned.matchAll(
    /\b(?:end\s+(?:if|loop|while|repeat)\b|end\s+case\b|begin\b|case\b|end\b)/giu
  )) {
    const token = (match[0] ?? '').toLowerCase()
    if (token === 'begin') {
      begin += 1
      continue
    }
    if (token === 'case') {
      cases += 1
      continue
    }
    if (token !== 'end' && !/^end\s+case$/u.test(token)) continue
    if (cases > 0) cases -= 1
    else begin = Math.max(0, begin - 1)
  }
  return { beginDepth: begin, caseDepth: cases }
}



interface FenceState {
  char: string | null
}

function fenceMatch(line: string): string | null {
  const match = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)
  return match?.[1]?.[0] ?? null
}

export function parseWikiLinks(text: string): WikiLink[] {
  const links: WikiLink[] = []
  const lines = text.split('\n')
  const fence: FenceState = { char: null }
  let offset = 0
  for (const line of lines) {
    const marker = fenceMatch(line)
    if (fence.char !== null) {
      if (marker === fence.char) fence.char = null
      offset += line.length + 1
      continue
    }
    if (marker !== null) {
      fence.char = marker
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
  const fence: FenceState = { char: null }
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
    if (fence.char !== null) {
      if (marker === fence.char) fence.char = null
      offset += line.length + 1
      continue
    }
    if (marker !== null) {
      fence.char = marker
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
  let fence: string | null = null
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

interface CodeSymbolMatch {
  name: string
  parent?: string
}

interface CodeSymbol {
  startLine: number
  name: string
  parent?: string
}

function firstMatchName(line: string, patterns: readonly RegExp[]): string | null {
  for (const pattern of patterns) {
    const match = pattern.exec(line)
    if (match === null) continue
    const name = (match[1] ?? '').trim()
    if (name !== '') return name
  }
  return null
}

const JVM_MODIFIERS =
  '(?:(?:public|protected|private|internal|fileprivate|open|abstract|sealed|final|static|readonly|partial|data|export|declare|default|value|inline|annotation|strictfp|unsafe|override|virtual|async|suspend|const|lateinit|external|synchronized|native|transient|volatile|tailrec|infix|operator|mutating|nonmutating|weak|unowned|lazy|required|convenience|dynamic|nonisolated|distributed|isolated)\\s+)*'

const JVM_TYPE_DECLARATION = new RegExp(
  `^${JVM_MODIFIERS}(?:enum\\s+(?:class|struct)|record\\s+(?:struct|class)|mixin\\s+class|interface\\s+class|base\\s+mixin\\s+class|base\\s+(?:class|mixin)|ref\\s+(?:struct|class)|extension\\s+type|fun\\s+interface|typealias|class|interface|enum|struct|object|record|trait|protocol|actor|extension|mixin|union)\\s+([A-Za-z_]\\w*)`,
  'u'
)
const JVM_ANNOTATION_DECLARATION = new RegExp(`^${JVM_MODIFIERS}@interface\\s+([A-Za-z_]\\w*)`, 'u')
const JVM_DEF_DECLARATION = new RegExp(`^${JVM_MODIFIERS}def\\s+([A-Za-z_]\\w*)`, 'u')
const JVM_FUN_DECLARATION = new RegExp(
  `^${JVM_MODIFIERS}fun\\s+(?!interface\\b)(?:<[^>]*>\\s*)?(?:[A-Za-z_][\\w<>?,.*]*\\.)?([A-Za-z_]\\w*)`,
  'u'
)
const JVM_FUNC_DECLARATION = new RegExp(`^${JVM_MODIFIERS}func\\s+([A-Za-z_]\\w*)`, 'u')

const C_FUNCTION_KEYWORDS: Readonly<Record<string, true>> = {
  if: true,
  for: true,
  while: true,
  switch: true,
  do: true,
  else: true,
  try: true,
  catch: true,
  return: true,
  sizeof: true,
  case: true,
  default: true,
  struct: true,
  class: true,
  enum: true,
  union: true,
  namespace: true,
  typedef: true,
  using: true,
  template: true,
  operator: true,
  new: true,
  delete: true
}

function detectJsSymbol(line: string): CodeSymbolMatch | null {
  const prefix = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?/u.exec(line)
  const rest = line.slice(prefix?.[0]?.length ?? 0)
  const match = firstMatchName(rest, [
    /^@interface\s+([A-Za-z_$][\w$]*)/u,
    /^function\s*\*?\s*([A-Za-z_$][\w$]*)/u,
    /^class\s+([A-Za-z_$][\w$]*)/u,
    /^interface\s+([A-Za-z_$][\w$]*)/u,
    /^type\s+([A-Za-z_$][\w$]*)/u,
    /^const\s+enum\s+([A-Za-z_$][\w$]*)/u,
    /^enum\s+([A-Za-z_$][\w$]*)/u,
    /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)/u
  ])
  if (match !== null) return { name: match }
  if (/^export\s+default\b/u.test(line) && /^(?:function\s*\*?\s*\(|class\s*\{)/u.test(rest)) {
    return { name: 'default' }
  }
  return null
}

function detectRustImplName(working: string): string | null {
  const prefix = /^impl(?:<[^>]*>)?\s+/u.exec(working)
  if (prefix === null) return null
  let header = working.slice(prefix[0].length)
  const braceIndex = header.indexOf('{')
  if (braceIndex !== -1) header = header.slice(0, braceIndex)
  const whereMatch = /\bwhere\b/u.exec(header)
  if (whereMatch !== null && whereMatch.index !== undefined) header = header.slice(0, whereMatch.index)
  const forMatch = /\s+for\s+/u.exec(header)
  let target = forMatch === null || forMatch.index === undefined ? header : header.slice(forMatch.index + forMatch[0].length)
  target = target.trim()
  while (target !== '') {
    const next = target
      .replace(/^&\s*/u, '')
      .replace(/^'(?:[A-Za-z_]\w*)?\s*/u, '')
      .replace(/^(?:mut|dyn)\s+/u, '')
      .trim()
    if (next === target) break
    target = next
  }
  const withoutGenerics = target.replace(/<[^>]*>/gu, '')
  const parts = withoutGenerics.split('::')
  const leaf = (parts[parts.length - 1] ?? withoutGenerics).trim()
  const match = /^([A-Za-z_]\w*)/u.exec(leaf)
  return match?.[1] ?? null
}

function detectRustSymbol(line: string): CodeSymbolMatch | null {
  const visibility = /^(?:pub(?:\([^)]*\))?\s+)?/u.exec(line)
  let working = line.slice(visibility?.[0]?.length ?? 0)
  while (true) {
    const prefix = /^(?:async|unsafe|const|default|extern(?:\s+"[^"]*")?)\s+/u.exec(working)
    if (prefix === null) break
    working = working.slice(prefix[0].length)
  }
  if (working.startsWith('impl')) {
    const name = detectRustImplName(working)
    return name === null ? null : { name }
  }
  const name = firstMatchName(working, [
    /^fn\s+([A-Za-z_]\w*)/u,
    /^struct\s+([A-Za-z_]\w*)/u,
    /^enum\s+([A-Za-z_]\w*)/u,
    /^trait\s+([A-Za-z_]\w*)/u,
    /^mod\s+([A-Za-z_]\w*)/u
  ])
  return name === null ? null : { name }
}

function detectGoSymbol(line: string): CodeSymbolMatch | null {
  const func = /^func\s+(?:\(([^)]*)\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/u.exec(line)
  if (func !== null && func[2] !== undefined) {
    const methodName = func[2]
    const receiver = func[1]
    let parent: string | undefined
    if (receiver !== undefined) {
      const typeMatch = /([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*$/u.exec(receiver)
      parent = typeMatch?.[1]
    }
    return parent === undefined || parent === '' ? { name: methodName } : { name: methodName, parent }
  }
  const type = /^type\s+([A-Za-z_]\w*)\b/u.exec(line)
  if (type === null || type[1] === undefined) return null
  return { name: type[1] }
}

function detectCSymbol(line: string): CodeSymbolMatch | null {
  const typeDecl =
    /^(?:template\s*<[^>]*>\s*)?(?:class|struct|enum(?:\s+(?:class|struct))?|union|namespace)\s+([A-Za-z_]\w*)(?=\s*(?:final\b\s*)?(?:\{|:|;|$))/u.exec(
      line
    )
  if (typeDecl !== null && typeDecl[1] !== undefined) return { name: typeDecl[1] }
  const fn = /^(?:[A-Za-z_~][\w\s:*&<>~,]*?)\b([A-Za-z_]\w*)\s*\([^;{}]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?(?::[^{};]*)?\{/u.exec(line)
  const name = fn?.[1]
  if (name === undefined || C_FUNCTION_KEYWORDS[name] === true) return null
  return { name }
}

const DART_STATEMENT_KEYWORDS =
  /^(?:abstract|assert|async|await|break|case|catch|class|const|continue|covariant|default|do|else|enum|export|extends|extension|factory|final|for|if|import|in|is|late|library|mixin|new|operator|part|rethrow|return|static|super|switch|sync|throw|try|typedef|var|while|with|yield)\b/u

function detectDartFunction(line: string): CodeSymbolMatch | null {
  if (line.length === 0 || line.charAt(0) === ' ' || line.charAt(0) === '\t') return null
  if (DART_STATEMENT_KEYWORDS.test(line)) return null
  const getter =
    /^(?:(?:external|static)\s+)*(?:([A-Za-z_][\w<>,?.\s]*?)\s+)?get\s+([A-Za-z_]\w*)\s*(?:\{|=>)/u.exec(
      line
    )
  if (getter?.[2] !== undefined) return { name: getter[2] }
  const head =
    /^(?:(?:external|static)\s+)*(?:([A-Za-z_][\w<>,?.\s]*?)\s+)?([A-Za-z_]\w*)\s*(?:<[^>]*>)?\s*\(/u.exec(
      line
    )
  if (head === null || head[2] === undefined) return null
  const scan = scanBalancedFrom(line, head[0].length - 1)
  if (!scan.closed) return null
  const tail = line.slice(scan.end)
  if (!/^\s*(?:(?:async\*?|sync\*?)\s*)?(?:\{|=>)/u.test(tail)) return null
  return { name: head[2] }
}

function detectHclSymbol(line: string): CodeSymbolMatch | null {
  const block = /^(resource|data)\s+"([^"]+)"(?:\s+"([^"]+)")?/u.exec(line)
  if (block !== null && block[2] !== undefined) {
    const kind = block[1]
    const blockType = block[2]
    const label = block[3]
    if (label !== undefined) {
      return { name: kind === 'data' ? `data.${blockType}.${label}` : `${blockType}.${label}` }
    }
    return { name: kind === 'data' ? `data.${blockType}` : blockType }
  }
  const named = /^(variable|output|module|provider)\s+"([^"]+)"/u.exec(line)
  if (named !== null && named[2] !== undefined) return { name: named[2] }
  const plain = /^(terraform|locals)\s*\{/u.exec(line)
  if (plain !== null && plain[1] !== undefined) return { name: plain[1] }
  const assignment = /^([A-Za-z_][\w-]*)\s*=\s*/u.exec(line)
  if (assignment === null || assignment[1] === undefined) return null
  return { name: assignment[1] }
}

function detectCodeSymbol(language: CodeLanguage, line: string): CodeSymbolMatch | null {
  switch (language) {
    case 'js':
      return detectJsSymbol(line)
    case 'python': {
      const name = firstMatchName(line, [
        /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/u,
        /^class\s+([A-Za-z_]\w*)\b/u
      ])
      return name === null ? null : { name }
    }
    case 'go':
      return detectGoSymbol(line)
    case 'rust':
      return detectRustSymbol(line)
    case 'jvm':
    case 'csharp':
    case 'swift': {
      const name = firstMatchName(line, [
        JVM_TYPE_DECLARATION,
        JVM_ANNOTATION_DECLARATION,
        JVM_DEF_DECLARATION,
        JVM_FUN_DECLARATION,
        JVM_FUNC_DECLARATION
      ])
      return name === null ? null : { name }
    }
    case 'dart': {
      const name = firstMatchName(line, [
        JVM_TYPE_DECLARATION,
        JVM_ANNOTATION_DECLARATION,
        JVM_DEF_DECLARATION,
        JVM_FUN_DECLARATION,
        JVM_FUNC_DECLARATION
      ])
      if (name !== null) return { name }
      return detectDartFunction(line)
    }
    case 'c':
      return detectCSymbol(line)
    case 'ruby': {
      const name = firstMatchName(line, [
        /^(?:class|module)\s+([A-Za-z_][\w:]*)/u,
        /^def\s+(?:self\.)?([A-Za-z_]\w*[!?=]?)/u
      ])
      return name === null ? null : { name }
    }
    case 'php': {
      const name = firstMatchName(line, [
        /^(?:(?:abstract|final|readonly)\s+)*(?:class|interface|trait|enum)\s+([A-Za-z_]\w*)/iu,
        /^(?:(?:public|protected|private|static|abstract|final)\s+)*function\s+&?\s*([A-Za-z_]\w*)/iu
      ])
      return name === null ? null : { name }
    }
    case 'lua': {
      const name = firstMatchName(line, [
        /^(?:local\s+)?function\s+([A-Za-z_][\w.:]*)/u,
        /^local\s+([A-Za-z_]\w*)\s*=\s*function\b/u
      ])
      return name === null ? null : { name }
    }
    case 'r': {
      const name = firstMatchName(line, [/^([A-Za-z.][A-Za-z0-9._]*)\s*(?:<-|=)\s*function\b/u])
      return name === null ? null : { name }
    }
    case 'zig': {
      const name = firstMatchName(line, [
        /^(?:pub\s+)?(?:export\s+)?(?:inline\s+)?(?:extern(?:\s+"[^"]*")?\s+)?(?:fn|const|var)\s+([A-Za-z_]\w*)/u
      ])
      return name === null ? null : { name }
    }
    case 'shell': {
      const name = firstMatchName(line, [
        /^function\s+([A-Za-z_][\w:-]*)\b/u,
        /^([A-Za-z_][A-Za-z0-9_:-]*)\s*\(\s*\)\s*(?:\{|$)/u
      ])
      return name === null ? null : { name }
    }
    case 'powershell': {
      const name = firstMatchName(line, [
        /^(?:function|filter|class|enum)\s+(?:(?:global|script|local|private):)?([A-Za-z_][\w-]*)/iu
      ])
      return name === null ? null : { name }
    }
    case 'batch': {
      const match = /^:([A-Za-z_][\w-]*)/u.exec(line)
      if (match === null || match[1] === undefined) return null
      return { name: match[1] }
    }
    case 'sql': {
      const match =
        /^create\s+(?:or\s+replace\s+)?(?:(?:global|local)\s+)?(?:(?:temp|temporary)\s+)?(?:materialized\s+view|(?:unique\s+)?index|table|view|function|procedure|trigger|type|schema|sequence)\s+(?:if\s+not\s+exists\s+)?([`"\[\]\w.$]+)/iu.exec(
          line
        )
      if (match === null || match[1] === undefined) return null
      const name = match[1].replace(/^["`\[]+|[\]"`]+$/gu, '')
      return name === '' ? null : { name }
    }
    case 'proto': {
      const name = firstMatchName(line, [/^(?:message|enum|service)\s+([A-Za-z_]\w*)/u])
      return name === null ? null : { name }
    }
    case 'graphql': {
      const name = firstMatchName(line, [
        /^fragment\s+([A-Za-z_]\w*)/u,
        /^(?:extend\s+)?(?:type|interface|input|enum|scalar|union|schema)\s+([A-Za-z_]\w*)/u,
        /^directive\s+@?([A-Za-z_]\w*)/u
      ])
      return name === null ? null : { name }
    }
    case 'prisma': {
      const name = firstMatchName(line, [
        /^(?:model|enum|type|view|generator|datasource)\s+([A-Za-z_]\w*)/u
      ])
      return name === null ? null : { name }
    }
    case 'hcl':
      return detectHclSymbol(line)
    case 'nix': {
      const name = firstMatchName(line, [/^([A-Za-z_][\w'-]*)\s*=\s*/u])
      return name === null ? null : { name }
    }
    case 'dockerfile': {
      const match = /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/iu.exec(line)
      if (match === null || match[1] === undefined) return null
      return { name: match[2] ?? match[1] }
    }
    case 'makefile': {
      const match = /^([A-Za-z0-9_./%+-]+(?:\s+[A-Za-z0-9_./%+-]+)*)\s*:(?!=)/u.exec(line)
      const targets = match?.[1]
      if (targets === undefined) return null
      const first = targets.trim().split(/\s+/u)[0]
      return first === undefined || first === '' ? null : { name: first }
    }
    default:
      return null
  }
}

function extractTopLevelSymbols(language: CodeLanguage, lines: readonly string[]): CodeSymbol[] {
  const symbols: CodeSymbol[] = []
  const supportsBlockComments = BLOCK_COMMENT_LANGUAGES[language] === true
  const tracksBacktick = language === 'js' || language === 'go'
  let inBlockComment = false
  let blockCommentAtColumnZero = false
  let inBacktick = false
  let pythonTriple: PythonTripleQuote | null = null
  let heredocTerminator: string | null = null
  let shellHeredocTerminator: string | null = null
  let shellHeredocStripTabs = false
  let sqlBeginDepth = 0
  let sqlCaseDepth = 0
  let sqlRoutinePending = false
  let pendingStart: number | undefined
  let pendingBalance = 0

  const advanceStringState = (text: string): void => {
    if (tracksBacktick) {
      inBacktick = scanBacktickState(text, inBacktick, language === 'js')
    } else if (language === 'python') {
      pythonTriple = scanPythonTripleState(text, pythonTriple)
    } else if (language === 'hcl') {
      const terminator = findHclHeredocStart(text)
      if (terminator !== null) heredocTerminator = terminator
    } else if (language === 'shell') {
      const start = findShellHeredocStart(text)
      if (start !== null) {
        shellHeredocTerminator = start.terminator
        shellHeredocStripTabs = start.stripTabs
      }
    }
  }

  const pushSymbol = (startLine: number, detected: CodeSymbolMatch): void => {
    symbols.push(
      detected.parent === undefined
        ? { startLine, name: detected.name }
        : { startLine, name: detected.name, parent: detected.parent }
    )
    pendingStart = undefined
    pendingBalance = 0
  }

  const advanceSqlRoutine = (lineText: string): void => {
    if (
      !/^create\s+(?:or\s+replace\s+)?(?:(?:global|local)\s+)?(?:(?:temp|temporary)\s+)?(?:function|procedure|trigger)\b/iu.test(
        lineText
      )
    ) {
      return
    }
    const cleaned = stripSqlStringsAndComments(lineText)
    if (/\bbegin\b/iu.test(cleaned)) {
      const next = sqlDepthStep(cleaned, 0, 0)
      sqlBeginDepth = next.beginDepth
      sqlCaseDepth = next.caseDepth
      sqlRoutinePending = false
      return
    }
    sqlBeginDepth = 0
    sqlCaseDepth = 0
    sqlRoutinePending = true
  }

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? ''
    let line = rawLine

    if (inBacktick) {
      inBacktick = scanBacktickState(rawLine, true, language === 'js')
      continue
    }
    if (pythonTriple !== null) {
      pythonTriple = scanPythonTripleState(rawLine, pythonTriple)
      continue
    }
    if (heredocTerminator !== null) {
      if (rawLine.trim() === heredocTerminator) heredocTerminator = null
      continue
    }
    if (shellHeredocTerminator !== null) {
      const terminatorLine = shellHeredocStripTabs ? rawLine.replace(/^\t+/u, '') : rawLine
      if (terminatorLine === shellHeredocTerminator) {
        shellHeredocTerminator = null
        shellHeredocStripTabs = false
      }
      continue
    }
    if (supportsBlockComments) {
      if (inBlockComment) {
        const closeIndex = rawLine.indexOf('*/')
        if (closeIndex === -1) continue
        inBlockComment = false
        const atColumnZero = blockCommentAtColumnZero
        blockCommentAtColumnZero = false
        if (!atColumnZero) continue
        const remainder = rawLine.slice(closeIndex + 2).trimStart()
        if (remainder === '') continue
        line = remainder
      } else if (rawLine.trimStart().startsWith('/*')) {
        const sqlActive = language === 'sql' && (sqlBeginDepth > 0 || sqlRoutinePending)
        const atColumnZero = rawLine.charAt(0) !== ' ' && rawLine.charAt(0) !== '\t'
        if (!sqlActive && atColumnZero && pendingStart === undefined) pendingStart = index
        const commentStart = rawLine.indexOf('/*')
        const closeIndex = rawLine.indexOf('*/', commentStart + 2)
        if (closeIndex === -1) {
          inBlockComment = true
          blockCommentAtColumnZero = atColumnZero
          continue
        }
        if (!atColumnZero) continue
        const remainder = rawLine.slice(closeIndex + 2).trimStart()
        if (remainder === '') continue
        line = remainder
      }
    }
    if (language === 'sql' && sqlBeginDepth > 0) {
      const cleaned = stripSqlStringsAndComments(line)
      const next = sqlDepthStep(cleaned, sqlBeginDepth, sqlCaseDepth)
      sqlBeginDepth = next.beginDepth
      sqlCaseDepth = next.caseDepth
      if (sqlBeginDepth === 0) sqlCaseDepth = 0
      continue
    }
    if (language === 'sql' && sqlRoutinePending) {
      if (/^create\b/iu.test(line)) {
        sqlRoutinePending = false
      } else {
        const trimmed = line.trim()
        if (trimmed === '' || isLineCommentStart(language, line)) continue
        const cleaned = stripSqlStringsAndComments(line)
        if (/\bbegin\b/iu.test(cleaned)) {
          sqlRoutinePending = false
          const next = sqlDepthStep(cleaned, 0, 0)
          sqlBeginDepth = next.beginDepth
          sqlCaseDepth = next.caseDepth
          continue
        }
        continue
      }
    }
    if (isLineCommentStart(language, line)) {
      const atColumnZero = line.charAt(0) !== ' ' && line.charAt(0) !== '\t'
      if (atColumnZero && pendingStart === undefined) pendingStart = index
      continue
    }
    if (line.trim() === '') continue
    if (pendingBalance > 0) {
      pendingBalance = Math.max(0, pendingBalance + bracketDelta(line))
      continue
    }

    const directDetected = detectCodeSymbol(language, line)
    if (directDetected !== null) {
      pushSymbol(pendingStart ?? index, directDetected)
      if (language === 'sql') advanceSqlRoutine(line)
      advanceStringState(line)
      continue
    }

    const strippedDecorator = stripDecoratorPrefixes(language, line)
    if (strippedDecorator !== null) {
      if (strippedDecorator.openBalance > 0) {
        if (pendingStart === undefined) pendingStart = index
        pendingBalance = strippedDecorator.openBalance
        continue
      }
      const rest = strippedDecorator.rest.trimStart()
      if (rest !== '') {
        const inlineDetected = detectCodeSymbol(language, rest)
        if (inlineDetected !== null) {
          pushSymbol(pendingStart ?? index, inlineDetected)
          advanceStringState(rest)
          continue
        }
      }
      if (pendingStart === undefined) pendingStart = index
      pendingBalance = 0
      continue
    }

    pendingStart = undefined
    pendingBalance = 0
    advanceStringState(line)
  }
  return symbols
}

function previousCodePointStart(text: string, index: number): number {
  if (index <= 0) return 0
  const last = text.charCodeAt(index - 1)
  if (last >= 0xdc00 && last <= 0xdfff && index >= 2) {
    const previous = text.charCodeAt(index - 2)
    if (previous >= 0xd800 && previous <= 0xdbff) return index - 2
  }
  return index - 1
}

function splitLongCodeLine(line: string, maxChars: number, overlap: number): string[] {
  const pieces: string[] = []
  let start = 0
  while (start < line.length) {
    let end = start
    let count = 0
    while (end < line.length && count < maxChars) {
      const code = line.codePointAt(end) ?? 0
      end += code > 0xffff ? 2 : 1
      count += 1
    }
    if (end >= line.length) {
      pieces.push(line.slice(start))
      break
    }
    pieces.push(line.slice(start, end))
    let nextStart = end
    let back = overlap
    while (back > 0 && nextStart > start) {
      nextStart = previousCodePointStart(line, nextStart)
      back -= 1
    }
    if (nextStart <= start) {
      const code = line.codePointAt(start) ?? 0
      nextStart = start + (code > 0xffff ? 2 : 1)
    }
    start = nextStart
  }
  return pieces
}

function splitCodeText(text: string, maxChars: number, overlap: number): string[] {
  if (countChars(text) <= maxChars) return [text]
  const lines = text.split('\n')
  const chunks: string[] = []
  let current: string[] = []
  let currentChars = 0

  const flushCurrent = (): { tail: string[]; tailChars: number } => {
    chunks.push(current.join('\n'))
    const tail: string[] = []
    let tailChars = 0
    if (overlap > 0) {
      for (let index = current.length - 1; index >= 0; index -= 1) {
        const line = current[index] ?? ''
        const lineChars = countChars(line)
        const addition = tail.length === 0 ? lineChars : lineChars + 1
        if (tailChars + addition > overlap) break
        tail.unshift(line)
        tailChars += addition
      }
    }
    current = []
    currentChars = 0
    return { tail, tailChars }
  }

  for (const line of lines) {
    const lineChars = countChars(line)
    if (lineChars > maxChars) {
      if (current.length > 0) flushCurrent()
      for (const piece of splitLongCodeLine(line, maxChars, overlap)) chunks.push(piece)
      continue
    }
    const separator = current.length > 0 ? 1 : 0
    if (currentChars + separator + lineChars <= maxChars) {
      current.push(line)
      currentChars += separator + lineChars
      continue
    }
    const flushed = flushCurrent()
    let hasTail = false
    if (flushed.tail.length > 0 && flushed.tailChars + 1 + lineChars <= maxChars) {
      current = [...flushed.tail]
      hasTail = true
    }
    current.push(line)
    currentChars = hasTail ? flushed.tailChars + 1 + lineChars : lineChars
  }
  if (current.length > 0) chunks.push(current.join('\n'))
  return chunks
}

function chunkCodeDocument(
  input: ChunkDocumentInput,
  title: string,
  language: CodeLanguage,
  maxChars: number,
  overlap: number
): ChunkDocumentResult | null {
  const normalized = input.content.replace(/\r\n?/gu, '\n')
  const lines = normalized.split('\n')
  const symbols = extractTopLevelSymbols(language, lines)
  if (symbols.length === 0) return null

  const chunks: KbChunkDraft[] = []
  const toc: KbTocEntry[] = []
  const pageNo = input.pageNo ?? null
  const docDate = input.docDate ?? null

  const pushSection = (
    sectionTitle: string,
    headingPath: string,
    level: number,
    bodyLines: readonly string[]
  ): void => {
    if (!bodyLines.some((line) => line.trim() !== '')) return
    const body = bodyLines.join('\n')
    const pieces = splitCodeText(body, maxChars, overlap)
    if (pieces.length === 0) return
    const startChunkIndex = chunks.length
    let sectionChars = 0
    const contextPrefix = buildContextPrefix(title, headingPath, docDate)
    for (const piece of pieces) {
      const pieceChars = countChars(piece)
      chunks.push({
        section_title: sectionTitle,
        heading_path: headingPath,
        heading_level: level,
        page_no: pageNo,
        context_prefix: contextPrefix,
        char_count: pieceChars,
        content: piece
      })
      sectionChars += pieceChars
    }
    if (chunks.length === startChunkIndex) return
    if (level >= 1) {
      toc.push({
        title: sectionTitle,
        level,
        heading_path: headingPath,
        start_chunk_index: startChunkIndex,
        end_chunk_index: chunks.length - 1,
        char_count: sectionChars
      })
    }
  }

  const firstStart = symbols[0]?.startLine ?? 0
  pushSection(title, '', 0, lines.slice(0, firstStart))
  for (let index = 0; index < symbols.length; index += 1) {
    const symbol = symbols[index]
    if (symbol === undefined) continue
    const endLine = symbols[index + 1]?.startLine ?? lines.length
    const headingPath = symbol.parent === undefined ? symbol.name : `${symbol.parent} > ${symbol.name}`
    pushSection(symbol.name, headingPath, 1, lines.slice(symbol.startLine, endLine))
  }
  return { chunks, toc, charCount: countChars(input.content) }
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
  let fence: string | null = null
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
  let fence: string | null = null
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
