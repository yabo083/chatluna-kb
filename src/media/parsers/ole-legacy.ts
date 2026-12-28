/**
 * Legacy OLE2 Office parsers (.doc, .xls BIFF8, .ppt) with HTML/RTF masquerade detection.
 */
import { createRequire } from 'node:module'
import {
  decodeTextBytes,
  looksLikeMarkupDocument,
  looksLikeRtfBytes,
  mimeForExtension
} from '../../infra/security.ts'
import type { KbParseJob, ParsedDocument } from '../../types.ts'
import { isRecord, readField } from '../../infra/unknown.ts'
import { htmlToText } from './html.ts'
import {
  boundedTableRows,
  errorMessage,
  finishTextDocument,
  ParserError,
  rowsToMarkdownTable,
  SHEET_MAX_CELLS,
  SHEET_MAX_COLUMNS,
  SHEET_MAX_ROWS
} from './shared.ts'

const nodeRequire = createRequire(import.meta.url)
const utf16leDecoder = new TextDecoder('utf-16le')
const latin1Decoder = new TextDecoder('windows-1252')

const OLE2_SIGNATURE: readonly number[] = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]
const ENCRYPTED_OLE_STREAMS: readonly string[] = ['encryptioninfo', 'encryptedpackage', 'encryptedsummary']
const OFFICE_ENCRYPTED_MESSAGE = '文件已加密，请解密后再上传'

const BIFF_ERRORS: Readonly<Record<number, string>> = {
  0x00: '#NULL!',
  0x07: '#DIV/0!',
  0x0f: '#VALUE!',
  0x17: '#REF!',
  0x1d: '#NAME?',
  0x24: '#NUM!',
  0x2a: '#N/A'
}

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
  const richRuns = (flags & 0x08) !== 0 ? (cursor.u16() ?? 0) : 0
  const extBytes = (flags & 0x04) !== 0 ? (cursor.u32() ?? 0) : 0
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
      const text =
        cch > 0 && textEnd <= body.length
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
  const module = await import('./rtf-subtitles.ts')
  const rawPayload = looksLikeRtfBytes(bytes)
    ? bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
      ? bytes.subarray(3)
      : bytes
    : new TextEncoder().encode(decodeTextBytes(bytes))
  return module.parseRtfBytes(rawPayload)
}

async function extractWordContent(bytes: Uint8Array): Promise<string> {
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

export async function parseLegacyWord(job: KbParseJob, ext: string): Promise<ParsedDocument> {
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

export function parseLegacyOfficeSync(job: KbParseJob, ext: string): ParsedDocument {
  const mime = job.mime || mimeForExtension(ext)
  const sniffed = sniffLegacyContent(job.bytes)
  if (sniffed === 'rtf') throw new ParserError('ASYNC_PARSE_REQUIRED', `.${ext} RTF content requires parseJob()`)
  if (sniffed === 'html') return finishTextDocument(htmlToText(decodeTextBytes(job.bytes)), mime, ext)
  return finishTextDocument(parseOleLegacyContent(job.bytes, ext), mime, ext)
}

export async function parseLegacyOfficeAsync(job: KbParseJob, ext: string): Promise<ParsedDocument> {
  const mime = job.mime || mimeForExtension(ext)
  const sniffed = sniffLegacyContent(job.bytes)
  if (sniffed === 'rtf') return finishTextDocument(await parseRtfMasquerade(job.bytes), mime, ext)
  if (sniffed === 'html') return finishTextDocument(htmlToText(decodeTextBytes(job.bytes)), mime, ext)
  return finishTextDocument(parseOleLegacyContent(job.bytes, ext), mime, ext)
}
