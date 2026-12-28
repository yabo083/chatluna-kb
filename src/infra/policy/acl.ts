// Read/write/delete authorization, ported from .refs/kb-src/policy/acl.mjs.
//
// Every denial is independent of the KB identity: messages name only the action,
// never the denied KB's id/name or cross-KB metadata fields.

import { isRecord, listOf, readField, stringField } from '../unknown.ts'
import { specIncludes } from './scope.ts'

const MAX_ASSERT_IDS = 50
const MAX_VISIBLE_NAMES = 20
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export class PermissionError extends Error {
  readonly code = 'PERMISSION_DENIED'

  constructor(reason: string) {
    super(`PERMISSION_DENIED: ${String(reason ?? 'permission denied')}`)
    this.name = 'PermissionError'
  }
}

/** Missing or self-contradictory arguments: not a permission denial; the model can fix and retry. */
export class InvalidArgumentError extends Error {
  readonly code = 'INVALID_ARGUMENT'

  constructor(reason: string) {
    super(`INVALID_ARGUMENT: ${String(reason ?? 'invalid argument')}`)
    this.name = 'InvalidArgumentError'
  }
}

export function invalid(reason: string): InvalidArgumentError {
  return new InvalidArgumentError(reason)
}

export function denied(reason: string): PermissionError {
  return new PermissionError(reason)
}

export interface KbCatalogEntry {
  id?: string
  name?: string
  description?: string
}

export function filterKbs<T>(kbs: readonly T[], spec: unknown): T[] {
  if (!Array.isArray(kbs)) return []
  return kbs.filter((kb) => specIncludes(spec, kb))
}

export function assertKb(spec: unknown, kb: unknown, action: string): void {
  if (!specIncludes(spec, kb)) throw denied(action)
}

export function assertKnowledge(meta: unknown, spec: unknown, action: string): void {
  if (!isRecord(meta)) throw denied('document not accessible')
  const kbId = stringField(meta, 'knowledge_base_id')
  if (kbId === '') throw denied('document not accessible')
  const kbName = stringField(meta, 'knowledge_base_name') || stringField(meta, 'kb_name')
  assertKb(spec, kbName !== '' ? { id: kbId, name: kbName } : { id: kbId }, action)
}

export async function assertKnowledgeIDs(
  ids: unknown,
  spec: unknown,
  client: { getKnowledge(id: string): Promise<unknown> },
  action: string
): Promise<unknown[]> {
  if (!Array.isArray(ids) || typeof client?.getKnowledge !== 'function') throw denied(action)
  const wanted = ids
    .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
    .slice(0, MAX_ASSERT_IDS)
  if (wanted.length === 0) throw denied('document not accessible')

  const metas: unknown[] = []
  for (const id of wanted) {
    let meta: unknown
    try {
      meta = await client.getKnowledge(id)
    } catch {
      throw denied(action)
    }
    assertKnowledge(meta, spec, action)
    metas.push(meta)
  }
  return metas
}

function catalogOf(raw: unknown): KbCatalogEntry[] {
  let list: unknown[]
  if (Array.isArray(raw)) list = raw
  else if (isRecord(raw) && Array.isArray(readField(raw, 'data'))) list = listOf(readField(raw, 'data'))
  else if (isRecord(raw) && Array.isArray(readField(raw, 'knowledge_bases'))) {
    list = listOf(readField(raw, 'knowledge_bases'))
  } else list = []
  const out: KbCatalogEntry[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    const id = stringField(item, 'id')
    const name = stringField(item, 'name')
    const description = stringField(item, 'description')
    out.push({
      ...(id === '' ? {} : { id }),
      ...(name === '' ? {} : { name }),
      ...(description === '' ? {} : { description })
    })
  }
  return out
}

function normalizeKbName(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
}

function visibleNames(entries: readonly KbCatalogEntry[]): string[] {
  return entries
    .map((kb) => kb.name)
    .filter((name): name is string => typeof name === 'string' && name.trim() !== '')
    .slice(0, MAX_VISIBLE_NAMES)
}

export interface ResolveKbTargetOptions {
  requested?: unknown
  defaultKb?: unknown
  spec: unknown
  client: { listKbsRaw(): Promise<unknown> }
}

export async function resolveKbTarget(options: ResolveKbTargetOptions): Promise<KbCatalogEntry> {
  const { requested, defaultKb, spec, client } = options
  if (typeof client?.listKbsRaw !== 'function') throw denied('knowledge base lookup unavailable')
  const raw = typeof requested === 'string' ? requested.trim() : ''
  const target = raw === '' ? (typeof defaultKb === 'string' ? defaultKb.trim() : '') : raw
  if (target === '') {
    throw invalid(
      'knowledge_base is required because this scope has no default KB; pass a KB id or name from list_kbs'
    )
  }

  let catalog: KbCatalogEntry[]
  try {
    catalog = catalogOf(await client.listKbsRaw())
  } catch {
    throw denied('knowledge base lookup failed')
  }
  const visible = filterKbs(catalog, spec)

  if (UUID.test(target)) {
    const id = target.toLowerCase()
    const found = visible.find((kb) => (kb.id ?? '').trim().toLowerCase() === id)
    if (found !== undefined) return found
  } else {
    const name = target.toLowerCase()
    const found = visible.find((kb) => {
      const kbName = (kb.name ?? '').trim().toLowerCase()
      const kbId = (kb.id ?? '').trim().toLowerCase()
      return kbName === name || kbId === name
    })
    if (found !== undefined) return found
    const needle = normalizeKbName(target)
    if (needle !== '') {
      const matches = visible.filter((kb) => {
        const kbName = normalizeKbName(kb.name ?? '')
        return kbName !== '' && kbName.includes(needle)
      })
      const only = matches[0]
      if (matches.length === 1 && only !== undefined) return only
      if (matches.length > 1) {
        const candidates = visibleNames(matches)
        throw denied(`ambiguous knowledge base; candidates: ${candidates.join(', ')}`)
      }
    }
  }

  const names = visibleNames(visible)
  throw denied(`unknown knowledge base${names.length > 0 ? `; available: ${names.join(', ')}` : ''}`)
}

export function canDelete(isDirect: unknown): boolean {
  return isDirect !== false
}
