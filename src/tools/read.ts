import { Schema } from '@chatluna/schema'
import { defineTool } from '@chatluna/tool'
import { MAX_CROSS_KB_SEARCH } from '../service.ts'
import { denied, InvalidArgumentError } from '../infra/policy/acl.ts'
import type { KbAssetRowView, KbSearchHit } from '../types.ts'
import {
  attachMediaContent,
  buildMediaView,
  chatContentOf,
  enrichSearchHits,
  KB_IMG_TOKEN_MARKER,
  modelAccepts,
  readDocAssets,
  renderReadableImageMarkers,
  resolveQueryAudio,
  resolveQueryImage
} from './media.ts'
import {
  authorizedDoc,
  prefixName,
  readableCatalog,
  readTarget,
  requiredString,
  scopeOf,
  slimSearchHit,
  TRANSCRIBE_HINT,
  transcribeHintForAssets,
  transcribeHintForHits,
  type KbSearchHitView,
  type KbToolsDeps
} from './shared.ts'

const readArgs = Schema.object({
  action: Schema.union([
    Schema.const('probe').description('fast lexical/BM25 gate; omit kb_id to probe all accessible KBs'),
    Schema.const('search').description('hybrid retrieval; cross-KB uses unified rerank and weak-hit filtering'),
    Schema.const('toc').description('document outline'),
    Schema.const('read').description('read document chunks; inline [[kb-img:<assetId>]] tokens render as readable image markers by default, raw=true returns original tokens'),
    Schema.const('view_media').description('inspect one image/audio document; returns readable summary plus a ChatFileBlock for models that accept the media kind'),
    Schema.const('links').description('parse wiki-links [[Target#Heading|Alias]]'),
    Schema.const('backlinks').description('find documents linking to a target document/title'),
    Schema.const('assets').description('list inline image assets'),
    Schema.const('list_docs').description('list documents in a knowledge base'),
    Schema.const('list_folders').description('list folder tree of a knowledge base'),
    Schema.const('list_kbs').description('list accessible knowledge bases')
  ])
    .required()
    .description('Which read operation to run.'),
  kb_id: Schema.string().description(
    'Knowledge base id or fuzzy name; search/probe: omit to search all accessible knowledge bases; other actions default to the route default.'
  ),
  doc_id: Schema.string().description('Document id for toc/read/view_media/links/backlinks/assets (view_media prefers doc_id over asset_id).'),
  asset_id: Schema.string().description('view_media: alias of doc_id for an image/audio document id.'),
  title: Schema.string().description('backlinks: target document title when doc_id is omitted.'),
  query: Schema.string().description('probe/search text (optional when search image or audio is provided); read: optional section keyword; backlinks: target title fallback.'),
  image: Schema.string().description(
    'search: query image as a storage://<id> attachment, allowed-root file path, base64/data URI, or http(s) URL (max 5 MiB); query text becomes optional and cannot be combined with audio.'
  ),
  audio: Schema.string().description(
    'search: query audio as a storage://<id> attachment, allowed-root file path, base64/data URI, or http(s) URL (max 10 MiB; WAV/MP3/M4A/OGG/FLAC/AAC/WebM); query text becomes optional and cannot be combined with image.'
  ),
  attach_media: Schema.boolean().description(
    'search: when true and the caller model accepts images, attach up to 3 unique image ChatFileBlocks (by storage:// mediaRef) after the JSON snapshot; hits still carry mediaRef/mediaRefs.'
  ),
  k: Schema.natural().description('search: result count (clamped 5..8 single KB, 5..20 cross-KB).'),
  as_of_date: Schema.string().description('search/probe: YYYY-MM-DD validity cut (half-open interval).'),
  mode: Schema.union([Schema.const('hybrid'), Schema.const('keyword')]).description('search: hybrid default.'),
  folder: Schema.string().description('search/probe/list_docs: folder path filter.'),
  kind: Schema.union([
    Schema.const('text'),
    Schema.const('image'),
    Schema.const('pdf'),
    Schema.const('audio')
  ]).description('search/probe/list_docs: document kind filter.'),
  tags: Schema.array(Schema.string()).description('search/probe/list_docs: tag filter (all tags must match).'),
  tag: Schema.string().description('list_docs: single tag filter alias.'),
  offset: Schema.natural().description('read: chunk offset, default 0.'),
  limit: Schema.natural().description('read: 1-20 chunks; list_docs: page size.'),
  section: Schema.string().description('read: heading/section filter.'),
  around_chunk: Schema.natural().description('read: center chunk index for a window read.'),
  window: Schema.natural().description('read: chunks on each side of around_chunk (1-5, default 2).'),
  keyword: Schema.string().description('list_docs: title/file filter.'),
  status: Schema.union([
    Schema.const('pending'),
    Schema.const('processing'),
    Schema.const('completed'),
    Schema.const('failed'),
    Schema.const('pending_transcribe')
  ]).description('list_docs: status filter.'),
  page: Schema.natural().description('list_docs: 1-based page, default 1.'),
  include_assets: Schema.boolean().description(
    'read: attach safe image asset descriptors (inline children; standalone images include themselves) under assets.'
  ),
  raw: Schema.boolean().description(
    'read: default false renders inline [[kb-img:<assetId>]] tokens as readable markers like [图片(id=<assetId>): caption / description] from asset metadata; raw=true returns original chunk content with raw [[kb-img:<assetId>]] tokens.'
  ),
  include_media: Schema.boolean().description(
    'read: for image/audio documents, merge view_media fields and content blocks (ChatTextBlock plus ChatFileBlock when the model accepts the media kind).'
  )
})


export function buildReadTool(deps: KbToolsDeps) {
  const { ctx, service, config } = deps
  const prefix = config.toolPrefix

  const readTool = defineTool({
      name: prefixName(prefix, 'read'),
      description:
        'Read-only private knowledge base access. action=probe is a fast lexical gate and exits quietly on zero hits (omit kb_id to probe all accessible knowledge bases); action=search returns compact hybrid hits with docKind, mediaRef/mediaRefs and standalone image/audio asset references, and supports an optional image (image) or audio (audio) query; image/audio accept storage://<id> chat attachments, allowed-root paths, base64/data URIs or http(s) URLs and cannot be combined; omit kb_id for one cross-KB search with unified rerank and weak-hit filtering; attach_media=true (with an image-capable model) appends up to 3 unique image ChatFileBlocks to content; action=toc/read/links/backlinks/assets/view_media inspect a document; read renders inline [[kb-img:<assetId>]] tokens as readable image markers from asset caption/description by default (raw=true returns original tokens); read with include_assets=true attaches safe image asset descriptors and read with include_media=true merges view_media media fields and content blocks; view_media takes doc_id or asset_id for an image/audio document and returns a readable summary plus a real media ChatFileBlock when the model accepts the media kind (text-only models degrade to description/OCR/transcript); action=list_docs/list_folders/list_kbs list documents, folders and accessible knowledge bases; kind filters accept text/image/pdf/audio. Untranscribed direct images/audio carry needsTranscribe plus a transcribe_hint telling the bot it may call kb_manage(action=\'transcribe\') on demand. Never writes.',
      locales: {
        zh: {
          description:
            '知识库只读入口。action=probe 为快速词法闸门，零命中安静退出（省略 kb_id 时探测全部可访问知识库）；search 返回精简混合检索结果，含 docKind、mediaRef/mediaRefs 与独立图片/音频资源引用，支持可选图片查询（image）或音频查询（audio），二者均支持 storage://<id> 会话附件、白名单路径、base64/data URI、http(s) URL，且不可同时传入；attach_media=true 且模型支持图片时在 content 中附带最多 3 个图片 ChatFileBlock；toc/read/links/backlinks/assets/view_media 查看文档，read 默认将正文中的 [[kb-img:<assetId>]] 标记渲染为带说明/描述的可读图片标记（raw=true 返回原始标记），传入 include_assets=true 时附带安全的图片资源描述，传入 include_media=true 时合并 view_media 媒体字段与 content 块；view_media 用 doc_id/asset_id 查看图片或音频，按模型能力返回 ChatTextBlock 与真实媒体 ChatFileBlock，纯文本模型降级为描述/OCR/转写稿；list_docs/list_folders/list_kbs 列出文档、目录与可见知识库；kind 过滤支持 text/image/pdf/audio。未转写的直接索引图片/音频会带 needsTranscribe 与 transcribe_hint，提示 Bot 可按需调用 kb_manage(action=\'transcribe\')。不写任何数据。'
        }
      },
      args: readArgs,
      traits: { effect: 'read', deferred: false },
      render: {
        result: (_args, value) => {
          const content = chatContentOf(value)
          return content === undefined ? undefined : { kind: 'generic', content }
        }
      },
      async run(input, call) {
        const scope = await scopeOf(ctx, config, call)
        switch (input.action) {
          case 'list_kbs': {
            const visible = await readableCatalog(service, scope)
            const overview = await service.getOverview(undefined, scope)
            const statsById = new Map(overview.kbs.map((stats) => [stats.kbId, stats]))
            return {
              total: visible.length,
              truncated: visible.length > 50,
              knowledge_bases: visible.slice(0, 50).map((kb) => ({
                ...kb,
                docCount: statsById.get(kb.id)?.docCount ?? 0,
                pendingTranscribeCount: statsById.get(kb.id)?.pendingTranscribeCount ?? 0
              }))
            }
          }
          case 'probe': {
            const query = requiredString('probe', input.query, 'query')
            const probeOptions = {
              ...(input.as_of_date === undefined ? {} : { asOfDate: input.as_of_date }),
              ...(input.folder === undefined ? {} : { folder: input.folder }),
              ...(input.kind === undefined ? {} : { kind: input.kind }),
              ...(input.tags === undefined ? {} : { tags: input.tags })
            }
            const requestedKb = typeof input.kb_id === 'string' ? input.kb_id.trim() : ''
            if (requestedKb === '') {
              const visibleIds = (await readableCatalog(service, scope))
                .map((kb) => kb.id.trim())
                .filter((id) => id !== '')
                .slice(0, MAX_CROSS_KB_SEARCH)
              if (visibleIds.length === 0) throw denied('probe')
              return service.probeMulti(visibleIds, query, probeOptions)
            }
            const kbId = await readTarget(service, scope, requestedKb, 'probe')
            return service.probe(kbId, query, probeOptions)
          }
          case 'search': {
            const query = typeof input.query === 'string' ? input.query.trim() : ''
            const imageRaw = typeof input.image === 'string' ? input.image.trim() : ''
            const audioRaw = typeof input.audio === 'string' ? input.audio.trim() : ''
            if (imageRaw !== '' && audioRaw !== '') {
              throw new InvalidArgumentError('action=search accepts either image or audio, not both')
            }
            if (query === '' && imageRaw === '' && audioRaw === '') {
              throw new InvalidArgumentError('action=search requires query, image or audio')
            }
            const docFilter = {
              ...(input.folder === undefined ? {} : { folder: input.folder }),
              ...(input.kind === undefined ? {} : { kind: input.kind }),
              ...(input.tags === undefined ? {} : { tags: input.tags })
            }
            const finalize = async <T extends { hits: readonly KbSearchHit[] }>(
              result: T,
              nameById: ReadonlyMap<string, string> | undefined
            ) => {
              const hits: KbSearchHitView[] = result.hits.map((hit) =>
                slimSearchHit(hit, nameById?.get(hit.kbId))
              )
              const imageRefs = await enrichSearchHits(ctx, service, hits)
              const base = { ...result, hits, ...transcribeHintForHits(hits) }
              if (input.attach_media !== true || imageRefs.length === 0) return base
              if (!(await modelAccepts(ctx, call, 'image'))) return base
              const content = attachMediaContent(base, imageRefs)
              return content === undefined ? base : { ...base, content }
            }
            const requestedKb = typeof input.kb_id === 'string' ? input.kb_id.trim() : ''
            if (requestedKb === '') {
              const visible = (await readableCatalog(service, scope))
                .filter((kb) => kb.id.trim() !== '')
                .slice(0, MAX_CROSS_KB_SEARCH)
              if (visible.length === 0) throw denied('search')
              const queryImage = imageRaw === '' ? undefined : await resolveQueryImage(ctx, imageRaw, config)
              const queryAudio = audioRaw === '' ? undefined : await resolveQueryAudio(ctx, audioRaw, config)
              const queryField = query === '' ? {} : { query }
              const imageField = queryImage === undefined ? {} : { queryImage }
              const audioField = queryAudio === undefined ? {} : { queryAudio }
              const visibleIds = visible.map((kb) => kb.id.trim())
              const result = await service.searchMulti(visibleIds, {
                ...queryField,
                ...imageField,
                ...audioField,
                k: input.k,
                asOfDate: input.as_of_date,
                mode: input.mode,
                ...docFilter
              })
              if (result.searched_kb_ids.length === 0 && result.multimodal === undefined) throw denied('search')
              const nameById = new Map(visible.map((kb) => [kb.id.trim(), kb.name]))
              return finalize(result, nameById)
            }
            const kbId = await readTarget(service, scope, requestedKb, 'search')
            const queryImage = imageRaw === '' ? undefined : await resolveQueryImage(ctx, imageRaw, config)
            const queryAudio = audioRaw === '' ? undefined : await resolveQueryAudio(ctx, audioRaw, config)
            const queryField = query === '' ? {} : { query }
            const imageField = queryImage === undefined ? {} : { queryImage }
            const audioField = queryAudio === undefined ? {} : { queryAudio }
            const result = await service.search({
              kbId,
              ...queryField,
              ...imageField,
              ...audioField,
              k: input.k,
              asOfDate: input.as_of_date,
              mode: input.mode,
              ...docFilter
            })
            return finalize(result, undefined)
          }
          case 'list_docs': {
            const kbId = await readTarget(service, scope, input.kb_id, 'list_docs')
            const pageSize = Math.min(50, Math.max(1, Math.trunc(Number(input.limit ?? 20) || 20)))
            const page = Math.max(1, Math.trunc(Number(input.page ?? 1) || 1))
            const tags = input.tags ?? (input.tag === undefined ? undefined : [input.tag])
            const documents = await service.listDocumentViews(kbId, {
              ...(input.status === undefined ? {} : { status: input.status }),
              ...(input.keyword === undefined ? {} : { keyword: input.keyword }),
              ...(input.folder === undefined ? {} : { folder: input.folder }),
              ...(input.kind === undefined ? {} : { kind: input.kind }),
              ...(tags === undefined ? {} : { tags }),
              limit: pageSize,
              offset: (page - 1) * pageSize
            })
            return { kb_id: kbId, page, page_size: pageSize, count: documents.length, documents }
          }
          case 'list_folders': {
            const kbId = await readTarget(service, scope, input.kb_id, 'list_folders')
            return service.listFolders(kbId)
          }
          case 'backlinks': {
            const docId = typeof input.doc_id === 'string' ? input.doc_id.trim() : ''
            if (docId !== '') {
              const doc = await authorizedDoc(service, scope.readableKbs, docId, 'backlinks')
              return service.backlinks(doc.kb_id, { docId: doc.id })
            }
            const title = typeof input.title === 'string' && input.title.trim() !== ''
              ? input.title.trim()
              : (typeof input.query === 'string' ? input.query.trim() : '')
            if (title === '') throw new InvalidArgumentError('backlinks requires doc_id, title or query')
            const kbId = await readTarget(service, scope, input.kb_id, 'backlinks')
            return service.backlinks(kbId, { title })
          }
          case 'toc': {
            const doc = await authorizedDoc(service, scope.readableKbs, input.doc_id, 'toc')
            return (await service.toc(doc.id)) ?? { docId: doc.id, title: doc.title, toc: [] }
          }
          case 'view_media': {
            const docId =
              (typeof input.doc_id === 'string' ? input.doc_id.trim() : '') ||
              (typeof input.asset_id === 'string' ? input.asset_id.trim() : '')
            if (docId === '') throw new InvalidArgumentError('action=view_media requires doc_id')
            const doc = await authorizedDoc(service, scope.readableKbs, docId, 'view_media')
            if (doc.kind !== 'image' && doc.kind !== 'audio') {
              throw new InvalidArgumentError('action=view_media supports only image or audio documents')
            }
            return buildMediaView(ctx, call, service, doc)
          }
          case 'read': {
            const doc = await authorizedDoc(service, scope.readableKbs, input.doc_id, 'read')
            const result = await service.readDoc(doc.id, {
              ...(input.offset === undefined ? {} : { offset: input.offset }),
              ...(input.limit === undefined ? {} : { limit: input.limit }),
              ...(input.section === undefined ? {} : { section: input.section }),
              ...(input.query !== undefined && input.section === undefined ? { section: input.query } : {}),
              ...(input.around_chunk === undefined ? {} : { aroundChunk: input.around_chunk }),
              ...(input.window === undefined ? {} : { window: input.window })
            })
            if (result === undefined) throw denied('document not accessible')
            const needsTranscribe = result.needsTranscribe === true
            let docAssets: Promise<KbAssetRowView[]> | undefined
            const loadDocAssets = (): Promise<KbAssetRowView[]> => {
              docAssets ??= readDocAssets(service, doc)
              return docAssets
            }
            let response: object = result
            if (input.raw !== true && result.chunks.some((chunk) => chunk.content.includes(KB_IMG_TOKEN_MARKER))) {
              const assets = await loadDocAssets()
              const byId = new Map(assets.map((asset) => [asset.id, asset]))
              response = {
                ...result,
                chunks: result.chunks.map((chunk) =>
                  chunk.content.includes(KB_IMG_TOKEN_MARKER)
                    ? { ...chunk, content: renderReadableImageMarkers(chunk.content, byId) }
                    : chunk
                )
              }
            }
            if (needsTranscribe) response = { ...response, transcribe_hint: TRANSCRIBE_HINT }
            if (input.include_assets === true) {
              const assets = await loadDocAssets()
              response = {
                ...response,
                assets,
                ...(needsTranscribe ? { transcribe_hint: TRANSCRIBE_HINT } : transcribeHintForAssets(assets))
              }
            }
            if (input.include_media === true && (doc.kind === 'image' || doc.kind === 'audio')) {
              const media = await buildMediaView(ctx, call, service, doc)
              response = { ...response, ...media }
            }
            return response
          }
          case 'links': {
            const doc = await authorizedDoc(service, scope.readableKbs, input.doc_id, 'links')
            return (await service.links(doc.id)) ?? { docId: doc.id, links: [] }
          }
          case 'assets': {
            if (input.doc_id !== undefined && input.doc_id.trim() !== '') {
              const doc = await authorizedDoc(service, scope.readableKbs, input.doc_id, 'assets')
              const assets = await service.listAssets(doc.kb_id, doc.id)
              return { doc_id: doc.id, assets, ...transcribeHintForAssets(assets) }
            }
            const kbId = await readTarget(service, scope, input.kb_id, 'assets')
            const assets = await service.listAssets(kbId)
            return { kb_id: kbId, assets, ...transcribeHintForAssets(assets) }
          }
          default:
            throw new InvalidArgumentError(`unknown action: ${String(input.action)}`)
        }
      }
    })


  return readTool
}
