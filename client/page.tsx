import * as React from 'react'
import { useSearchParams } from 'react-router'
import {
  Badge,
  Button,
  PageHeader,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  TooltipProvider
} from '@chatluna/ui-kit'
import { apiErrorMessage, useTranslate } from '@chatluna/ui-client/client'
import { useStored } from '@chatluna/ui-storage'
import { IconSearch } from '@tabler/icons-react'
import { fetchEngine, fetchOverview } from './api.ts'
import { parseColorway } from './colorways.ts'
import type { ColorwayId } from './colorways.ts'
import { SettingsPanel } from './engine-panel.tsx'
import { GlobalSearchDialog } from './global-search-dialog.tsx'
import type { ViewMode } from './document-views.tsx'
import { IngestDialog } from './ingest-dialog.tsx'
import { KbList, KbListToolbar, type KbSort } from './kb-list.tsx'
import { KbPropertiesDialog } from './kb-properties-dialog.tsx'
import { KbWorkbench } from './kb-workbench.tsx'
import { RulesPanel } from './rules-panel.tsx'
import type {
  KbEngineView,
  KbIngestResultView,
  KbOverviewView
} from './types.ts'
import './kb.css'

type MainTab = 'knowledge' | 'permissions' | 'settings'

const DEV_MODE_STORAGE_KEY = 'chatluna.kb.v3.devMode'
const COLORWAY_STORAGE_KEY = 'chatluna.kb.v3.colorway'
const KB_VIEW_STORAGE_KEY = 'chatluna.kb.v3.kbView'

function mainTabOf(value: unknown): MainTab {
  if (value === 'permissions' || value === 'rules') return 'permissions'
  if (value === 'settings' || value === 'engine') return 'settings'
  return 'knowledge'
}

function parseBool(value: unknown): boolean {
  return value === true || value === 'true' || value === 1 || value === '1'
}

function parseKbViewMode(value: unknown): ViewMode {
  return value === 'list' ? 'list' : 'card'
}

function textParam(value: string | null): string {
  return value === null ? '' : value.trim()
}

function parsePageParam(value: string | null): number {
  if (value === null || value.trim() === '') return 1
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : 1
}

function preferredKbId(kbParam: string, overview: KbOverviewView | undefined): string {
  if (kbParam !== '') return kbParam
  return overview?.activeKbId ?? ''
}

export function KbPage() {
  const t = useTranslate('kb')
  const [searchParams, setSearchParams] = useSearchParams()
  const rawTab = searchParams.get('tab')
  const tab = mainTabOf(rawTab)
  const kbParam = textParam(searchParams.get('kb')) || textParam(searchParams.get('kbId'))
  const docParam = textParam(searchParams.get('doc')) || textParam(searchParams.get('docId'))
  const docId = docParam === '' ? undefined : docParam
  const folderParam = textParam(searchParams.get('folder'))
  const pageParam = parsePageParam(searchParams.get('page'))

  const [overview, setOverview] = React.useState<KbOverviewView>()
  const [devMode, setDevMode] = useStored<boolean>(DEV_MODE_STORAGE_KEY, parseBool)
  const [colorway, setColorway] = useStored<ColorwayId>(COLORWAY_STORAGE_KEY, parseColorway)
  const [engine, setEngine] = React.useState<KbEngineView>()
  const [overviewError, setOverviewError] = React.useState<string>()
  const [engineError, setEngineError] = React.useState<string>()
  const [reloadKey, setReloadKey] = React.useState(0)
  const [ingestOpen, setIngestOpen] = React.useState(false)
  const [searchOpen, setSearchOpen] = React.useState(false)
  const [kbSort, setKbSort] = React.useState<KbSort>('default')
  const [kbViewMode, setKbViewMode] = useStored<ViewMode>(KB_VIEW_STORAGE_KEY, parseKbViewMode)
  const [kbCreateOpen, setKbCreateOpen] = React.useState(false)

  const refresh = React.useCallback(() => setReloadKey((value) => value + 1), [])

  const updateParams = React.useCallback(
    (patch: {
      tab?: MainTab
      kb?: string
      doc?: string | undefined
      folder?: string | undefined
      page?: number | undefined
    }) => {
      setSearchParams(
        (current) => {
          const next = new URLSearchParams(current)
          if (patch.tab !== undefined) {
            if (patch.tab === 'knowledge') next.delete('tab')
            else next.set('tab', patch.tab)
          }
          if (patch.kb !== undefined) {
            if (patch.kb === '') next.delete('kb')
            else next.set('kb', patch.kb)
          }
          if ('doc' in patch) {
            if (patch.doc === undefined || patch.doc === '') next.delete('doc')
            else next.set('doc', patch.doc)
          }
          if ('folder' in patch) {
            if (patch.folder === undefined || patch.folder === '') next.delete('folder')
            else next.set('folder', patch.folder)
          }
          if ('page' in patch) {
            if (patch.page === undefined || patch.page <= 1) next.delete('page')
            else next.set('page', String(Math.floor(patch.page)))
          }
          return next
        },
        { replace: true }
      )
    },
    [setSearchParams]
  )

  React.useEffect(() => {
    const rawTab = searchParams.get('tab')
    const legacySearch = rawTab === 'search'
    const legacyEngine = rawTab === 'engine'
    const legacyRules = rawTab === 'rules'
    const hasPanel = searchParams.has('panel')
    if (!searchParams.has('kbId') && !searchParams.has('docId') && !legacySearch && !legacyEngine && !legacyRules && !hasPanel) {
      return
    }
    const next = new URLSearchParams(searchParams)
    const legacyKb = next.get('kbId')
    if (legacyKb !== null) {
      if (!next.has('kb')) next.set('kb', legacyKb)
      next.delete('kbId')
    }
    const legacyDoc = next.get('docId')
    if (legacyDoc !== null) {
      if (!next.has('doc')) next.set('doc', legacyDoc)
      next.delete('docId')
    }
    if (legacySearch) {
      next.delete('tab')
      next.delete('panel')
      setSearchOpen(true)
    } else if (legacyEngine) {
      next.set('tab', 'settings')
      next.delete('panel')
    } else if (legacyRules) {
      next.set('tab', 'permissions')
      next.delete('panel')
    } else if (hasPanel) {
      next.delete('panel')
    }
    setSearchParams(next, { replace: true })
  }, [searchParams, setSearchParams])

  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.repeat) return
      if (event.key.toLowerCase() !== 'k' || !event.altKey) return
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      setSearchOpen((open) => !open)
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])

  React.useEffect(() => {
    const controller = new AbortController()
    fetchOverview(undefined, { signal: controller.signal }).then(
      (value) => {
        if (controller.signal.aborted) return
        setOverview(value)
        setOverviewError(undefined)
      },
      (reason: unknown) => {
        if (controller.signal.aborted) return
        setOverviewError(apiErrorMessage(reason))
      }
    )
    return () => controller.abort()
  }, [reloadKey])

  React.useEffect(() => {
    const controller = new AbortController()
    fetchEngine({ signal: controller.signal }).then(
      (value) => {
        if (controller.signal.aborted) return
        setEngine(value)
        setEngineError(undefined)
      },
      (reason: unknown) => {
        if (controller.signal.aborted) return
        setEngineError(apiErrorMessage(reason))
      }
    )
    return () => controller.abort()
  }, [reloadKey])

  const kbs = React.useMemo(() => overview?.kbs ?? [], [overview])
  const kbStats = kbParam === '' ? undefined : kbs.find((kb) => kb.kbId === kbParam)

  React.useEffect(() => {
    if (overview === undefined || kbParam === '') return
    if (overview.kbs.some((kb) => kb.kbId === kbParam)) return
    updateParams({ kb: '', doc: undefined, folder: undefined, page: undefined })
  }, [overview, kbParam, updateParams])

  const showWorkbench = kbParam !== '' && (overview === undefined || kbStats !== undefined)
  const readingDoc = tab === 'knowledge' && showWorkbench && docId !== undefined
  const overviewLoading = overview === undefined && overviewError === undefined

  const openKb = (kbId: string) => {
    updateParams({ kb: kbId, doc: undefined, folder: undefined, page: undefined })
  }

  const backToList = () => {
    updateParams({ kb: '', doc: undefined, folder: undefined, page: undefined })
  }

  const selectDoc = (nextDocId: string | undefined) => {
    updateParams({ doc: nextDocId })
  }

  const changeFolderFilter = React.useCallback(
    (path: string) => {
      updateParams({ folder: path === '' ? undefined : path, page: undefined })
    },
    [updateParams]
  )

  const changePage = React.useCallback(
    (next: number) => {
      updateParams({ page: next <= 1 ? undefined : next })
    },
    [updateParams]
  )

  const openFolderFromDoc = React.useCallback(
    (path: string) => {
      updateParams({ doc: undefined, folder: path === '' ? undefined : path, page: undefined })
    },
    [updateParams]
  )

  const openSearchHit = (hitKbId: string, hitDocId: string) => {
    const kbId = hitKbId !== '' ? hitKbId : preferredKbId(kbParam, overview)
    updateParams({ tab: 'knowledge', kb: kbId, doc: hitDocId, folder: undefined, page: undefined })
  }

  const handleIngested = (result?: KbIngestResultView) => {
    refresh()
    if (result !== undefined) {
      setIngestOpen(false)
      updateParams({ tab: 'knowledge', kb: kbParam, doc: result.doc.id, folder: undefined, page: undefined })
    }
  }

  return (
    <TooltipProvider>
      <div className="kb-page" data-kb-colorway={colorway}>
        <Tabs
          value={tab}
          onValueChange={(value) => {
            updateParams({ tab: mainTabOf(value) })
          }}
          className="kb-tabs"
        >
          {!readingDoc && (
            <div className="kb-header">
              <div className="kb-content-frame kb-header-inner">
              <PageHeader
              flush
              title={t('title')}
              actions={
                <div className="kb-head-action-row">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="kb-search-trigger"
                    onClick={() => setSearchOpen(true)}
                    title={`${t('globalSearch.open')} · Ctrl+Alt+K`}
                    aria-label={`${t('globalSearch.open')} · Ctrl+Alt+K`}
                  >
                    <IconSearch size={15} aria-hidden="true" />
                    <span className="kb-search-trigger-label">{t('globalSearch.label')}</span>
                    <kbd className="kb-search-kbd">Ctrl+Alt+K</kbd>
                  </Button>
                </div>
              }
              />
              <div className="kb-header-row">
                <TabsList>
                  <TabsTrigger value="knowledge">{t('tabs.knowledge')}</TabsTrigger>
                  <TabsTrigger value="permissions">{t('tabs.permissions')}</TabsTrigger>
                  <TabsTrigger value="settings">
                    {t('tabs.settings')}
                    {engineError !== undefined && (
                      <Badge variant="destructive" className="kb-tab-dot" aria-hidden="true" />
                    )}
                  </TabsTrigger>
                </TabsList>
                {tab === 'knowledge' && !showWorkbench && (
                  <KbListToolbar
                    sort={kbSort}
                    onSortChange={setKbSort}
                    viewMode={kbViewMode}
                    onViewModeChange={setKbViewMode}
                    onCreate={() => setKbCreateOpen(true)}
                    onRefresh={refresh}
                  />
                )}
              </div>
              </div>
            </div>
          )}

          <TabsContent value="knowledge" className="kb-tab-body">
            {showWorkbench ? (
              <KbWorkbench
                kbId={kbParam}
                kbStats={kbStats}
                docId={docId}
                reloadKey={reloadKey}
                devMode={devMode}
                folderFilter={folderParam}
                onFolderFilterChange={changeFolderFilter}
                page={pageParam}
                onPageChange={changePage}
                onOpenFolder={openFolderFromDoc}
                onBackToList={backToList}
                onSelectDoc={selectDoc}
                onOpenIngest={() => setIngestOpen(true)}
                onRefresh={refresh}
                onMutated={refresh}
              />
            ) : (
              <KbList
                kbs={overview?.kbs}
                loading={overviewLoading}
                error={overviewError}
                devMode={devMode}
                sort={kbSort}
                viewMode={kbViewMode}
                onOpenKb={openKb}
                onRefresh={refresh}
              />
            )}
          </TabsContent>

          <TabsContent value="permissions" className="kb-tab-body">
            <div className="kb-pane-scroll">
              <div className="kb-engine-workbench kb-content-frame">
                <RulesPanel onChanged={refresh} />
              </div>
            </div>
          </TabsContent>

          <TabsContent value="settings" className="kb-tab-body">
            <SettingsPanel
              engine={engine}
              error={engineError}
              kbs={kbs}
              overviewLoading={overviewLoading}
              overviewError={overviewError}
              devMode={devMode}
              colorway={colorway}
              onDevModeChange={setDevMode}
              onColorwayChange={setColorway}
              onRefresh={refresh}
              onOpenKb={(kbId) =>
                updateParams({ tab: 'knowledge', kb: kbId, doc: undefined, folder: undefined, page: undefined })
              }
            />
          </TabsContent>
        </Tabs>

        <GlobalSearchDialog
          open={searchOpen}
          onOpenChange={setSearchOpen}
          kbs={kbs}
          devMode={devMode}
          onOpenDoc={openSearchHit}
        />

        {ingestOpen && kbParam !== '' && (
          <IngestDialog
            kbId={kbParam}
            onClose={() => setIngestOpen(false)}
            onIngested={handleIngested}
          />
        )}

        {kbCreateOpen && (
          <KbPropertiesDialog
            mode="create"
            devMode={devMode}
            onClose={() => setKbCreateOpen(false)}
            onSaved={() => {
              setKbCreateOpen(false)
              refresh()
            }}
            onDeleted={() => undefined}
          />
        )}
      </div>
    </TooltipProvider>
  )
}
