/**
 * Media-pipeline internal types (ingestion parsing, transcription, enrichment,
 * and direct multimodal queues).
 *
 * Layer: `media/` — depends ONLY on `../types.ts`, `../infra/*`, `../runtime/*`,
 * `../document/*`, and sibling `media/*`.
 */

import type { ChunkDocumentResult } from '../infra/chunker.ts'
import type { ParsedObsidianFrontmatter } from '../infra/obsidian.ts'
import type { RedactionResult } from '../infra/redact.ts'
import type { KbDocKind, ParsedDocument } from '../types.ts'
import type { TranscribeQueueJob, TranscribeSettleOutcome } from './transcribe-queue.ts'

export interface PdfVisionRunOutcome {
  markdown: string
  model: string
  source: 'pdf' | 'images'
  pages: number
}

export interface PreparedDocumentChunks {
  title: string
  fileName: string
  docDate: string | null
  sanitized: RedactionResult
  chunked: ChunkDocumentResult
}

export interface PreparedIngestDocument {
  parsedContent: string
  markdownDoc: boolean
  frontmatter: ParsedObsidianFrontmatter
  visibleBody: string
  parsedDocDate: string | null
  chunks?: PreparedDocumentChunks
}

export type PreparedIndexParse =
  | {
      ok: true
      fileName: string
      mime: string
      sourcePath: string
      parsed: ParsedDocument
      document?: PreparedIngestDocument
    }
  | {
      ok: false
      fileName: string
      mime: string
      sourcePath: string
      error: unknown
    }

export interface EnrichmentRecord {
  contentSha?: string | undefined
  summary?: string | undefined
  meta?: Record<string, unknown> | undefined
  updatedAt?: number | undefined
}

export interface EnrichJob {
  docId: string
  kbId: string
  version: string
}

export interface MultimodalInlineJob {
  kind: 'inline'
  kbId: string
  docId: string
}

export interface EnricherOutcome {
  id: string
  tags: readonly string[]
  summary: string | undefined
  meta: Record<string, unknown> | undefined
}

export interface ParsedEnricherOutput {
  content: string | undefined
  tags: string[]
  summary: string | undefined
  meta: Record<string, unknown> | undefined
}

export interface ResolvedCustomUpload {
  fileName: string
  ext: string
  mime: string
  kind: KbDocKind
  magic: string
}

export interface LoadedIngestAudio {
  bytes: Uint8Array
  fileName: string
  ext: string
  mime: string
  sourcePath: string
}

export interface PreparedMediaFields {
  description: string
  ocrText: string
  transcript: string
  summary: string
}

export interface TranscribeTrackRegistration {
  onSettled: (outcome: TranscribeSettleOutcome) => void
  discard: () => void
}

export interface TranscribeTrackingHooks {
  register: (kbId: string, docId: string, kind: TranscribeQueueJob['kind']) => TranscribeTrackRegistration
  shouldStop?: (() => boolean) | undefined
}
