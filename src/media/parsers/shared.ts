import { decodeHTML } from 'entities'
import {
  extensionOf,
  extractZipEntry,
  MAX_ZIP_UNCOMPRESSED_BYTES,
  readZipDirectory,
  SecurityError
} from '../../infra/security.ts'
import type { ZipEntry } from '../../infra/security.ts'
import type { KbParseJob, ParsedDocument } from '../../types.ts'

export const MAX_ZIP_TOTAL_EXTRACTED_BYTES = 50 * 1024 * 1024
export const SHEET_MAX_COLUMNS = 512
export const SHEET_MAX_ROWS = 50_000
export const SHEET_MAX_CELLS = 200_000

export class ParserError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ParserError'
    this.code = code
  }
}

export function resolveExt(job: KbParseJob): string {
  return (job.ext || extensionOf(job.fileName)).replace(/^\./u, '').toLowerCase()
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function decodeHtmlEntities(text: string): string {
  if (!text.includes('&')) return text
  return decodeHTML(text).replace(/\u00a0/gu, ' ')
}

export function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/gu, '')
}

export function finishTextDocument(content: string, mime: string, ext: string): ParsedDocument {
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

export function boundedTableRows(
  rows: readonly (readonly string[])[],
  maxCells: number
): readonly (readonly string[])[] {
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

export function rowsToMarkdownTable(rows: readonly (readonly string[])[]): string {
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

export interface ZipReader {
  read(path: string): Uint8Array | undefined
  names(): string[]
}

export function normalizeZipPath(path: string): string {
  return path
    .replace(/\\/gu, '/')
    .replace(/^\.\/+/u, '')
    .replace(/^\/+/u, '')
    .replace(/\/{2,}/gu, '/')
    .toLowerCase()
}

export function openZip(bytes: Uint8Array): ZipReader {
  const archive = readZipDirectory(bytes)
  const byName = new Map<string, ZipEntry>()
  const names: string[] = []
  for (const entry of archive.entries) {
    if (entry.isDirectory) continue
    const key = normalizeZipPath(entry.name)
    if (key === '') continue
    names.push(key)
    if (!byName.has(key)) byName.set(key, entry)
  }
  const cache = new Map<string, Uint8Array>()
  let extracted = 0
  return {
    read(path: string): Uint8Array | undefined {
      const key = normalizeZipPath(path)
      const cached = cache.get(key)
      if (cached !== undefined) return cached
      const entry = byName.get(key)
      if (entry === undefined) return undefined
      const data = extractZipEntry(bytes, entry)
      extracted += data.byteLength
      if (extracted > MAX_ZIP_UNCOMPRESSED_BYTES) {
        throw new SecurityError('ZIP_BOMB', `zip uncompressed size exceeds ${MAX_ZIP_UNCOMPRESSED_BYTES} bytes`)
      }
      cache.set(key, data)
      return data
    },
    names(): string[] {
      return names.slice()
    }
  }
}

export function safeDecodeUriComponent(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

export function resolveZipPath(baseDir: string, reference: string): string | undefined {
  const withoutFragment = (reference.split('#')[0] ?? '').split('?')[0] ?? ''
  const decoded = safeDecodeUriComponent(withoutFragment).replace(/\\/gu, '/')
  if (decoded === '' || decoded.includes('\0')) return undefined
  const parts = decoded.startsWith('/')
    ? []
    : baseDir.split('/').filter((part) => part !== '' && part !== '.')
  for (const segment of decoded.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (parts.length === 0) return undefined
      parts.pop()
      continue
    }
    parts.push(segment)
  }
  if (parts.length === 0) return undefined
  return parts.join('/')
}

export function dirnameOf(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash === -1 ? '' : path.slice(0, slash)
}
