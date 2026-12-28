/**
 * Validation/normalization for ingest `folderPath` and `sourcePath` inputs.
 *
 * Folder paths are virtual taxonomy labels (`a/b/c`) that must never contain
 * traversal segments, drive letters or colons. Source paths may additionally be
 * http(s)/URL provenance values, but relative/absolute paths reject `..`, drive
 * letters and colons and normalize backslashes.
 */

import { normalizeFolderPath } from './folder-path.ts'
import { InvalidArgumentError } from './policy/acl.ts'

export const MAX_SOURCE_PATH_CHARS = 2048

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u

function assertStringInput(raw: unknown, field: string): string {
  if (raw === undefined || raw === null) return ''
  if (typeof raw !== 'string') throw new InvalidArgumentError(`${field} must be a string`)
  return raw
}

export function validateIngestFolderPath(raw: unknown): string {
  const value = assertStringInput(raw, 'folderPath')
  if (value === '') return ''
  if (CONTROL_CHARS.test(value)) {
    throw new InvalidArgumentError('folderPath contains control characters')
  }
  const unified = value.replace(/\\/gu, '/')
  if (/^[A-Za-z]:/u.test(unified) || unified.includes(':')) {
    throw new InvalidArgumentError('folderPath must not contain drive letters or colons')
  }
  const segments: string[] = []
  for (const rawSegment of unified.split('/')) {
    const segment = rawSegment.trim()
    if (segment === '') continue
    if (segment === '.' || segment === '..') {
      throw new InvalidArgumentError('folderPath must not contain path traversal')
    }
    segments.push(segment)
  }
  return normalizeFolderPath(segments.join('/'))
}

export function validateIngestSourcePath(raw: unknown): string {
  const value = assertStringInput(raw, 'sourcePath')
  if (value === '') return ''
  if (CONTROL_CHARS.test(value)) {
    throw new InvalidArgumentError('sourcePath contains control characters')
  }
  const trimmed = value.trim()
  if (trimmed === '') return ''
  if (trimmed.length > MAX_SOURCE_PATH_CHARS) {
    throw new InvalidArgumentError(`sourcePath exceeds ${MAX_SOURCE_PATH_CHARS} characters`)
  }
  if (/^[A-Za-z]:/u.test(trimmed)) {
    throw new InvalidArgumentError('sourcePath must not contain a drive letter')
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new InvalidArgumentError('sourcePath URL must use http or https')
      }
    } catch (error) {
      if (error instanceof InvalidArgumentError) throw error
      throw new InvalidArgumentError('sourcePath must be a valid URL or relative path')
    }
    return trimmed
  }
  if (trimmed.includes(':')) {
    throw new InvalidArgumentError('sourcePath must not contain colons')
  }
  const unified = trimmed.replace(/\\/gu, '/')
  const absolute = unified.startsWith('/')
  const segments: string[] = []
  for (const rawSegment of unified.split('/')) {
    const segment = rawSegment.trim()
    if (segment === '') continue
    if (segment === '.' || segment === '..') {
      throw new InvalidArgumentError('sourcePath must not contain path traversal')
    }
    segments.push(segment)
  }
  if (segments.length === 0) return absolute ? '/' : ''
  return `${absolute ? '/' : ''}${segments.join('/')}`
}
