/**
 * Stateless document mutation workflows (content edit, update/append with
 * inline images, metadata/media-field edit, reparse, source-key upsert, and
 * cascade deletion).
 *
 * Every persistence + index-projection write flows through the single shared
 * `write-tx.ts` primitive.
 *
 * Layer: `document/` — depends ONLY on `../types.ts`, `../infra/*`,
 * `../runtime/*`, `../index/*`, and sibling `document/*` (NEVER imports `media/`).
 */

import { chunkDocument, extractImagePlaceholders } from '../infra/chunker.ts'
import {
  MAX_FILE_NAME_CHARS,
  MAX_INGEST_TEXT_BYTES,
  MAX_INGEST_TEXT_CHARS,
  MAX_SOURCE_KEY_CHARS,
  MAX_SOURCE_PATH_CHARS,
  MAX_TITLE_CHARS
} from '../infra/constants.ts'
import { normalizeFolderPath } from '../infra/folder-path.ts'
import { validateIngestFolderPath, validateIngestSourcePath } from '../infra/ingest-paths.ts'
import {
  clipText,
  hasAudioContent,
  hasVisionContent,
  isInlineImageAsset,
  isMarkdownDocument,
  isPreservedLegacyInlineChild,
  metaTags,
  parseMetaJson,
  validateTextLength
} from '../infra/meta.ts'
import {
  audioStructuredContent,
  imageStructuredContent,
  MAX_AUDIO_SUMMARY_CHARS,
  MAX_AUDIO_TRANSCRIPT_CHARS,
  MAX_VISION_DESCRIPTION_CHARS,
  MAX_VISION_OCR_CHARS,
  readAudioMeta,
  readVisionMeta
} from '../infra/multimodal.ts'
import { stripObsidianComments } from '../infra/obsidian.ts'
import { InvalidArgumentError } from '../infra/policy/acl.ts'
import { redactSecrets } from '../infra/redact.ts'
import {
  assertSafeRelativePath,
  extensionOf,
  fileTypeOfExtension,
  mimeForExtension
} from '../infra/security.ts'
import { docListView } from '../runtime/catalog.ts'
import type { KbBlobWriteResult } from '../runtime/store.ts'
import type {
  KbDocumentDeleteResult,
  KbDocumentEditInput,
  KbDocumentRow,
  KbIngestImageInput,
  KbIngestResult,
  KbIngestTextInput,
  KbUpsertSourceInput,
  KbUpsertSourceResult
} from '../types.ts'
import {
  appendMarkdownContent,
  audioMetaOf,
  buildMediaChunks,
  buildMetaJson,
  composeImagePlaceholders,
  explicitTagsOf,
  measureIngestPhase,
  measureIngestPhaseSync,
  mergeRedactionCounts,
  mergeTags,
  metaFrontmatterOf,
  normalizeDateField,
  normalizeTags,
  parseDocumentFrontmatter,
  prepareMediaText,
  reconstructChunkText,
  sha256Hex,
  visionMetaOf,
  type IngestPhaseClock,
  type PreparedContentSave,
  type PreparedInlineImages,
  type PreparedTextImage
} from './helpers.ts'
import { getEditableDocument } from './read.ts'
import {
  attachAssetAnchors,
  clearDocumentChunks,
  collectAssetIds,
  commitDocumentChunks,
  commitDocumentMeta,
  deleteDocumentCascade,
  scheduleParentAnchorVectorRefresh,
  type KbDocumentWriteContext
} from './write-tx.ts'

/**
 * Narrow media/ingest port injected by the facade so `document/mutations`
 * never imports `media/` directly.
 */
export interface KbDocumentMutationPorts {
  readonly materializeInlineImages: (doc: KbDocumentRow, body: string) => Promise<PreparedInlineImages>
  readonly prepareIngestImages: (kbId: string, images: readonly KbIngestImageInput[]) => Promise<PreparedTextImage[]>
  readonly persistPreparedImages: (
    kbId: string,
    parentDocId: string,
    folderPath: string,
    images: readonly PreparedTextImage[],
    dates: {
      docDate: string | null
      effectiveFrom: string | null
      effectiveUntil: string | null
    },
    createdAssets: string[]
  ) => Promise<void>
  readonly queuePendingChildImages: (parentDocId: string) => Promise<void>
  readonly queuePendingImageIfNeeded: (doc: KbDocumentRow, force?: boolean) => Promise<void>
  readonly queuePendingAudioIfNeeded: (doc: KbDocumentRow, force?: boolean) => Promise<void>
  readonly reparseDocument: (
    doc: KbDocumentRow,
    options?: { vectorize?: 'auto' | 'inline' | 'none' }
  ) => Promise<unknown>
  readonly ingestText: (
    input: KbIngestTextInput,
    options?: { bypassDuplicate?: boolean }
  ) => Promise<KbIngestResult>
}

/** Atomic content save under the per-KB queue: blob + inline assets + unified write-tx with rollback. */
export async function applyContentUpdate(
  tx: KbDocumentWriteContext,
  ports: KbDocumentMutationPorts,
  doc: KbDocumentRow,
  save: PreparedContentSave,
  timing?: IngestPhaseClock
): Promise<KbDocumentRow> {
  const contentRaw = save.content
  if (contentRaw.trim() === '') throw new InvalidArgumentError('content is required')
  validateTextLength(contentRaw, MAX_INGEST_TEXT_CHARS, 'content')
  const titleRaw = save.title === undefined ? doc.title.trim() : save.title.trim()
  if (titleRaw === '') throw new InvalidArgumentError('title is required')
  validateTextLength(titleRaw, MAX_TITLE_CHARS, 'title')
  const redactedTitle = save.title === undefined ? undefined : redactSecrets(titleRaw)
  const title = redactedTitle?.text ?? doc.title

  const normalizedContent = contentRaw.replace(/\r\n?/gu, '\n')
  const redactedContent = redactSecrets(normalizedContent)
  const redactionCounts = mergeRedactionCounts(redactedContent.counts, redactedTitle?.counts ?? [])
  const bytes = new TextEncoder().encode(redactedContent.text)
  if (bytes.byteLength > MAX_INGEST_TEXT_BYTES) {
    throw new InvalidArgumentError(`content exceeds ${MAX_INGEST_TEXT_BYTES} bytes`)
  }
  const priorMeta = parseMetaJson(doc.meta_json)
  const customExtractor = typeof priorMeta['customExtractor'] === 'string' && priorMeta['customExtractor'] !== ''
  let fileName: string
  let ext: string
  if (save.fileName !== undefined) {
    const rawName = save.fileName.trim()
    validateTextLength(rawName, MAX_FILE_NAME_CHARS, 'fileName')
    fileName = assertSafeRelativePath(rawName)
    const candidate = extensionOf(fileName)
    ext = fileTypeOfExtension(candidate)?.kind === 'text' ? candidate : 'md'
    if (candidate !== ext) fileName = `${fileName.replace(/\.[^./\\]*$/u, '')}.${ext}`
  } else if (customExtractor) {
    const candidateName = doc.file_name.trim() !== '' ? doc.file_name : `${doc.id}.md`
    try {
      fileName = assertSafeRelativePath(candidateName)
    } catch {
      fileName = assertSafeRelativePath(`${doc.id}.md`)
    }
    ext = 'txt'
  } else {
    const existingExt = extensionOf(doc.file_name)
    const keepExistingName =
      doc.kind === 'text' &&
      doc.file_name.trim() !== '' &&
      (existingExt === 'md' ||
        existingExt === 'markdown' ||
        existingExt === 'txt' ||
        existingExt === 'yaml' ||
        existingExt === 'yml')
    ext =
      keepExistingName &&
      (existingExt === 'txt' || existingExt === 'yaml' || existingExt === 'yml')
        ? existingExt
        : 'md'
    fileName = keepExistingName ? doc.file_name : `${doc.id}.md`
    try {
      fileName = assertSafeRelativePath(fileName)
    } catch {
      fileName = assertSafeRelativePath(`${doc.id}.md`)
    }
  }
  const outputMime = customExtractor ? doc.mime : mimeForExtension(ext)
  const markdownDoc = isMarkdownDocument({ file_name: fileName, mime: outputMime })
  const sourcePath = save.sourcePath === undefined ? doc.source_path : validateIngestSourcePath(save.sourcePath)
  validateTextLength(sourcePath, MAX_SOURCE_PATH_CHARS, 'sourcePath')
  const folderPath = save.folderPath === undefined
    ? normalizeFolderPath(doc.folder_path)
    : validateIngestFolderPath(save.folderPath)
  const tags = save.tags === undefined ? undefined : normalizeTags(save.tags)
  const frontmatter = parseDocumentFrontmatter(redactedContent.text, markdownDoc)
  const frontmatterMeta = frontmatter.valid ? frontmatter.meta : null
  const priorExplicitTags = explicitTagsOf(priorMeta, doc.meta_json)
  const explicitTags = tags ?? priorExplicitTags
  const mergedTags = mergeTags(explicitTags, frontmatterMeta?.tags ?? [])
  const resolvedDocDate = save.docDate !== undefined
    ? save.docDate
    : doc.doc_date ?? frontmatterMeta?.date ?? null

  const oldRow: KbDocumentRow = { ...doc }
  const oldChunks = await measureIngestPhase(timing, 'dbWriteMs', () => tx.rt.store.listChunks(doc.id))

  let written: KbBlobWriteResult | undefined
  let prepared: PreparedInlineImages | undefined
  let referencedAssetIds = new Set<string>()
  let oldChildren: KbDocumentRow[] = []
  let indexed: KbDocumentRow | undefined
  let failure: string | undefined

  try {
    written = await measureIngestPhase(timing, 'dbWriteMs', () => tx.rt.store.writeBlob(bytes, ext))
    oldChildren = await measureIngestPhase(timing, 'dbWriteMs', () => tx.rt.store.listChildAssets(doc.id))
    const preservedChildIds = new Set(
      oldChildren.filter(isPreservedLegacyInlineChild).map((child) => child.id)
    )
    prepared = await ports.materializeInlineImages(
      { ...doc, title, folder_path: folderPath, file_name: fileName, mime: outputMime },
      frontmatter.body
    )
    const currentPrepared = prepared
    const visibleContent = markdownDoc
      ? stripObsidianComments(currentPrepared.content)
      : currentPrepared.content
    referencedAssetIds = new Set(extractImagePlaceholders(visibleContent))
    const chunked = measureIngestPhaseSync(timing, 'chunkMs', () =>
      chunkDocument({
        title,
        content: currentPrepared.content,
        docDate: resolvedDocDate,
        fileName
      })
    )
    const oldChildIds = new Set(oldChildren.map((child) => child.id))
    const childIds = [
      ...oldChildIds,
      ...currentPrepared.images.map((image) => image.assetId)
    ]
    const directInlineEligible =
      tx.rt.vector !== undefined &&
      tx.rt.canEmbedTextForKb(doc.kb_id) &&
      tx.rt.directMultimodalActive(doc.kb_id) &&
      (await measureIngestPhase(timing, 'dbWriteMs', async () =>
        (await tx.hooks.docHasDirectInlineChildren?.(doc.id)) === true
      ))

    const nextMeta: Record<string, unknown> = {
      ...priorMeta,
      ...(save.metaPatch ?? {})
    }
    if (mergedTags.length > 0) nextMeta['tags'] = mergedTags
    else delete nextMeta['tags']
    if (explicitTags.length > 0) nextMeta['explicitTags'] = explicitTags
    else delete nextMeta['explicitTags']
    if (frontmatter.valid) nextMeta['obsidianFrontmatter'] = frontmatterMeta ?? {}
    else delete nextMeta['obsidianFrontmatter']

    const committed = await commitDocumentChunks(tx, {
      doc,
      oldChunks,
      chunks: chunked.chunks,
      toc: chunked.toc,
      charCount: chunked.charCount,
      metaBase: nextMeta,
      redactionCounts,
      rowPatch: {
        title,
        file_name: fileName,
        source_path: sourcePath,
        folder_path: folderPath,
        content_sha256: written.sha256,
        storage_id: written.storageId,
        kind: customExtractor ? doc.kind : 'text',
        mime: outputMime,
        byte_size: written.byteSize,
        doc_date: resolvedDocDate,
        ...(save.effectiveFrom === undefined ? {} : { effective_from: save.effectiveFrom }),
        ...(save.effectiveUntil === undefined ? {} : { effective_until: save.effectiveUntil })
      },
      vectorPolicy: 'auto',
      directInlineEligible,
      cancelTranscribe: true,
      cancelMultimodal: true,
      rollbackOnFailure: true,
      timing,
      afterChunksReplaced: async (chunkRows, meta) => {
        const collectedAssetIds = await measureIngestPhase(timing, 'dbWriteMs', () =>
          collectAssetIds(tx, doc, chunkRows, childIds, markdownDoc)
        )
        const assetIds = collectedAssetIds.filter(
          (assetId) =>
            !oldChildIds.has(assetId) ||
            referencedAssetIds.has(assetId) ||
            preservedChildIds.has(assetId)
        )
        await measureIngestPhase(timing, 'dbWriteMs', () =>
          attachAssetAnchors(tx, doc, assetIds, chunkRows, markdownDoc)
        )
        if (assetIds.length > 0) meta['assets'] = assetIds
        else delete meta['assets']
      }
    })
    if (committed === undefined) failure = 'document disappeared while saving'
    else indexed = committed.doc
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
  }

  if (failure !== undefined || written === undefined || indexed === undefined) {
    const reason = failure ?? 'document disappeared while saving'
    for (const child of oldChildren) {
      try {
        await tx.rt.store.updateDocument(child.id, { anchor_chunk_index: child.anchor_chunk_index })
      } catch (cleanupError) {
        tx.rt.warn(`failed to restore anchor for asset ${child.id}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
      }
    }
    if (prepared !== undefined) {
      for (const image of prepared.images) {
        try {
          await tx.rt.store.deleteDocumentCascade(image.assetId)
        } catch (cleanupError) {
          tx.rt.warn(`failed to clean up inline asset ${image.assetId}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
        }
      }
    }
    if (written !== undefined) {
      try {
        await tx.rt.store.removeBlobIfUnreferenced(written.storageId)
      } catch (cleanupError) {
        tx.rt.warn(`failed to clean up replaced blob ${written.storageId}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
      }
    }
    throw new Error(reason)
  }

  if (oldRow.storage_id !== '' && oldRow.storage_id !== written.storageId) {
    try {
      await tx.rt.store.removeBlobIfUnreferenced(oldRow.storage_id)
    } catch (cleanupError) {
      tx.rt.warn(`failed to clean up previous blob ${oldRow.storage_id}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
    }
  }
  for (const child of oldChildren) {
    if (referencedAssetIds.has(child.id)) continue
    if (isPreservedLegacyInlineChild(child)) continue
    tx.hooks.cancelTranscribeDoc?.(child.kb_id, child.id)
    try {
      await tx.rt.store.deleteDocumentCascade(child.id)
      tx.index.bm25.evictCachedDoc(doc.kb_id, child)
    } catch (cleanupError) {
      tx.rt.warn(`failed to clean up detached inline asset ${child.id}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
    }
  }
  if (redactionCounts.length > 0) {
    tx.rt.info(`document ${doc.id} edited with redaction: ${redactionCounts.map((entry) => `${entry.type}=${entry.count}`).join(',')}`)
  }
  await ports.queuePendingChildImages(doc.id)
  await tx.index.maybeScheduleAutoVectorBackfill(doc.kb_id)
  if (save.skipEnrichers !== true) tx.hooks.scheduleEnrichment?.(indexed)
  return indexed
}

async function persistImagesAndApplyContentUpdate(
  tx: KbDocumentWriteContext,
  ports: KbDocumentMutationPorts,
  doc: KbDocumentRow,
  preparedImages: readonly PreparedTextImage[],
  save: PreparedContentSave
): Promise<KbDocumentRow> {
  if (preparedImages.length === 0) return applyContentUpdate(tx, ports, doc, save)
  const createdAssets: string[] = []
  const dates = {
    docDate: save.docDate === undefined ? doc.doc_date : save.docDate,
    effectiveFrom: save.effectiveFrom === undefined ? doc.effective_from : save.effectiveFrom,
    effectiveUntil: save.effectiveUntil === undefined ? doc.effective_until : save.effectiveUntil
  }
  const folderPath = normalizeFolderPath(save.folderPath === undefined ? doc.folder_path : save.folderPath)
  try {
    await ports.persistPreparedImages(doc.kb_id, doc.id, folderPath, preparedImages, dates, createdAssets)
    return await applyContentUpdate(tx, ports, doc, save)
  } catch (error) {
    for (const assetId of createdAssets) {
      try {
        const created = await tx.rt.store.getDocument(assetId)
        if (created !== undefined) tx.index.bm25.evictCachedDoc(doc.kb_id, created)
        await tx.rt.store.deleteDocumentCascade(assetId)
      } catch {
        // best-effort rollback
      }
    }
    throw error
  }
}

export async function updateDocContent(
  tx: KbDocumentWriteContext,
  ports: KbDocumentMutationPorts,
  input: KbDocumentEditInput
): Promise<KbDocumentRow | undefined> {
  const docId = typeof input.docId === 'string' ? input.docId.trim() : ''
  if (docId === '') throw new InvalidArgumentError('docId is required')
  const contentRaw = typeof input.content === 'string' ? input.content : ''
  if (contentRaw.trim() === '') throw new InvalidArgumentError('content is required')
  validateTextLength(contentRaw, MAX_INGEST_TEXT_CHARS, 'content')
  if (input.title !== undefined) {
    if (typeof input.title !== 'string' || input.title.trim() === '') {
      throw new InvalidArgumentError('title is required')
    }
    validateTextLength(input.title.trim(), MAX_TITLE_CHARS, 'title')
  }
  const initial = await tx.rt.store.getDocument(docId)
  if (initial === undefined) return undefined
  if (initial.kind === 'image' || initial.kind === 'audio') {
    throw new InvalidArgumentError('image and audio documents cannot be edited')
  }
  return tx.rt.enqueueKb(initial.kb_id, async () => {
    const doc = await tx.rt.store.getDocument(docId)
    if (doc === undefined) return undefined
    if (doc.kind === 'image' || doc.kind === 'audio') {
      throw new InvalidArgumentError('image and audio documents cannot be edited')
    }
    return applyContentUpdate(tx, ports, doc, {
      content: contentRaw,
      ...(input.title === undefined ? {} : { title: input.title })
    })
  })
}

async function commitSyntheticMedia(
  tx: KbDocumentWriteContext,
  doc: KbDocumentRow,
  label: string,
  title: string,
  content: string,
  docDate: string | null,
  metaBase: Record<string, unknown>,
  rowPatch: Partial<KbDocumentRow>
): Promise<KbDocumentRow | undefined> {
  const built = buildMediaChunks(label, title, content, docDate)
  const committed = await commitDocumentChunks(tx, {
    doc,
    chunks: built.chunks,
    toc: built.toc,
    charCount: built.charCount,
    metaBase,
    rowPatch,
    vectorPolicy: 'auto',
    ignoreCharTotalsForImage: true,
    cancelMultimodal: false,
    ensureLexicalWarm: true,
    scheduleBackfill: true,
    scheduleEnrichment: true
  })
  return committed?.doc
}

export async function updateDoc(
  tx: KbDocumentWriteContext,
  ports: KbDocumentMutationPorts,
  input: {
    docId: string
    title?: string | undefined
    content?: string | undefined
    images?: readonly KbIngestImageInput[] | undefined
  }
): Promise<KbDocumentRow | undefined> {
  const docId = typeof input.docId === 'string' ? input.docId.trim() : ''
  if (docId === '') throw new InvalidArgumentError('docId is required')
  const rawImages = Array.isArray(input.images) ? input.images : []
  const hasImages = rawImages.length > 0
  if (input.content === undefined && input.title === undefined && !hasImages) {
    throw new InvalidArgumentError('title or content is required')
  }
  if (input.content !== undefined) {
    if (!hasImages) {
      return updateDocContent(tx, ports, {
        docId,
        content: input.content,
        ...(input.title === undefined ? {} : { title: input.title })
      })
    }
    if (typeof input.content !== 'string' || input.content.trim() === '') {
      throw new InvalidArgumentError('content is required')
    }
    validateTextLength(input.content, MAX_INGEST_TEXT_CHARS, 'content')
  }
  if (input.title !== undefined) {
    if (typeof input.title !== 'string' || input.title.trim() === '') {
      throw new InvalidArgumentError('title is required')
    }
    validateTextLength(input.title.trim(), MAX_TITLE_CHARS, 'title')
  }
  if (hasImages) {
    const initial = await tx.rt.store.getDocument(docId)
    if (initial === undefined) return undefined
    if (initial.kind === 'image' || initial.kind === 'audio') {
      throw new InvalidArgumentError('image and audio documents cannot be edited')
    }
    return tx.rt.enqueueKb(initial.kb_id, async () => {
      const doc = await tx.rt.store.getDocument(docId)
      if (doc === undefined) return undefined
      if (doc.kind === 'image' || doc.kind === 'audio') {
        throw new InvalidArgumentError('image and audio documents cannot be edited')
      }
      const preparedImages = await ports.prepareIngestImages(doc.kb_id, rawImages)
      let baseContent = input.content
      if (baseContent === undefined) {
        const editable = await getEditableDocument(tx.rt, doc.id)
        baseContent = editable?.content ?? reconstructChunkText(await tx.rt.store.listChunks(doc.id))
      }
      const composed = composeImagePlaceholders(baseContent, preparedImages)
      if (composed.trim() === '') throw new InvalidArgumentError('content is required')
      validateTextLength(composed, MAX_INGEST_TEXT_CHARS, 'content')
      return persistImagesAndApplyContentUpdate(tx, ports, doc, preparedImages, {
        content: composed,
        ...(input.title === undefined ? {} : { title: input.title })
      })
    })
  }
  const title = input.title ?? ''
  if (title.trim() === '') throw new InvalidArgumentError('title is required')
  validateTextLength(title.trim(), MAX_TITLE_CHARS, 'title')
  const initial = await tx.rt.store.getDocument(docId)
  if (initial === undefined) return undefined
  return tx.rt.enqueueKb(initial.kb_id, async () => {
    const doc = await tx.rt.store.getDocument(docId)
    if (doc === undefined) return undefined
    const nextTitle = redactSecrets(title.trim()).text
    if ((doc.kind === 'image' || doc.kind === 'audio') && doc.status === 'completed' && !isInlineImageAsset(doc)) {
      const meta = parseMetaJson(doc.meta_json)
      if (doc.kind === 'image') {
        const vision = readVisionMeta(meta)
        if (vision !== undefined && hasVisionContent(vision)) {
          return commitSyntheticMedia(
            tx, doc, '图片', nextTitle, imageStructuredContent(nextTitle, vision), doc.doc_date, meta, { title: nextTitle }
          )
        }
      } else {
        const audio = readAudioMeta(meta)
        if (audio !== undefined && hasAudioContent(audio)) {
          return commitSyntheticMedia(
            tx, doc, '音频', nextTitle, audioStructuredContent(nextTitle, audio), doc.doc_date, meta, { title: nextTitle }
          )
        }
      }
    }
    return commitDocumentMeta(tx, {
      doc,
      patch: { title: nextTitle },
      scheduleEnrichment: true
    })
  })
}

export async function appendDoc(
  tx: KbDocumentWriteContext,
  ports: KbDocumentMutationPorts,
  input: {
    docId: string
    content?: string | undefined
    section?: string | undefined
    images?: readonly KbIngestImageInput[] | undefined
  }
): Promise<KbDocumentRow | undefined> {
  const docId = typeof input.docId === 'string' ? input.docId.trim() : ''
  if (docId === '') throw new InvalidArgumentError('docId is required')
  if (input.content !== undefined && typeof input.content !== 'string') {
    throw new InvalidArgumentError('content is required')
  }
  const rawContent = typeof input.content === 'string' ? input.content : ''
  const rawImages = Array.isArray(input.images) ? input.images : []
  const hasImages = rawImages.length > 0
  if (rawContent.trim() === '' && !hasImages) {
    throw new InvalidArgumentError('content is required')
  }
  validateTextLength(rawContent, MAX_INGEST_TEXT_CHARS, 'content')
  if (input.section !== undefined) validateTextLength(input.section, MAX_TITLE_CHARS, 'section')
  const initial = await tx.rt.store.getDocument(docId)
  if (initial === undefined) return undefined
  if (initial.kind === 'image' || initial.kind === 'audio') {
    throw new InvalidArgumentError('image and audio documents cannot be edited')
  }
  return tx.rt.enqueueKb(initial.kb_id, async () => {
    const doc = await tx.rt.store.getDocument(docId)
    if (doc === undefined) return undefined
    if (doc.kind === 'image' || doc.kind === 'audio') {
      throw new InvalidArgumentError('image and audio documents cannot be edited')
    }
    const preparedImages = await ports.prepareIngestImages(doc.kb_id, rawImages)
    const editable = await getEditableDocument(tx.rt, doc.id)
    const existing = editable?.content ?? reconstructChunkText(await tx.rt.store.listChunks(doc.id))
    const addition = preparedImages.length === 0 ? rawContent : composeImagePlaceholders(rawContent, preparedImages)
    if (addition.trim() === '') throw new InvalidArgumentError('content is required')
    const merged = appendMarkdownContent(existing, addition, input.section)
    return persistImagesAndApplyContentUpdate(tx, ports, doc, preparedImages, { content: merged })
  })
}

export async function updateMeta(
  tx: KbDocumentWriteContext,
  ports: KbDocumentMutationPorts,
  input: {
    docId: string
    title?: string | undefined
    folderPath?: string | undefined
    tags?: readonly string[] | undefined
    docDate?: string | null | undefined
    effectiveFrom?: string | null | undefined
    effectiveUntil?: string | null | undefined
    description?: string | undefined
    ocrText?: string | undefined
    transcript?: string | undefined
    summary?: string | undefined
  }
): Promise<KbDocumentRow | undefined> {
  const docId = typeof input.docId === 'string' ? input.docId.trim() : ''
  if (docId === '') throw new InvalidArgumentError('docId is required')
  if (input.title !== undefined) {
    if (typeof input.title !== 'string' || input.title.trim() === '') {
      throw new InvalidArgumentError('title is required')
    }
    validateTextLength(input.title.trim(), MAX_TITLE_CHARS, 'title')
  }
  if (input.folderPath !== undefined && typeof input.folderPath !== 'string') {
    throw new InvalidArgumentError('folderPath must be a string')
  }
  const tags = normalizeTags(input.tags)
  const docDate = input.docDate === undefined ? undefined : normalizeDateField(input.docDate, 'doc_date')
  const effectiveFrom =
    input.effectiveFrom === undefined ? undefined : normalizeDateField(input.effectiveFrom, 'effective_from')
  const effectiveUntil =
    input.effectiveUntil === undefined ? undefined : normalizeDateField(input.effectiveUntil, 'effective_until')
  const description = prepareMediaText(input.description, MAX_VISION_DESCRIPTION_CHARS, 'description')
  const ocrText = prepareMediaText(input.ocrText, MAX_VISION_OCR_CHARS, 'ocrText')
  const transcript = prepareMediaText(input.transcript, MAX_AUDIO_TRANSCRIPT_CHARS, 'transcript')
  const summary = prepareMediaText(input.summary, MAX_AUDIO_SUMMARY_CHARS, 'summary')
  const initial = await tx.rt.store.getDocument(docId)
  if (initial === undefined) return undefined
  return tx.rt.enqueueKb(initial.kb_id, async () => {
    const doc = await tx.rt.store.getDocument(docId)
    if (doc === undefined) return undefined
    const nextMeta: Record<string, unknown> = { ...parseMetaJson(doc.meta_json) }
    const title = input.title === undefined ? undefined : redactSecrets(input.title.trim()).text
    const folderPath = input.folderPath === undefined ? undefined : validateIngestFolderPath(input.folderPath)
    const basePatch: Partial<KbDocumentRow> = {
      ...(title === undefined ? {} : { title }),
      ...(folderPath === undefined ? {} : { folder_path: folderPath }),
      ...(docDate === undefined ? {} : { doc_date: docDate }),
      ...(effectiveFrom === undefined ? {} : { effective_from: effectiveFrom }),
      ...(effectiveUntil === undefined ? {} : { effective_until: effectiveUntil })
    }
    const multimodalProvided =
      description !== undefined ||
      ocrText !== undefined ||
      transcript !== undefined ||
      summary !== undefined ||
      tags !== undefined
    if (multimodalProvided && (doc.kind === 'image' || doc.kind === 'audio')) {
      const now = tx.rt.now()
      const directContentChange =
        doc.kind === 'image'
          ? description !== undefined || ocrText !== undefined
          : transcript !== undefined
      if (directContentChange) tx.hooks.cancelMultimodalForDoc?.(doc.id)
      const effectiveTitle = title ?? doc.title
      const isImage = doc.kind === 'image'
      const metadataOnly = isImage
        ? description === undefined && ocrText === undefined
        : transcript === undefined
      if (metadataOnly) {
        if (isImage) {
          const prior = readVisionMeta(nextMeta)
          const nextTags = tags !== undefined ? tags : prior?.tags
          const hasContent = hasVisionContent(prior)
          const vision = visionMetaOf({
            description: prior?.description ?? '',
            ocrText: prior?.ocrText,
            tags: nextTags,
            source: prior?.source ?? 'manual',
            status: prior?.status ?? (hasContent ? 'done' : 'pending'),
            updatedAt: now,
            model: prior?.model,
            error: prior?.error
          })
          nextMeta['vision'] = vision
          const top = mergeTags(tags !== undefined ? tags : metaTags(doc.meta_json), nextTags ?? [])
          if (top.length > 0) nextMeta['tags'] = top
          else delete nextMeta['tags']
          if (doc.status === 'completed' && hasContent && !isInlineImageAsset(doc)) {
            return commitSyntheticMedia(
              tx, doc, '图片', effectiveTitle, imageStructuredContent(effectiveTitle, vision),
              docDate === undefined ? doc.doc_date : docDate, nextMeta, basePatch
            )
          }
          const updatedImage = await commitDocumentMeta(tx, {
            doc,
            patch: { ...basePatch, meta_json: buildMetaJson({}, [], nextMeta) },
            filterFieldsChanged:
              basePatch.folder_path !== undefined ||
              tags !== undefined ||
              basePatch.effective_from !== undefined ||
              basePatch.effective_until !== undefined
          })
          if (updatedImage === undefined) return undefined
          if (doc.status === 'completed') {
            if (isInlineImageAsset(updatedImage) && hasContent) {
              await scheduleParentAnchorVectorRefresh(tx, doc.kb_id, updatedImage)
            }
            return updatedImage
          }
          await ports.queuePendingImageIfNeeded(updatedImage)
          return updatedImage
        }
        const prior = readAudioMeta(nextMeta)
        const nextSummary = summary !== undefined ? summary : prior?.summary
        const nextTags = tags !== undefined ? tags : prior?.tags
        const hasContent = hasAudioContent(prior)
        const audio = audioMetaOf({
          transcript: prior?.transcript ?? '',
          summary: nextSummary,
          tags: nextTags,
          durationSec: prior?.durationSec,
          source: prior?.source ?? 'manual',
          status: prior?.status ?? (hasContent ? 'done' : 'pending'),
          updatedAt: now,
          model: prior?.model,
          error: prior?.error
        })
        nextMeta['audio'] = audio
        const top = mergeTags(tags !== undefined ? tags : metaTags(doc.meta_json), nextTags ?? [])
        if (top.length > 0) nextMeta['tags'] = top
        else delete nextMeta['tags']
        if (doc.status === 'completed' && hasContent) {
          return commitSyntheticMedia(
            tx, doc, '音频', effectiveTitle, audioStructuredContent(effectiveTitle, audio),
            docDate === undefined ? doc.doc_date : docDate, nextMeta, basePatch
          )
        }
        const updatedAudio = await commitDocumentMeta(tx, {
          doc,
          patch: { ...basePatch, meta_json: buildMetaJson({}, [], nextMeta) },
          filterFieldsChanged:
            basePatch.folder_path !== undefined ||
            tags !== undefined ||
            basePatch.effective_from !== undefined ||
            basePatch.effective_until !== undefined
        })
        if (updatedAudio === undefined) return undefined
        if (doc.status !== 'completed') await ports.queuePendingAudioIfNeeded(updatedAudio)
        return updatedAudio
      }
      tx.hooks.cancelTranscribeDoc?.(doc.kb_id, doc.id)
      tx.hooks.cancelMultimodalForDoc?.(doc.id)
      if (isImage) {
        const prior = readVisionMeta(nextMeta)
        const nextDesc = description !== undefined ? description : (prior?.description ?? '')
        const nextOcr = ocrText !== undefined ? ocrText : (prior?.ocrText ?? '')
        const nextTags = tags !== undefined ? tags : prior?.tags
        const hasContent = nextDesc !== '' || nextOcr !== ''
        const vision = visionMetaOf({
          description: nextDesc,
          ocrText: nextOcr,
          tags: nextTags,
          source: 'manual',
          status: hasContent ? 'done' : 'pending',
          updatedAt: now
        })
        nextMeta['vision'] = vision
        if (hasContent) {
          delete nextMeta['directMultimodal']
          delete nextMeta['embedMode']
        }
        const top = mergeTags(tags !== undefined ? tags : metaTags(doc.meta_json), nextTags ?? [])
        if (top.length > 0) nextMeta['tags'] = top
        else delete nextMeta['tags']
        if (isInlineImageAsset(doc)) {
          const updated = await commitDocumentMeta(tx, {
            doc,
            patch: {
              ...basePatch,
              status: hasContent ? 'completed' : 'pending_transcribe',
              meta_json: buildMetaJson({}, [], nextMeta)
            },
            refreshInlineParent: true
          })
          if (updated === undefined) return undefined
          if (!hasContent) await ports.queuePendingImageIfNeeded(updated, true)
          return updated
        }
        if (hasContent) {
          return commitSyntheticMedia(
            tx, doc, '图片', effectiveTitle, imageStructuredContent(effectiveTitle, vision),
            docDate === undefined ? doc.doc_date : docDate, nextMeta, basePatch
          )
        }
        const cleared = await clearDocumentChunks(tx, { doc, metaBase: nextMeta, rowPatch: basePatch })
        if (cleared !== undefined) await ports.queuePendingImageIfNeeded(cleared, true)
        return cleared
      }
      const prior = readAudioMeta(nextMeta)
      const nextTranscript = transcript ?? ''
      const nextSummary = summary !== undefined ? summary : prior?.summary
      const nextTags = tags !== undefined ? tags : prior?.tags
      const hasContent = nextTranscript !== ''
      const audio = audioMetaOf({
        transcript: nextTranscript,
        summary: nextSummary,
        tags: nextTags,
        durationSec: prior?.durationSec,
        source: 'manual',
        status: hasContent ? 'done' : 'pending',
        updatedAt: now
      })
      nextMeta['audio'] = audio
      const top = mergeTags(tags !== undefined ? tags : metaTags(doc.meta_json), nextTags ?? [])
      if (top.length > 0) nextMeta['tags'] = top
      else delete nextMeta['tags']
      if (hasContent) {
        return commitSyntheticMedia(
          tx, doc, '音频', effectiveTitle, audioStructuredContent(effectiveTitle, audio),
          docDate === undefined ? doc.doc_date : docDate, nextMeta, basePatch
        )
      }
      const cleared = await clearDocumentChunks(tx, { doc, metaBase: nextMeta, rowPatch: basePatch })
      if (cleared !== undefined) await ports.queuePendingAudioIfNeeded(cleared, true)
      return cleared
    }
    let tagsChanged = false
    if (tags !== undefined) {
      tagsChanged = true
      const fmTags = metaFrontmatterOf(nextMeta)?.tags ?? []
      const merged = mergeTags(tags, fmTags)
      if (merged.length > 0) nextMeta['tags'] = merged
      else delete nextMeta['tags']
      if (tags.length > 0) nextMeta['explicitTags'] = tags
      else delete nextMeta['explicitTags']
    }
    if (title !== undefined && (doc.kind === 'image' || doc.kind === 'audio') && doc.status === 'completed' && !isInlineImageAsset(doc)) {
      if (doc.kind === 'image') {
        const vision = readVisionMeta(nextMeta)
        if (vision !== undefined && hasVisionContent(vision)) {
          return commitSyntheticMedia(
            tx, doc, '图片', title, imageStructuredContent(title, vision),
            docDate === undefined ? doc.doc_date : docDate, nextMeta, basePatch
          )
        }
      } else {
        const audio = readAudioMeta(nextMeta)
        if (audio !== undefined && hasAudioContent(audio)) {
          return commitSyntheticMedia(
            tx, doc, '音频', title, audioStructuredContent(title, audio),
            docDate === undefined ? doc.doc_date : docDate, nextMeta, basePatch
          )
        }
      }
    }
    const patch: Partial<KbDocumentRow> = {
      ...basePatch,
      ...(tagsChanged ? { meta_json: JSON.stringify(nextMeta) } : {})
    }
    if (Object.keys(patch).length === 0) return doc
    return commitDocumentMeta(tx, {
      doc,
      patch,
      filterFieldsChanged:
        patch.folder_path !== undefined ||
        tagsChanged ||
        patch.effective_from !== undefined ||
        patch.effective_until !== undefined
    })
  })
}

export async function reparseDoc(
  tx: KbDocumentWriteContext,
  ports: KbDocumentMutationPorts,
  docId: string
): Promise<KbDocumentRow | undefined> {
  const doc = await tx.rt.store.getDocument(docId)
  if (doc === undefined || doc.kind === 'image' || doc.kind === 'audio') return doc
  return tx.rt.enqueueKb(doc.kb_id, async () => {
    try {
      await tx.rt.store.updateDocument(doc.id, {
        status: 'processing',
        error_message: null
      })
      const current = await tx.rt.store.getDocument(doc.id)
      if (current !== undefined) await ports.reparseDocument(current, { vectorize: 'auto' })
      await tx.index.ensureLexicalWarm(doc.kb_id)
      await tx.index.maybeScheduleAutoVectorBackfill(doc.kb_id)
      return await tx.rt.store.getDocument(doc.id)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      tx.rt.warn(`reparse failed for document ${doc.id}: ${message}`)
      try {
        await tx.rt.store.updateDocument(doc.id, {
          status: 'failed',
          error_message: clipText(message, 300)
        })
      } catch (writeError) {
        tx.rt.warn(`failed to persist failed status for document ${doc.id}: ${writeError instanceof Error ? writeError.message : String(writeError)}`)
      }
      tx.index.invalidateKb(doc.kb_id)
      try {
        return await tx.rt.store.getDocument(doc.id)
      } catch {
        return undefined
      }
    }
  })
}

export async function upsertBySourceKey(
  tx: KbDocumentWriteContext,
  ports: KbDocumentMutationPorts,
  input: KbUpsertSourceInput
): Promise<KbUpsertSourceResult> {
  const kbId = typeof input.kbId === 'string' ? input.kbId.trim() : ''
  if (kbId === '') throw new InvalidArgumentError('kbId is required')
  if (tx.rt.effectiveKb(kbId) === undefined) throw new InvalidArgumentError('knowledge base not found')
  const sourceKey = typeof input.sourceKey === 'string' ? input.sourceKey.trim() : ''
  if (sourceKey === '') throw new InvalidArgumentError('sourceKey is required')
  if (sourceKey.length > MAX_SOURCE_KEY_CHARS) {
    throw new InvalidArgumentError(`sourceKey exceeds ${MAX_SOURCE_KEY_CHARS} characters`)
  }
  if (typeof input.title !== 'string' || input.title.trim() === '') {
    throw new InvalidArgumentError('title is required')
  }
  validateTextLength(input.title.trim(), MAX_TITLE_CHARS, 'title')
  if (typeof input.content !== 'string' || input.content.trim() === '') {
    throw new InvalidArgumentError('content is required')
  }
  validateTextLength(input.content, MAX_INGEST_TEXT_CHARS, 'content')
  const normalized = input.content.replace(/\r\n?/gu, '\n')
  const redactedNormalized = redactSecrets(normalized).text
  if (new TextEncoder().encode(redactedNormalized).byteLength > MAX_INGEST_TEXT_BYTES) {
    throw new InvalidArgumentError(`content exceeds ${MAX_INGEST_TEXT_BYTES} bytes`)
  }
  const contentHash = sha256Hex(redactedNormalized)
  const tags = normalizeTags(input.tags)
  const folderPath = input.folderPath === undefined ? undefined : validateIngestFolderPath(input.folderPath)
  const docDate = input.docDate === undefined ? undefined : normalizeDateField(input.docDate, 'doc_date')
  const effectiveFrom = input.effectiveFrom === undefined
    ? undefined
    : normalizeDateField(input.effectiveFrom, 'effective_from')
  const effectiveUntil = input.effectiveUntil === undefined
    ? undefined
    : normalizeDateField(input.effectiveUntil, 'effective_until')
  const sourcePath = input.sourcePath === undefined ? undefined : validateIngestSourcePath(input.sourcePath)
  if (input.fileName !== undefined) {
    validateTextLength(input.fileName.trim(), MAX_FILE_NAME_CHARS, 'fileName')
  }
  return tx.rt.enqueue(`source:${kbId}:${sourceKey}`, async () => {
    const docs = await tx.rt.store.listDocuments(kbId)
    let existing: KbDocumentRow | undefined
    for (const row of docs) {
      if (row.kb_id !== kbId) continue
      const meta = parseMetaJson(row.meta_json)
      if (meta['sourceKey'] === sourceKey) {
        existing = row
        break
      }
    }
    if (existing !== undefined && existing.content_sha256 === contentHash) {
      const redactedTitle = redactSecrets(input.title.trim()).text
      const existingMeta = parseMetaJson(existing.meta_json)
      const existingTags = metaTags(existing.meta_json)
      const tagsSame = tags === undefined || (
        existingTags.length === tags.length &&
        existingTags.every((tag, index) => tag === tags[index])
      )
      const titleChanged = redactedTitle !== existing.title
      const folderChanged = folderPath !== undefined && folderPath !== normalizeFolderPath(existing.folder_path)
      const docDateChanged = docDate !== undefined && docDate !== existing.doc_date
      const effectiveFromChanged = effectiveFrom !== undefined && effectiveFrom !== existing.effective_from
      const effectiveUntilChanged = effectiveUntil !== undefined && effectiveUntil !== existing.effective_until
      const sourcePathChanged = sourcePath !== undefined && sourcePath !== existing.source_path
      const metaSourcePathChanged = sourcePath !== undefined && existingMeta['sourcePath'] !== sourcePath
      if (
        !titleChanged &&
        !folderChanged &&
        !docDateChanged &&
        !effectiveFromChanged &&
        !effectiveUntilChanged &&
        !sourcePathChanged &&
        !metaSourcePathChanged &&
        tagsSame
      ) {
        return {
          doc: docListView(existing),
          duplicate: true,
          indexed: existing.status === 'completed',
          updated: false,
          created: false,
          unchanged: true
        }
      }
      const targetId = existing.id
      const updated = await tx.rt.enqueueKb(kbId, async () => {
        const latest = await tx.rt.store.getDocument(targetId)
        if (latest === undefined || latest.kb_id !== kbId) return undefined
        const nextMeta: Record<string, unknown> = { ...parseMetaJson(latest.meta_json) }
        const patch: Partial<KbDocumentRow> = {}
        if (redactedTitle !== latest.title) patch.title = redactedTitle
        if (folderPath !== undefined && folderPath !== normalizeFolderPath(latest.folder_path)) {
          patch.folder_path = folderPath
        }
        if (docDate !== undefined && docDate !== latest.doc_date) patch.doc_date = docDate
        if (effectiveFrom !== undefined && effectiveFrom !== latest.effective_from) patch.effective_from = effectiveFrom
        if (effectiveUntil !== undefined && effectiveUntil !== latest.effective_until) patch.effective_until = effectiveUntil
        if (sourcePath !== undefined && sourcePath !== latest.source_path) patch.source_path = sourcePath
        if (sourcePath !== undefined && nextMeta['sourcePath'] !== sourcePath) nextMeta['sourcePath'] = sourcePath
        if (tags !== undefined) {
          const latestTags = metaTags(latest.meta_json)
          const same = latestTags.length === tags.length && latestTags.every((tag, index) => tag === tags[index])
          if (!same) {
            const fmTags = metaFrontmatterOf(nextMeta)?.tags ?? []
            const merged = mergeTags(tags, fmTags)
            if (merged.length > 0) nextMeta['tags'] = merged
            else delete nextMeta['tags']
            if (tags.length > 0) nextMeta['explicitTags'] = tags
            else delete nextMeta['explicitTags']
          }
        }
        if (nextMeta['sourceKey'] !== sourceKey) nextMeta['sourceKey'] = sourceKey
        const metaJson = buildMetaJson({}, [], nextMeta)
        if (Object.keys(patch).length === 0 && metaJson === latest.meta_json) return latest
        patch.meta_json = metaJson
        return tx.rt.store.updateDocument(latest.id, patch)
      })
      if (updated === undefined) throw new InvalidArgumentError('source document disappeared during update')
      const prevTags = metaTags(existing.meta_json)
      const nextTags = metaTags(updated.meta_json)
      const tagsActuallyChanged =
        prevTags.length !== nextTags.length || prevTags.some((tag, index) => tag !== nextTags[index])
      await commitDocumentMeta(tx, {
        doc: updated,
        filterFieldsChanged:
          normalizeFolderPath(updated.folder_path) !== normalizeFolderPath(existing.folder_path) ||
          updated.effective_from !== existing.effective_from ||
          updated.effective_until !== existing.effective_until ||
          tagsActuallyChanged
      })
      return {
        doc: docListView(updated),
        duplicate: true,
        indexed: updated.status === 'completed',
        updated: true,
        created: false,
        unchanged: false
      }
    }
    if (existing !== undefined) {
      const targetId = existing.id
      const updated = await tx.rt.enqueueKb(kbId, async () => {
        const latest = await tx.rt.store.getDocument(targetId)
        if (latest === undefined || latest.kb_id !== kbId) return undefined
        return applyContentUpdate(tx, ports, latest, {
          content: normalized,
          title: input.title,
          ...(input.fileName === undefined ? {} : { fileName: input.fileName }),
          ...(folderPath === undefined ? {} : { folderPath }),
          ...(sourcePath === undefined ? {} : { sourcePath }),
          ...(tags === undefined ? {} : { tags }),
          ...(docDate === undefined ? {} : { docDate }),
          ...(effectiveFrom === undefined ? {} : { effectiveFrom }),
          ...(effectiveUntil === undefined ? {} : { effectiveUntil }),
          metaPatch: { sourceKey, ...(sourcePath === undefined ? {} : { sourcePath }) }
        })
      })
      if (updated === undefined) throw new InvalidArgumentError('source document disappeared during update')
      return {
        doc: docListView(updated),
        duplicate: true,
        indexed: updated.status === 'completed',
        updated: true,
        created: false,
        unchanged: false
      }
    }
    const result = await ports.ingestText(
      {
        kbId,
        title: input.title,
        content: normalized,
        ...(input.fileName === undefined ? {} : { fileName: input.fileName }),
        ...(folderPath === undefined ? {} : { folderPath }),
        ...(tags === undefined ? {} : { tags }),
        ...(docDate === undefined ? {} : { docDate }),
        ...(effectiveFrom === undefined ? {} : { effectiveFrom }),
        ...(effectiveUntil === undefined ? {} : { effectiveUntil }),
        ...(sourcePath === undefined ? {} : { sourcePath }),
        meta: { sourceKey, ...(sourcePath === undefined ? {} : { sourcePath }) }
      },
      { bypassDuplicate: true }
    )
    return {
      doc: result.doc,
      duplicate: false,
      indexed: result.indexed,
      updated: false,
      created: true,
      unchanged: false
    }
  })
}

export async function deleteDoc(
  tx: KbDocumentWriteContext,
  docId: string
): Promise<KbDocumentDeleteResult> {
  return deleteDocumentCascade(tx, docId)
}
