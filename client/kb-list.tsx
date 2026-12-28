import * as React from 'react'
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Separator,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@chatluna/ui-kit'
import { useTranslate } from '@chatluna/ui-client/client'
import { IconChevronRight, IconPlus, IconRefresh } from '@tabler/icons-react'
import { KbTypeGlyph, ViewModeToggle, type ViewMode } from './document-views.tsx'
import { formatInt } from './format.ts'
import type { KbKbStatsView } from './types.ts'

export type KbSort = 'default' | 'name' | 'docs' | 'chunks'

const SORT_OPTIONS: readonly KbSort[] = ['default', 'name', 'docs', 'chunks']
const SKELETON_COUNT = 6

function sortOf(value: unknown): KbSort {
  if (value === 'name' || value === 'docs' || value === 'chunks') return value
  return 'default'
}

function compareName(left: KbKbStatsView, right: KbKbStatsView): number {
  return left.name.localeCompare(right.name)
}

function sortKbs(list: readonly KbKbStatsView[], sort: KbSort): KbKbStatsView[] {
  const sorted = [...list]
  if (sort === 'name') sorted.sort(compareName)
  else if (sort === 'docs') sorted.sort((a, b) => b.docCount - a.docCount || compareName(a, b))
  else if (sort === 'chunks') sorted.sort((a, b) => b.chunkCount - a.chunkCount || compareName(a, b))
  return sorted
}

export function KbListToolbar({
  sort,
  onSortChange,
  viewMode,
  onViewModeChange,
  onCreate,
  onRefresh
}: {
  sort: KbSort
  onSortChange(sort: KbSort): void
  viewMode: ViewMode
  onViewModeChange(viewMode: ViewMode): void
  onCreate(): void
  onRefresh(): void
}) {
  const t = useTranslate('kb')
  return (
    <div className="kb-list-toolbar">
      <Select value={sort} onValueChange={(value) => onSortChange(sortOf(value))}>
        <SelectTrigger size="sm" className="kb-sort-select" aria-label={t('list.sortLabel')}>
          <SelectValue>{t(`list.sort.${sort}`)}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {SORT_OPTIONS.map((option) => (
              <SelectItem key={option} value={option}>
                {t(`list.sort.${option}`)}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      <ViewModeToggle
        value={viewMode}
        onChange={onViewModeChange}
        label={t('list.viewToggle')}
        listLabel={t('list.viewList')}
        cardLabel={t('list.viewCard')}
      />
      <Button size="sm" onClick={onCreate}>
        <IconPlus size={15} aria-hidden="true" />
        {t('list.create')}
      </Button>
      <Button variant="outline" size="sm" onClick={onRefresh}>
        <IconRefresh size={15} aria-hidden="true" />
        {t('actions.refresh')}
      </Button>
    </div>
  )
}

export function KbList({
  kbs,
  loading,
  error,
  devMode,
  sort,
  viewMode,
  onOpenKb,
  onRefresh
}: {
  kbs: readonly KbKbStatsView[] | undefined
  loading: boolean
  error: string | undefined
  devMode: boolean
  sort: KbSort
  viewMode: ViewMode
  onOpenKb(kbId: string): void
  onRefresh(): void
}) {
  const t = useTranslate('kb')

  const sorted = React.useMemo(() => sortKbs(kbs ?? [], sort), [kbs, sort])

  const summary = React.useMemo(
    () =>
      sorted.reduce(
        (total, kb) => ({
          docs: total.docs + kb.docCount,
          chunks: total.chunks + kb.chunkCount,
          vectors: total.vectors + kb.vectorCount
        }),
        { docs: 0, chunks: 0, vectors: 0 }
      ),
    [sorted]
  )

  return (
    <div className="kb-pane-scroll">
      <div className="kb-list-wrap kb-content-frame">
        {error !== undefined && (
          <Alert variant="destructive">
            <AlertTitle>{t('common.error')}</AlertTitle>
            <AlertDescription>
              <div className="kb-banner-body">
                <span>{error}</span>
                <Button variant="outline" size="sm" onClick={onRefresh}>
                  {t('actions.refresh')}
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        )}

        {loading && kbs === undefined && viewMode === 'card' && (
          <div className="kb-card-grid" aria-hidden="true">
            {Array.from({ length: SKELETON_COUNT }, (_, index) => (
              <Card key={index} size="sm" className="kb-card kb-card-skeleton">
                <CardContent className="kb-skeleton-card-body">
                  <Skeleton className="kb-skeleton-line" />
                  <Skeleton className="kb-skeleton-line kb-skeleton-line--short" />
                  <Skeleton className="kb-skeleton-line" />
                </CardContent>
              </Card>
            ))}
          </div>
        )}

        {loading && kbs === undefined && viewMode === 'list' && (
          <div className="kb-doc-skeleton-list" aria-hidden="true">
            {Array.from({ length: SKELETON_COUNT }, (_, index) => (
              <div key={index} className="kb-doc-skeleton-row">
                <Skeleton className="kb-skeleton-line" />
              </div>
            ))}
          </div>
        )}

        {kbs !== undefined && kbs.length === 0 && !loading && error === undefined && (
          <Empty className="py-12">
            <EmptyHeader>
              <EmptyTitle>{t('list.emptyTitle')}</EmptyTitle>
              <EmptyDescription>{t('list.emptyHint')}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent />
          </Empty>
        )}

        {sorted.length > 0 && viewMode === 'card' && (
          <div className="kb-card-grid">
            {sorted.map((kb) => (
              <Card
                key={kb.kbId}
                size="sm"
                className="kb-card"
                role="button"
                tabIndex={0}
                aria-label={kb.name}
                onClick={() => onOpenKb(kb.kbId)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    onOpenKb(kb.kbId)
                  }
                }}
              >
                <CardHeader className="kb-card-head">
                  <div className="kb-card-head-row">
                    <KbTypeGlyph />
                    <CardTitle className="kb-card-title" title={kb.name}>
                      {kb.name}
                    </CardTitle>
                    <IconChevronRight size={16} aria-hidden="true" className="kb-card-chevron" />
                  </div>
                </CardHeader>
                <CardContent className="kb-card-body">
                  <CardDescription className="kb-card-desc" data-empty={kb.description === '' ? 'true' : 'false'}>
                    {kb.description === '' ? t('list.noDescription') : kb.description}
                  </CardDescription>
                  <Separator />
                  <div className="kb-card-stats">
                    <Badge variant="secondary" className="kb-card-stat">
                      <strong className="kb-num">{formatInt(kb.docCount)}</strong>
                      <span>{t('stats.docs')}</span>
                    </Badge>
                    {devMode && (
                      <>
                        <Badge variant="secondary" className="kb-card-stat">
                          <strong className="kb-num">{formatInt(kb.chunkCount)}</strong>
                          <span>{t('stats.chunks')}</span>
                        </Badge>
                        <Badge variant="secondary" className="kb-card-stat">
                          <strong className="kb-num">{formatInt(kb.vectorCount)}</strong>
                          <span>{t('stats.vectors')}</span>
                        </Badge>
                      </>
                    )}
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}

        {sorted.length > 0 && viewMode === 'list' && (
          <div className="kb-table-wrap">
            <Table className={devMode ? 'kb-kb-table' : 'kb-kb-table kb-kb-table--compact'}>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('list.columns.kb')}</TableHead>
                  <TableHead className="kb-num-col">{t('list.columns.docs')}</TableHead>
                  {devMode && (
                    <>
                      <TableHead className="kb-num-col">{t('list.columns.chunks')}</TableHead>
                      <TableHead className="kb-num-col">{t('list.columns.vectors')}</TableHead>
                    </>
                  )}
                  <TableHead className="kb-actions-col">{t('list.columns.actions')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sorted.map((kb) => (
                  <TableRow key={kb.kbId} className="kb-doc-tr" onClick={() => onOpenKb(kb.kbId)}>
                    <TableCell>
                      <button
                        type="button"
                        className="kb-doc-name-btn"
                        title={kb.name}
                        onClick={(event) => {
                          event.stopPropagation()
                          onOpenKb(kb.kbId)
                        }}
                      >
                        <KbTypeGlyph />
                        <span className="kb-doc-name-text">
                          <span className="kb-doc-title">{kb.name}</span>
                          <span className="kb-kb-desc" data-empty={kb.description === '' ? 'true' : 'false'}>
                            {kb.description === '' ? t('list.noDescription') : kb.description}
                          </span>
                        </span>
                      </button>
                    </TableCell>
                    <TableCell className="kb-num-col">{formatInt(kb.docCount)}</TableCell>
                    {devMode && (
                      <>
                        <TableCell className="kb-num-col">{formatInt(kb.chunkCount)}</TableCell>
                        <TableCell className="kb-num-col">{formatInt(kb.vectorCount)}</TableCell>
                      </>
                    )}
                    <TableCell>
                      <div className="kb-row-actions" onClick={(event) => event.stopPropagation()}>
                        <Button variant="ghost" size="sm" onClick={() => onOpenKb(kb.kbId)}>
                          {t('list.open')}
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}

        <div className="kb-list-summary">
          <span>
            {t('list.summary.kbs')} <strong className="kb-num">{sorted.length}</strong>
          </span>
          <span>
            {t('list.summary.docs')} <strong className="kb-num">{formatInt(summary.docs)}</strong>
          </span>
          {devMode && (
            <>
              <span>
                {t('list.summary.chunks')} <strong className="kb-num">{formatInt(summary.chunks)}</strong>
              </span>
              <span>
                {t('list.summary.vectors')} <strong className="kb-num">{formatInt(summary.vectors)}</strong>
              </span>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
