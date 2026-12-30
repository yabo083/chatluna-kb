/**
 * Pure multimodal metadata helpers: vision output parsing, meta_json shape
 * readers, anchor fusion notes and structured text for synthetic media chunks.
 */

import type {
  KbAudioMeta,
  KbAudioSource,
  KbListenFunction,
  KbTranscribeStatus,
  KbVisionFunction,
  KbVisionMeta,
  KbVisionSource
} from '../types.ts'
import {
  abortHostChatRun,
  bindHostAiOperation,
  getHostAi,
  getHostChatLuna,
  type HostAiChatParams,
  type HostAiListenParams,
  type HostChatOptions,
  type HostContextLike,
  type HostListenOptions,
  type HostListenResult
} from './host-services.ts'
import { isRecord, readField } from './unknown.ts'

export const MAX_VISION_DESCRIPTION_CHARS = 4000
export const MAX_VISION_OCR_CHARS = 8000
/**
 * Worst-case JSON/UTF-8 meta size with summary(4000), caption/alt(512 each),
 * 20 tags, model and error stays under MAX_META_BYTES (64 KiB).
 */
export const MAX_AUDIO_TRANSCRIPT_CHARS = 2000
export const MAX_AUDIO_SUMMARY_CHARS = 4000
export const MAX_VISION_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_VISION_PDF_BYTES = 10 * 1024 * 1024
export const MAX_VISION_TAGS = 20
export const MAX_VISION_TAG_CHARS = 64
export const MAX_ANCHOR_NOTE_CHARS = 600

export const VISION_PROMPT =
  '描述这张图片并尽可能完整地提取图中的文字。只输出一个 JSON 对象，不要 Markdown 代码块或解释，格式为 ' +
  '{"description":"图片描述","ocrText":"图中文字","tags":["标签"]}。'

export const PDF_VISION_PROMPT =
  '你是文档 OCR 与版面还原引擎。请按阅读顺序将输入内容转写为干净的 Markdown：\n' +
  '1. 忽略页眉、页脚、页码、纯装饰性水印与重复的模板噪声；\n' +
  '2. 保留标题层级（#、##、###）、列表、Markdown 表格与公式文本，还原卡片与多栏结构的正确阅读顺序；\n' +
  '3. 保留页面中的网址、邮箱、二维码/条码对应的文字信息；\n' +
  '4. 每页开头输出独立一行的 `<!-- page: N -->` 标记（N 为从 1 开始的页码）；\n' +
  '5. 只输出 Markdown 正文，不要输出解释、JSON 或代码围栏；无法辨认的内容直接忽略，不要猜测或编造。'

export interface VisionOutputFields {
  description: string
  ocrText?: string
  tags?: string[]
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out = value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item !== '')
  return out.length > 0 ? out : undefined
}

function tryParseVisionJson(candidate: string): VisionOutputFields | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(candidate)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const descriptionRaw = readField(parsed, 'description')
  const description = typeof descriptionRaw === 'string' ? descriptionRaw.trim() : ''
  const ocrRaw = readField(parsed, 'ocrText') ?? readField(parsed, 'ocr_text')
  const ocrText = typeof ocrRaw === 'string' && ocrRaw.trim() !== '' ? ocrRaw.trim() : undefined
  const tags = stringArray(readField(parsed, 'tags'))
  if (description === '' && ocrText === undefined && tags === undefined) return undefined
  return {
    description,
    ...(ocrText === undefined ? {} : { ocrText }),
    ...(tags === undefined ? {} : { tags })
  }
}

/** Parse `@vision` output: fenced/raw JSON `{description, ocrText?, tags?}` with plain-text fallback. */
export function parseVisionOutputText(raw: string): VisionOutputFields {
  const text = raw.trim()
  if (text === '') return { description: '' }
  const candidates: string[] = []
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(text)
  if (fenced?.[1] !== undefined) {
    const inner = fenced[1].trim()
    if (inner !== '') candidates.push(inner)
  }
  candidates.push(text)
  for (const candidate of candidates) {
    const parsed = tryParseVisionJson(candidate)
    if (parsed !== undefined) return parsed
  }
  return { description: text }
}

function readSource<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  fallback: T
): T {
  for (const value of allowed) {
    if (raw === value) return value
  }
  return fallback
}

function readStatus(raw: unknown): KbTranscribeStatus {
  return readSource<KbTranscribeStatus>(raw, ['done', 'pending', 'failed', 'untranscribed'], 'pending')
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

export function readVisionMeta(meta: Record<string, unknown>): KbVisionMeta | undefined {
  const raw = meta['vision']
  if (!isRecord(raw)) return undefined
  const descriptionRaw = readField(raw, 'description')
  const ocrRaw = readField(raw, 'ocrText')
  const tags = stringArray(readField(raw, 'tags'))
  const model = readOptionalString(readField(raw, 'model'))
  const error = readOptionalString(readField(raw, 'error'))
  const updatedRaw = readField(raw, 'updatedAt')
  const source = readSource<KbVisionSource>(
    readField(raw, 'source'),
    ['agent', 'vision', 'manual'],
    'manual'
  )
  return {
    description: typeof descriptionRaw === 'string' ? descriptionRaw : '',
    ...(typeof ocrRaw === 'string' && ocrRaw !== '' ? { ocrText: ocrRaw } : {}),
    ...(tags === undefined ? {} : { tags }),
    source,
    ...(model === undefined ? {} : { model }),
    status: readStatus(readField(raw, 'status')),
    updatedAt: typeof updatedRaw === 'number' && Number.isFinite(updatedRaw) ? updatedRaw : 0,
    ...(error === undefined ? {} : { error })
  }
}

export function readAudioMeta(meta: Record<string, unknown>): KbAudioMeta | undefined {
  const raw = meta['audio']
  if (!isRecord(raw)) return undefined
  const transcriptRaw = readField(raw, 'transcript')
  const summaryRaw = readField(raw, 'summary')
  const tags = stringArray(readField(raw, 'tags'))
  const durationRaw = readField(raw, 'durationSec')
  const model = readOptionalString(readField(raw, 'model'))
  const error = readOptionalString(readField(raw, 'error'))
  const updatedRaw = readField(raw, 'updatedAt')
  const source = readSource<KbAudioSource>(
    readField(raw, 'source'),
    ['agent', 'listen', 'manual'],
    'manual'
  )
  return {
    transcript: typeof transcriptRaw === 'string' ? transcriptRaw : '',
    ...(typeof summaryRaw === 'string' && summaryRaw !== '' ? { summary: summaryRaw } : {}),
    ...(tags === undefined ? {} : { tags }),
    ...(typeof durationRaw === 'number' && Number.isFinite(durationRaw) ? { durationSec: durationRaw } : {}),
    source,
    ...(model === undefined ? {} : { model }),
    status: readStatus(readField(raw, 'status')),
    updatedAt: typeof updatedRaw === 'number' && Number.isFinite(updatedRaw) ? updatedRaw : 0,
    ...(error === undefined ? {} : { error })
  }
}

/** Anchor fusion note appended to a parent chunk's index text for an inline child image. */
export function visionAnchorNote(
  vision: Pick<KbVisionMeta, 'description' | 'ocrText'> | undefined
): string {
  if (vision === undefined) return ''
  const description = vision.description.trim()
  const ocrText = (vision.ocrText ?? '').trim()
  if (description === '' && ocrText === '') return ''
  let core = `${description} / ${ocrText}`
  if (ocrText === '') core = description
  else if (description === '') core = ocrText
  const note = `[配图描述: ${core}]`
  if (note.length <= MAX_ANCHOR_NOTE_CHARS) return note
  return `${note.slice(0, MAX_ANCHOR_NOTE_CHARS - 1)}…`
}

export function imageStructuredContent(
  title: string,
  vision: Pick<KbVisionMeta, 'description' | 'ocrText' | 'tags'>
): string {
  const parts: string[] = []
  const cleanTitle = title.trim()
  if (cleanTitle !== '') parts.push(cleanTitle)
  const description = vision.description.trim()
  if (description !== '') parts.push(description)
  const ocrText = (vision.ocrText ?? '').trim()
  if (ocrText !== '') parts.push(ocrText)
  const tags = (vision.tags ?? []).map((tag) => tag.trim()).filter((tag) => tag !== '')
  if (tags.length > 0) parts.push(tags.join(' '))
  return parts.join('\n\n')
}

export function audioStructuredContent(
  title: string,
  audio: Pick<KbAudioMeta, 'transcript' | 'summary' | 'tags'>
): string {
  const parts: string[] = []
  const cleanTitle = title.trim()
  if (cleanTitle !== '') parts.push(cleanTitle)
  const transcript = audio.transcript.trim()
  if (transcript !== '') parts.push(transcript)
  const summary = (audio.summary ?? '').trim()
  if (summary !== '') parts.push(summary)
  const tags = (audio.tags ?? []).map((tag) => tag.trim()).filter((tag) => tag !== '')
  if (tags.length > 0) parts.push(tags.join(' '))
  return parts.join('\n\n')
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return false
  return typeof Reflect.get(value, 'then') === 'function'
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  if (typeof value !== 'object' || value === null) return false
  return typeof Reflect.get(value, Symbol.asyncIterator) === 'function'
}

function eventText(event: unknown): string {
  if (typeof event === 'string') return event
  if (!isRecord(event)) return ''
  const text = readField(event, 'text')
  if (typeof text === 'string') return text
  const delta = readField(event, 'delta')
  if (typeof delta === 'string') return delta
  const block = readField(event, 'block')
  if (isRecord(block)) {
    const blockText = readField(block, 'text')
    if (typeof blockText === 'string') return blockText
  }
  const content = readField(event, 'content')
  if (typeof content === 'string') return content
  return ''
}

function finishFailureReason(finish: unknown): string | undefined {
  if (typeof finish === 'string') {
    return /error|abort|fail|filter|block/iu.test(finish) ? finish : undefined
  }
  if (!isRecord(finish)) return undefined
  for (const key of ['kind', 'reason', 'type']) {
    const value = readField(finish, key)
    if (typeof value === 'string' && /error|abort|fail|filter/iu.test(value)) return value
  }
  return undefined
}

function eventFinishFailure(event: unknown): string | undefined {
  if (!isRecord(event) || readField(event, 'type') !== 'finish') return undefined
  for (const key of ['reason', 'finish', 'finishReason', 'kind']) {
    const failure = finishFailureReason(readField(event, key))
    if (failure !== undefined) return failure
  }
  return undefined
}

async function collectEventText(stream: unknown, label = 'chatluna vision'): Promise<string> {
  let iterable: unknown = stream
  if (isThenable(iterable)) iterable = await iterable
  if (!isAsyncIterable(iterable)) return ''
  const iterator = iterable[Symbol.asyncIterator]()
  let text = ''
  for (;;) {
    const step = await iterator.next()
    if (step.done === true) break
    const failure = eventFinishFailure(step.value)
    if (failure !== undefined) {
      const close: unknown = Reflect.get(iterator, 'return')
      if (typeof close === 'function') {
        try {
          Promise.resolve(Reflect.apply(close, iterator, [])).then(
            () => undefined,
            () => undefined
          )
        } catch {
          // ignore host iterator cleanup failures
        }
      }
      throw new Error(`${label} failed: ${failure}`)
    }
    text += eventText(step.value)
  }
  return text
}

async function resolveChatRunText(run: unknown, label: string): Promise<string> {
  let result: unknown = run
  if (isThenable(result)) result = await result
  let text = ''
  let finish: unknown
  if (isRecord(result)) {
    finish = readField(result, 'finish')
    const failure = finishFailureReason(finish)
    if (failure !== undefined) throw new Error(`${label} failed: ${failure}`)
    const direct = readField(result, 'text')
    if (typeof direct === 'string') text = direct
  }
  if (text === '' && isAsyncIterable(result)) text = await collectEventText(result, label)
  if (text.trim() === '') throw new Error(`${label} returned empty text`)
  return text
}

function awaitBounded<T>(
  task: Promise<T>,
  label: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  onAbort?: () => void
): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>()
  let settled = false
  let timer: NodeJS.Timeout | undefined
  const onSignal = (): void => {
    try {
      onAbort?.()
    } catch {
      // host abort hooks must not mask the cancel error
    }
    finish(() => reject(new Error(`${label} aborted`)))
  }
  const cleanup = (): void => {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onSignal)
  }
  const finish = (action: () => void): void => {
    if (settled) return
    settled = true
    cleanup()
    action()
  }
  timer = setTimeout(() => {
    try {
      onAbort?.()
    } catch {
      // ignore host abort hook failures
    }
    finish(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)))
  }, timeoutMs)
  if (signal !== undefined) {
    if (signal.aborted) onSignal()
    else signal.addEventListener('abort', onSignal, { once: true })
  }
  task.then(
    (value) => finish(() => resolve(value)),
    (error: unknown) => finish(() => reject(error))
  )
  return promise
}

export function bindListen(ctx: HostContextLike): KbListenFunction {
  return async (req) => {
    const chatluna = getHostChatLuna(ctx)
    const listen = chatluna?.listen
    const ai = getHostAi(ctx)
    const createListen = ai?.listen
    const hasChatlunaListen = chatluna !== undefined && typeof listen === 'function'
    const hasAiListen = ai !== undefined && typeof createListen === 'function'
    if (!hasChatlunaListen && !hasAiListen) {
      throw new Error(
        chatluna === undefined ? 'chatluna listen service unavailable' : 'chatluna listen verb unavailable'
      )
    }
    const model = req.model.trim() === '' ? '@listen' : req.model.trim()
    if (req.signal?.aborted) throw new Error('chatluna listen aborted')
    const options: HostListenOptions = {
      mimeType: req.mimeType,
      model,
      timeout: { total: 120_000 },
      ...(req.signal === undefined ? {} : { signal: req.signal })
    }
    const audio = Buffer.from(req.bytes.buffer, req.bytes.byteOffset, req.bytes.byteLength)
    const task = Promise.resolve().then(async () => {
      if (req.signal?.aborted) throw new Error('chatluna listen aborted')
      let result: unknown
      if (hasAiListen && ai !== undefined && typeof createListen === 'function') {
        const operation = createListen.call(ai, model)
        const bound = await bindHostAiOperation<HostAiListenParams, Promise<HostListenResult>>(operation, {
          ...(req.signal === undefined ? {} : { signal: req.signal }),
          timeout: { total: 120_000 }
        })
        if (bound === undefined) throw new Error('chatluna listen verb unavailable')
        result = await bound.call({
          audio: {
            type: 'file',
            mediaType: req.mimeType,
            data: { type: 'data', data: audio.toString('base64') }
          }
        })
      } else {
        if (!hasChatlunaListen || chatluna === undefined || typeof listen !== 'function') {
          throw new Error('chatluna listen verb unavailable')
        }
        result = await Promise.resolve(listen.call(chatluna, audio, options))
      }
      if (isRecord(result)) {
        const failure =
          finishFailureReason(readField(result, 'finish')) ?? eventFinishFailure(result)
        if (failure !== undefined) throw new Error(`chatluna listen failed: ${failure}`)
      }
      let text = ''
      const directText = readField(result, 'text')
      if (typeof directText === 'string') text = directText
      if (text === '' && isAsyncIterable(result)) {
        text = await collectEventText(result, 'chatluna listen')
      }
      if (text.trim() === '') {
        throw new Error('chatluna listen returned empty text')
      }
      return text
    })
    const text = await awaitBounded(task, 'chatluna listen', 120_000, req.signal)
    return { text, model }
  }
}

export function bindVision(ctx: HostContextLike): KbVisionFunction {
  return async (req) => {
    const chatluna = getHostChatLuna(ctx)
    const chat = chatluna?.chat
    const ai = getHostAi(ctx)
    const createChat = ai?.chat
    const hasChatlunaChat = chatluna !== undefined && typeof chat === 'function'
    const hasAiChat = ai !== undefined && typeof createChat === 'function'
    if (!hasChatlunaChat && !hasAiChat) {
      throw new Error(
        chatluna === undefined ? 'chatluna vision service unavailable' : 'chatluna vision model unavailable'
      )
    }
    const model = req.model.trim() === '' ? '@vision' : req.model.trim()
    if (req.signal?.aborted) throw new Error('chatluna vision aborted')
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: req.prompt },
          {
            type: 'file',
            mediaType: req.mimeType,
            data: { type: 'data', data: Buffer.from(req.bytes).toString('base64') },
            filename: req.fileName
          }
        ]
      }
    ]
    if (hasAiChat && ai !== undefined && typeof createChat === 'function') {
      const operation = createChat.call(ai, model)
      // Invoke/await bind and call only inside awaitBounded's task so a pending
      // bind or never-settling host call cannot bypass timeout or abort.
      const task = Promise.resolve().then(async () => {
        if (req.signal?.aborted) throw new Error('chatluna vision aborted')
        const bound = await bindHostAiOperation<HostAiChatParams, AsyncIterable<unknown>>(operation, {
          ...(req.signal === undefined ? {} : { signal: req.signal }),
          timeout: { total: 45_000 }
        })
        if (bound === undefined) throw new Error('chatluna vision model unavailable')
        const stream: unknown = await Promise.resolve(bound.call({ messages }))
        const collected = await collectEventText(stream, 'chatluna vision')
        if (collected.trim() === '') throw new Error('chatluna vision returned empty text')
        return collected
      })
      const text = await awaitBounded(task, 'chatluna vision', 45_000, req.signal)
      return { text, model }
    }
    if (!hasChatlunaChat || chatluna === undefined || typeof chat !== 'function') {
      throw new Error('chatluna vision model unavailable')
    }
    const options: HostChatOptions = { model, messages, timeout: { total: 45_000 }, cache: false }
    const run: unknown = chat.call(chatluna, options)
    const text = await awaitBounded(
      resolveChatRunText(run, 'chatluna vision'),
      'chatluna vision',
      45_000,
      req.signal,
      () => abortHostChatRun(run, 'aborted')
    )
    return { text, model }
  }
}
