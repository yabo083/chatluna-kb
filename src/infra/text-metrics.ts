/**
 * Chunk input/result contracts plus character-count and context-prefix
 * primitives shared by the document and code chunkers. Leaf module: keeps
 * `chunker.ts` -> `code-chunker.ts` strictly one-way.
 */

import type { KbChunkDraft, KbTocEntry } from '../types.ts'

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

export function buildContextPrefix(
  title: string,
  headingPath: string,
  docDate?: string | null
): string {
  const parts = [title.trim(), headingPath.trim(), (docDate ?? '').trim()].filter((part) => part !== '')
  return `[${parts.join(' | ')}]`
}
