/**
 * Index-layer derived cache, vector rebuild, and coordinator types.
 *
 * Layer: `index/` — depends ONLY on `../types.ts`, `../infra/*`,
 * `../runtime/*`, and sibling `index/*`.
 */

import type { VectorItem } from '@chatluna/vector'
import type { AnchorInfo } from '../infra/meta.ts'
import type { KbJobProgressUpdate } from '../runtime/job-manager.ts'
import type { KbChunkRow, KbDocumentRow } from '../types.ts'
import type { Bm25Index } from './bm25.ts'

export interface KbIndexCache {
  index: Bm25Index
  chunks: Map<string, KbChunkRow>
  docs: Map<string, KbDocumentRow>
  /** Anchored inline child images per parent chunk, in deterministic child-id order. */
  anchors: Map<string, AnchorInfo>
  /** Document-level comment-stripped chunk text for chunks that contain comments. */
  indexContents: Map<string, string>
  /** Wall-clock build duration of the initial full load in milliseconds. */
  buildMs: number
}

export interface KbRebuildVectorFailure {
  docId: string
  title: string
  reason: string
}

export interface RebuildHooks {
  signal?: AbortSignal | undefined
  onProgress?: ((update: KbJobProgressUpdate) => void) | undefined
  onFailure?: ((failure: KbRebuildVectorFailure) => void) | undefined
}

export interface RebuildVectorItem {
  doc: KbDocumentRow
  chunk: KbChunkRow
  text: string
}

export interface RebuildVectorBatch {
  items: RebuildVectorItem[]
}

export interface RebuildDocState {
  doc: KbDocumentRow
  totalChunks: number
  upsertedChunks: number
  upsertedChunkIds: string[]
  failed: boolean
}

/**
 * Narrow optional port wired at composition time so `index/rebuild` never
 * imports `media/` or `document/` directly.
 */
export interface KbRebuildExternalHooks {
  reparseDocument?:
    | ((
        doc: KbDocumentRow,
        options: { skipVectorRemove?: boolean; vectorize?: 'inline'; signal?: AbortSignal }
      ) => Promise<unknown>)
    | undefined
  docHasDirectInlineChildren?: ((docId: string) => Promise<boolean>) | undefined
  scheduleInlineDirect?: ((kbId: string, docId: string) => void) | undefined
  maybeScheduleMultimodalRecoveryNow?: (() => void) | undefined
  buildStandaloneDirectItems?:
    | ((
        doc: KbDocumentRow,
        chunks: readonly KbChunkRow[]
      ) => Promise<{ ok: true; items: VectorItem[] } | { ok: false; message: string }>)
    | undefined
  writeDocMetaNow?:
    | ((
        kbId: string,
        docId: string,
        mutate: (meta: Record<string, unknown>) => boolean
      ) => Promise<unknown>)
    | undefined
}
