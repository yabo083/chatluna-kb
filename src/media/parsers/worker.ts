/**
 * Cross-platform worker_threads parser & pool dispatcher.
 *
 * Tier 1 (pure JS): .md / .txt / .csv / .json / .yaml / .html / source code.
 * Tier 2 (pure JS ZIP + saxes XML with Zip-Bomb guard): .docx / .xlsx / .pptx / .xmind.
 * Tier 3 (PDF / images): pdf-inspector WASM for text PDFs; scanned PDFs and
 * images are marked `pending_transcribe`. Extra formats (EPUB/ODF/EML/ICS/IPYNB/RTF/subtitles)
 * and `word-extractor` are loaded lazily on demand in `parseJob`.
 */

import { parentPort, isMainThread, Worker, type MessagePort } from 'node:worker_threads'
import {
  decodeTextBytes,
  fileTypeOfExtension,
  mimeForExtension,
  SecurityError
} from '../../infra/security.ts'
import type {
  KbDocKind,
  KbDocStatus,
  KbParseJob,
  KbParseWorkerRequest,
  KbParseWorkerResponse,
  ParsedDocument
} from '../../types.ts'
import { isRecord, readField, stringField } from '../../infra/unknown.ts'
import { htmlToText } from './html.ts'
import { parseLegacyOfficeAsync, parseLegacyOfficeSync, parseLegacyWord } from './ole-legacy.ts'
import { parseZipOffice } from './ooxml.ts'
import {
  isPdfTypeValue,
  MAX_PDF_STREAM_BYTES,
  MAX_PDF_TOTAL_INFLATED_BYTES,
  parsePdfJob
} from './pdf.ts'
import { errorMessage, ParserError, resolveExt } from './shared.ts'

export { MAX_PDF_STREAM_BYTES, MAX_PDF_TOTAL_INFLATED_BYTES, ParserError }

export const DEFAULT_WORKER_CONCURRENCY = 2
export const DEFAULT_PARSE_TIMEOUT_MS = 30_000
export const DEFAULT_OCR_TIMEOUT_MS = 180_000
export const DEFAULT_WORKER_IDLE_MS = 60_000
export const MAX_PENDING_JOBS = 64

const WORKER_RESOURCE_LIMITS = { maxOldGenerationSizeMb: 384, maxYoungGenerationSizeMb: 48, stackSizeMb: 8 }

const HTML_EXTS: Readonly<Record<string, true>> = { html: true, htm: true, mhtml: true, mht: true }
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
const WORKER_EXTRA_EXTS: Readonly<Record<string, true>> = {
  epub: true,
  odt: true,
  ods: true,
  odp: true
}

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

function parseImageJob(job: KbParseJob, ext: string): ParsedDocument {
  const type = fileTypeOfExtension(ext)
  const mime = job.mime || type?.mime || mimeForExtension(ext)
  return { status: 'pending_transcribe', kind: 'image', mime, content: '' }
}

async function parseExtraFormatJob(job: KbParseJob, ext: string): Promise<ParsedDocument> {
  const module = await import('./extra.ts')
  const mime = job.mime || mimeForExtension(ext)
  const parsed = await module.parseExtraFormat({
    ext,
    bytes: job.bytes,
    fileName: job.fileName,
    mime
  })
  if (parsed !== undefined) return parsed
  throw new ParserError('PARSE_FAILED', `no parser available for .${ext}`)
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

function isDocStatus(value: string): value is KbDocStatus {
  return (
    value === 'pending' ||
    value === 'processing' ||
    value === 'completed' ||
    value === 'failed' ||
    value === 'pending_transcribe'
  )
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

function requiresWorker(job: KbParseJob): boolean {
  const ext = resolveExt(job)
  return (
    ext === 'pdf' ||
    ZIP_DOC_EXTS[ext] === true ||
    LEGACY_OFFICE_EXTS[ext] === true ||
    WORKER_EXTRA_EXTS[ext] === true
  )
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
