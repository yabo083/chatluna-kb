import * as React from 'react'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from '@chatluna/ui-kit'
import { toast, useTranslate } from '@chatluna/ui-client/client'
import { useStored } from '@chatluna/ui-storage'
import {
  IconArrowLeft,
  IconDatabase,
  IconLoader2,
  IconPhoto,
  IconRefresh,
  IconRobot,
  IconSettings,
  IconUpload
} from '@tabler/icons-react'
import {
  deleteDocument,
  fetchDocuments,
  fetchFolders,
  fetchKbJobs,
  rebuildKbIndex,
  reparseDocument,
  transcribeDocumentOrKb
} from './api.ts'
import {
  DocumentCardView,
  DocumentListView,
  DocumentPagination,
  KbTypeGlyph,
  ViewModeToggle,
  parsePageSize,
  type ViewMode
} from './document-views.tsx'
import { DocViewer } from './doc-viewer.tsx'
import { FolderBreadcrumb, FolderSidebar } from './folder-tree.tsx'
import { KbPropertiesDialog } from './kb-properties-dialog.tsx'
import { formatCompactInt, formatInt } from './format.ts'
import { friendlyErrorMessage, friendlyTextOr } from './friendly-error.ts'
import { isActiveJobEntry, isTerminalJobStatus, useKbJobTracker } from './kb-job.ts'
import { KbJobProgressPanel } from './kb-job-progress.tsx'
import { MultimodalSearch } from './multimodal-search.tsx'
import { SearchPanel } from './search-panel.tsx'
import type {
  KbDocStatus,
  KbDocumentListView,
  KbFolderSummaryView,
  KbJobView,
  KbKbStatsView
} from './types.ts'

type StatusFilter = 'all' | KbDocStatus
type WorkbenchTab = 'documents' | 'diagnostics'
type ConfirmAction =
  | { kind: 'delete'; docId: string; title: string }
  | { kind: 'rebuild' }

const DOC_VIEW_STORAGE_KEY = 'chatluna.kb.v3.docView'
const PAGE_SIZE_STORAGE_KEY = 'chatluna.kb.v3.pageSize'
const FOLDER_WIDTH_STORAGE_KEY = 'chatluna.kb.v3.folderWidth'
const DEFAULT_FOLDER_WIDTH = 230
const MIN_FOLDER_WIDTH = 180
const MAX_FOLDER_WIDTH = 440
const FOLDER_WIDTH_STEP = 16
const ALL_FOLDERS_OPTION = '__all__'
const FOLDER_OPTION_PREFIX = 'folder:'
const EMPTY_FOLDERS: readonly KbFolderSummaryView[] = []
const STATUS_FILTERS: readonly KbDocStatus[] = [
  'completed',
  'pending',
  'processing',
  'pending_transcribe',
  'failed'
]

function parseDocViewMode(value: unknown): ViewMode {
  return value === 'card' ? 'card' : 'list'
}

function clampFolderWidth(value: number): number {
  const numeric = Number.isFinite(value) ? value : DEFAULT_FOLDER_WIDTH
  return Math.min(MAX_FOLDER_WIDTH, Math.max(MIN_FOLDER_WIDTH, Math.round(numeric)))
}

function parseFolderWidth(value: unknown): number {
  const raw = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  if (!Number.isFinite(raw)) return DEFAULT_FOLDER_WIDTH
  return clampFolderWidth(raw)
}

function statusFilterOf(value: unknown): StatusFilter {
  if (value === 'completed' || value === 'pending' || value === 'processing' || value === 'pending_transcribe' || value === 'failed') {
    return value
  }
  return 'all'
}

function ConfirmDialog({
  title,
  body,
  danger,
  onCancel,
  onConfirm
}: {
  title: string
  body: string
  danger: boolean
  onCancel(): void
  onConfirm(): void
}) {
  const t = useTranslate('kb')
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel()
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{body}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            {t('actions.cancel')}
          </Button>
          <Button variant={danger ? 'destructive' : 'default'} onClick={onConfirm}>
            {t('actions.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function KbWorkbench({
  kbId,
  kbStats,
  docId,
  reloadKey,
  devMode,
  folderFilter,
  onFolderFilterChange,
  page,
  onPageChange,
  onOpenFolder,
  onBackToList,
  onSelectDoc,
  onOpenIngest,
  onRefresh,
  onMutated
}: {
  kbId: string
  kbStats: KbKbStatsView | undefined
  docId: string | undefined
  reloadKey: number
  devMode: boolean
  folderFilter: string
  onFolderFilterChange(path: string): void
  page: number
  onPageChange(page: number): void
  onOpenFolder(path: string): void
  onBackToList(): void
  onSelectDoc(docId: string | undefined): void
  onOpenIngest(): void
  onRefresh(): void
  onMutated(): void
}) {
  const t = useTranslate('kb')
  const jobTracker = useKbJobTracker({
    formatError: (reason: unknown) => friendlyErrorMessage(reason, t),
    onSettled: (_key: string, job: KbJobView) => {
      if (job.status === 'completed') {
        toast.success(t(`jobs.completed.${job.kind}`))
        onMutated()
      } else if (job.status === 'failed') {
        toast.error(friendlyTextOr(job.error, t, t('jobs.failed')))
        onMutated()
      } else {
        toast.info(t('jobs.cancelled'))
        onMutated()
      }
    }
  })
  const currentJobEntry = jobTracker.entries[kbId]
  const jobBusy = isActiveJobEntry(currentJobEntry)
  const transcribeBusy = jobBusy && currentJobEntry?.kind === 'transcribe'
  const [viewMode, setViewMode] = useStored<ViewMode>(DOC_VIEW_STORAGE_KEY, parseDocViewMode)
  const [pageSize, setPageSize] = useStored<number>(PAGE_SIZE_STORAGE_KEY, parsePageSize)
  const [folderWidth, setFolderWidth] = useStored<number>(FOLDER_WIDTH_STORAGE_KEY, parseFolderWidth)
  const [statusFilter, setStatusFilter] = React.useState<StatusFilter>('all')
  const [docs, setDocs] = React.useState<readonly KbDocumentListView[]>([])
  const [docsTotal, setDocsTotal] = React.useState(0)
  const [folderData, setFolderData] = React.useState<{
    kbId: string
    folders: readonly KbFolderSummaryView[]
    totalDocs: number
    ok: boolean
  }>()
  const [docsLoading, setDocsLoading] = React.useState(false)
  const [docsError, setDocsError] = React.useState<string>()
  const [confirm, setConfirm] = React.useState<ConfirmAction>()
  const [propertiesOpen, setPropertiesOpen] = React.useState(false)
  const [multimodalOpen, setMultimodalOpen] = React.useState(false)
  const [wbTab, setWbTab] = React.useState<WorkbenchTab>('documents')
  const [reparsingIds, setReparsingIds] = React.useState<ReadonlySet<string>>(() => new Set())
  const reparsingRef = React.useRef<Set<string>>(new Set())
  const [previewFolderWidth, setPreviewFolderWidth] = React.useState<number>()
  const [draggingFolder, setDraggingFolder] = React.useState(false)
  const folderDragRef = React.useRef<{ startX: number; startWidth: number; latestWidth: number } | null>(null)
  const previousListQueryRef = React.useRef({ folderFilter, statusFilter, pageSize })
  const onPageChangeRef = React.useRef(onPageChange)

  React.useEffect(() => {
    onPageChangeRef.current = onPageChange
  }, [onPageChange])

  React.useEffect(() => {
    setMultimodalOpen(false)
    setWbTab('documents')
  }, [kbId])

  const folderDataReady = folderData !== undefined && folderData.kbId === kbId
  const folders = folderDataReady ? folderData.folders : EMPTY_FOLDERS
  const foldersTotalDocs = folderDataReady ? folderData.totalDocs : 0
  const foldersReady = folderDataReady && folderData.ok

  const adoptJob = jobTracker.adopt

  React.useEffect(() => {
    const controller = new AbortController()
    fetchKbJobs({ kbId }, { signal: controller.signal }).then(
      (jobs) => {
        if (controller.signal.aborted) return
        let activeJob: KbJobView | undefined
        for (const job of jobs) {
          if (job.kbId !== kbId || isTerminalJobStatus(job.status)) continue
          if (activeJob === undefined || job.createdAt > activeJob.createdAt) activeJob = job
        }
        if (activeJob !== undefined) adoptJob(kbId, activeJob)
      },
      () => undefined
    )
    return () => controller.abort()
  }, [kbId, adoptJob])

  React.useEffect(() => {
    if (docId !== undefined) return
    const controller = new AbortController()
    fetchFolders(kbId, { signal: controller.signal }).then(
      (response) => {
        if (controller.signal.aborted) return
        setFolderData({ kbId, folders: response.folders, totalDocs: response.totalDocs, ok: true })
      },
      () => {
        if (controller.signal.aborted) return
        setFolderData({ kbId, folders: [], totalDocs: 0, ok: false })
      }
    )
    return () => controller.abort()
  }, [kbId, reloadKey, docId])

  React.useEffect(() => {
    if (!foldersReady || folderFilter === '') return
    if (folders.some((folder) => folder.path === folderFilter)) return
    onFolderFilterChange('')
  }, [foldersReady, folders, folderFilter, onFolderFilterChange])

  React.useEffect(() => {
    const previous = previousListQueryRef.current
    previousListQueryRef.current = { folderFilter, statusFilter, pageSize }
    if (
      previous.folderFilter === folderFilter &&
      previous.statusFilter === statusFilter &&
      previous.pageSize === pageSize
    ) {
      return
    }
    if (page !== 1) onPageChangeRef.current(1)
  }, [folderFilter, statusFilter, pageSize, page])

  React.useEffect(() => {
    if (docId !== undefined) return
    const controller = new AbortController()
    setDocsLoading(true)
    const offset = (page - 1) * pageSize
    fetchDocuments(kbId, {
      ...(statusFilter === 'all' ? {} : { status: statusFilter }),
      ...(folderFilter === '' ? {} : { folder: folderFilter }),
      limit: pageSize,
      offset,
      signal: controller.signal
    }).then(
      (response) => {
        if (controller.signal.aborted) return
        setDocs(response.documents)
        setDocsTotal(response.total)
        setDocsError(undefined)
        if (response.total === 0) {
          if (page > 1) onPageChangeRef.current(1)
        } else if (offset >= response.total) {
          const lastPage = Math.max(1, Math.ceil(response.total / pageSize))
          if (lastPage !== page) onPageChangeRef.current(lastPage)
        }
      },
      (reason: unknown) => {
        if (controller.signal.aborted) return
        setDocsError(friendlyErrorMessage(reason, t))
      }
    ).finally(() => {
      if (!controller.signal.aborted) setDocsLoading(false)
    })
    return () => controller.abort()
  }, [kbId, statusFilter, folderFilter, reloadKey, page, pageSize, docId])

  const handleReparse = (id: string) => {
    if (reparsingRef.current.has(id)) return
    reparsingRef.current.add(id)
    setReparsingIds(new Set(reparsingRef.current))
    reparseDocument(id).then(
      (result) => {
        setDocs((previous) => previous.map((doc) => (doc.id === id ? result.doc : doc)))
        if (result.doc.status === 'failed') {
          toast.error(friendlyTextOr(result.doc.errorMessage, t, t('ingest.parseFailed')))
        } else {
          toast.success(t('toast.reparsed', { count: result.doc.chunkCount }))
        }
        onMutated()
      },
      (reason: unknown) => {
        toast.error(friendlyErrorMessage(reason, t))
      }
    ).finally(() => {
      reparsingRef.current.delete(id)
      setReparsingIds(new Set(reparsingRef.current))
    })
  }

  const changeWorkbenchTab = (next: WorkbenchTab) => {
    setWbTab(next)
    if (next === 'diagnostics') setMultimodalOpen(false)
  }

  const handleTranscribePending = () => {
    if (jobBusy) return
    jobTracker.start(kbId, 'transcribe', () => transcribeDocumentOrKb({ kbId, force: false }))
  }

  const handleDeleteRequest = (id: string, knownTitle?: string) => {
    const found = docs.find((doc) => doc.id === id)
    setConfirm({ kind: 'delete', docId: id, title: knownTitle ?? found?.title ?? id })
  }

  const runConfirm = () => {
    if (confirm === undefined) return
    if (confirm.kind === 'delete') {
      const target = confirm
      deleteDocument(target.docId).then(
        () => {
          toast.success(t('toast.deleted'))
          setConfirm(undefined)
          if (docId === target.docId) onSelectDoc(undefined)
          onMutated()
        },
        (reason: unknown) => {
          toast.error(friendlyErrorMessage(reason, t))
        }
      )
      return
    }
    setConfirm(undefined)
    jobTracker.start(kbId, 'rebuild_index', () => rebuildKbIndex(kbId))
  }

  const changeStatusFilter = (next: StatusFilter) => {
    if (next === statusFilter) return
    setStatusFilter(next)
    if (page !== 1) onPageChange(1)
  }

  const changePageSize = (next: number) => {
    const parsed = parsePageSize(next)
    if (parsed === pageSize) return
    setPageSize(parsed)
    if (page !== 1) onPageChange(1)
  }

  const effectiveFolderWidth = clampFolderWidth(previewFolderWidth ?? folderWidth)

  const commitFolderWidth = (next: number) => {
    setPreviewFolderWidth(undefined)
    setFolderWidth(clampFolderWidth(next))
  }

  const startFolderResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    event.currentTarget.focus()
    const startWidth = effectiveFolderWidth
    folderDragRef.current = { startX: event.clientX, startWidth, latestWidth: startWidth }
    setDraggingFolder(true)
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Pointer capture is best-effort across browsers.
    }
  }

  const moveFolderResize = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = folderDragRef.current
    if (drag === null) return
    const next = clampFolderWidth(drag.startWidth + (event.clientX - drag.startX))
    drag.latestWidth = next
    setPreviewFolderWidth(next)
  }

  const finishFolderResize = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = folderDragRef.current
    if (drag === null) return
    folderDragRef.current = null
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      // Ignore when capture was already released.
    }
    setDraggingFolder(false)
    commitFolderWidth(drag.latestWidth)
  }

  const resetFolderWidth = (event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    folderDragRef.current = null
    setDraggingFolder(false)
    commitFolderWidth(DEFAULT_FOLDER_WIDTH)
  }

  const handleFolderResizeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      commitFolderWidth(effectiveFolderWidth - FOLDER_WIDTH_STEP)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      commitFolderWidth(effectiveFolderWidth + FOLDER_WIDTH_STEP)
    }
  }

  const kbName = kbStats?.name ?? kbId
  const filtered = statusFilter !== 'all' || folderFilter !== ''
  const pendingTranscribeCount = kbStats?.pendingTranscribeCount ?? 0
  const pageCount = Math.max(1, Math.ceil(docsTotal / pageSize))
  const statusCounts: readonly { status: KbDocStatus; count: number }[] =
    kbStats === undefined
      ? []
      : [
          { status: 'failed', count: kbStats.failedCount },
          { status: 'pending_transcribe', count: kbStats.pendingTranscribeCount },
          { status: 'processing', count: kbStats.processingCount },
          { status: 'pending', count: kbStats.pendingCount }
        ]
  const activeStatusFacts = statusCounts.filter((fact) => fact.count > 0)

  return (
    <div className="kb-workbench">
      <Tabs
        value={wbTab}
        onValueChange={(value: unknown) =>
          changeWorkbenchTab(value === 'diagnostics' ? 'diagnostics' : 'documents')
        }
        className="kb-workbench-tabs"
      >
      {docId === undefined && (
        <header className="kb-workbench-head">
          <div className="kb-workbench-main kb-content-frame">
            <div className="kb-workbench-info">
              <div className="kb-workbench-title-line">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="kb-workbench-back"
                  aria-label={t('workbench.backToList')}
                  title={t('workbench.backToList')}
                  onClick={onBackToList}
                >
                  <IconArrowLeft size={16} aria-hidden="true" />
                </Button>
                <KbTypeGlyph />
                <h1
                  className="kb-workbench-title"
                  title={folderFilter === '' ? kbName : t('folders.all')}
                >
                  {folderFilter === '' ? (
                    kbName
                  ) : (
                    <button
                      type="button"
                      className="kb-workbench-title-btn"
                      title={t('folders.all')}
                      aria-label={t('folders.all')}
                      onClick={() => onFolderFilterChange('')}
                    >
                      {kbName}
                    </button>
                  )}
                </h1>
                {folderFilter !== '' && (
                  <FolderBreadcrumb path={folderFilter} onSelect={onFolderFilterChange} />
                )}
              </div>
              {(kbStats !== undefined || filtered) && (
                <div className="kb-workbench-sub">
                  {kbStats !== undefined && kbStats.description !== '' && (
                    <p className="kb-workbench-desc">{kbStats.description}</p>
                  )}
                  <div className="kb-workbench-facts">
                    {kbStats !== undefined && (
                      <>
                        <span className="kb-fact kb-num">
                          {t('workbench.facts.docs', { count: formatCompactInt(kbStats.docCount) })}
                        </span>
                        {devMode && (
                          <>
                            <span className="kb-fact-sep" aria-hidden="true">
                              ·
                            </span>
                            <span className="kb-fact kb-num">
                              {t('workbench.facts.chunks', {
                                count: formatCompactInt(kbStats.chunkCount)
                              })}
                            </span>
                            <span className="kb-fact-sep" aria-hidden="true">
                              ·
                            </span>
                            <span className="kb-fact kb-num">
                              {t('workbench.facts.vectors', {
                                count: formatCompactInt(kbStats.vectorCount)
                              })}
                            </span>
                            <span className="kb-fact-sep" aria-hidden="true">
                              ·
                            </span>
                            <span className="kb-fact kb-num">
                              {t('workbench.facts.chars', {
                                count: formatCompactInt(kbStats.totalChars)
                              })}
                            </span>
                            {wbTab === 'documents' && activeStatusFacts.map((fact) => (
                              <React.Fragment key={fact.status}>
                                <span className="kb-fact-sep" aria-hidden="true">
                                  ·
                                </span>
                                <Tooltip>
                                  <TooltipTrigger render={<span className="kb-tooltip-anchor" />}>
                                    <button
                                      type="button"
                                      className="kb-fact-status"
                                      data-status={fact.status}
                                      aria-pressed={statusFilter === fact.status}
                                      aria-label={t('workbench.filterByStatus', {
                                        status: t(`status.${fact.status}`)
                                      })}
                                      onClick={() => {
                                        changeStatusFilter(statusFilter === fact.status ? 'all' : fact.status)
                                      }}
                                    >
                                      {t(`status.${fact.status}`)}
                                      <span className="kb-num">{formatInt(fact.count)}</span>
                                    </button>
                                  </TooltipTrigger>
                                  <TooltipContent>{t(`statusHint.${fact.status}`)}</TooltipContent>
                                </Tooltip>
                              </React.Fragment>
                            ))}
                          </>
                        )}
                      </>
                    )}
                    {filtered && (
                      <>
                        {kbStats !== undefined && (
                          <span className="kb-fact-sep" aria-hidden="true">
                            ·
                          </span>
                        )}
                        <span className="kb-fact kb-num">
                          {t('workbench.docCount', { count: docsTotal })}
                        </span>
                      </>
                    )}
                   </div>
                </div>
              )}
            </div>
            <div className="kb-head-actions kb-workbench-actions">
              {wbTab === 'documents' && (
                <>
              {folders.length > 0 && (
                <Select
                  value={folderFilter === '' ? ALL_FOLDERS_OPTION : `${FOLDER_OPTION_PREFIX}${folderFilter}`}
                  onValueChange={(value) => {
                    onFolderFilterChange(
                      typeof value === 'string' && value.startsWith(FOLDER_OPTION_PREFIX)
                        ? value.slice(FOLDER_OPTION_PREFIX.length)
                        : ''
                    )
                  }}
                >
                  <SelectTrigger size="sm" className="kb-folder-select" aria-label={t('folders.select')}>
                    <SelectValue>
                      {folderFilter === '' ? t('folders.all') : folderFilter}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value={ALL_FOLDERS_OPTION}>{t('folders.all')}</SelectItem>
                      {folders.map((folder) => (
                        <SelectItem key={folder.path} value={`${FOLDER_OPTION_PREFIX}${folder.path}`}>
                          {folder.path}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              )}
              <Select
                value={statusFilter}
                onValueChange={(value) => changeStatusFilter(statusFilterOf(value))}
              >
                <SelectTrigger
                  size="sm"
                  className="kb-status-select"
                  aria-label={t('workbench.statusFilter')}
                  title={
                    statusFilter === 'all'
                      ? t('workbench.allStatusesHint')
                      : t(`statusHint.${statusFilter}`)
                  }
                >
                  <SelectValue>
                    {statusFilter === 'all' ? t('doclist.allStatuses') : t(`status.${statusFilter}`)}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="all">
                      <span title={t('workbench.allStatusesHint')}>{t('doclist.allStatuses')}</span>
                    </SelectItem>
                    {STATUS_FILTERS.map((status) => (
                      <SelectItem key={status} value={status}>
                        <span title={t(`statusHint.${status}`)}>{t(`status.${status}`)}</span>
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
               <ViewModeToggle
                 value={viewMode}
                 onChange={setViewMode}
                 label={t('workbench.viewToggle')}
                 listLabel={t('workbench.viewList')}
                 cardLabel={t('workbench.viewCard')}
               />
               <Button
                 variant="outline"
                 size="sm"
                 className="kb-action-secondary"
                 aria-label={t('multimodalSearch.open')}
                 title={t('multimodalSearch.open')}
                 aria-pressed={multimodalOpen}
                 onClick={() => setMultimodalOpen((open) => !open)}
               >
                 <IconPhoto size={15} aria-hidden="true" />
                 <span className="kb-action-label">{t('multimodalSearch.open')}</span>
               </Button>
              {pendingTranscribeCount > 0 && (
                <Button
                  variant="outline"
                  size="sm"
                  className="kb-action-secondary"
                  aria-label={t('workbench.transcribePendingHint')}
                  title={t('workbench.transcribePendingHint')}
                  disabled={jobBusy}
                  onClick={handleTranscribePending}
                >
                  {transcribeBusy ? (
                    <IconLoader2 size={15} className="kb-spin" aria-hidden="true" />
                  ) : (
                    <IconRobot size={15} aria-hidden="true" />
                  )}
                  <span className="kb-action-label">
                    {transcribeBusy ? t('workbench.transcribing') : t('workbench.transcribePending')}
                  </span>
                </Button>
              )}
                </>
              )}
              {devMode && (
                <Button
                  variant="outline"
                  size="sm"
                  className="kb-action-secondary"
                  aria-label={t('actions.rebuild')}
                  disabled={kbStats === undefined || jobBusy}
                  onClick={() => setConfirm({ kind: 'rebuild' })}
                >
                  <IconDatabase size={15} aria-hidden="true" />
                  <span className="kb-action-label">{t('actions.rebuild')}</span>
                </Button>
              )}
              <Button
                variant="outline"
                size="icon-sm"
                aria-label={t('actions.properties')}
                title={t('actions.properties')}
                disabled={kbStats === undefined}
                onClick={() => setPropertiesOpen(true)}
              >
                <IconSettings size={15} aria-hidden="true" />
              </Button>
              <Button
                variant="outline"
                size="icon-sm"
                aria-label={t('actions.refresh')}
                title={t('actions.refresh')}
                onClick={onRefresh}
              >
                <IconRefresh size={15} aria-hidden="true" />
              </Button>
              <Button
                size="sm"
                className="kb-action-primary"
                aria-label={t('actions.ingest')}
                onClick={onOpenIngest}
              >
                <IconUpload size={15} aria-hidden="true" />
                <span className="kb-action-label">{t('actions.ingest')}</span>
              </Button>
            </div>
          </div>
          <div className="kb-workbench-tabbar kb-content-frame">
            <TabsList aria-label={t('workbench.tabsLabel')}>
              <TabsTrigger value="documents">{t('workbench.tab.documents')}</TabsTrigger>
              <TabsTrigger value="diagnostics">{t('workbench.tab.diagnostics')}</TabsTrigger>
            </TabsList>
          </div>
        </header>
      )}

      {currentJobEntry !== undefined && (
        <div className="kb-job-banner">
          <div className="kb-content-frame">
            <KbJobProgressPanel
              entry={currentJobEntry}
              onCancel={() => {
                jobTracker.cancel(kbId)
              }}
              onDismiss={() => jobTracker.dismiss(kbId)}
            />
          </div>
        </div>
      )}

      {docId !== undefined ? (
        <DocViewer
          key={docId}
          kbId={kbId}
          docId={docId}
          docs={docs}
          reloadKey={reloadKey}
          devMode={devMode}
          reparsingIds={reparsingIds}
          onBack={() => onSelectDoc(undefined)}
          onOpenDoc={onSelectDoc}
          onOpenFolder={onOpenFolder}
          onReparse={handleReparse}
          onDelete={handleDeleteRequest}
          onMutated={onMutated}
        />
      ) : (
        <>
          <TabsContent value="documents" className="kb-tab-body">
          <div className={draggingFolder ? 'kb-docs-layout kb-docs-layout--resizing' : 'kb-docs-layout'}>
            {folders.length > 0 && (
              <>
                <aside
                  className="kb-folder-sidebar"
                  aria-label={t('folders.title')}
                  style={{ width: effectiveFolderWidth }}
                >
                  <div className="kb-folder-sidebar-head">{t('folders.title')}</div>
                  <div className="kb-folder-sidebar-scroll">
                    <FolderSidebar
                      key={kbId}
                      folders={folders}
                      totalDocs={foldersTotalDocs}
                      activePath={folderFilter}
                      onSelect={onFolderFilterChange}
                    />
                  </div>
                </aside>
                <div
                  className="kb-folder-resizer"
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={t('folders.resize')}
                  aria-valuenow={effectiveFolderWidth}
                  aria-valuemin={MIN_FOLDER_WIDTH}
                  aria-valuemax={MAX_FOLDER_WIDTH}
                  title={t('folders.resizeHint')}
                  tabIndex={0}
                  data-dragging={draggingFolder ? 'true' : 'false'}
                  onPointerDown={startFolderResize}
                  onPointerMove={moveFolderResize}
                  onPointerUp={finishFolderResize}
                  onPointerCancel={finishFolderResize}
                  onLostPointerCapture={finishFolderResize}
                  onDoubleClick={resetFolderWidth}
                  onKeyDown={handleFolderResizeKeyDown}
                />
              </>
            )}
             <div className="kb-docs-scroll">
               <div className="kb-content-frame">
                {multimodalOpen ? (
                  <MultimodalSearch
                    key={kbId}
                    kbId={kbId}
                    onOpenDoc={(id) => {
                      setMultimodalOpen(false)
                      onSelectDoc(id)
                    }}
                    onClose={() => setMultimodalOpen(false)}
                    onMutated={onMutated}
                  />
                ) : (
                  <>
                    {viewMode === 'list' ? (
                      <DocumentListView
                        docs={docs}
                        loading={docsLoading}
                        error={docsError}
                        filtered={filtered}
                        folderFilter={folderFilter}
                        activeDocId={docId}
                        devMode={devMode}
                        reparsingIds={reparsingIds}
                        onOpen={onSelectDoc}
                        onReparse={handleReparse}
                        onDelete={handleDeleteRequest}
                      />
                    ) : (
                      <DocumentCardView
                        docs={docs}
                        loading={docsLoading}
                        error={docsError}
                        filtered={filtered}
                        folderFilter={folderFilter}
                        activeDocId={docId}
                        devMode={devMode}
                        reparsingIds={reparsingIds}
                        onOpen={onSelectDoc}
                        onReparse={handleReparse}
                        onDelete={handleDeleteRequest}
                      />
                    )}
                    {docsError === undefined && (docsLoading || docsTotal > 0) && (
                      <DocumentPagination
                        page={page}
                        pageCount={pageCount}
                        pageSize={pageSize}
                        loading={docsLoading}
                        onPageChange={onPageChange}
                        onPageSizeChange={changePageSize}
                      />
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
          </TabsContent>
          <TabsContent value="diagnostics" className="kb-tab-body">
            <div className="kb-docs-scroll">
              <div className="kb-content-frame">
                <SearchPanel key={kbId} kbId={kbId} onOpenDoc={onSelectDoc} />
              </div>
            </div>
          </TabsContent>
        </>
      )}
      </Tabs>

      {propertiesOpen && kbStats !== undefined && (
        <KbPropertiesDialog
          mode="edit"
          kb={kbStats}
          devMode={devMode}
          onClose={() => setPropertiesOpen(false)}
          onSaved={() => onMutated()}
          onDeleted={() => {
            onBackToList()
            onMutated()
          }}
        />
      )}

      {confirm !== undefined && (
        <ConfirmDialog
          title={confirm.kind === 'delete' ? t('confirm.deleteTitle') : t('confirm.rebuildTitle')}
          body={
            confirm.kind === 'delete'
              ? t('confirm.deleteBody', { title: confirm.title })
              : t('confirm.rebuildBody', { name: kbName })
          }
          danger={confirm.kind === 'delete'}
          onCancel={() => setConfirm(undefined)}
          onConfirm={runConfirm}
        />
      )}
    </div>
  )
}
