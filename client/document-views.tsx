import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Pagination,
  PaginationContent,
  PaginationEllipsis,
  PaginationItem,
  PaginationLink,
  PaginationNext,
  PaginationPrevious,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  ToggleGroup,
  ToggleGroupItem,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  paginationRange
} from '@chatluna/ui-kit'
import { useTranslate } from '@chatluna/ui-client/client'
import {
  IconAlertTriangle,
  IconFileText,
  IconFileTypePdf,
  IconFolder,
  IconLayoutGrid,
  IconList,
  IconLoader2,
  IconMarkdown,
  IconPhoto,
  IconRefresh,
  IconTrash,
  IconVolume
} from '@tabler/icons-react'
import { formatInt, formatTime } from './format.ts'
import { friendlyTextOr } from './friendly-error.ts'
import type { KbDocKind, KbDocStatus, KbDocumentListView } from './types.ts'

const SKELETON_COUNT = 6

export const PAGE_SIZE_OPTIONS: readonly number[] = [20, 50, 100, 200]
export const DEFAULT_PAGE_SIZE = 50

export function parsePageSize(value: unknown): number {
  const raw = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  if (!Number.isFinite(raw)) return DEFAULT_PAGE_SIZE
  const rounded = Math.round(raw)
  return PAGE_SIZE_OPTIONS.includes(rounded) ? rounded : DEFAULT_PAGE_SIZE
}

export function StatusPill({ status }: { status: KbDocStatus }) {
  const t = useTranslate('kb')
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="kb-tooltip-anchor" />}>
        <Badge variant="outline" className="kb-status-pill" data-status={status}>
          <span className="kb-status-dot" aria-hidden="true" />
          {t(`status.${status}`)}
        </Badge>
      </TooltipTrigger>
      <TooltipContent>{t(`statusHint.${status}`)}</TooltipContent>
    </Tooltip>
  )
}

export function KbTypeGlyph() {
  return (
    <span className="kb-type-avatar" aria-hidden="true">
      <IconFolder size={16} aria-hidden="true" />
    </span>
  )
}

export type ViewMode = 'list' | 'card'

export function ViewModeToggle({
  value,
  onChange,
  label,
  listLabel,
  cardLabel
}: {
  value: ViewMode
  onChange(value: ViewMode): void
  label: string
  listLabel: string
  cardLabel: string
}) {
  return (
    <ToggleGroup
      className="kb-segmented"
      aria-label={label}
      size="sm"
      spacing={0}
      variant="outline"
      value={[value]}
      onValueChange={(next) => {
        const picked = next[0]
        if (picked === 'card' || picked === 'list') onChange(picked)
      }}
    >
      <ToggleGroupItem value="card" aria-label={cardLabel} title={cardLabel}>
        <IconLayoutGrid size={15} aria-hidden="true" />
      </ToggleGroupItem>
      <ToggleGroupItem value="list" aria-label={listLabel} title={listLabel}>
        <IconList size={15} aria-hidden="true" />
      </ToggleGroupItem>
    </ToggleGroup>
  )
}

export function DocKindGlyph({ kind, fileName }: { kind: KbDocKind; fileName: string }) {
  if (kind === 'pdf') {
    return <IconFileTypePdf size={18} aria-hidden="true" className="kb-doc-kind-icon" />
  }
  if (kind === 'image') {
    return <IconPhoto size={18} aria-hidden="true" className="kb-doc-kind-icon" />
  }
  if (kind === 'audio') {
    return <IconVolume size={18} aria-hidden="true" className="kb-doc-kind-icon" />
  }
  const ext = fileName.toLowerCase().split('.').pop() ?? ''
  if (ext === 'md' || ext === 'markdown') {
    return <IconMarkdown size={18} aria-hidden="true" className="kb-doc-kind-icon" />
  }
  return <IconFileText size={18} aria-hidden="true" className="kb-doc-kind-icon" />
}

export interface DocumentViewProps {
  docs: readonly KbDocumentListView[]
  loading: boolean
  error: string | undefined
  filtered: boolean
  folderFilter?: string
  activeDocId: string | undefined
  devMode: boolean
  reparsingIds: ReadonlySet<string>
  onOpen(docId: string): void
  onReparse(docId: string): void
  onDelete(docId: string): void
}

function ViewError({ message }: { message: string }) {
  const t = useTranslate('kb')
  return (
    <Alert variant="destructive">
      <AlertDescription>
        {t('common.error')}: {message}
      </AlertDescription>
    </Alert>
  )
}

function ViewEmpty({ filtered }: { filtered: boolean }) {
  const t = useTranslate('kb')
  return (
    <Empty className="py-10">
      <EmptyHeader>
        <EmptyTitle>{filtered ? t('doclist.emptyFiltered') : t('doclist.empty')}</EmptyTitle>
        <EmptyDescription>
          {filtered ? t('doclist.emptyFilteredHint') : t('doclist.emptyHint')}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent />
    </Empty>
  )
}

function visibleFileName(fileName: string, title: string): string | undefined {
  const trimmed = fileName.trim()
  if (trimmed === '' || trimmed === title) return undefined
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{8,12}(?:\.[a-z0-9]+)?$/iu.test(trimmed)) {
    return undefined
  }
  return trimmed
}

function DocNameText({
  title,
  fileName,
  folderPath,
  folderFilter,
  heading = false
}: {
  title: string
  fileName: string
  folderPath: string
  folderFilter: string | undefined
  heading?: boolean
}) {
  const visible = visibleFileName(fileName, title)
  const showFolder = folderPath !== '' && folderPath !== (folderFilter ?? '')
  const content = (
    <>
      {heading
        ? <CardTitle className="kb-doc-title" role="heading" aria-level={3}>{title}</CardTitle>
        : <span className="kb-doc-title">{title}</span>}
      {visible !== undefined && <span className="kb-doc-file">{visible}</span>}
      {showFolder && (
        <span className="kb-doc-folder" title={folderPath}>
          <IconFolder size={12} aria-hidden="true" className="kb-doc-folder-icon" />
          <span className="kb-doc-folder-text">{folderPath}</span>
        </span>
      )}
    </>
  )
  return heading
    ? <div className="kb-doc-name-text">{content}</div>
    : <span className="kb-doc-name-text">{content}</span>
}

function DocFailureNote({ doc }: { doc: KbDocumentListView }) {
  const t = useTranslate('kb')
  if (doc.status !== 'failed') return null
  const message = friendlyTextOr(doc.errorMessage, t, t('doclist.noFailureReason'))
  return (
    <p className="kb-doc-failure" title={message}>
      <IconAlertTriangle size={13} aria-hidden="true" className="kb-doc-failure-icon" />
      <span className="kb-doc-failure-text">{message}</span>
    </p>
  )
}

function ReparseButton({
  doc,
  devMode,
  reparsing,
  onReparse
}: {
  doc: KbDocumentListView
  devMode: boolean
  reparsing: boolean
  onReparse(docId: string): void
}) {
  const t = useTranslate('kb')
  if (reparsing || doc.status === 'processing' || doc.status === 'pending') {
    return (
      <Button
        variant="ghost"
        size="sm"
        disabled
        aria-label={t('actions.reparsing')}
        title={t('actions.reparsing')}
      >
        <IconLoader2 size={14} className="kb-spin" aria-hidden="true" />
        {t('actions.reparsing')}
      </Button>
    )
  }
  if (doc.status === 'failed') {
    if (doc.kind === 'image' || doc.kind === 'audio' || doc.storageId === '') return null
    return (
      <Button
        variant="ghost"
        size="sm"
        aria-label={t('actions.retryParse')}
        title={t('viewer.retryHint')}
        onClick={() => onReparse(doc.id)}
      >
        <IconRefresh size={14} aria-hidden="true" />
        {t('actions.retryParse')}
      </Button>
    )
  }
  if (doc.kind === 'image' || doc.kind === 'audio' || !devMode) return null
  const disabled = doc.storageId === ''
  return (
    <span
      className="kb-tooltip-anchor"
      title={disabled ? t('viewer.reparseNoStorage') : t('viewer.reparseHint')}
    >
      <Button
        variant="ghost"
        size="sm"
        disabled={disabled}
        aria-label={disabled ? t('viewer.reparseNoStorage') : t('actions.reparse')}
        onClick={() => {
          if (!disabled) onReparse(doc.id)
        }}
      >
        <IconRefresh size={14} aria-hidden="true" />
        {t('actions.reparse')}
      </Button>
    </span>
  )
}

export function DocumentPagination({
  page,
  pageCount,
  pageSize,
  loading = false,
  onPageChange,
  onPageSizeChange
}: {
  page: number
  pageCount: number
  pageSize: number
  loading?: boolean
  onPageChange(page: number): void
  onPageSizeChange(pageSize: number): void
}) {
  const t = useTranslate('kb')
  const safePageCount = Math.max(1, pageCount)
  const current = Math.min(Math.max(1, page), safePageCount)
  const items = paginationRange(current - 1, safePageCount)
  return (
    <Pagination className="kb-pagination" aria-label={t('pagination.label')} aria-busy={loading}>
      <div className="kb-pagination-size">
        <span className="kb-pagination-size-label">{t('pagination.perPage')}</span>
        <Select
          value={String(pageSize)}
          disabled={loading}
          onValueChange={(value) => {
            const next = parsePageSize(value)
            if (next !== pageSize) onPageSizeChange(next)
          }}
        >
          <SelectTrigger size="sm" className="kb-page-size-select" aria-label={t('pagination.perPage')}>
            <SelectValue>{t('pagination.perPageOption', { count: pageSize })}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {PAGE_SIZE_OPTIONS.map((option) => (
                <SelectItem key={option} value={String(option)}>
                  {t('pagination.perPageOption', { count: option })}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </div>
      {safePageCount > 1 && (
        <PaginationContent className="kb-pagination-pages">
          <PaginationItem>
            <PaginationPrevious
              size="icon-sm"
              className="pl-0 pr-0"
              aria-label={t('pagination.prev')}
              title={t('pagination.prev')}
              disabled={loading || current <= 1}
              onClick={() => onPageChange(Math.max(1, current - 1))}
            />
          </PaginationItem>
          {items.map((item, index) =>
            item === -1 ? (
              <PaginationItem key={`ellipsis-${index}`}>
                <PaginationEllipsis />
              </PaginationItem>
            ) : (
              <PaginationItem key={item}>
                <PaginationLink
                  aria-label={t('pagination.pageNumber', { page: item + 1 })}
                  isActive={item + 1 === current}
                  disabled={loading}
                  onClick={() => {
                    if (item + 1 !== current) onPageChange(item + 1)
                  }}
                >
                  {item + 1}
                </PaginationLink>
              </PaginationItem>
            )
          )}
          <PaginationItem>
            <PaginationNext
              size="icon-sm"
              className="pl-0 pr-0"
              aria-label={t('pagination.next')}
              title={t('pagination.next')}
              disabled={loading || current >= safePageCount}
              onClick={() => onPageChange(Math.min(safePageCount, current + 1))}
            />
          </PaginationItem>
        </PaginationContent>
      )}
    </Pagination>
  )
}

function ViewSkeleton({ variant }: { variant: 'list' | 'card' }) {
  if (variant === 'card') {
    return (
      <div className="kb-doc-card-grid" aria-hidden="true">
        {Array.from({ length: SKELETON_COUNT }, (_, index) => (
          <Card key={index} size="sm" className="kb-doc-card kb-skeleton-card">
            <CardContent className="kb-skeleton-card-body">
              <Skeleton className="kb-skeleton-line" />
              <Skeleton className="kb-skeleton-line kb-skeleton-line--short" />
            </CardContent>
          </Card>
        ))}
      </div>
    )
  }
  return (
    <div className="kb-doc-skeleton-list" aria-hidden="true">
      {Array.from({ length: SKELETON_COUNT }, (_, index) => (
        <div key={index} className="kb-doc-skeleton-row">
          <Skeleton className="kb-skeleton-line" />
        </div>
      ))}
    </div>
  )
}

export function DocumentListView({
  docs,
  loading,
  error,
  filtered,
  folderFilter,
  activeDocId,
  devMode,
  reparsingIds,
  onOpen,
  onReparse,
  onDelete
}: DocumentViewProps) {
  const t = useTranslate('kb')
  if (error !== undefined && docs.length === 0) return <ViewError message={error} />
  if (loading && docs.length === 0) return <ViewSkeleton variant="list" />
  if (docs.length === 0) return <ViewEmpty filtered={filtered} />
  return (
    <>
      {error !== undefined && <ViewError message={error} />}
      <div className="kb-table-wrap">
        <Table className="kb-doc-table">
          <TableHeader>
            <TableRow>
              <TableHead>{t('doclist.columns.doc')}</TableHead>
              <TableHead>{t('doclist.columns.status')}</TableHead>
              <TableHead className="kb-num-col">{t('doclist.columns.chunks')}</TableHead>
              <TableHead className="kb-num-col">{t('doclist.columns.chars')}</TableHead>
              <TableHead>{t('doclist.columns.updated')}</TableHead>
              <TableHead className="kb-actions-col">{t('doclist.columns.actions')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {docs.map((doc) => (
              <TableRow
                key={doc.id}
                className={doc.id === activeDocId ? 'kb-doc-tr kb-doc-tr-active' : 'kb-doc-tr'}
                onClick={() => onOpen(doc.id)}
              >
                <TableCell>
                  <button
                    type="button"
                    className="kb-doc-name-btn"
                    title={doc.title}
                    onClick={(event) => {
                      event.stopPropagation()
                      onOpen(doc.id)
                    }}
                  >
                    <span className="kb-doc-kind">
                      <DocKindGlyph kind={doc.kind} fileName={doc.fileName} />
                    </span>
                    <DocNameText
                      title={doc.title}
                      fileName={doc.fileName}
                      folderPath={doc.folderPath}
                      folderFilter={folderFilter}
                    />
                  </button>
                  <DocFailureNote doc={doc} />
                </TableCell>
                <TableCell>
                  <StatusPill status={doc.status} />
                </TableCell>
                <TableCell className="kb-num-col">{formatInt(doc.chunkCount)}</TableCell>
                <TableCell className="kb-num-col">{formatInt(doc.charCount)}</TableCell>
                <TableCell className="kb-nowrap">{formatTime(doc.updatedAt)}</TableCell>
                <TableCell>
                  <div className="kb-row-actions" onClick={(event) => event.stopPropagation()}>
                    <Button variant="ghost" size="sm" onClick={() => onOpen(doc.id)}>
                      {t('doclist.actions.view')}
                    </Button>
                    <ReparseButton
                      doc={doc}
                      devMode={devMode}
                      reparsing={reparsingIds.has(doc.id)}
                      onReparse={onReparse}
                    />
                    <Button
                      variant="ghost"
                      size="sm"
                      className="kb-danger-action"
                      onClick={() => onDelete(doc.id)}
                    >
                      <IconTrash size={14} aria-hidden="true" />
                      {t('actions.delete')}
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </>
  )
}

export function DocumentCardView({
  docs,
  loading,
  error,
  filtered,
  folderFilter,
  activeDocId,
  devMode,
  reparsingIds,
  onOpen,
  onReparse,
  onDelete
}: DocumentViewProps) {
  const t = useTranslate('kb')
  if (error !== undefined && docs.length === 0) return <ViewError message={error} />
  if (loading && docs.length === 0) return <ViewSkeleton variant="card" />
  if (docs.length === 0) return <ViewEmpty filtered={filtered} />
  return (
    <>
      {error !== undefined && <ViewError message={error} />}
      <div className="kb-doc-card-grid">
        {docs.map((doc) => (
          <Card
            key={doc.id}
            size="sm"
            className="kb-doc-card"
            data-active={doc.id === activeDocId ? 'true' : 'false'}
          >
            <CardHeader>
              <div
                className="kb-doc-card-main"
                role="button"
                tabIndex={0}
                title={doc.title}
                onClick={() => onOpen(doc.id)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    onOpen(doc.id)
                  }
                }}
              >
                <span className="kb-doc-kind">
                  <DocKindGlyph kind={doc.kind} fileName={doc.fileName} />
                </span>
                <DocNameText
                  title={doc.title}
                  fileName={doc.fileName}
                  folderPath={doc.folderPath}
                  folderFilter={folderFilter}
                  heading
                />
              </div>
              <div className="kb-doc-card-row">
                <StatusPill status={doc.status} />
                <Badge variant="outline" className="kb-doc-kind-badge">
                  {t(`kind.${doc.kind}`)}
                </Badge>
              </div>
            </CardHeader>
            {doc.status === 'failed' && (
              <CardContent>
                <DocFailureNote doc={doc} />
              </CardContent>
            )}
            <CardContent className="kb-doc-card-meta-wrap">
              <CardDescription className="kb-doc-card-meta">
                <span>{t('doclist.chunks', { count: doc.chunkCount })}</span>
                <span>{t('doclist.chars', { count: doc.charCount })}</span>
                <span>{t('doclist.updated', { time: formatTime(doc.updatedAt) })}</span>
              </CardDescription>
            </CardContent>
            <CardFooter className="kb-doc-card-actions">
              <Button variant="outline" size="sm" onClick={() => onOpen(doc.id)}>
                {t('doclist.actions.view')}
              </Button>
              <ReparseButton
                doc={doc}
                devMode={devMode}
                reparsing={reparsingIds.has(doc.id)}
                onReparse={onReparse}
              />
              <Button
                variant="ghost"
                size="sm"
                className="kb-danger-action"
                onClick={() => onDelete(doc.id)}
              >
                <IconTrash size={14} aria-hidden="true" />
                {t('actions.delete')}
              </Button>
            </CardFooter>
          </Card>
        ))}
      </div>
    </>
  )
}
