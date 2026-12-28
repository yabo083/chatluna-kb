/**
 * Declarative `@chatluna/vector` v1.2 metadata filter builders and backend capability
 * detection for persistent fulltext (`LFS1`) + structured pre-filter pushdown.
 */

import { normalizeFolderPath } from '../infra/folder-path.ts'
import {
  fulltextNamespace,
  hasNativeFulltextSupport,
  hasNativeVectorStats,
  hasStructuredFilterSupport
} from '../infra/meta.ts'
import type { KbDocKind, KbVectorFilter } from '../types.ts'

export {
  fulltextNamespace,
  hasNativeFulltextSupport,
  hasNativeVectorStats,
  hasStructuredFilterSupport
}

export interface KbStructuredFilterInput {
  folder?: string | undefined
  kind?: KbDocKind | undefined
  tags?: readonly string[] | undefined
}

/**
 * Expand a normalized folder path into every ancestor prefix (including itself),
 * e.g. `"notes/tech/ai"` -> `["notes", "notes/tech", "notes/tech/ai"]`.
 * Enables O(1) prefix folder pre-filtering via `{ folderAncestors: { $contains: prefix } }`.
 */
export function folderAncestorsOf(rawFolder: string | null | undefined): string[] {
  const normalized = normalizeFolderPath(rawFolder)
  if (normalized === '') return []
  const parts = normalized.split('/')
  const ancestors: string[] = []
  let current = ''
  for (const part of parts) {
    if (part === '') continue
    current = current === '' ? part : `${current}/${part}`
    ancestors.push(current)
  }
  return ancestors
}

function buildValidityClauses(asOfDate: string | undefined): KbVectorFilter[] {
  if (asOfDate === undefined || asOfDate === '') return []
  return [
    {
      $or: [
        { effectiveFrom: { $exists: false } },
        { effectiveFrom: null },
        { effectiveFrom: { $lte: asOfDate } }
      ]
    },
    {
      $or: [
        { effectiveUntil: { $exists: false } },
        { effectiveUntil: null },
        { effectiveUntil: { $gt: asOfDate } }
      ]
    }
  ]
}

function combineAnd(clauses: readonly KbVectorFilter[]): KbVectorFilter | undefined {
  if (clauses.length === 0) return undefined
  if (clauses.length === 1) return clauses[0]
  return { $and: clauses }
}

/**
 * Build a serializable `@chatluna/vector` v1.2 structured `VectorFilter` for
 * Rust/WASM single-hop pre-filtering over `folderAncestors`, `kind`, `tags`, and `asOfDate`.
 */
export function buildStructuredVectorFilter(
  filter: KbStructuredFilterInput,
  asOfDate?: string
): KbVectorFilter | undefined {
  const clauses: KbVectorFilter[] = []
  if (filter.kind !== undefined) {
    clauses.push({ kind: filter.kind })
  }
  const folder = normalizeFolderPath(filter.folder)
  if (folder !== '') {
    clauses.push({ folderAncestors: { $contains: folder } })
  }
  if (filter.tags !== undefined && filter.tags.length > 0) {
    const cleanTags = [...new Set(filter.tags.map((tag) => tag.trim()).filter((tag) => tag !== ''))]
    if (cleanTags.length === 1 && cleanTags[0] !== undefined) {
      clauses.push({ tags: { $contains: cleanTags[0] } })
    } else if (cleanTags.length > 1) {
      clauses.push({ tags: { $containsAll: cleanTags } })
    }
  }
  clauses.push(...buildValidityClauses(asOfDate))
  return combineAnd(clauses)
}

/**
 * Build a declarative `docId` pre-filter for legacy vector namespaces whose payloads
 * only carry `{ docId, effectiveFrom, effectiveUntil }`.
 * Note: validity (`asOfDate`) is NOT duplicated here because `docIds` has already
 * been filtered against the latest authoritative DB rows (avoiding stale payload drops).
 */
export function buildDocIdsVectorFilter(docIds: readonly string[]): KbVectorFilter {
  const uniqueIds = [...new Set(docIds.filter((id) => id !== ''))]
  if (uniqueIds.length === 1 && uniqueIds[0] !== undefined) {
    return { docId: uniqueIds[0] }
  }
  return { docId: { $in: uniqueIds } }
}
