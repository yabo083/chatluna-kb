import { basename } from 'node:path'
import { Schema } from '@chatluna/schema'
import { defineTool } from '@chatluna/tool'
import { denied, InvalidArgumentError } from '../infra/policy/acl.ts'
import { MAX_UPLOAD_BYTES } from '../infra/security.ts'
import type { KbIngestResult } from '../types.ts'
import {
  allowedFilePath,
  decodeBase64Bytes,
  fetchZipUrl,
  isStorageRef,
  isZipName,
  isZipUrl,
  looksLikeZip,
  readAllowedFileBytes,
  readStorageRef,
  resolveImageInput,
  resolveImageList,
  resolveStorageAudioInput,
  resolveStoredFileName,
  resolveStoredMediaFileName
} from './media.ts'
import {
  authorizedDoc,
  prefixName,
  requiredString,
  scopeOf,
  writeTarget,
  type KbToolsDeps
} from './shared.ts'

const imageArg = Schema.object({
  filePath: Schema.string().description('Image path inside allowed media directories, storage://<id> attachment, or http(s) image URL.'),
  file_path: Schema.string().description('Alias of filePath.'),
  file: Schema.string().description('Alias of filePath (storage://<id>, allowed path or URL).'),
  base64: Schema.string().description('Image base64 payload, data:image/... URI, or storage://<id> attachment.'),
  url: Schema.string().description('http(s) image URL or storage://<id> attachment.'),
  caption: Schema.string().description('Optional caption.'),
  assetId: Schema.string().description('Optional asset id bound to the placeholder.'),
  asset_id: Schema.string().description('Alias of assetId.'),
  description: Schema.string().description('Optional image description.'),
  ocr_text: Schema.string().description('Optional OCR text extracted from the image.'),
  tags: Schema.array(Schema.string()).description('Optional image tags.')
})

const writeArgs = Schema.object({
  action: Schema.union([
    Schema.const('ingest_file').description('ingest a file inside allowed media directories; .zip archives import as a batch'),
    Schema.const('ingest_text').description('ingest Markdown/text content with optional images'),
    Schema.const('ingest_url').description('ingest an http(s) page or direct file URL'),
    Schema.const('ingest_image').description('ingest one or more pure image documents'),
    Schema.const('ingest_audio').description('ingest one audio document'),
    Schema.const('update_doc').description('replace a document title/content and optionally attach images'),
    Schema.const('append_doc').description('append content or a heading section, optionally with images'),
    Schema.const('update_meta').description('update document metadata including media description/transcript')
  ])
    .required()
    .description('Which write operation to run.'),
  kb_id: Schema.string().description('Knowledge base id or name.'),
  doc_id: Schema.string().description('Document id for update_doc/append_doc/update_meta.'),
  file: Schema.string().description('ingest_file/ingest_image/ingest_audio: filename/path inside an allowed directory, storage://<id> attachment, or http(s) URL (.zip imports as a batch).'),
  title: Schema.string().description('Document title (update_doc/update_meta: new title); for ingest_file .zip from base64, a title ending in .zip is used as the archive name.'),
  content: Schema.string().description(
    'ingest_text: document content (optional when images are provided); update_doc: new content (optional when images are provided; omit to keep existing content); append_doc: text to append (optional when images are provided). Body placement: [[kb-img:<assetId>]] references an existing or new asset, 1-based [[kb-img:1]]/[[kb-img:2]] placeholders are replaced by images[] in order, and unplaced images append to the end with a caption block.'
  ),
  base64: Schema.string().description('ingest_image/ingest_audio: base64 payload, data URI, or storage://<id> attachment; ingest_file: base64 .zip archive payload or storage://<id> attachment.'),
  images: Schema.array(imageArg).description(
    'Images for ingest_text / ingest_image / update_doc / append_doc; each accepts a source: storage://<id>, filePath/file_path/file, base64, or url (ingest_image requires a source). ingest_text/update_doc/append_doc also accept a same-KB image assetId alone to reuse an existing asset. Body placement: [[kb-img:<assetId>]] for an existing or new asset, or 1-based [[kb-img:1]]/[[kb-img:2]] placeholders replaced in images[] order; images not placed in the body are appended to the end with a caption block.'
  ),
  url: Schema.string().description('ingest_url / ingest_image / ingest_audio: http(s) URL or storage://<id> attachment; ingest_file: http(s) .zip archive URL or storage://<id> attachment.'),
  caption: Schema.string().description('Optional caption for image or audio documents.'),
  description: Schema.string().description('Image description for ingest_image/ingest_file/ingest_url, or document metadata for update_meta.'),
  ocr_text: Schema.string().description('OCR text for ingest_image/ingest_file/ingest_url, or image metadata for update_meta.'),
  transcript: Schema.string().description('Audio transcript for ingest_audio/ingest_file/ingest_url, or audio metadata for update_meta.'),
  summary: Schema.string().description('Audio summary for ingest_audio/ingest_file/ingest_url, or audio metadata for update_meta.'),
  section: Schema.string().description('append_doc: optional heading/section to append under.'),
  folder_path: Schema.string().description('Folder path for ingest or update_meta.'),
  tags: Schema.array(Schema.string()).description('Tag list for ingest or update_meta (empty clears on update_meta).'),
  on_duplicate: Schema.union([Schema.const('skip'), Schema.const('update')]).description(
    'ingest_text/ingest_file/ingest_url/ingest_audio: duplicate handling, default skip.'
  ),
  doc_date: Schema.string().description('Calendar anchor YYYY-MM-DD (optional; empty clears on update_meta).'),
  effective_from: Schema.string().description('Validity start YYYY-MM-DD (optional; empty clears on update_meta).'),
  effective_until: Schema.string().description('Validity end YYYY-MM-DD exclusive (optional; empty clears on update_meta).'),
  source_path: Schema.string().description('Optional source path metadata.')
})


export function buildWriteTool(deps: KbToolsDeps) {
  const { ctx, service, config } = deps
  const prefix = config.toolPrefix

  const writeTool = defineTool({
      name: prefixName(prefix, 'write'),
      description:
        'Add or edit private knowledge in a knowledge base the caller may write. All file/base64/url/images media fields accept storage://<id> chat attachments, allowed media-directory paths, http(s) URLs and base64/data URIs. action=ingest_file stores a file inside allowed media directories or a storage://<id> attachment and imports .zip archives as a batch preserving folder paths (returns {batch}); ingest_text stores Markdown/text with optional images (pure text, pure image or mixed; images accept storage://<id>); ingest_image stores one or more pure image documents (optional description/ocr_text/tags, also accepted per image; accepts storage://<id>); ingest_audio stores one audio document with optional transcript/summary (accepts storage://<id>); ingest_url imports an http(s) page or direct file URL; update_doc replaces a document title/content and can attach images; append_doc appends content or a section and can attach images; update_meta edits title/folder/tags/dates plus image/audio metadata (description/ocr_text/transcript/summary). Body image placement: use [[kb-img:<assetId>]] for an existing or new asset, or 1-based [[kb-img:1]]/[[kb-img:2]] placeholders which are replaced by images[] in order; images not placed in the body are appended to the end with their caption block. Duplicate content is reported as duplicate.',
      locales: {
        zh: {
          description:
            '往有写权限的知识库写入或编辑私人知识。所有 file/base64/url/images 媒体字段均支持 storage://<id> 会话附件（无需配置 mediaDir）、白名单目录路径、http(s) URL 与 base64/data URI。ingest_file 入库白名单目录内文件或 storage://<id> 附件，遇到 .zip 压缩包按目录路径批量导入并返回 {batch} 汇总；ingest_text 存 Markdown/文本及可选图片（纯文本、纯图或图文混排，图片支持 storage://<id> 等来源）；ingest_image 存入一张或多张纯图片，可带 description/ocr_text/tags（也支持逐图传入，支持 storage://<id>）；ingest_audio 存入一段音频及可选 transcript/summary（支持 storage://<id>）；ingest_url 导入网页或直链文件；update_doc 修改文档标题/正文并可附带图片；append_doc 追加正文或章节并可附带图片；update_meta 修改标题/目录/标签/日期，以及图片/音频元数据（description/ocr_text/transcript/summary）。正文图片定位：可用 [[kb-img:<assetId>]] 引用已有或新资源，或用从 1 开始的 [[kb-img:1]]/[[kb-img:2]] 占位符按 images[] 顺序替换；正文中未放置的图片会连同说明块追加到末尾。重复内容会报告 duplicate。'
        }
      },
      args: writeArgs,
      traits: { effect: 'write', deferred: true },
      async run(input, call) {
        const scope = await scopeOf(ctx, config, call)
        switch (input.action) {
          case 'ingest_text': {
            const kbId = await writeTarget(service, scope, input.kb_id, 'ingest_text')
            const images = await resolveImageList(input.images, config, ctx, true)
            const content = typeof input.content === 'string' ? input.content : ''
            if (content.trim() === '' && images.length === 0) {
              throw new InvalidArgumentError('ingest_text requires content or images')
            }
            const title = typeof input.title === 'string' ? input.title.trim() : ''
            return service.ingestText({
              kbId,
              title,
              content,
              ...(images.length === 0 ? {} : { images }),
              ...(input.source_path === undefined ? {} : { sourcePath: input.source_path }),
              ...(input.folder_path === undefined ? {} : { folderPath: input.folder_path }),
              ...(input.tags === undefined ? {} : { tags: input.tags }),
              ...(input.on_duplicate === undefined ? {} : { onDuplicate: input.on_duplicate }),
              ...(input.doc_date === undefined ? {} : { docDate: input.doc_date }),
              ...(input.effective_from === undefined ? {} : { effectiveFrom: input.effective_from }),
              ...(input.effective_until === undefined ? {} : { effectiveUntil: input.effective_until })
            })
          }
          case 'ingest_file': {
            const kbId = await writeTarget(service, scope, input.kb_id, 'ingest_file')
            const file = typeof input.file === 'string' ? input.file.trim() : ''
            const base64 = typeof input.base64 === 'string' ? input.base64.trim() : ''
            const url = typeof input.url === 'string' ? input.url.trim() : ''
            const zipOptions = {
              kbId,
              ...(input.folder_path === undefined ? {} : { folderPath: input.folder_path }),
              ...(input.on_duplicate === undefined ? {} : { onDuplicate: input.on_duplicate }),
              ...(input.doc_date === undefined ? {} : { docDate: input.doc_date }),
              ...(input.effective_from === undefined ? {} : { effectiveFrom: input.effective_from }),
              ...(input.effective_until === undefined ? {} : { effectiveUntil: input.effective_until })
            }
            const ingestStored = async (ref: string) => {
              const stored = await readStorageRef(ctx, ref, MAX_UPLOAD_BYTES)
              if (looksLikeZip(stored.bytes)) {
                const fileName = resolveStoredMediaFileName(stored.fileName, 'upload', 'zip', 'zip')
                const batch = await service.ingestZip({ ...zipOptions, fileName, bytes: stored.bytes })
                return { batch }
              }
              const fileName = resolveStoredFileName(stored.fileName, stored.bytes)
              return service.ingestFile({
                kbId,
                fileName,
                bytes: stored.bytes,
                ...(input.title === undefined ? {} : { title: input.title }),
                ...(input.caption === undefined ? {} : { caption: input.caption }),
                ...(input.source_path === undefined ? {} : { sourcePath: input.source_path }),
                ...(input.folder_path === undefined ? {} : { folderPath: input.folder_path }),
                ...(input.tags === undefined ? {} : { tags: input.tags }),
                ...(input.on_duplicate === undefined ? {} : { onDuplicate: input.on_duplicate }),
                ...(input.description === undefined ? {} : { description: input.description }),
                ...(input.ocr_text === undefined ? {} : { ocrText: input.ocr_text }),
                ...(input.transcript === undefined ? {} : { transcript: input.transcript }),
                ...(input.summary === undefined ? {} : { summary: input.summary }),
                ...(input.doc_date === undefined ? {} : { docDate: input.doc_date }),
                ...(input.effective_from === undefined ? {} : { effectiveFrom: input.effective_from }),
                ...(input.effective_until === undefined ? {} : { effectiveUntil: input.effective_until })
              })
            }
            if (file !== '') {
              if (isStorageRef(file)) return ingestStored(file)
              const allowed = allowedFilePath(file, config)
              if (isZipName(allowed.fileName)) {
                const bytes = await readAllowedFileBytes(allowed.root, allowed.relativePath)
                const batch = await service.ingestZip({ ...zipOptions, fileName: allowed.fileName, bytes })
                return { batch }
              }
              return service.ingestFilePath({
                kbId,
                fileName: allowed.fileName,
                filePath: allowed.relativePath,
                root: allowed.root,
                ...(input.title === undefined ? {} : { title: input.title }),
                ...(input.caption === undefined ? {} : { caption: input.caption }),
                sourcePath: allowed.relativePath,
                ...(input.folder_path === undefined ? {} : { folderPath: input.folder_path }),
                ...(input.tags === undefined ? {} : { tags: input.tags }),
                ...(input.on_duplicate === undefined ? {} : { onDuplicate: input.on_duplicate }),
                ...(input.description === undefined ? {} : { description: input.description }),
                ...(input.ocr_text === undefined ? {} : { ocrText: input.ocr_text }),
                ...(input.transcript === undefined ? {} : { transcript: input.transcript }),
                ...(input.summary === undefined ? {} : { summary: input.summary }),
                ...(input.doc_date === undefined ? {} : { docDate: input.doc_date }),
                ...(input.effective_from === undefined ? {} : { effectiveFrom: input.effective_from }),
                ...(input.effective_until === undefined ? {} : { effectiveUntil: input.effective_until })
              })
            }
            if (base64 !== '') {
              if (isStorageRef(base64)) return ingestStored(base64)
              const bytes = decodeBase64Bytes(base64)
              const title = typeof input.title === 'string' ? input.title.trim() : ''
              if (!looksLikeZip(bytes) && !isZipName(title)) {
                throw new InvalidArgumentError('action=ingest_file requires file')
              }
              const fileName = isZipName(title) ? basename(title) : 'upload.zip'
              const batch = await service.ingestZip({ ...zipOptions, fileName, bytes })
              return { batch }
            }
            if (url !== '') {
              if (isStorageRef(url)) return ingestStored(url)
              if (!isZipUrl(url)) throw new InvalidArgumentError('action=ingest_file requires file')
              const fetched = await fetchZipUrl(url)
              const batch = await service.ingestZip({ ...zipOptions, fileName: fetched.fileName, bytes: fetched.bytes })
              return { batch }
            }
            throw new InvalidArgumentError('action=ingest_file requires file')
          }
          case 'ingest_image': {
            const kbId = await writeTarget(service, scope, input.kb_id, 'ingest_image')
            const topDescription = typeof input.description === 'string' ? input.description : undefined
            const topOcrText = typeof input.ocr_text === 'string' ? input.ocr_text : undefined
            const images = await resolveImageList(input.images, config, ctx, false)
            if (images.length === 0) {
              const file = typeof input.file === 'string' ? input.file.trim() : ''
              const base64 = typeof input.base64 === 'string' ? input.base64.trim() : ''
              const url = typeof input.url === 'string' ? input.url.trim() : ''
              const caption = typeof input.caption === 'string' ? input.caption.trim() : ''
              if (file === '' && base64 === '' && url === '') {
                throw new InvalidArgumentError('ingest_image requires images, file, base64 or url')
              }
              images.push(
                await resolveImageInput(
                  {
                    ...(file === '' ? {} : { file }),
                    ...(base64 === '' ? {} : { base64 }),
                    ...(url === '' ? {} : { url }),
                    ...(caption === '' ? {} : { caption }),
                    ...(topDescription === undefined ? {} : { description: topDescription }),
                    ...(topOcrText === undefined ? {} : { ocr_text: topOcrText }),
                    ...(input.tags === undefined ? {} : { tags: input.tags })
                  },
                  0,
                  config,
                  ctx,
                  false
                )
              )
            }
            const results: KbIngestResult[] = []
            for (const image of images) {
              const caption = image.caption ?? (typeof input.caption === 'string' ? input.caption.trim() : '')
              const description = image.description ?? topDescription
              const ocrText = image.ocrText ?? topOcrText
              const tags = image.tags ?? input.tags
              results.push(
                await service.ingestImage({
                  kbId,
                  ...image,
                  ...(description === undefined ? {} : { description }),
                  ...(ocrText === undefined ? {} : { ocrText }),
                  ...(tags === undefined ? {} : { tags }),
                  ...(caption === '' ? {} : { caption }),
                  ...(input.title === undefined ? {} : { title: input.title }),
                  ...(input.source_path === undefined ? {} : { sourcePath: input.source_path }),
                  ...(input.folder_path === undefined ? {} : { folderPath: input.folder_path }),
                  ...(input.doc_date === undefined ? {} : { docDate: input.doc_date }),
                  ...(input.effective_from === undefined ? {} : { effectiveFrom: input.effective_from }),
                  ...(input.effective_until === undefined ? {} : { effectiveUntil: input.effective_until })
                })
              )
            }
            const first = results[0]
            if (results.length === 1 && first !== undefined) return { ...first, results }
            return { results }
          }
          case 'ingest_audio': {
            const kbId = await writeTarget(service, scope, input.kb_id, 'ingest_audio')
            const file = typeof input.file === 'string' ? input.file.trim() : ''
            const base64 = typeof input.base64 === 'string' ? input.base64.trim() : ''
            const url = typeof input.url === 'string' ? input.url.trim() : ''
            if (file === '' && base64 === '' && url === '') {
              throw new InvalidArgumentError('ingest_audio requires file, base64 or url')
            }
            let storageRef = ''
            if (isStorageRef(file)) storageRef = file
            else if (file === '' && isStorageRef(base64)) storageRef = base64
            else if (file === '' && base64 === '' && isStorageRef(url)) storageRef = url
            const storedAudio = storageRef === '' ? undefined : await resolveStorageAudioInput(ctx, storageRef)
            const allowed = storageRef !== '' || file === '' ? undefined : allowedFilePath(file, config)
            return service.ingestAudio({
              kbId,
              ...(storedAudio === undefined ? {} : { bytes: storedAudio.bytes, fileName: storedAudio.fileName }),
              ...(allowed === undefined
                ? {}
                : { filePath: allowed.relativePath, root: allowed.root, fileName: allowed.fileName }),
              ...(storedAudio === undefined && allowed === undefined && base64 !== '' ? { base64 } : {}),
              ...(storedAudio === undefined && allowed === undefined && url !== '' ? { url } : {}),
              ...(input.title === undefined ? {} : { title: input.title }),
              ...(input.caption === undefined ? {} : { caption: input.caption }),
              ...(input.transcript === undefined ? {} : { transcript: input.transcript }),
              ...(input.summary === undefined ? {} : { summary: input.summary }),
              ...(input.tags === undefined ? {} : { tags: input.tags }),
              ...(input.folder_path === undefined ? {} : { folderPath: input.folder_path }),
              ...(input.source_path === undefined ? {} : { sourcePath: input.source_path }),
              ...(input.on_duplicate === undefined ? {} : { onDuplicate: input.on_duplicate }),
              ...(input.doc_date === undefined ? {} : { docDate: input.doc_date }),
              ...(input.effective_from === undefined ? {} : { effectiveFrom: input.effective_from }),
              ...(input.effective_until === undefined ? {} : { effectiveUntil: input.effective_until })
            })
          }
          case 'ingest_url': {
            const kbId = await writeTarget(service, scope, input.kb_id, 'ingest_url')
            const url = requiredString('ingest_url', input.url, 'url')
            return service.ingestUrl({
              kbId,
              url,
              ...(input.title === undefined ? {} : { title: input.title }),
              ...(input.folder_path === undefined ? {} : { folderPath: input.folder_path }),
              ...(input.tags === undefined ? {} : { tags: input.tags }),
              ...(input.on_duplicate === undefined ? {} : { onDuplicate: input.on_duplicate }),
              ...(input.description === undefined ? {} : { description: input.description }),
              ...(input.ocr_text === undefined ? {} : { ocrText: input.ocr_text }),
              ...(input.transcript === undefined ? {} : { transcript: input.transcript }),
              ...(input.summary === undefined ? {} : { summary: input.summary }),
              ...(input.doc_date === undefined ? {} : { docDate: input.doc_date }),
              ...(input.effective_from === undefined ? {} : { effectiveFrom: input.effective_from }),
              ...(input.effective_until === undefined ? {} : { effectiveUntil: input.effective_until })
            })
          }
          case 'update_doc': {
            const doc = await authorizedDoc(service, scope.writableKbs, input.doc_id, 'update_doc')
            const images = await resolveImageList(input.images, config, ctx, true)
            const title = typeof input.title === 'string' ? input.title : undefined
            const content = typeof input.content === 'string' ? input.content : undefined
            if (title === undefined && content === undefined && images.length === 0) {
              throw new InvalidArgumentError('update_doc requires title, content or images')
            }
            const updated = await service.updateDoc({
              docId: doc.id,
              ...(title === undefined ? {} : { title }),
              ...(content === undefined ? {} : { content }),
              ...(images.length === 0 ? {} : { images })
            })
            if (updated === undefined) throw denied('document not accessible')
            return { ok: true, doc: service.docListView(updated) }
          }
          case 'append_doc': {
            const doc = await authorizedDoc(service, scope.writableKbs, input.doc_id, 'append_doc')
            const images = await resolveImageList(input.images, config, ctx, true)
            const content = typeof input.content === 'string' ? input.content : ''
            if (content.trim() === '' && images.length === 0) {
              throw new InvalidArgumentError('append_doc requires content or images')
            }
            const section = typeof input.section === 'string' ? input.section : undefined
            const updated = await service.appendDoc({
              docId: doc.id,
              content,
              ...(section === undefined ? {} : { section }),
              ...(images.length === 0 ? {} : { images })
            })
            if (updated === undefined) throw denied('document not accessible')
            return { ok: true, doc: service.docListView(updated) }
          }
          case 'update_meta': {
            const doc = await authorizedDoc(service, scope.writableKbs, input.doc_id, 'update_meta')
            const title = typeof input.title === 'string' ? input.title : undefined
            const folderPath = typeof input.folder_path === 'string' ? input.folder_path : undefined
            const tags = input.tags
            const docDate = typeof input.doc_date === 'string' ? input.doc_date : undefined
            const effectiveFrom = typeof input.effective_from === 'string' ? input.effective_from : undefined
            const effectiveUntil = typeof input.effective_until === 'string' ? input.effective_until : undefined
            const description = typeof input.description === 'string' ? input.description : undefined
            const ocrText = typeof input.ocr_text === 'string' ? input.ocr_text : undefined
            const transcript = typeof input.transcript === 'string' ? input.transcript : undefined
            const summary = typeof input.summary === 'string' ? input.summary : undefined
            if (
              title === undefined &&
              folderPath === undefined &&
              tags === undefined &&
              docDate === undefined &&
              effectiveFrom === undefined &&
              effectiveUntil === undefined &&
              description === undefined &&
              ocrText === undefined &&
              transcript === undefined &&
              summary === undefined
            ) {
              throw new InvalidArgumentError('update_meta requires at least one metadata field')
            }
            const updated = await service.updateMeta({
              docId: doc.id,
              ...(title === undefined ? {} : { title }),
              ...(folderPath === undefined ? {} : { folderPath }),
              ...(tags === undefined ? {} : { tags }),
              ...(docDate === undefined ? {} : { docDate }),
              ...(effectiveFrom === undefined ? {} : { effectiveFrom }),
              ...(effectiveUntil === undefined ? {} : { effectiveUntil }),
              ...(description === undefined ? {} : { description }),
              ...(ocrText === undefined ? {} : { ocrText }),
              ...(transcript === undefined ? {} : { transcript }),
              ...(summary === undefined ? {} : { summary })
            })
            if (updated === undefined) throw denied('document not accessible')
            return { ok: true, doc: service.docListView(updated) }
          }
          default:
            throw new InvalidArgumentError(`unknown action: ${String(input.action)}`)
        }
      }
    })


  return writeTool
}
