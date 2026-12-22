/**
 * User-facing error messages for upload/parse failures.
 *
 * The persisted `error_message` and job errors are shown verbatim in the UI, so
 * raw parser/security codes and English diagnostics are mapped to concise
 * Chinese messages. Unknown values fall back to a generic parse-failure text.
 */

import { readField } from './unknown.ts'

const MAX_MESSAGE_CHARS = 300
const CJK_PATTERN = /[\u3400-\u9fff]/u
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]+/gu
const INVALID_ARGUMENT_PREFIX = /^invalid_argument:\s*/iu
const ARCHIVE_HINT_PATTERN = /\.(?:rar|7z)\b|\brar\b|\b7z\b|unknown binary|binary file|unsupported archive/iu

const PARSE_FAILED_MESSAGE = '文件解析失败，请确认文件未损坏后重试。'
const UNSUPPORTED_TYPE_MESSAGE =
  '不支持该文件格式（如 .rar/.7z 或未知二进制），请转换为受支持格式后再上传。'

const MESSAGES_BY_CODE: Readonly<Record<string, string>> = {
  PDF_ENCRYPTED: 'PDF 已加密，请先移除密码（解密）后再上传。',
  OFFICE_ENCRYPTED: '该文件已加密，请解密后再上传。',
  EPUB_ENCRYPTED: '该文件已加密，请解密后再上传。',
  ZIP_BOMB: '压缩包体积或条目数超出安全限制，已拒绝解压。',
  FILE_TOO_LARGE: '文件超过大小限制，请压缩或拆分后再上传。',
  PARSE_TIMEOUT: '文件解析超时，文件可能过于复杂或已损坏。',
  UNSUPPORTED_TYPE: UNSUPPORTED_TYPE_MESSAGE
}

function sanitize(raw: string): string {
  const cleaned = raw
    .replace(CONTROL_PATTERN, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  return cleaned.length > MAX_MESSAGE_CHARS ? cleaned.slice(0, MAX_MESSAGE_CHARS) : cleaned
}

function rawMessageOf(error: unknown): string {
  if (typeof error === 'string') return error
  if (error instanceof Error) return error.message
  const message = readField(error, 'message')
  if (typeof message === 'string') return message
  if (error === undefined || error === null) return ''
  try {
    return String(error)
  } catch {
    return ''
  }
}

/** Uppercase error code from a thrown value, or an empty string when absent. */
export function friendlyErrorCode(error: unknown): string {
  const code = readField(error, 'code')
  return typeof code === 'string' ? code.trim().toUpperCase() : ''
}

/** Map a thrown value or persisted error text to a concise user-facing message (<= 300 chars). */
export function friendlyErrorMessage(error: unknown): string {
  const code = friendlyErrorCode(error)
  const isInvalidArgument = code === 'INVALID_ARGUMENT'
  const raw = rawMessageOf(error)
  const message = sanitize(isInvalidArgument ? raw.replace(INVALID_ARGUMENT_PREFIX, '') : raw)

  const mapped = code === '' ? undefined : MESSAGES_BY_CODE[code]
  if (mapped !== undefined) return mapped
  if (ARCHIVE_HINT_PATTERN.test(message)) return UNSUPPORTED_TYPE_MESSAGE
  if (CJK_PATTERN.test(message)) return message
  if (isInvalidArgument) return message !== '' ? message : PARSE_FAILED_MESSAGE
  return PARSE_FAILED_MESSAGE
}
