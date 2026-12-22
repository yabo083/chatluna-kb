/** Maps common parser/upload failures to concise, actionable locale messages. */
import { apiErrorMessage } from '@chatluna/ui-client/client'

export type FriendlyTranslate = (key: string, params?: Record<string, unknown>) => string

interface ErrorInfo {
  code: string
  message: string
  status: number | undefined
}

function errorInfoOf(reason: unknown): ErrorInfo {
  if (typeof reason === 'string') return { code: '', message: reason, status: undefined }
  if (typeof reason === 'object' && reason !== null) {
    const rawCode = Reflect.get(reason, 'code')
    const rawMessage = reason instanceof Error ? reason.message : Reflect.get(reason, 'message')
    const statusValue = Reflect.get(reason, 'status')
    return {
      code: typeof rawCode === 'string' ? rawCode : '',
      message: typeof rawMessage === 'string' ? rawMessage : '',
      status: typeof statusValue === 'number' && Number.isFinite(statusValue) ? statusValue : undefined
    }
  }
  return { code: '', message: reason === undefined || reason === null ? '' : String(reason), status: undefined }
}

function classify(info: ErrorInfo): string | undefined {
  const code = info.code.toUpperCase()
  const text = `${info.code}\n${info.message}`.toLowerCase()
  const has = (pattern: RegExp): boolean => pattern.test(text)

  if (
    info.status === 403 ||
    code === 'FORBIDDEN' ||
    code === 'PERMISSION_DENIED' ||
    code === 'PERMISSION_ERROR' ||
    has(/permission[_ ]denied|forbidden|not allowed.*permission|权限不足/)
  ) {
    return 'errors.permissionDenied'
  }
  if (info.status === 401 || code === 'UNAUTHORIZED' || has(/not authenticated|unauthorized/)) {
    return 'errors.unauthorized'
  }
  if (
    code.includes('ENCRYPT') ||
    code.includes('PASSWORD') ||
    has(/encrypt|password|加密|密码/)
  ) {
    return 'errors.encrypted'
  }
  if (
    code.includes('RAR') ||
    code.includes('7Z') ||
    has(/\.rar\b|\.7z\b|\brar\b|\b7z\b|unknown binary|binary file|binary format|unsupported archive/)
  ) {
    return 'errors.unsupportedArchive'
  }
  if (
    code.includes('ZIP_BOMB') ||
    code.includes('ZIP_TOO_LARGE') ||
    has(/zip.*(bomb|uncompressed size|entries \(|too many entries|entry limit|too large)|uncompressed size exceeds|zip has \d+ entries/)
  ) {
    return 'errors.zipTooLarge'
  }
  if (
    code === 'ZIP_INVALID' ||
    has(/zip.*(corrupt|invalid|truncated|end-of-central|central directory|compression method|local header)|invalid zip|corrupt zip|malformed zip/)
  ) {
    return 'errors.zipInvalid'
  }
  if (
    code === 'PARSE_TIMEOUT' ||
    code.startsWith('PARSE_') ||
    code === 'PDF_BOMB' ||
    has(/parser?.*(timed out|timeout|exceeded \d+ms|was terminated|queue is full)|parse timeout|parse failed|parsing failed|corrupt|damaged|truncated|malformed|invalid pdf|pdf.*(invalid|corrupt|exceeds|bomb)|损坏|超时|解析失败/)
  ) {
    return 'errors.parseFailed'
  }
  if (
    code === 'FILE_TOO_LARGE' ||
    has(/file too large|too large|exceeds .*byte|exceeds .*mb|request body exceeds|size limit|文件过大|超过.*(mb|大小)/)
  ) {
    return 'errors.fileTooLarge'
  }
  if (code === 'EMPTY_FILE' || has(/file is empty|body is empty|empty file/)) {
    return 'errors.emptyFile'
  }
  if (has(/stored blob is missing|blob is missing|source file.*missing|原文件.*缺失/)) {
    return 'errors.sourceMissing'
  }
  if (has(/no extractable text|no text extracted|extractable text found|empty document/)) {
    return 'errors.noText'
  }
  if (
    code === 'UNSUPPORTED_TYPE' ||
    code === 'UNSUPPORTED_FILE_TYPE' ||
    has(/unsupported file type|unsupported type|file type not supported|不支持.*(文件|类型)/)
  ) {
    return 'errors.unsupportedType'
  }
  return undefined
}

/** Friendly message for a thrown API/Error value, falling back to the shared API error formatter. */
export function friendlyErrorMessage(reason: unknown, t: FriendlyTranslate): string {
  const key = classify(errorInfoOf(reason))
  if (key !== undefined) return t(key)
  return apiErrorMessage(reason)
}

/** Friendly message for a persisted string error (document error_message, job.error), or undefined when unmatched. */
export function friendlyErrorText(raw: string | null | undefined, t: FriendlyTranslate): string | undefined {
  if (raw === null || raw === undefined) return undefined
  const text = raw.trim()
  if (text === '') return undefined
  const key = classify({ code: '', message: text, status: undefined })
  return key === undefined ? undefined : t(key)
}

/** Friendly persisted error text with a safe fallback. */
export function friendlyTextOr(
  raw: string | null | undefined,
  t: FriendlyTranslate,
  fallback: string
): string {
  const mapped = friendlyErrorText(raw, t)
  if (mapped !== undefined) return mapped
  const text = raw?.trim() ?? ''
  return text === '' ? fallback : text
}
