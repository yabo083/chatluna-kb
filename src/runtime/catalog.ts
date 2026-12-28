/**
 * Stateless KB catalog, view mappers, ACL helpers, and KB metadata CRUD.
 */

import { randomUUID } from 'node:crypto'
import { normalizeFolderPath } from '../infra/folder-path.ts'
import { readVisionMeta } from '../infra/multimodal.ts'
import { InvalidArgumentError } from '../infra/policy/acl.ts'
import {
  cloneScopeRules,
  decodeStoredRule,
  RULES_OVERRIDE_ID,
  validateScopeRules
} from '../infra/policy/rules.ts'
import { specIncludes, type ScopeRule } from '../infra/policy/scope.ts'
import type {
  KbAssetRowView,
  KbDocumentListView,
  KbDocumentRow,
  KbIndexState,
  KbMetaRow,
  KbRuleRow
} from '../types.ts'
import {
  MAX_KB_DESCRIPTION_CHARS,
  MAX_KB_MODEL_CHARS,
  MAX_TITLE_CHARS
} from '../infra/constants.ts'
import {
  isUntranscribedDirectMedia,
  isVectorIndexed,
  metaTags,
  normalizeKbEmbeddingDim,
  parseMetaJson,
  validateTextLength
} from '../infra/meta.ts'
import { settingsThresholdsMet } from './settings-helpers.ts'
import type { KbConfigEntry, KbDocBriefScope } from './types.ts'
import type { KbRuntime } from './kb-runtime.ts'
import { ensureSettingsLoaded, persistVectorPayloadV2Kbs } from './settings.ts'

export async function refreshKbMeta(rt: KbRuntime): Promise<void> {
  const rows = await rt.store.listKbMeta()
  rt.metaRows.clear()
  for (const row of rows) {
    if (typeof row.id === 'string' && row.id !== '') rt.metaRows.set(row.id, row)
  }
}

export function listKbCatalog(rt: KbRuntime): { id: string; name: string; description?: string }[] {
  const entries = rt.effectiveKbs()
  if (entries.length > 0) {
    return entries.map((kb) => ({
      id: kb.id,
      name: kb.name,
      ...(kb.description === '' ? {} : { description: kb.description })
    }))
  }
  if (rt.kbs.length > 0) return []
  return [{ id: rt.defaultKbId, name: rt.defaultKbId }]
}

export function kbMeta(rt: KbRuntime, kbId: string): {
  name: string
  description: string
  embeddingModel: string
  embeddingDim: number
} {
  const kb = rt.effectiveKb(kbId)
  const model = typeof kb?.embeddingModel === 'string' ? kb.embeddingModel.trim() : ''
  return {
    name: kb?.name ?? kbId,
    description: kb?.description ?? '',
    embeddingModel: model === '' ? rt.defaultKbEmbeddingModel() : model,
    embeddingDim: kb?.embeddingDim ?? rt.embeddingDim
  }
}

export function isEmbeddingCompatibleWithActiveEngine(
  rt: KbRuntime,
  model: string,
  dim: number
): boolean {
  if (dim !== rt.activeEmbeddingDim()) return false
  const modelIsEg2 = model.startsWith('eg2:') || model.startsWith('eg2-local:')
  if (rt.settings.vectorEngineMode === 'eg2') return modelIsEg2
  const active = rt.defaultKbEmbeddingModel()
  const activeIsEg2 = active.startsWith('eg2:') || active.startsWith('eg2-local:')
  return model === active || (modelIsEg2 && activeIsEg2)
}

/** Stable id/name reference used by all name-based ACL checks. */
export function kbAccessRef(rt: KbRuntime, kbId: string): { id: string; name: string } {
  return { id: kbId, name: kbMeta(rt, kbId).name }
}

export function canReadKb(
  rt: KbRuntime,
  scope: KbDocBriefScope | undefined,
  kbId: string
): boolean {
  return specIncludes(scope?.readableKbs, kbAccessRef(rt, kbId))
}

export function docListView(doc: KbDocumentRow): KbDocumentListView {
  return {
    id: doc.id,
    title: doc.title,
    fileName: doc.file_name,
    storageId: doc.storage_id,
    kind: doc.kind,
    status: doc.status,
    chunkCount: doc.chunk_count,
    charCount: doc.char_count,
    byteSize: doc.byte_size,
    mime: doc.mime,
    docDate: doc.doc_date,
    effectiveFrom: doc.effective_from,
    effectiveUntil: doc.effective_until,
    errorMessage: doc.error_message,
    createdAt: doc.created_at,
    updatedAt: doc.updated_at,
    parentDocId: doc.parent_doc_id,
    anchorChunkIndex: doc.anchor_chunk_index,
    folderPath: normalizeFolderPath(doc.folder_path),
    tags: metaTags(doc.meta_json)
  }
}

export function assetUrl(kbId: string, assetId: string): string {
  return `/api/kb/${encodeURIComponent(kbId)}/assets/${encodeURIComponent(assetId)}`
}

export function assetView(asset: KbDocumentRow): KbAssetRowView {
  const meta = parseMetaJson(asset.meta_json)
  const vision = readVisionMeta(meta)
  const captionRaw = meta['caption']
  return {
    id: asset.id,
    kind: asset.kind === 'audio' ? 'audio' : 'image',
    fileName: asset.file_name,
    mime: asset.mime,
    width: asset.width,
    height: asset.height,
    status: asset.status,
    anchorChunkIndex: asset.anchor_chunk_index,
    url: assetUrl(asset.kb_id, asset.id),
    caption: typeof captionRaw === 'string' ? captionRaw : '',
    description: vision?.description ?? '',
    ocrText: vision?.ocrText ?? '',
    tags: metaTags(asset.meta_json),
    describeSource: vision?.source ?? '',
    visionStatus: vision?.status ?? 'none',
    hasBlob: asset.storage_id !== '',
    ...(isUntranscribedDirectMedia(asset) ? { needsTranscribe: true } : {})
  }
}

export async function indexState(rt: KbRuntime, kbId: string): Promise<KbIndexState> {
  await ensureSettingsLoaded(rt)
  const settings = rt.settings
  const totals = await rt.store.totals(kbId)
  const docs = await rt.store.listDocuments(kbId)
  const hasVectors = rt.vectorizedKbs.has(kbId) || docs.some((doc) => isVectorIndexed(doc))
  if (hasVectors) rt.vectorizedKbs.add(kbId)
  const thresholdsMet = settingsThresholdsMet(totals.docCount, totals.totalChars, settings)
  const vectorEligible = hasVectors || thresholdsMet
  return {
    docCount: totals.docCount,
    totalChars: totals.totalChars,
    thresholdMet: settings.vectorAutoEnabled && vectorEligible,
    indexed: true,
    docsLimit: settings.vectorDocsThreshold,
    charsLimit: settings.vectorCharsThreshold,
    vectorAutoEnabled: settings.vectorAutoEnabled,
    vectorEligible
  }
}

export async function createKb(
  rt: KbRuntime,
  input: {
    name: string
    description?: string | undefined
    embeddingModel?: string | undefined
    embeddingDim?: number | undefined
  }
): Promise<KbConfigEntry> {
  await refreshKbMeta(rt)
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (name === '') throw new InvalidArgumentError('name is required')
  validateTextLength(name, MAX_TITLE_CHARS, 'name')
  const description = (input.description ?? '').trim()
  validateTextLength(description, MAX_KB_DESCRIPTION_CHARS, 'description')
  const requestedModel = (input.embeddingModel ?? '').trim()
  const embeddingModel = requestedModel === '' ? rt.defaultKbEmbeddingModel() : requestedModel
  validateTextLength(embeddingModel, MAX_KB_MODEL_CHARS, 'embeddingModel')
  const embeddingDim = normalizeKbEmbeddingDim(input.embeddingDim, rt.activeEmbeddingDim())
  const id = randomUUID()
  const row: KbMetaRow = {
    id,
    name,
    description,
    embedding_model: embeddingModel,
    embedding_dim: embeddingDim,
    deleted: false,
    updated_at: rt.now()
  }
  await rt.store.upsertKbMeta(row)
  rt.metaRows.set(id, row)
  // Brand-new empty KB has 0 legacy docs: immediately eligible for v2 structured filters & seeded fulltext.
  await ensureSettingsLoaded(rt)
  rt.vectorPayloadV2Kbs.add(id)
  await rt.hooks.onKbCreated(id)
  await persistVectorPayloadV2Kbs(rt)
  return rt.effectiveKb(id) ?? {
    id,
    name,
    description,
    embeddingModel,
    embeddingDim
  }
}

export async function updateKb(
  rt: KbRuntime,
  kbId: string,
  input: {
    name?: string | undefined
    description?: string | undefined
    embeddingModel?: string | undefined
    embeddingDim?: number | undefined
  }
): Promise<KbConfigEntry> {
  await refreshKbMeta(rt)
  const current = rt.effectiveKb(kbId)
  if (current === undefined) throw new InvalidArgumentError('knowledge base not found')
  const name = input.name === undefined ? current.name : input.name.trim()
  if (name === '') throw new InvalidArgumentError('name is required')
  validateTextLength(name, MAX_TITLE_CHARS, 'name')
  const description = input.description === undefined ? current.description : input.description.trim()
  validateTextLength(description, MAX_KB_DESCRIPTION_CHARS, 'description')
  const currentModel = (current.embeddingModel ?? '').trim()
  const embeddingModel = input.embeddingModel === undefined
    ? (currentModel === '' ? rt.defaultKbEmbeddingModel() : currentModel)
    : (input.embeddingModel.trim() === '' ? rt.defaultKbEmbeddingModel() : input.embeddingModel.trim())
  validateTextLength(embeddingModel, MAX_KB_MODEL_CHARS, 'embeddingModel')
  const embeddingDim = input.embeddingDim === undefined
    ? (current.embeddingDim ?? rt.activeEmbeddingDim())
    : normalizeKbEmbeddingDim(input.embeddingDim, current.embeddingDim ?? rt.activeEmbeddingDim())
  const row: KbMetaRow = {
    id: kbId,
    name,
    description,
    embedding_model: embeddingModel,
    embedding_dim: embeddingDim,
    deleted: false,
    updated_at: rt.now()
  }
  await rt.store.upsertKbMeta(row)
  rt.metaRows.set(kbId, row)
  return rt.effectiveKb(kbId) ?? {
    id: kbId,
    name,
    description,
    embeddingModel,
    embeddingDim
  }
}

export async function deleteKb(rt: KbRuntime, kbId: string): Promise<{ deleted: boolean }> {
  await refreshKbMeta(rt)
  const current = rt.effectiveKb(kbId)
  if (current === undefined) throw new InvalidArgumentError('knowledge base not found')
  const docs = await rt.store.listDocuments(kbId)
  if (docs.length > 0) {
    throw new InvalidArgumentError('knowledge base is not empty')
  }
  rt.hooks.cancelEnrichmentsForKb(kbId)
  const isSeed = rt.kbs.some((kb) => kb.id === kbId)
  if (isSeed) {
    const row: KbMetaRow = {
      id: kbId,
      name: current.name,
      description: current.description,
      embedding_model: current.embeddingModel ?? '',
      embedding_dim: current.embeddingDim ?? rt.embeddingDim,
      deleted: true,
      updated_at: rt.now()
    }
    await rt.store.upsertKbMeta(row)
    rt.metaRows.set(kbId, row)
  } else {
    await rt.store.removeKbMeta(kbId)
    rt.metaRows.delete(kbId)
  }
  rt.cachedVectorStats.delete(kbId)
  await rt.hooks.cleanupDeletedKb(kbId)
  return { deleted: true }
}

export async function refreshRules(rt: KbRuntime): Promise<void> {
  const rows = await rt.store.listKbRules()
  if (rows.length === 0) {
    rt.runtimeRules = cloneScopeRules(rt.configRules)
    rt.rulesSource = 'config'
    return
  }
  const parsed: ScopeRule[] = []
  for (const row of rows) {
    if (row.id === RULES_OVERRIDE_ID) continue
    const rule = decodeStoredRule(row.payload_json)
    if (rule === undefined) {
      rt.warn(`ignoring malformed stored routing rule ${row.id}`)
      continue
    }
    parsed.push(rule)
  }
  rt.runtimeRules = parsed
  rt.rulesSource = 'db'
}

export async function getRulesView(rt: KbRuntime): Promise<{
  rules: readonly ScopeRule[]
  source: 'db' | 'config'
  kbs: readonly { id: string; name: string; description?: string }[]
}> {
  await refreshRules(rt)
  await refreshKbMeta(rt)
  return {
    rules: rt.runtimeRules,
    source: rt.rulesSource,
    kbs: listKbCatalog(rt)
  }
}

export async function setRules(rt: KbRuntime, input: unknown): Promise<{
  rules: readonly ScopeRule[]
  source: 'db'
  kbs: readonly { id: string; name: string; description?: string }[]
}> {
  const rules = validateScopeRules(input)
  const now = rt.now()
  const rows: KbRuleRow[] = rules.length === 0
    ? [{
        id: RULES_OVERRIDE_ID,
        payload_json: JSON.stringify({ explicit: true }),
        order_index: 0,
        updated_at: now
      }]
    : rules.map((rule, index) => ({
        id: rule.id ?? `rule-${index + 1}`,
        payload_json: JSON.stringify(rule),
        order_index: index,
        updated_at: now
      }))
  await rt.store.replaceKbRules(rows)
  rt.runtimeRules = rules
  rt.rulesSource = 'db'
  await refreshKbMeta(rt)
  return {
    rules: rt.runtimeRules,
    source: 'db',
    kbs: listKbCatalog(rt)
  }
}
