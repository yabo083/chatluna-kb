import * as React from 'react'
import {
  Alert,
  AlertDescription,
  Badge,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Input
} from '@chatluna/ui-kit'
import { apiErrorMessage, useTranslate } from '@chatluna/ui-client/client'
import { IconSearch } from '@tabler/icons-react'
import { searchKb } from './api.ts'
import type { KbKbStatsView } from './types.ts'

const DEBOUNCE_MS = 250
const RESULT_LIMIT = 40

interface GlobalSearchHit {
  key: string
  kbId: string
  kbName: string
  docId: string
  title: string
  snippet: string
  score: number
}

export function GlobalSearchDialog({
  open,
  onOpenChange,
  kbs,
  devMode,
  onOpenDoc
}: {
  open: boolean
  onOpenChange(open: boolean): void
  kbs: readonly KbKbStatsView[]
  devMode: boolean
  onOpenDoc(kbId: string, docId: string): void
}) {
  const t = useTranslate('kb')
  const [query, setQuery] = React.useState('')
  const [results, setResults] = React.useState<readonly GlobalSearchHit[]>([])
  const [searchedQuery, setSearchedQuery] = React.useState('')
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string>()
  const seqRef = React.useRef(0)
  const abortRef = React.useRef<AbortController | undefined>(undefined)
  const timerRef = React.useRef<number | undefined>(undefined)

  const runSearch = React.useCallback(
    (term: string) => {
      if (kbs.length === 0) {
        setResults([])
        setSearchedQuery('')
        setLoading(false)
        setError(undefined)
        return
      }
      const seq = seqRef.current + 1
      seqRef.current = seq
      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller
      setLoading(true)
      setError(undefined)
      setSearchedQuery(term)
      const kbNames = new Map(kbs.map((kb) => [kb.kbId, kb.name]))
      searchKb({
        kbId: '*',
        query: term,
        k: 20,
        mode: 'hybrid',
        signal: controller.signal
      }).then(
        (result) => {
          if (seqRef.current !== seq || controller.signal.aborted) return
          const merged = new Map<string, GlobalSearchHit>()
          for (const hit of result.hits) {
            const kbId = hit.kbId !== '' ? hit.kbId : result.kbId
            const kbName = kbNames.get(kbId) ?? kbId
            const score = hit.rerankScore ?? hit.rrfScore
            const key = `${kbId}:${hit.docId}`
            const existing = merged.get(key)
            if (existing === undefined || score > existing.score) {
              merged.set(key, {
                key,
                kbId,
                kbName,
                docId: hit.docId,
                title: hit.title,
                snippet: hit.snippet,
                score
              })
            }
          }
          const sorted = Array.from(merged.values())
            .sort((left, right) => right.score - left.score)
            .slice(0, RESULT_LIMIT)
          setResults(sorted)
          setLoading(false)
        },
        (reason: unknown) => {
          if (seqRef.current !== seq || controller.signal.aborted) return
          setResults([])
          setError(apiErrorMessage(reason))
          setLoading(false)
        }
      )
    },
    [kbs]
  )

  React.useEffect(() => {
    if (!open) return
    const term = query.trim()
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current)
      timerRef.current = undefined
    }
    if (term === '') {
      seqRef.current += 1
      abortRef.current?.abort()
      abortRef.current = undefined
      setResults([])
      setSearchedQuery('')
      setLoading(false)
      setError(undefined)
      return
    }
    if (kbs.length === 0) {
      setResults([])
      setSearchedQuery('')
      setLoading(false)
      setError(undefined)
      return
    }
    seqRef.current += 1
    abortRef.current?.abort()
    abortRef.current = undefined
    setLoading(true)
    setError(undefined)
    timerRef.current = window.setTimeout(() => {
      timerRef.current = undefined
      runSearch(term)
    }, DEBOUNCE_MS)
    return () => {
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current)
        timerRef.current = undefined
      }
    }
  }, [open, query, kbs.length, runSearch])

  React.useEffect(() => {
    if (open) return
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current)
      timerRef.current = undefined
    }
    seqRef.current += 1
    abortRef.current?.abort()
    abortRef.current = undefined
    setQuery('')
    setResults([])
    setSearchedQuery('')
    setLoading(false)
    setError(undefined)
  }, [open])

  React.useEffect(
    () => () => {
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
      abortRef.current?.abort()
    },
    []
  )

  const trimmedQuery = query.trim()
  const searching = trimmedQuery !== '' && (loading || searchedQuery !== trimmedQuery)

  const submitNow = () => {
    if (trimmedQuery === '') return
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current)
      timerRef.current = undefined
    }
    runSearch(trimmedQuery)
  }

  const openHit = (hit: GlobalSearchHit) => {
    onOpenDoc(hit.kbId, hit.docId)
    onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[88dvh] flex-col overflow-hidden sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t('globalSearch.title')}</DialogTitle>
          <DialogDescription>{t('globalSearch.description')}</DialogDescription>
        </DialogHeader>
        <div className="kb-global-search-field">
          <IconSearch size={16} aria-hidden="true" className="kb-global-search-icon" />
          <Input
            autoFocus
            value={query}
            onChange={(event: React.ChangeEvent<HTMLInputElement>) => setQuery(event.target.value)}
            onKeyDown={(event: React.KeyboardEvent<HTMLInputElement>) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                submitNow()
              }
            }}
            placeholder={t('globalSearch.placeholder')}
            aria-label={t('globalSearch.placeholder')}
            className="kb-global-search-input"
          />
        </div>
        <div className="kb-global-search-body">
          {kbs.length === 0 && (
            <Empty className="kb-global-search-empty">
              <EmptyHeader>
                <EmptyTitle>{t('globalSearch.noKb')}</EmptyTitle>
              </EmptyHeader>
            </Empty>
          )}
          {kbs.length > 0 && trimmedQuery === '' && (
            <Empty className="kb-global-search-empty">
              <EmptyHeader>
                <EmptyDescription>{t('globalSearch.hint')}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
          {kbs.length > 0 && trimmedQuery !== '' && searching && (
            <Empty className="kb-global-search-state" role="status">
              <EmptyHeader>
                <EmptyDescription>{t('globalSearch.searching')}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
          {kbs.length > 0 && trimmedQuery !== '' && !searching && error !== undefined && (
            <Alert variant="destructive" className="kb-global-search-error">
              <AlertDescription>{t('globalSearch.failed', { message: error })}</AlertDescription>
            </Alert>
          )}
          {kbs.length > 0 &&
            trimmedQuery !== '' &&
            !searching &&
            error === undefined &&
            results.length === 0 && (
              <Empty className="kb-global-search-empty">
                <EmptyHeader>
                  <EmptyTitle>{t('globalSearch.empty')}</EmptyTitle>
                  <EmptyDescription>{t('globalSearch.emptyHint')}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
          {kbs.length > 0 &&
            trimmedQuery !== '' &&
            !searching &&
            error === undefined &&
            results.length > 0 && (
              <div className="kb-global-search-list">
                {results.map((hit) => (
                  <button
                    key={hit.key}
                    type="button"
                    className="kb-global-search-hit"
                    onClick={() => openHit(hit)}
                  >
                    <span className="kb-global-search-hit-head">
                      <Badge variant="outline" className="kb-global-search-kb">
                        {hit.kbName}
                      </Badge>
                      {devMode && (
                        <Badge variant="secondary" className="kb-global-search-score kb-num">
                          {t('globalSearch.devScore', { score: hit.score.toFixed(4) })}
                        </Badge>
                      )}
                    </span>
                    <span className="kb-global-search-hit-title">{hit.title}</span>
                    {hit.snippet !== '' && (
                      <span className="kb-global-search-snippet">{hit.snippet}</span>
                    )}
                  </button>
                ))}
              </div>
            )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
