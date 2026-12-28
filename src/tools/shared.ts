import type { Context } from 'cordis'
import type { KbService } from '../service.ts'
import { assertKb, assertKnowledge, canDelete, denied, filterKbs, InvalidArgumentError, resolveKbTarget } from '../infra/policy/acl.ts'
import { normalizeSpec, permissionsFromService, resolveScope, specIncludes, type KbScope, type ScopeConfig } from '../infra/policy/scope.ts'
import type { KbAssetRowView, KbDocKind, KbDocumentRow, KbHitMatchSource, KbJobView, KbSearchHit } from '../types.ts'

export const TRANSCRIBE_HINT =
  '部分结果为未转写的图片/音频；如需按需转写，可调用 kb_manage(action=\'transcribe\') 并传入 doc_id。'

export function prefixName(prefix: string, suffix: string): string {
  return `${prefix}${suffix}`
}

export interface KbToolsConfig extends ScopeConfig {
  knowledgeBaseId: string
  publicKbs: readonly string[]
  mediaDir: string
  extraRoots: readonly string[]
  toolPrefix: string
}

export interface KbToolsDeps {
  ctx: Context
  service: KbService
  config: KbToolsConfig
}

export async function scopeOf(ctx: Context, config: KbToolsConfig, call: unknown): Promise<KbScope> {
  return resolveScope(
    { permissions: permissionsFromService(ctx.get('permissions')) },
    config,
    call
  )
}

export function catalogClient(service: KbService): { listKbsRaw(): Promise<unknown> } {
  return {
    listKbsRaw: async () => {
      if (typeof service.refreshKbMeta === 'function') await service.refreshKbMeta()
      return service.listKbCatalog()
    }
  }
}

export function requiredString(action: string, value: unknown, field: string): string {
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  throw new InvalidArgumentError(`action=${action} requires ${field}`)
}

export function optionalStringList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === 'string')) {
    throw new InvalidArgumentError(`${field} must be an array of strings`)
  }
  return value
}

export async function readableCatalog(service: KbService, scope: KbScope) {
  if (typeof service.refreshKbMeta === 'function') await service.refreshKbMeta()
  return filterKbs(service.listKbCatalog(), scope.readableKbs)
}

export async function readTarget(service: KbService, scope: KbScope, requested: unknown, action: string): Promise<string> {
  const entry = await resolveKbTarget({
    requested,
    defaultKb: scope.defaultKb,
    spec: scope.readableKbs,
    client: catalogClient(service)
  })
  assertKb(scope.readableKbs, entry, action)
  if (entry.id === undefined) throw denied(action)
  return entry.id
}

export async function writeTarget(service: KbService, scope: KbScope, requested: unknown, action: string): Promise<string> {
  const entry = await resolveKbTarget({
    requested,
    defaultKb: scope.defaultKb,
    spec: scope.writableKbs,
    client: catalogClient(service)
  })
  assertKb(scope.writableKbs, entry, action)
  if (entry.id === undefined) throw denied(action)
  return entry.id
}

export async function manageTarget(service: KbService, scope: KbScope, requested: unknown, action: string): Promise<string> {
  const entry = await resolveKbTarget({
    requested,
    defaultKb: scope.defaultKb,
    spec: scope.manageableKbs,
    client: catalogClient(service)
  })
  assertKb(scope.manageableKbs, entry, action)
  if (entry.id === undefined) throw denied(action)
  return entry.id
}

export async function authorizedDoc(
  service: KbService,
  spec: readonly string[],
  docIdInput: unknown,
  action: string
): Promise<KbDocumentRow> {
  const docId = requiredString(action, docIdInput, 'doc_id')
  const doc = await service.store.getDocument(docId)
  const ref = doc === undefined ? undefined : service.kbAccessRef(doc.kb_id)
  assertKnowledge(
    {
      knowledge_base_id: doc?.kb_id ?? '',
      ...(ref === undefined || ref.name === ref.id ? {} : { knowledge_base_name: ref.name })
    },
    spec,
    action
  )
  if (doc === undefined) throw denied('document not accessible')
  return doc
}


export function jobManageable(service: KbService, scope: KbScope, job: KbJobView): boolean {
  if (job.kbId === null) return normalizeSpec(scope.manageableKbs).includes('*')
  return specIncludes(scope.manageableKbs, service.kbAccessRef(job.kbId))
}

export interface KbSearchHitView {
  chunkId: string
  docId: string
  kbId: string
  title: string
  docKind: KbDocKind
  assetUrl?: string
  assetIds?: string[]
  chunkIndex: number
  snippet: string
  rrfScore: number
  kbName?: string
  headingPath?: string
  sectionTitle?: string
  docDate?: string
  pageNo?: number
  bm25Score?: number
  vectorScore?: number
  rerankScore?: number
  matchSource?: KbHitMatchSource
  needsTranscribe?: boolean
  mediaRef?: string
  mediaType?: string
  mediaRefs?: string[]
}

export function slimSearchHit(hit: KbSearchHit, kbName: string | undefined): KbSearchHitView {
  return {
    chunkId: hit.chunkId,
    docId: hit.docId,
    kbId: hit.kbId,
    title: hit.title,
    docKind: hit.docKind,
    ...(hit.assetUrl === undefined || hit.assetUrl.trim() === '' ? {} : { assetUrl: hit.assetUrl }),
    ...(hit.assetIds === undefined || hit.assetIds.length === 0 ? {} : { assetIds: [...hit.assetIds] }),
    chunkIndex: hit.chunkIndex,
    snippet: hit.snippet,
    rrfScore: hit.rrfScore,
    ...(kbName === undefined || kbName.trim() === '' ? {} : { kbName }),
    ...(hit.headingPath.trim() === '' ? {} : { headingPath: hit.headingPath }),
    ...(hit.sectionTitle.trim() === '' ? {} : { sectionTitle: hit.sectionTitle }),
    ...(hit.docDate === null ? {} : { docDate: hit.docDate }),
    ...(hit.pageNo === null ? {} : { pageNo: hit.pageNo }),
    ...(hit.bm25Score === null ? {} : { bm25Score: hit.bm25Score }),
    ...(hit.vectorScore === null ? {} : { vectorScore: hit.vectorScore }),
    ...(hit.rerankScore === undefined ? {} : { rerankScore: hit.rerankScore }),
    ...(hit.matchSource === undefined ? {} : { matchSource: hit.matchSource }),
    ...(hit.needsTranscribe === true ? { needsTranscribe: true } : {})
  }
}

export function transcribeHintForAssets(assets: readonly KbAssetRowView[]): { transcribe_hint?: string } {
  return assets.some((asset) => asset.needsTranscribe === true) ? { transcribe_hint: TRANSCRIBE_HINT } : {}
}

export function transcribeHintForHits(hits: readonly KbSearchHitView[]): { transcribe_hint?: string } {
  return hits.some((hit) => hit.needsTranscribe === true) ? { transcribe_hint: TRANSCRIBE_HINT } : {}
}

