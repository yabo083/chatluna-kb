/**
 * PDF text extraction backed by `@firecrawl/pdf-inspector-wasm` with zero-copy
 * Buffer scanning for FlateDecode bomb protection.
 */
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { inflateSync } from 'node:zlib'
import type { PdfProcessResult, ProcessOptions } from '@firecrawl/pdf-inspector-wasm'
import { cleanPdfMarkdown, hasPdfVisibleContent } from '../../infra/pdf-cleanup.ts'
import { mimeForExtension, SecurityError } from '../../infra/security.ts'
import type { KbParseJob, ParsedDocument } from '../../types.ts'
import { isRecord, readField } from '../../infra/unknown.ts'
import { errorMessage, ParserError, resolveExt } from './shared.ts'

export const MAX_PDF_STREAM_BYTES = 8 * 1024 * 1024
export const MAX_PDF_TOTAL_INFLATED_BYTES = 32 * 1024 * 1024

const nodeRequire = createRequire(import.meta.url)

const STREAM_TOKEN = Buffer.from('stream', 'ascii')
const ENDSTREAM_TOKEN = Buffer.from('endstream', 'ascii')
const DICT_OPEN_TOKEN = Buffer.from('<<', 'ascii')
const DICT_CLOSE_TOKEN = Buffer.from('>>', 'ascii')
const FLATE_TOKEN = Buffer.from('/FlateDecode', 'ascii')
const FLATE_SHORT_TOKEN = Buffer.from('/Fl', 'ascii')

function isPdfDelimiterOrSpace(byte: number | undefined): boolean {
  if (byte === undefined) return true
  return (
    byte === 0x00 ||
    byte === 0x09 ||
    byte === 0x0a ||
    byte === 0x0c ||
    byte === 0x0d ||
    byte === 0x20 ||
    byte === 0x28 || // (
    byte === 0x29 || // )
    byte === 0x3c || // <
    byte === 0x3e || // >
    byte === 0x5b || // [
    byte === 0x5d || // ]
    byte === 0x7b || // {
    byte === 0x7d || // }
    byte === 0x2f || // /
    byte === 0x25 // %
  )
}

function containsFlateFilter(slice: Buffer): boolean {
  if (slice.includes(FLATE_TOKEN)) return true
  let offset = 0
  while (offset < slice.byteLength) {
    const idx = slice.indexOf(FLATE_SHORT_TOKEN, offset)
    if (idx === -1) return false
    if (isPdfDelimiterOrSpace(slice[idx + 3])) return true
    offset = idx + 3
  }
  return false
}

function isEscapedBackslash(buf: Buffer, pos: number): boolean {
  let backslashes = 0
  for (let i = pos - 1; i >= 0 && buf[i] === 0x5c; i -= 1) backslashes += 1
  return (backslashes & 1) === 1
}

function findEnclosingPdfDictStart(buf: Buffer, dictEnd: number): number {
  let depth = 0
  let parenDepth = 0
  for (let pos = dictEnd; pos >= 1; pos -= 1) {
    const byte = buf[pos]
    if (parenDepth > 0) {
      if (byte === 0x29 && !isEscapedBackslash(buf, pos)) {
        parenDepth += 1
      } else if (byte === 0x28 && !isEscapedBackslash(buf, pos)) {
        parenDepth -= 1
      }
      continue
    }
    if (byte === 0x29 && !isEscapedBackslash(buf, pos)) {
      parenDepth = 1
      continue
    }
    const b0 = buf[pos - 1]
    if (b0 === 0x3e && byte === 0x3e) {
      depth += 1
      pos -= 1
    } else if (b0 === 0x3c && byte === 0x3c) {
      depth -= 1
      if (depth <= 0) return pos - 1
      pos -= 1
    }
  }
  return -1
}

function inflatePdfStreamChecked(compressed: Buffer): number {
  const inflated = inflateSync(compressed, { maxOutputLength: MAX_PDF_STREAM_BYTES })
  return inflated.byteLength
}

interface PdfInspectorModule {
  processPdf(data: Uint8Array, options?: ProcessOptions): PdfProcessResult
}

let cachedPdfInspector: PdfInspectorModule | undefined

export function isPdfTypeValue(value: string): value is ParsedDocument['pdfType'] & string {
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

/** Zero-copy Buffer scan for FlateDecode streams to reject PDF decompression bombs before WASM parsing. */
export function assertPdfStreamsBounded(bytes: Uint8Array): void {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let totalInflated = 0
  let search = 0
  while (search < buf.byteLength) {
    const streamIndex = buf.indexOf(STREAM_TOKEN, search)
    if (streamIndex === -1) return
    const before = streamIndex > 0 ? buf[streamIndex - 1] : undefined
    const after = buf[streamIndex + 6]
    if (before !== 0x0a && before !== 0x0d && before !== 0x20 && before !== 0x09 && before !== 0x3e) {
      search = streamIndex + 1
      continue
    }
    if (after !== 0x0a && after !== 0x0d) {
      search = streamIndex + 1
      continue
    }
    let dataStart = streamIndex + 6
    if (buf[dataStart] === 0x0d) dataStart += 1
    if (buf[dataStart] === 0x0a) dataStart += 1
    const endIndex = buf.indexOf(ENDSTREAM_TOKEN, dataStart)
    if (endIndex === -1) return
    let dataEnd = endIndex
    if (dataEnd > dataStart && buf[dataEnd - 1] === 0x0a) dataEnd -= 1
    if (dataEnd > dataStart && buf[dataEnd - 1] === 0x0d) dataEnd -= 1

    const dictEnd = buf.lastIndexOf(DICT_CLOSE_TOKEN, streamIndex)
    let hasFlate = false
    if (dictEnd !== -1) {
      const balancedStart = findEnclosingPdfDictStart(buf, dictEnd + 1)
      if (balancedStart !== -1 && dictEnd > balancedStart) {
        hasFlate = containsFlateFilter(buf.subarray(balancedStart, dictEnd + 2))
      }
      if (!hasFlate) {
        // Conservative fail-safe fallback when dictionary contains unbalanced delimiters or comments.
        const fallbackStart = buf.lastIndexOf(DICT_OPEN_TOKEN, dictEnd)
        if (fallbackStart !== -1 && dictEnd > fallbackStart) {
          hasFlate = containsFlateFilter(buf.subarray(fallbackStart, dictEnd + 2))
        }
      }
      if (!hasFlate) {
        // Bounded lookback to previous object boundary if string literals hid <<.
        const windowStart = Math.max(search, dictEnd - 4096)
        hasFlate = containsFlateFilter(buf.subarray(windowStart, dictEnd + 2))
      }
    }

    if (hasFlate) {
      if (dataEnd <= dataStart) {
        search = endIndex + 9
        continue
      }
      const compressed = buf.subarray(dataStart, dataEnd)
      try {
        let inflatedLen: number
        try {
          inflatedLen = inflatePdfStreamChecked(compressed)
        } catch (firstErr) {
          const firstCode = typeof firstErr === 'object' && firstErr !== null ? Reflect.get(firstErr, 'code') : undefined
          if (firstCode === 'ERR_BUFFER_TOO_LARGE' || firstErr instanceof RangeError) throw firstErr
          // If trailing 0x0A/0x0D belonged to the compressed stream payload, retry up to raw endIndex.
          if (dataEnd < endIndex) {
            inflatedLen = inflatePdfStreamChecked(buf.subarray(dataStart, endIndex))
          } else {
            throw firstErr
          }
        }
        totalInflated += inflatedLen
        if (totalInflated > MAX_PDF_TOTAL_INFLATED_BYTES) {
          throw new SecurityError(
            'PDF_BOMB',
            `PDF streams exceed ${MAX_PDF_TOTAL_INFLATED_BYTES} total inflated bytes`
          )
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

export function parsePdfJob(job: KbParseJob): ParsedDocument {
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
