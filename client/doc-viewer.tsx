import * as React from 'react'
import {
  Alert,
  AlertDescription,
  Badge,
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
  Button,
  Card,
  CardContent,
  CardHeader,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Input,
  ScrollArea,
  Separator,
  Textarea,
  ToggleGroup,
  ToggleGroupItem,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from '@chatluna/ui-kit'
import { toast, useTranslate } from '@chatluna/ui-client/client'
import { useStored } from '@chatluna/ui-storage'
import {
  IconAlertTriangle,
  IconArrowLeft,
  IconBook,
  IconDownload,
  IconExternalLink,
  IconFolder,
  IconList,
  IconLoader2,
  IconPencil,
  IconPhoto,
  IconPin,
  IconRefresh,
  IconSparkles,
  IconTrash
} from '@tabler/icons-react'
import {
  fetchAssetBlobUrl,
  fetchDocument,
  fetchDocumentFileBlob,
  fetchEditableDocument,
  updateDocumentContent
} from './api.ts'
import { AudioDocumentPanel, ImageDocumentPanel, InlineAssetsPanel } from './doc-multimodal.tsx'
import {
  PdfOriginalViewer,
  PdfStatusNotice,
  PdfViewToggle,
  PdfVisionStatusBar,
  pdfErrorText,
  pdfStatusOf,
  useDocumentFileBlob,
  useVisionReparse,
  type PdfViewMode
} from './pdf-viewer.tsx'
import { StatusPill } from './document-views.tsx'
import { folderBreadcrumbs } from './folder-tree.tsx'
import {
  cleanHeadingTitle,
  isMarkdownFileName,
  MarkdownArticle,
  parseImageToken,
  type ImageSpec,
  type MarkdownInlineContext,
  type MarkdownSection
} from './doc-markdown.tsx'
import { formatBytes, formatInt, formatTime } from './format.ts'
import { friendlyErrorMessage } from './friendly-error.ts'
import type {
  KbAssetKind,
  KbChunkView,
  KbDocumentDetailView,
  KbDocumentListView,
  KbTocEntryView
} from './types.ts'

interface AssetSize {
  width: number
  height: number
}

interface AssetInfo {
  kind: KbAssetKind
  fileName: string
  alt: string
  width: number | null
  height: number | null
}

function imageAspectStyle(
  width: number | null | undefined,
  height: number | null | undefined
): React.CSSProperties | undefined {
  if (typeof width !== 'number' || typeof height !== 'number' || width <= 0 || height <= 0) {
    return undefined
  }
  return { aspectRatio: `${width}/${height}` }
}

function InlineAsset({
  kbId,
  assetId,
  alt,
  kind = 'image',
  fileName,
  width,
  height,
  spec
}: {
  kbId: string
  assetId: string
  alt: string
  kind?: KbAssetKind
  fileName?: string | undefined
  width?: number | null | undefined
  height?: number | null | undefined
  spec?: ImageSpec | undefined
}) {
  const t = useTranslate('kb')
  const [src, setSrc] = React.useState<string>()
  const [missing, setMissing] = React.useState(false)

  React.useEffect(() => {
    const controller = new AbortController()
    let active = true
    let objectUrl: string | undefined
    setSrc(undefined)
    setMissing(false)
    fetchAssetBlobUrl(kbId, assetId, controller.signal).then(
      (url) => {
        if (!active) {
          URL.revokeObjectURL(url)
          return
        }
        objectUrl = url
        setSrc(url)
      },
      () => {
        if (active) setMissing(true)
      }
    )
    return () => {
      active = false
      controller.abort()
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl)
    }
  }, [kbId, assetId])

  const altText = spec?.alt !== undefined && spec.alt !== '' ? spec.alt : alt
  const missingLabel =
    kind === 'audio'
      ? t('viewer.attachmentMissing', { name: fileName ?? assetId })
      : t('viewer.imageMissing')

  if (src !== undefined) {
    if (kind === 'audio') {
      return (
        <audio
          className="kb-inline-audio"
          controls
          preload="metadata"
          src={src}
          aria-label={altText === '' ? undefined : altText}
        />
      )
    }
    const specWidth = spec?.width
    const specHeight = spec?.height
    const style: React.CSSProperties = {}
    let attrWidth = width ?? undefined
    let attrHeight = height ?? undefined
    if (specWidth !== undefined && specHeight !== undefined) {
      attrWidth = specWidth
      attrHeight = specHeight
      style.maxWidth = `min(100%, ${specWidth}px)`
      style.aspectRatio = `${specWidth}/${specHeight}`
    } else if (specWidth !== undefined) {
      attrWidth = specWidth
      attrHeight = undefined
      style.maxWidth = `min(100%, ${specWidth}px)`
      const intrinsic = imageAspectStyle(width, height)
      if (intrinsic !== undefined) style.aspectRatio = String(intrinsic.aspectRatio)
    } else {
      const aspect = imageAspectStyle(width, height)
      if (aspect !== undefined) style.aspectRatio = String(aspect.aspectRatio)
    }
    return (
      <img
        className="kb-inline-img"
        src={src}
        alt={altText}
        loading="lazy"
        width={attrWidth}
        height={attrHeight}
        style={Object.keys(style).length === 0 ? undefined : style}
      />
    )
  }
  if (missing) {
    return (
      <span className="kb-inline-img-missing" title={missingLabel} aria-label={missingLabel}>
        {kind === 'audio' ? (
          <span>{missingLabel}</span>
        ) : (
          <>
            <IconPhoto size={13} aria-hidden="true" />
            <span>{missingLabel}</span>
          </>
        )}
      </span>
    )
  }
  return (
    <span className="kb-inline-img-loading" aria-hidden="true">
      …
    </span>
  )
}

function imageCaptionOf(metaJson: string): string {
  try {
    const parsed: unknown = JSON.parse(metaJson)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return ''
    const caption = Reflect.get(parsed, 'caption')
    if (typeof caption === 'string' && caption.trim() !== '') return caption.trim()
    const alt = Reflect.get(parsed, 'alt')
    return typeof alt === 'string' ? alt.trim() : ''
  } catch {
    return ''
  }
}

function ImageDocumentPreview({
  kbId,
  assetId,
  title,
  metaJson,
  description,
  width,
  height
}: {
  kbId: string
  assetId: string
  title: string
  metaJson: string
  description: string
  width?: number | null | undefined
  height?: number | null | undefined
}) {
  const t = useTranslate('kb')
  const [src, setSrc] = React.useState<string>()
  const [missing, setMissing] = React.useState(false)
  const caption = React.useMemo(() => imageCaptionOf(metaJson), [metaJson])

  React.useEffect(() => {
    const controller = new AbortController()
    let active = true
    let objectUrl: string | undefined
    setSrc(undefined)
    setMissing(false)
    fetchAssetBlobUrl(kbId, assetId, controller.signal).then(
      (url) => {
        if (!active) {
          URL.revokeObjectURL(url)
          return
        }
        objectUrl = url
        setSrc(url)
      },
      () => {
        if (active) setMissing(true)
      }
    )
    return () => {
      active = false
      controller.abort()
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl)
    }
  }, [kbId, assetId])

  if (missing) {
    return (
      <div className="kb-image-preview kb-image-preview--missing" role="status">
        <IconPhoto size={28} aria-hidden="true" />
        <span>{t('viewer.imageMissing')}</span>
      </div>
    )
  }
  if (src === undefined) {
    return (
      <div className="kb-image-preview kb-image-preview--loading" aria-busy="true">
        {t('common.loading')}
      </div>
    )
  }
  const trimmedDescription = description.trim()
  const altText = trimmedDescription !== '' ? trimmedDescription : caption || title
  return (
    <figure className="kb-image-preview">
      <img
        className="kb-image-preview-img"
        src={src}
        alt={altText}
        width={width ?? undefined}
        height={height ?? undefined}
        style={imageAspectStyle(width, height)}
      />
      {caption !== '' && <figcaption className="kb-image-preview-caption">{caption}</figcaption>}
    </figure>
  )
}

function wikiTargetOf(inner: string): { target: string; heading?: string; alias?: string } {
  const pipe = inner.indexOf('|')
  const left = (pipe === -1 ? inner : inner.slice(0, pipe)).trim()
  const alias = pipe === -1 ? '' : inner.slice(pipe + 1).trim()
  const hash = left.indexOf('#')
  const target = (hash === -1 ? left : left.slice(0, hash)).trim()
  const heading = hash === -1 ? '' : left.slice(hash + 1).trim()
  return {
    target,
    ...(heading === '' ? {} : { heading }),
    ...(alias === '' ? {} : { alias })
  }
}

const TOKEN = /\[\[kb-img:([^\n]+?)\]\]|\[\[([^\[\]\n]+)\]\]/gu

function ChunkContent({
  text,
  kbId,
  docIndex,
  assetAlt,
  assetSize,
  assetInfo,
  markdown,
  onOpenDoc
}: {
  text: string
  kbId: string
  docIndex: ReadonlyMap<string, string>
  assetAlt: ReadonlyMap<string, string>
  assetSize: ReadonlyMap<string, AssetSize>
  assetInfo: ReadonlyMap<string, AssetInfo>
  markdown: boolean
  onOpenDoc(docId: string): void
}) {
  const nodes: React.ReactNode[] = []
  let last = 0
  let key = 0
  for (const match of text.matchAll(TOKEN)) {
    const index = match.index ?? 0
    if (index > last) nodes.push(text.slice(last, index))
    if (match[1] !== undefined) {
      const parsed = parseImageToken(match[1])
      if (parsed === undefined) {
        nodes.push(match[0])
      } else {
        const assetId = parsed.assetId
        const size = assetSize.get(assetId)
        const info = assetInfo.get(assetId)
        nodes.push(
          <InlineAsset
            key={`img-${key}`}
            kbId={kbId}
            assetId={assetId}
            alt={assetAlt.get(assetId) ?? ''}
            kind={info?.kind ?? 'image'}
            fileName={info?.fileName}
            width={size?.width}
            height={size?.height}
            spec={parsed.spec}
          />
        )
      }
    } else if (!markdown) {
      nodes.push(match[0])
    } else {
      const parts = wikiTargetOf(match[2] ?? '')
      const resolved = docIndex.get(parts.target.toLowerCase())
      const label = parts.alias ?? parts.target
      nodes.push(
        <button
          key={`link-${key}`}
          type="button"
          className="kb-wiki-link"
          data-resolved={resolved === undefined ? 'false' : 'true'}
          title={parts.heading === undefined ? parts.target : `${parts.target}#${parts.heading}`}
          onClick={(event) => {
            event.stopPropagation()
            if (resolved !== undefined) onOpenDoc(resolved)
          }}
        >
          {label}
        </button>
      )
    }
    key += 1
    last = index + match[0].length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return <div className="kb-chunk-text">{nodes}</div>
}

function ChunkCard({
  chunk,
  kbId,
  docId,
  docIndex,
  assetAlt,
  assetSize,
  assetInfo,
  markdown,
  onOpenDoc
}: {
  chunk: KbChunkView
  kbId: string
  docId: string
  docIndex: ReadonlyMap<string, string>
  assetAlt: ReadonlyMap<string, string>
  assetSize: ReadonlyMap<string, AssetSize>
  assetInfo: ReadonlyMap<string, AssetInfo>
  markdown: boolean
  onOpenDoc(docId: string): void
}) {
  const t = useTranslate('kb')
  return (
    <Card
      size="sm"
      className="kb-chunk"
      id={`kb-chunk-${docId}-${chunk.chunk_index}`}
      data-chunk-index={chunk.chunk_index}
    >
      <CardHeader className="kb-chunk-head">
        <Badge variant="outline" className="kb-num">
          #{chunk.chunk_index}
        </Badge>
        <span className="kb-chunk-path">
          {chunk.heading_path === '' ? t('viewer.chunks') : chunk.heading_path}
        </span>
        {chunk.page_no !== null && (
          <Badge variant="outline" className="kb-num">
            {t('viewer.pages', { count: chunk.page_no })}
          </Badge>
        )}
        <span className="kb-num kb-chunk-chars">{t('doclist.chars', { count: chunk.char_count })}</span>
      </CardHeader>
      <Separator />
      <CardContent className="kb-chunk-body">
        {chunk.context_prefix !== '' && (
          <div className="kb-chunk-prefix">
            {t('viewer.context')}: {chunk.context_prefix}
          </div>
        )}
        <ChunkContent
          text={chunk.content}
          kbId={kbId}
          docIndex={docIndex}
          assetAlt={assetAlt}
          assetSize={assetSize}
          assetInfo={assetInfo}
          markdown={markdown}
          onOpenDoc={onOpenDoc}
        />
      </CardContent>
    </Card>
  )
}

interface TocEntryView {
  key: string
  title: string
  level: number
  chunkIndex: number
}

function normalizeToc(entries: readonly KbTocEntryView[]): TocEntryView[] {
  const seen = new Set<string>()
  const out: TocEntryView[] = []
  for (const entry of entries) {
    const title = cleanHeadingTitle(entry.title)
    if (title === '') continue
    const key = `${entry.start_chunk_index}:${entry.level}:${title}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ key, title, level: entry.level, chunkIndex: entry.start_chunk_index })
  }
  return out
}

function lastHeadingSegment(path: string): string {
  const segments = path.split('>')
  return (segments[segments.length - 1] ?? '').trim()
}

function startsWithHeading(markdown: string, title: string): boolean {
  const firstLine = markdown.split('\n').find((line) => line.trim() !== '') ?? ''
  const match = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(firstLine)
  if (match === null) return false
  return cleanHeadingTitle(match[2] ?? '') === title
}

function stripLeadingOverlap(previous: string, next: string): string {
  if (previous === '' || next === '') return next
  const maxSize = Math.min(previous.length, next.length, 240)
  for (let size = maxSize; size >= 12; size -= 1) {
    if (previous.endsWith(next.slice(0, size))) {
      return next.slice(size).replace(/^\s+/u, '')
    }
  }
  return next
}

function buildReadingSections(docId: string, chunks: readonly KbChunkView[]): MarkdownSection[] {
  const sections: MarkdownSection[] = []
  let previousPath = ''
  let previousContent = ''
  for (const chunk of chunks) {
    const path = chunk.heading_path.trim()
    const sameSection = path === previousPath
    const content = sameSection ? stripLeadingOverlap(previousContent, chunk.content) : chunk.content
    const rawTitle = chunk.section_title.trim() !== '' ? chunk.section_title : lastHeadingSegment(path)
    const title = cleanHeadingTitle(rawTitle)
    const level = chunk.heading_level > 0 ? Math.min(6, Math.max(1, chunk.heading_level)) : 0
    const heading =
      !sameSection && level > 0 && title !== '' && !startsWithHeading(content, title)
        ? { level, title }
        : undefined
    sections.push({
      key: String(chunk.chunk_index),
      anchorId: `kb-chunk-${docId}-${chunk.chunk_index}`,
      ...(heading === undefined ? {} : { heading }),
      markdown: content
    })
    previousPath = path
    previousContent = chunk.content
  }
  return sections
}

const READER_WIDTH_KEY = 'chatluna.kb.v3.readerWidth'
const TOC_PINNED_KEY = 'chatluna.kb.v3.tocPinned'
const DEFAULT_READER_WIDTH = 760
const MIN_READER_WIDTH = 420

function parseStoredBoolean(value: unknown): boolean {
  return value === true || value === 'true' || value === 1 || value === '1'
}

function parseStoredReaderWidth(value: unknown): number {
  const raw = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  if (!Number.isFinite(raw)) return DEFAULT_READER_WIDTH
  return Math.min(2400, Math.max(MIN_READER_WIDTH, Math.round(raw)))
}

function openBlankPopup(): Window | null {
  try {
    return window.open('about:blank', '_blank')
  } catch {
    return null
  }
}

function closePopupQuietly(win: Window): void {
  try {
    win.close()
  } catch {
    // Closing an already-closed or detached popup is best-effort.
  }
}

function navigatePopup(win: Window, url: string): boolean {
  try {
    // Sever the opener before navigating so the new tab never exposes this window.
    win.opener = null
    win.location.href = url
    return true
  } catch {
    closePopupQuietly(win)
    return false
  }
}

function openAnchorFallback(url: string, fileName: string, download: boolean): void {
  try {
    const anchor = document.createElement('a')
    anchor.href = url
    if (download) {
      anchor.download = fileName
    } else {
      anchor.target = '_blank'
      anchor.rel = 'noopener noreferrer'
    }
    anchor.style.display = 'none'
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
  } catch {
    // The caller surfaces a popup-blocked notice when no fallback is possible.
  }
}

function triggerAnchorDownload(url: string, fileName: string): void {
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  anchor.rel = 'noopener'
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
}

export function DocViewer({
  kbId,
  docId,
  docs,
  reloadKey,
  devMode,
  reparsingIds,
  onBack,
  onOpenDoc,
  onOpenFolder,
  onReparse,
  onDelete,
  onMutated
}: {
  kbId: string
  docId: string
  docs: readonly KbDocumentListView[]
  reloadKey: number
  devMode: boolean
  reparsingIds: ReadonlySet<string>
  onBack(): void
  onOpenDoc(docId: string): void
  onOpenFolder?: (path: string) => void
  onReparse(docId: string): void
  onDelete(docId: string, title?: string): void
  onMutated(): void
}) {
  const t = useTranslate('kb')
  const [detail, setDetail] = React.useState<KbDocumentDetailView>()
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string>()
  const [chunkView, setChunkView] = React.useState(false)
  const [tocPinned, setTocPinned] = useStored<boolean>(TOC_PINNED_KEY, parseStoredBoolean)
  const [tocOpen, setTocOpen] = React.useState(false)
  const [storedReaderWidth, setStoredReaderWidth] = useStored<number>(READER_WIDTH_KEY, parseStoredReaderWidth)
  const [previewWidth, setPreviewWidth] = React.useState<number>()
  const [draggingSide, setDraggingSide] = React.useState<'left' | 'right' | null>(null)
  const dragRef = React.useRef<
    { side: 'left' | 'right'; startX: number; startWidth: number; latestWidth: number } | null
  >(null)
  const measureRef = React.useRef<HTMLDivElement>(null)
  const [availableWidth, setAvailableWidth] = React.useState(0)
  const [editing, setEditing] = React.useState(false)
  const [editLoading, setEditLoading] = React.useState(false)
  const [editTitle, setEditTitle] = React.useState('')
  const [editContent, setEditContent] = React.useState('')
  const [saving, setSaving] = React.useState(false)
  const [editError, setEditError] = React.useState<string>()
  const baselineRef = React.useRef({ title: '', content: '' })
  const saveRef = React.useRef<() => void>(() => undefined)
  const [pdfView, setPdfView] = React.useState<PdfViewMode>('original')
  const [pdfNotice, setPdfNotice] = React.useState<string | undefined>()
  const [downloadingPdf, setDownloadingPdf] = React.useState(false)
  const [openingPdf, setOpeningPdf] = React.useState(false)
  const [pdfActionError, setPdfActionError] = React.useState<string | undefined>()
  const aliveRef = React.useRef(true)
  const tempUrlsRef = React.useRef<Map<string, number>>(new Map())
  const pendingFetchesRef = React.useRef<Set<AbortController>>(new Set())

  React.useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError(undefined)
    fetchDocument(docId, { signal: controller.signal }).then(
      (data) => {
        if (controller.signal.aborted) return
        setDetail(data)
        setLoading(false)
      },
      (reason: unknown) => {
        if (controller.signal.aborted) return
        setError(friendlyErrorMessage(reason, t))
        setLoading(false)
      }
    )
    return () => controller.abort()
  }, [docId, reloadKey])

  React.useEffect(() => {
    if (tocPinned) setTocOpen(true)
  }, [tocPinned])

  const assetInfoById = React.useMemo(() => {
    const map = new Map<string, AssetInfo>()
    for (const ref of detail?.assetRefs ?? []) {
      if (map.has(ref.id)) continue
      const caption = ref.caption.trim()
      map.set(ref.id, {
        kind: ref.kind ?? 'image',
        fileName: ref.fileName,
        alt: caption !== '' ? caption : ref.fileName.trim(),
        width: ref.width,
        height: ref.height
      })
    }
    for (const asset of detail?.assets ?? []) {
      const description = asset.description.trim()
      const caption = asset.caption.trim()
      const kind = asset.kind ?? 'image'
      const alt =
        description !== '' ? description : caption !== '' ? caption : kind === 'audio' ? asset.fileName : ''
      map.set(asset.id, {
        kind,
        fileName: asset.fileName,
        alt,
        width: asset.width,
        height: asset.height
      })
    }
    return map
  }, [detail])

  const assetAltById = React.useMemo(() => {
    const map = new Map<string, string>()
    for (const [id, info] of assetInfoById) {
      if (info.alt !== '') map.set(id, info.alt)
    }
    return map
  }, [assetInfoById])

  const assetSizeById = React.useMemo(() => {
    const map = new Map<string, AssetSize>()
    for (const [id, info] of assetInfoById) {
      if (info.width !== null && info.height !== null && info.width > 0 && info.height > 0) {
        map.set(id, { width: info.width, height: info.height })
      }
    }
    return map
  }, [assetInfoById])

  const docIndex = React.useMemo(() => {
    const map = new Map<string, string>()
    for (const doc of docs) {
      map.set(doc.id.toLowerCase(), doc.id)
      map.set(doc.title.trim().toLowerCase(), doc.id)
      map.set(doc.fileName.trim().toLowerCase(), doc.id)
    }
    for (const link of detail?.links ?? []) {
      if (link.resolvedDocId !== undefined) {
        map.set(link.target.toLowerCase(), link.resolvedDocId)
      }
    }
    return map
  }, [detail, docs])

  const listDoc = docs.find((doc) => doc.id === docId)
  const markdownDoc = isMarkdownFileName(
    detail?.doc.file_name ?? listDoc?.fileName ?? '',
    detail?.doc.mime ?? listDoc?.mime ?? ''
  )
  const title = detail?.doc.title ?? listDoc?.title ?? t('common.loading')
  const kind = detail?.doc.kind ?? listDoc?.kind
  const status = listDoc?.status ?? detail?.doc.status
  const byteSize = detail?.doc.byte_size ?? listDoc?.byteSize
  const updatedAt = detail?.doc.updated_at ?? listDoc?.updatedAt
  const chunkCount = detail?.doc.chunk_count ?? listDoc?.chunkCount
  const charCount = detail?.doc.char_count ?? listDoc?.charCount
  const folderPath = detail?.doc.folder_path ?? listDoc?.folderPath ?? ''
  const folderCrumbs = React.useMemo(() => folderBreadcrumbs(folderPath), [folderPath])
  const targetDocId = detail?.doc.id ?? docId
  const toc = React.useMemo(() => normalizeToc(detail?.toc ?? []), [detail])
  const readingSections = React.useMemo(
    () => buildReadingSections(targetDocId, detail?.chunks ?? []),
    [targetDocId, detail]
  )
  const isPdfDocument = detail !== undefined && detail.doc.kind === 'pdf'
  const effectivePdfView: PdfViewMode = isPdfDocument
    ? pdfView === 'chunks' && !devMode
      ? 'parsed'
      : pdfView
    : 'parsed'
  const isOriginalPdfView = isPdfDocument && !editing && effectivePdfView === 'original'
  const pdfFileName = detail?.doc.file_name ?? listDoc?.fileName ?? ''
  const downloadFileName = pdfFileName !== '' ? pdfFileName : 'document.pdf'
  const vision = useVisionReparse(targetDocId, () => {
    setPdfNotice(undefined)
    setPdfActionError(undefined)
    setPdfView((current) => (current === 'original' ? 'parsed' : current))
    onMutated()
  })
  const pdfBlob = useDocumentFileBlob(kbId, targetDocId, isOriginalPdfView)

  React.useEffect(() => {
    setPdfView('original')
    setPdfNotice(undefined)
    setPdfActionError(undefined)
    setDownloadingPdf(false)
    setOpeningPdf(false)
  }, [docId])

  React.useEffect(() => {
    if (!devMode && pdfView === 'chunks') setPdfView('parsed')
  }, [devMode, pdfView])

  React.useEffect(() => {
    if (!isPdfDocument || pdfView !== 'original' || pdfBlob.error === undefined) return
    setPdfNotice(pdfStatusOf(pdfBlob.error) === 404 ? t('pdf.missingNotice') : t('pdf.loadFailedNotice'))
    setPdfView('parsed')
  }, [isPdfDocument, pdfView, pdfBlob.error, t])

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      for (const controller of pendingFetchesRef.current) controller.abort()
      pendingFetchesRef.current.clear()
      for (const [url, timer] of tempUrlsRef.current) {
        window.clearTimeout(timer)
        URL.revokeObjectURL(url)
      }
      tempUrlsRef.current.clear()
    }
  }, [docId])

  const storageMissing = (detail?.doc.storage_id ?? listDoc?.storageId) === ''
  const reparsing = reparsingIds.has(targetDocId)
  const busyParsing = reparsing || status === 'processing' || status === 'pending'
  const reparseDisabled = detail === undefined || storageMissing
  const canEditKind = kind !== 'image' && kind !== 'audio'
  const editDirty = editing && (editTitle !== baselineRef.current.title || editContent !== baselineRef.current.content)

  React.useEffect(() => {
    const element = measureRef.current
    if (element === null) return
    const update = () => setAvailableWidth(Math.floor(element.clientWidth))
    update()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', update)
      return () => window.removeEventListener('resize', update)
    }
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [detail, editing])

  const openToc = () => {
    setTocOpen(true)
  }

  const closeToc = () => {
    if (!tocPinned) setTocOpen(false)
  }

  const toggleTocPin = () => {
    const next = !tocPinned
    setTocPinned(next)
    setTocOpen(next)
  }

  const clampReaderWidth = (value: number): number => {
    const max = availableWidth > 0 ? availableWidth : 2400
    const min = Math.min(MIN_READER_WIDTH, max)
    const numeric = Number.isFinite(value) ? value : DEFAULT_READER_WIDTH
    return Math.round(Math.min(max, Math.max(min, numeric)))
  }
  const effectiveWidth = clampReaderWidth(previewWidth ?? storedReaderWidth)
  const readerWidthStyle = { width: `${effectiveWidth}px`, maxWidth: '100%' }

  const startResize = (side: 'left' | 'right') => (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    const startWidth = effectiveWidth
    dragRef.current = { side, startX: event.clientX, startWidth, latestWidth: startWidth }
    setDraggingSide(side)
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Pointer capture is best-effort across browsers.
    }
  }

  const moveResize = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (drag === null) return
    const dx = event.clientX - drag.startX
    const delta = drag.side === 'right' ? dx * 2 : -dx * 2
    const next = clampReaderWidth(drag.startWidth + delta)
    drag.latestWidth = next
    setPreviewWidth(next)
  }

  const finishResize = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (drag === null) return
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      // Ignore when capture was already released.
    }
    dragRef.current = null
    setDraggingSide(null)
    setStoredReaderWidth(clampReaderWidth(drag.latestWidth))
    setPreviewWidth(undefined)
  }

  const resetReaderWidth = (event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    dragRef.current = null
    setDraggingSide(null)
    setPreviewWidth(undefined)
    setStoredReaderWidth(DEFAULT_READER_WIDTH)
  }

  const beginEdit = () => {
    if (editLoading || saving || editing) return
    setEditLoading(true)
    setEditError(undefined)
    fetchEditableDocument(targetDocId).then(
      (data) => {
        if (!data.editable) {
          toast.error(t('viewer.editHint'))
          return
        }
        const initialTitle = data.title
        baselineRef.current = { title: initialTitle, content: data.content }
        setEditTitle(initialTitle)
        setEditContent(data.content)
        if (detail?.doc.kind === 'pdf') setPdfView('parsed')
        setEditing(true)
      },
      (reason: unknown) => {
        const message = friendlyErrorMessage(reason, t)
        setEditError(message)
        toast.error(message)
      }
    ).finally(() => setEditLoading(false))
  }

  const cancelEdit = () => {
    if (saving) return
    if (editDirty && !window.confirm(t('viewer.unsavedConfirm'))) return
    setEditing(false)
    setEditError(undefined)
  }

  const saveEdit = () => {
    if (saving || !editing) return
    const nextTitle = editTitle.trim()
    if (nextTitle === '') {
      setEditError(t('viewer.titleRequired'))
      return
    }
    if (editContent.trim() === '') {
      setEditError(t('viewer.contentRequired'))
      return
    }
    setSaving(true)
    setEditError(undefined)
    updateDocumentContent(targetDocId, { title: nextTitle, content: editContent }).then(
      (result) => {
        baselineRef.current = { title: nextTitle, content: editContent }
        setEditing(false)
        setDetail((previous) => previous === undefined
          ? previous
          : {
              ...previous,
              doc: {
                ...previous.doc,
                title: result.doc.title,
                status: result.doc.status,
                error_message: result.doc.errorMessage,
                chunk_count: result.doc.chunkCount,
                char_count: result.doc.charCount,
                updated_at: result.doc.updatedAt
              }
            })
        toast.success(t('toast.saved'))
        onMutated()
      },
      (reason: unknown) => {
        const message = friendlyErrorMessage(reason, t)
        setEditError(message)
        toast.error(message)
      }
    ).finally(() => setSaving(false))
  }
  saveRef.current = saveEdit

  React.useEffect(() => {
    if (!editing) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        saveRef.current()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [editing])

  React.useEffect(() => {
    if (!editing || !editDirty) return
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => window.removeEventListener('beforeunload', handleBeforeUnload)
  }, [editing, editDirty])

  const inlineContext = React.useMemo<MarkdownInlineContext>(
    () => ({
      renderImage: (assetId: string, spec?: ImageSpec) => {
        const info = assetInfoById.get(assetId)
        return (
          <InlineAsset
            kbId={kbId}
            assetId={assetId}
            alt={assetAltById.get(assetId) ?? ''}
            kind={info?.kind ?? 'image'}
            fileName={info?.fileName}
            width={info?.width}
            height={info?.height}
            spec={spec}
          />
        )
      },
      renderWikiLink: (target: string, heading: string, alias: string) => {
        const resolved = docIndex.get(target.toLowerCase())
        const label = alias !== '' ? alias : target !== '' ? target : heading
        return (
          <button
            type="button"
            className="kb-wiki-link"
            data-resolved={resolved === undefined ? 'false' : 'true'}
            title={heading !== '' ? `${target}#${heading}` : target}
            onClick={(event) => {
              event.stopPropagation()
              if (resolved !== undefined) onOpenDoc(resolved)
            }}
          >
            {label === '' ? t('doclist.title') : label}
          </button>
        )
      }
    }),
    [kbId, docIndex, assetAltById, assetInfoById, onOpenDoc, t]
  )

  const scrollToChunk = (chunkIndex: number) => {
    const element = document.getElementById(`kb-chunk-${targetDocId}-${chunkIndex}`)
    element?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const selectPdfView = (next: PdfViewMode) => {
    if (next === 'original') setPdfNotice(undefined)
    setPdfActionError(undefined)
    setPdfView(next)
  }

  const retryOriginalPdf = () => {
    setPdfNotice(undefined)
    setPdfActionError(undefined)
    setPdfView('original')
  }

  const keepTempUrl = (url: string, lifetimeMs: number) => {
    const previous = tempUrlsRef.current.get(url)
    if (previous !== undefined) window.clearTimeout(previous)
    const timer = window.setTimeout(() => {
      tempUrlsRef.current.delete(url)
      URL.revokeObjectURL(url)
    }, lifetimeMs)
    tempUrlsRef.current.set(url, timer)
  }

  const downloadOriginalPdf = () => {
    if (downloadingPdf || pdfBlob.loading) return
    setPdfActionError(undefined)
    if (pdfBlob.url !== undefined) {
      triggerAnchorDownload(pdfBlob.url, downloadFileName)
      return
    }
    const controller = new AbortController()
    pendingFetchesRef.current.add(controller)
    setDownloadingPdf(true)
    fetchDocumentFileBlob(kbId, targetDocId, { signal: controller.signal }).then(
      (blob) => {
        if (!aliveRef.current) return
        const url = URL.createObjectURL(blob)
        keepTempUrl(url, 5000)
        triggerAnchorDownload(url, downloadFileName)
      },
      (reason: unknown) => {
        if (controller.signal.aborted) return
        const message = t('pdf.downloadFailed', { message: pdfErrorText(reason, t) })
        setPdfActionError(message)
        toast.error(message)
      }
    ).finally(() => {
      pendingFetchesRef.current.delete(controller)
      if (aliveRef.current) setDownloadingPdf(false)
    })
  }

  const reportPopupBlocked = () => {
    const message = t('pdf.popupBlocked')
    setPdfActionError(message)
    toast.error(message)
  }

  const openOriginalPdfInNewTab = () => {
    if (openingPdf || pdfBlob.loading) return
    setPdfActionError(undefined)
    // Open the tab synchronously inside the click gesture so popup blockers are
    // reported reliably (window.open with noopener returns null even on success).
    const win = openBlankPopup()
    if (win === null) {
      reportPopupBlocked()
      if (pdfBlob.url !== undefined) openAnchorFallback(pdfBlob.url, downloadFileName, false)
      return
    }
    if (pdfBlob.url !== undefined) {
      if (!navigatePopup(win, pdfBlob.url)) {
        reportPopupBlocked()
        openAnchorFallback(pdfBlob.url, downloadFileName, false)
      }
      return
    }
    const controller = new AbortController()
    pendingFetchesRef.current.add(controller)
    setOpeningPdf(true)
    fetchDocumentFileBlob(kbId, targetDocId, { signal: controller.signal }).then(
      (blob) => {
        if (!aliveRef.current) {
          closePopupQuietly(win)
          return
        }
        if (win.closed) return
        const url = URL.createObjectURL(blob)
        if (!navigatePopup(win, url)) {
          URL.revokeObjectURL(url)
          reportPopupBlocked()
          return
        }
        keepTempUrl(url, 60_000)
      },
      (reason: unknown) => {
        closePopupQuietly(win)
        if (controller.signal.aborted) return
        const message = t('pdf.openFailed', { message: pdfErrorText(reason, t) })
        setPdfActionError(message)
        toast.error(message)
      }
    ).finally(() => {
      pendingFetchesRef.current.delete(controller)
      if (aliveRef.current) setOpeningPdf(false)
    })
  }

  const handleBack = () => {
    if (editing && editDirty && !window.confirm(t('viewer.unsavedConfirm'))) return
    onBack()
  }

  const renderHandles = () => (
    <>
      <div
        className="kb-width-handle kb-width-handle--left"
        role="separator"
        aria-orientation="vertical"
        aria-label={t('viewer.readerWidth')}
        aria-valuenow={effectiveWidth}
        aria-valuemin={MIN_READER_WIDTH}
        aria-valuemax={availableWidth > 0 ? availableWidth : 2400}
        title={t('viewer.resizeHint')}
        onPointerDown={startResize('left')}
        onPointerMove={moveResize}
        onPointerUp={finishResize}
        onPointerCancel={finishResize}
        onDoubleClick={resetReaderWidth}
      />
      <div
        className="kb-width-handle kb-width-handle--right"
        role="separator"
        aria-orientation="vertical"
        aria-label={t('viewer.readerWidth')}
        aria-valuenow={effectiveWidth}
        aria-valuemin={MIN_READER_WIDTH}
        aria-valuemax={availableWidth > 0 ? availableWidth : 2400}
        title={t('viewer.resizeHint')}
        onPointerDown={startResize('right')}
        onPointerMove={moveResize}
        onPointerUp={finishResize}
        onPointerCancel={finishResize}
        onDoubleClick={resetReaderWidth}
      />
    </>
  )

  const isImageDocument = detail !== undefined && detail.doc.kind === 'image'
  const isAudioDocument = detail !== undefined && detail.doc.kind === 'audio'
  const isMultimodalDocument = isImageDocument || isAudioDocument
  const showTocFloat =
    error === undefined &&
    detail !== undefined &&
    !isMultimodalDocument &&
    !editing &&
    !isOriginalPdfView &&
    toc.length > 0

  const facts: React.ReactNode[] = []
  if (kind !== undefined) {
    facts.push(
      <Badge variant="outline">
        {t(`kind.${kind}`)}
      </Badge>
    )
  }
  if (status !== undefined && status !== 'completed') facts.push(<StatusPill status={status} />)
  if (isPdfDocument && pdfFileName !== '' && pdfFileName !== title) {
    facts.push(
      <span className="kb-fact kb-reader-filename" title={pdfFileName}>
        {pdfFileName}
      </span>
    )
  }
  if (folderPath !== '') {
    facts.push(
      <Breadcrumb className="kb-fact kb-reader-folder" title={folderPath}>
        <IconFolder size={12} aria-hidden="true" className="kb-reader-folder-icon" />
        <BreadcrumbList className="kb-reader-folder-crumbs">
          {folderCrumbs.map((crumb, index) => {
            const last = index === folderCrumbs.length - 1
            return (
              <React.Fragment key={crumb.path}>
                <BreadcrumbItem>
                  {last ? (
                    <BreadcrumbPage className="kb-reader-folder-text">{crumb.name}</BreadcrumbPage>
                  ) : onOpenFolder === undefined ? (
                    <span className="kb-reader-folder-text">{crumb.name}</span>
                  ) : (
                    <BreadcrumbLink
                      className="kb-reader-folder-crumb"
                      title={crumb.path}
                      render={<button type="button" onClick={() => onOpenFolder(crumb.path)} />}
                    >
                      {crumb.name}
                    </BreadcrumbLink>
                  )}
                </BreadcrumbItem>
                {!last && <BreadcrumbSeparator className="kb-reader-folder-sep" />}
              </React.Fragment>
            )
          })}
        </BreadcrumbList>
      </Breadcrumb>
    )
  }
  if (byteSize !== undefined && byteSize > 0) {
    facts.push(<span className="kb-fact kb-num">{formatBytes(byteSize)}</span>)
  }
  if (updatedAt !== undefined && updatedAt > 0) {
    facts.push(
      <span className="kb-fact kb-num">
        {t('doclist.updated', { time: formatTime(updatedAt) })}
      </span>
    )
  }
  if (chunkCount !== undefined) {
    facts.push(
      <span className="kb-fact kb-num">
        {t('doclist.chunks', { count: formatInt(chunkCount) })}
      </span>
    )
  }
  if (charCount !== undefined) {
    facts.push(
      <span className="kb-fact kb-num">
        {t('doclist.chars', { count: formatInt(charCount) })}
      </span>
    )
  }

  return (
    <div className={draggingSide !== null ? 'kb-reader kb-reader--resizing' : 'kb-reader'}>
      <header className="kb-reader-head">
        <div className="kb-reader-main kb-content-frame">
          <div className="kb-reader-title-line">
            <Button
              variant="ghost"
              size="sm"
              className="kb-reader-back"
              aria-label={t('viewer.back')}
              title={t('viewer.back')}
              onClick={handleBack}
            >
              <IconArrowLeft size={15} aria-hidden="true" />
            </Button>
            <div className="kb-reader-heading">
              <h2 className="kb-reader-title" title={title}>
                {title}
              </h2>
              {facts.length > 0 && (
                <div className="kb-workbench-facts kb-reader-facts">
                  {facts.map((fact, index) => (
                    <React.Fragment key={index}>
                      {index > 0 && (
                        <span className="kb-fact-sep" aria-hidden="true">
                          ·
                        </span>
                      )}
                      {fact}
                    </React.Fragment>
                  ))}
                </div>
              )}
            </div>
          </div>
          <div className="kb-reader-actions">
            {editing && (
              <>
                <Button type="button" variant="outline" size="sm" disabled={saving} onClick={cancelEdit}>
                  {t('actions.cancel')}
                </Button>
                <Button type="button" size="sm" disabled={saving} onClick={saveEdit}>
                  {saving ? t('actions.saving') : t('actions.save')}
                </Button>
              </>
            )}
            {isPdfDocument && !editing && (
              <PdfViewToggle
                view={effectivePdfView}
                devMode={devMode}
                disabled={saving}
                onChange={selectPdfView}
              />
            )}
            {isPdfDocument && !editing && (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="kb-reader-action"
                  aria-label={t('pdf.download')}
                  title={t('pdf.download')}
                  disabled={downloadingPdf || pdfBlob.loading}
                  onClick={downloadOriginalPdf}
                >
                  {downloadingPdf ? (
                    <IconLoader2 size={15} className="kb-spin" aria-hidden="true" />
                  ) : (
                    <IconDownload size={15} aria-hidden="true" />
                  )}
                  <span className="kb-reader-action-label">
                    {downloadingPdf ? t('pdf.downloading') : t('pdf.download')}
                  </span>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="kb-reader-action"
                  aria-label={t('pdf.openInNewTab')}
                  title={t('pdf.openInNewTab')}
                  disabled={openingPdf || pdfBlob.loading}
                  onClick={openOriginalPdfInNewTab}
                >
                  {openingPdf ? (
                    <IconLoader2 size={15} className="kb-spin" aria-hidden="true" />
                  ) : (
                    <IconExternalLink size={15} aria-hidden="true" />
                  )}
                  <span className="kb-reader-action-label">
                    {openingPdf ? t('pdf.opening') : t('pdf.openInNewTab')}
                  </span>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="kb-reader-action"
                  aria-label={t('pdf.visionReparse')}
                  title={t('pdf.visionReparse')}
                  disabled={vision.active || busyParsing}
                  onClick={vision.start}
                >
                  {vision.active ? (
                    <IconLoader2 size={15} className="kb-spin" aria-hidden="true" />
                  ) : (
                    <IconSparkles size={15} aria-hidden="true" />
                  )}
                  <span className="kb-reader-action-label">
                    {vision.active ? t('pdf.visionReparsing') : t('pdf.visionReparse')}
                  </span>
                </Button>
              </>
            )}
            {devMode && !isMultimodalDocument && !isPdfDocument && !editing && (
              <ToggleGroup
                className="kb-view-toggle"
                aria-label={t('viewer.viewToggle')}
                size="sm"
                spacing={0}
                variant="outline"
                value={[chunkView ? 'chunks' : 'reading']}
                onValueChange={(next) => {
                  const picked = next[0]
                  if (picked === 'reading') setChunkView(false)
                  else if (picked === 'chunks') setChunkView(true)
                }}
              >
                <ToggleGroupItem
                  value="reading"
                  aria-label={t('viewer.readingView')}
                  disabled={saving}
                >
                  <IconBook size={15} aria-hidden="true" />
                  <span className="kb-view-toggle-label">{t('viewer.readingView')}</span>
                </ToggleGroupItem>
                <ToggleGroupItem
                  value="chunks"
                  aria-label={t('viewer.chunkView')}
                  disabled={saving}
                >
                  <IconList size={15} aria-hidden="true" />
                  <span className="kb-view-toggle-label">{t('viewer.chunkView')}</span>
                </ToggleGroupItem>
              </ToggleGroup>
            )}
            {canEditKind && !editing && (
              <Tooltip>
                <TooltipTrigger render={<span className="kb-tooltip-anchor" />}>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="kb-reader-action"
                    aria-label={t('viewer.editHint')}
                    disabled={editLoading || saving || detail === undefined || busyParsing}
                    onClick={beginEdit}
                  >
                    <IconPencil size={15} aria-hidden="true" />
                    <span className="kb-reader-action-label">
                      {editLoading ? t('common.loading') : t('actions.edit')}
                    </span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{t('viewer.editHint')}</TooltipContent>
              </Tooltip>
            )}
            {busyParsing && !editing && (
              <Button
                variant="ghost"
                size="sm"
                className="kb-reader-action"
                disabled
                aria-label={t('viewer.reparsing')}
                title={t('viewer.reparsing')}
              >
                <IconLoader2 size={15} className="kb-spin" aria-hidden="true" />
                <span className="kb-reader-action-label">{t('viewer.reparsing')}</span>
              </Button>
            )}
            {!busyParsing && !editing && status === 'failed' && !isMultimodalDocument && !storageMissing && (
              <Tooltip>
                <TooltipTrigger render={<span className="kb-tooltip-anchor" />}>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="kb-reader-action"
                    aria-label={t('actions.retry')}
                    onClick={() => onReparse(targetDocId)}
                  >
                    <IconRefresh size={15} aria-hidden="true" />
                    <span className="kb-reader-action-label">{t('actions.retry')}</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{t('viewer.retryHint')}</TooltipContent>
              </Tooltip>
            )}
            {!busyParsing && !editing && status !== 'failed' && devMode && !isMultimodalDocument && (
              <Tooltip>
                <TooltipTrigger render={<span className="kb-tooltip-anchor" />}>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={storageMissing ? t('viewer.reparseNoStorage') : t('viewer.reparseHint')}
                    disabled={reparseDisabled}
                    onClick={() => {
                      if (!reparseDisabled) onReparse(targetDocId)
                    }}
                  >
                    <IconRefresh size={15} aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {storageMissing ? t('viewer.reparseNoStorage') : t('viewer.reparseHint')}
                </TooltipContent>
              </Tooltip>
            )}
            <Tooltip>
              <TooltipTrigger render={<span className="kb-tooltip-anchor" />}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="kb-danger-action"
                  aria-label={t('viewer.deleteHint')}
                  disabled={editing || saving}
                  onClick={() => onDelete(targetDocId, detail?.doc.title ?? listDoc?.title)}
                >
                  <IconTrash size={15} aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t('viewer.deleteHint')}</TooltipContent>
            </Tooltip>
          </div>
        </div>
      </header>

      <div className="kb-reader-stage">
        {error !== undefined && (
          <Alert variant="destructive" className="kb-reader-alert">
            <AlertDescription>
              {t('viewer.error')}: {error}
            </AlertDescription>
          </Alert>
        )}

        {error === undefined && loading && detail === undefined && (
          <p className="kb-muted kb-reader-placeholder">{t('common.loading')}</p>
        )}

        {showTocFloat && (
          <div
            className="kb-toc-float"
            data-open={tocOpen || tocPinned ? 'true' : 'false'}
            data-pinned={tocPinned ? 'true' : 'false'}
            onMouseEnter={openToc}
            onMouseLeave={closeToc}
          >
            <button
              type="button"
              className="kb-toc-trigger"
              aria-label={t('reader.showToc')}
              title={t('reader.showToc')}
              onClick={() => setTocOpen((open) => (tocPinned ? true : !open))}
            >
              <IconList size={15} aria-hidden="true" />
            </button>
            <aside className="kb-reader-toc">
              <div className="kb-toc-head">
                <h3 className="kb-side-title">{t('viewer.toc')}</h3>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="kb-reader-pin"
                  aria-pressed={tocPinned}
                  aria-label={tocPinned ? t('reader.unpinToc') : t('reader.pinToc')}
                  title={tocPinned ? t('reader.unpinToc') : t('reader.pinToc')}
                  onClick={toggleTocPin}
                >
                  <IconPin size={14} aria-hidden="true" />
                </Button>
              </div>
              <nav className="kb-toc-list" aria-label={t('viewer.toc')}>
                {toc.map((entry) => (
                  <button
                    key={entry.key}
                    type="button"
                    className="kb-toc-item"
                    style={{ paddingInlineStart: `${0.35 + Math.max(0, entry.level - 1) * 0.65}rem` }}
                    onClick={() => {
                      scrollToChunk(entry.chunkIndex)
                      closeToc()
                    }}
                  >
                    {entry.title}
                  </button>
                ))}
              </nav>
            </aside>
          </div>
        )}

        {error === undefined && detail !== undefined && isPdfDocument && (
          <>
            <PdfVisionStatusBar controller={vision} />
            {pdfActionError !== undefined && (
              <PdfStatusNotice
                tone="error"
                message={pdfActionError}
                onDismiss={() => setPdfActionError(undefined)}
              />
            )}
          </>
        )}

        {error === undefined && detail !== undefined && isOriginalPdfView && (
          <div className="kb-reader-body kb-reader-body--pdf">
            <div className="kb-pdf-stage">
              <PdfOriginalViewer url={pdfBlob.url} title={t('pdf.frameTitle', { title })} />
            </div>
          </div>
        )}

        {error === undefined && detail !== undefined && isImageDocument && (
          <div className="kb-reader-body kb-reader-body--multimodal">
            <ScrollArea className="kb-reader-scroll">
              <div className="kb-multimodal-stack">
                {detail.doc.storage_id !== '' ? (
                  <ImageDocumentPreview
                    kbId={kbId}
                    assetId={detail.doc.id}
                    title={detail.doc.title}
                    metaJson={detail.doc.meta_json}
                    description={detail.vision?.description ?? ''}
                    width={detail.doc.width}
                    height={detail.doc.height}
                  />
                ) : (
                  <div className="kb-image-preview kb-image-preview--missing" role="status">
                    <IconPhoto size={28} aria-hidden="true" />
                    <span>{t('multimodal.originalMissing')}</span>
                  </div>
                )}
                <ImageDocumentPanel doc={detail.doc} vision={detail.vision} onRefresh={onMutated} />
              </div>
            </ScrollArea>
          </div>
        )}

        {error === undefined && detail !== undefined && isAudioDocument && (
          <div className="kb-reader-body kb-reader-body--multimodal">
            <ScrollArea className="kb-reader-scroll">
              <div className="kb-multimodal-stack">
                <AudioDocumentPanel doc={detail.doc} audio={detail.audio} onRefresh={onMutated} />
              </div>
            </ScrollArea>
          </div>
        )}

        {error === undefined && detail !== undefined && !isMultimodalDocument && !isOriginalPdfView && (
          <div className="kb-reader-body">
            <ScrollArea className="kb-reader-scroll">
              {isPdfDocument && !editing && pdfNotice !== undefined && (
                <Alert className="kb-pdf-notice" data-tone="warning" role="status">
                  <IconAlertTriangle size={15} aria-hidden="true" className="kb-pdf-notice-icon" />
                  <AlertDescription className="kb-pdf-notice-body">
                    <span className="kb-pdf-notice-text">{pdfNotice}</span>
                    <div className="kb-pdf-notice-actions">
                      <Button type="button" variant="outline" size="sm" onClick={retryOriginalPdf}>
                        {t('pdf.retryOriginal')}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={downloadingPdf || pdfBlob.loading}
                        onClick={downloadOriginalPdf}
                      >
                        {downloadingPdf ? t('pdf.downloading') : t('pdf.download')}
                      </Button>
                    </div>
                  </AlertDescription>
                </Alert>
              )}
              {!editing && detail.assets.length > 0 && (
                <InlineAssetsPanel kbId={kbId} assets={detail.assets} onRefresh={onMutated} />
              )}
              <div className="kb-reader-measure" ref={measureRef}>
                {editing ? (
                  <div
                    className="kb-reader-width"
                    style={readerWidthStyle}
                    data-dragging={draggingSide !== null ? 'true' : 'false'}
                  >
                    <form
                      className="kb-reader-editor"
                      onSubmit={(event) => {
                        event.preventDefault()
                        saveEdit()
                      }}
                    >
                      {editError !== undefined && (
                        <Alert variant="destructive">
                          <AlertDescription>{editError}</AlertDescription>
                        </Alert>
                      )}
                      <label className="kb-editor-field">
                        <span className="kb-editor-label">{t('viewer.titleField')}</span>
                        <Input
                          value={editTitle}
                          onChange={(event: React.ChangeEvent<HTMLInputElement>) => setEditTitle(event.target.value)}
                          aria-label={t('viewer.titleField')}
                          maxLength={200}
                        />
                      </label>
                      <label className="kb-editor-field">
                        <span className="kb-editor-label">{t('viewer.contentField')}</span>
                        <Textarea
                          className="kb-editor-content"
                          value={editContent}
                          onChange={(event: React.ChangeEvent<HTMLTextAreaElement>) => setEditContent(event.target.value)}
                          aria-label={t('viewer.contentField')}
                        />
                      </label>
                    </form>
                    {renderHandles()}
                  </div>
                ) : detail.chunks.length === 0 ? (
                  <Empty className="py-10">
                    <EmptyHeader>
                      <EmptyTitle>{t('viewer.noChunks')}</EmptyTitle>
                      <EmptyDescription>{t('viewer.noChunksHint')}</EmptyDescription>
                    </EmptyHeader>
                    <EmptyContent />
                  </Empty>
                ) : (
                  <div
                    className="kb-reader-width"
                    style={readerWidthStyle}
                    data-dragging={draggingSide !== null ? 'true' : 'false'}
                  >
                    {(isPdfDocument ? devMode && effectivePdfView === 'chunks' : devMode && chunkView) ? (
                      <div className="kb-reader-chunk-list">
                        {detail.chunks.map((chunk) => (
                          <ChunkCard
                            key={chunk.id}
                            chunk={chunk}
                            kbId={kbId}
                            docId={detail.doc.id}
                            docIndex={docIndex}
                            assetAlt={assetAltById}
                            assetSize={assetSizeById}
                            assetInfo={assetInfoById}
                            markdown={markdownDoc}
                            onOpenDoc={onOpenDoc}
                          />
                        ))}
                      </div>
                    ) : (
                      <MarkdownArticle
                        sections={readingSections}
                        context={inlineContext}
                        frontmatter={detail.frontmatter ?? []}
                        markdown={markdownDoc}
                      />
                    )}
                    {renderHandles()}
                  </div>
                )}
              </div>
            </ScrollArea>
          </div>
        )}

        {error === undefined && !loading && detail === undefined && (
          <Empty className="py-12">
            <EmptyHeader>
              <EmptyTitle>{t('viewer.error')}</EmptyTitle>
            </EmptyHeader>
            <EmptyContent />
          </Empty>
        )}
      </div>
    </div>
  )
}
