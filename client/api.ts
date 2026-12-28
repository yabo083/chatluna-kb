/** Typed fetch client for /api/kb/* raw routes; authentication and base URL come from @chatluna/ui-client. */
import { ApiError, authFetch, request } from '@chatluna/ui-client/client'
import type {
  KbCreateRequest,
  KbDeleteResultView,
  KbDocumentDeleteResultView,
  KbDocumentDetailView,
  KbDocumentMetaPatch,
  KbDocumentMetaUpdateResultView,
  KbDocumentUpdateRequest,
  KbDocumentUpdateResultView,
  KbDocumentsResponse,
  KbDocKind,
  KbEditableDocumentView,
  KbEg2StatusResponse,
  KbEg2StatusView,
  KbEg2TestRequest,
  KbEg2TestResultView,
  KbEngineView,
  KbEntryView,
  KbFoldersResponse,
  KbFrameworkSyncResult,
  KbIngestResultView,
  KbIngestTextRequest,
  KbIngestUrlRequest,
  KbJobCancelResultView,
  KbJobKind,
  KbJobResponse,
  KbJobsResponse,
  KbJobStartedView,
  KbJobStatus,
  KbJobView,
  KbMetricsView,
  KbMultimodalSearchRequest,
  KbOverviewView,
  KbProbeResult,
  KbReparseResultView,
  KbRuleOptionsView,
  KbRuleView,
  KbRulesView,
  KbSearchResultView,
  KbSettings,
  KbSettingsView,
  KbTranscribeRequest,
  KbUpdateRequest,
  KbZipBatchResponse,
  KbZipBatchResult
} from './types.ts'

function queryOf(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue
    search.set(key, String(value))
  }
  const text = search.toString()
  return text === '' ? '' : `?${text}`
}

function signalInit(options?: { signal?: AbortSignal }): { signal?: AbortSignal } {
  const signal = options?.signal
  return signal === undefined ? {} : { signal }
}

export function fetchOverview(kbId?: string, options?: { signal?: AbortSignal }): Promise<KbOverviewView> {
  return request<KbOverviewView>(`/api/kb/overview${queryOf({ kbId })}`, signalInit(options))
}

export function fetchEngine(options?: { signal?: AbortSignal }): Promise<KbEngineView> {
  return request<KbEngineView>('/api/kb/engine', signalInit(options))
}

export function fetchKbMetrics(options?: { signal?: AbortSignal }): Promise<KbMetricsView> {
  return request<KbMetricsView>('/api/kb/metrics', signalInit(options))
}

export function fetchKbSettings(options?: { signal?: AbortSignal }): Promise<KbSettingsView> {
  return request<KbSettingsView>('/api/kb/settings', signalInit(options))
}

export function fetchEg2Status(options?: { signal?: AbortSignal }): Promise<KbEg2StatusView> {
  return request<KbEg2StatusResponse>('/api/kb/eg2/status', signalInit(options)).then((data) => data.status)
}

export function probeEg2(options?: { signal?: AbortSignal }): Promise<KbEg2StatusView> {
  return request<KbEg2StatusResponse>('/api/kb/eg2/probe', { method: 'POST', ...signalInit(options) }).then(
    (data) => data.status
  )
}

export function testEg2Connection(input: KbEg2TestRequest): Promise<KbEg2TestResultView> {
  const body: KbEg2TestRequest = { topology: input.topology }
  const textUrl = input.textUrl?.trim() ?? ''
  if (textUrl !== '') body.textUrl = textUrl
  const multimodalUrl = input.multimodalUrl?.trim() ?? ''
  if (multimodalUrl !== '') body.multimodalUrl = multimodalUrl
  const apiKey = input.apiKey?.trim() ?? ''
  if (apiKey !== '') body.apiKey = apiKey
  if (input.requireMultimodal !== undefined) body.requireMultimodal = input.requireMultimodal
  return request<KbEg2TestResultView>('/api/kb/eg2/test', { method: 'POST', body })
}

export function syncFrameworkEmbed(): Promise<KbFrameworkSyncResult> {
  return request<KbFrameworkSyncResult>('/api/kb/eg2/sync-framework-embed', {
    method: 'POST',
    body: { confirm: true }
  })
}

export function updateKbSettings(patch: Partial<KbSettings>): Promise<KbSettingsView> {
  return request<KbSettingsView>('/api/kb/settings', { method: 'PATCH', body: patch })
}

export function createKb(payload: KbCreateRequest): Promise<KbEntryView> {
  return request<KbEntryView>('/api/kb', { method: 'POST', body: payload })
}

export function updateKb(kbId: string, payload: KbUpdateRequest): Promise<KbEntryView> {
  return request<KbEntryView>(`/api/kb/${encodeURIComponent(kbId)}`, { method: 'PATCH', body: payload })
}

export function deleteKb(kbId: string): Promise<KbDeleteResultView> {
  return request<KbDeleteResultView>(`/api/kb/${encodeURIComponent(kbId)}`, { method: 'DELETE' })
}

export function fetchDocuments(
  kbId: string,
  options: {
    status?: string
    keyword?: string
    folder?: string
    limit?: number
    offset?: number
    signal?: AbortSignal
  } = {}
): Promise<KbDocumentsResponse> {
  return request<KbDocumentsResponse>(
    `/api/kb/documents${queryOf({
      kbId,
      status: options.status,
      keyword: options.keyword,
      folder: options.folder,
      limit: options.limit,
      offset: options.offset
    })}`,
    signalInit(options)
  )
}

export function fetchFolders(kbId: string, options?: { signal?: AbortSignal }): Promise<KbFoldersResponse> {
  return request<KbFoldersResponse>(`/api/kb/folders${queryOf({ kbId })}`, signalInit(options))
}

export function fetchDocument(docId: string, options?: { signal?: AbortSignal }): Promise<KbDocumentDetailView> {
  return request<KbDocumentDetailView>(`/api/kb/document/${encodeURIComponent(docId)}`, signalInit(options))
}

export function fetchEditableDocument(
  docId: string,
  options?: { signal?: AbortSignal }
): Promise<KbEditableDocumentView> {
  return request<KbEditableDocumentView>(`/api/kb/document/${encodeURIComponent(docId)}/raw`, signalInit(options))
}

export function updateDocumentContent(
  docId: string,
  payload: KbDocumentUpdateRequest
): Promise<KbDocumentUpdateResultView> {
  return request<KbDocumentUpdateResultView>(`/api/kb/document/${encodeURIComponent(docId)}`, {
    method: 'PATCH',
    body: payload
  })
}

export function updateDocumentMeta(
  docId: string,
  patch: KbDocumentMetaPatch
): Promise<KbDocumentMetaUpdateResultView> {
  return request<KbDocumentMetaUpdateResultView>(`/api/kb/document/${encodeURIComponent(docId)}/meta`, {
    method: 'PATCH',
    body: patch
  })
}

export function transcribeDocumentOrKb(params: KbTranscribeRequest): Promise<KbJobStartedView> {
  const body: KbTranscribeRequest = {}
  if (params.kbId !== undefined) body.kbId = params.kbId
  if (params.docId !== undefined) body.docId = params.docId
  if (params.force !== undefined) body.force = params.force
  return request<KbJobStartedView>('/api/kb/transcribe', { method: 'POST', body })
}

export function fetchKbJobs(
  params: { kbId?: string; kind?: KbJobKind; status?: KbJobStatus } = {},
  options?: { signal?: AbortSignal }
): Promise<KbJobView[]> {
  return request<KbJobsResponse>(
    `/api/kb/jobs${queryOf({
      kbId: params.kbId,
      kind: params.kind,
      status: params.status
    })}`,
    signalInit(options)
  ).then((data) => data.jobs)
}

export function fetchKbJob(jobId: string, options?: { signal?: AbortSignal }): Promise<KbJobView> {
  return request<KbJobResponse>(
    `/api/kb/jobs/${encodeURIComponent(jobId)}`,
    signalInit(options)
  ).then((data) => data.job)
}

export function cancelKbJob(jobId: string): Promise<KbJobCancelResultView> {
  return request<KbJobCancelResultView>(`/api/kb/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST'
  })
}

export function isPermissionError(reason: unknown): boolean {
  if (typeof reason !== 'object' || reason === null) return false
  if (Reflect.get(reason, 'status') === 403) return true
  const code = Reflect.get(reason, 'code')
  if (code === 'FORBIDDEN' || code === 'PERMISSION_DENIED') return true
  const message = Reflect.get(reason, 'message')
  return typeof message === 'string' && (message.includes('PERMISSION_DENIED') || message.includes('FORBIDDEN'))
}

export function fetchRules(): Promise<KbRulesView> {
  return request<KbRulesView>('/api/kb/rules')
}

export async function fetchRuleOptions(): Promise<KbRuleOptionsView> {
  const data = await request<{ options: KbRuleOptionsView }>('/api/kb/rule-options')
  return data.options
}

export function saveRules(rules: readonly KbRuleView[]): Promise<KbRulesView> {
  return request<KbRulesView>('/api/kb/rules', {
    method: 'PUT',
    body: { rules }
  })
}

function joinTags(tags: readonly string[] | undefined): string | undefined {
  if (tags === undefined) return undefined
  const normalized = tags.map((tag) => tag.trim()).filter((tag) => tag !== '')
  return normalized.length === 0 ? undefined : normalized.join(',')
}

export function searchKb(params: {
  kbId: string
  query: string
  k?: number
  asOfDate?: string
  mode?: 'hybrid' | 'keyword'
  folder?: string
  kind?: KbDocKind
  tags?: readonly string[]
  signal?: AbortSignal
}): Promise<KbSearchResultView> {
  return request<KbSearchResultView>(
    `/api/kb/search${queryOf({
      kbId: params.kbId,
      query: params.query,
      k: params.k,
      asOfDate: params.asOfDate,
      mode: params.mode,
      folder: params.folder,
      kind: params.kind,
      tags: joinTags(params.tags)
    })}`,
    params.signal === undefined ? {} : { signal: params.signal }
  )
}

export function probeKb(params: {
  kbId: string
  query: string
  asOfDate?: string
  folder?: string
  kind?: KbDocKind
  tags?: readonly string[]
  signal?: AbortSignal
}): Promise<KbProbeResult> {
  return request<KbProbeResult>(
    `/api/kb/probe${queryOf({
      kbId: params.kbId,
      query: params.query,
      asOfDate: params.asOfDate,
      folder: params.folder,
      kind: params.kind,
      tags: joinTags(params.tags)
    })}`,
    params.signal === undefined ? {} : { signal: params.signal }
  )
}

export function searchKbMultimodal(
  kbId: string,
  params: { query?: string; image?: string; audio?: string; signal?: AbortSignal } = {}
): Promise<KbSearchResultView> {
  const body: KbMultimodalSearchRequest = { kbId }
  const query = params.query?.trim() ?? ''
  if (query !== '') body.query = query
  if (params.image !== undefined) body.image = params.image
  if (params.audio !== undefined) body.audio = params.audio
  return request<KbSearchResultView>('/api/kb/search/multimodal', {
    method: 'POST',
    body,
    ...(params.signal === undefined ? {} : { signal: params.signal })
  })
}

export function ingestTextKb(payload: KbIngestTextRequest): Promise<KbIngestResultView> {
  return request<KbIngestResultView>('/api/kb/ingest/text', { method: 'POST', body: payload })
}

export function ingestUrlKb(payload: KbIngestUrlRequest): Promise<KbIngestResultView> {
  return request<KbIngestResultView>('/api/kb/ingest/url', { method: 'POST', body: payload })
}

async function throwResponseError(response: Response): Promise<never> {
  const body: unknown = await response.json().catch(() => undefined)
  const code =
    typeof body === 'object' && body !== null && typeof Reflect.get(body, 'code') === 'string'
      ? Reflect.get(body, 'code')
      : 'INTERNAL'
  const message =
    typeof body === 'object' && body !== null && typeof Reflect.get(body, 'message') === 'string'
      ? Reflect.get(body, 'message')
      : response.statusText
  const details =
    typeof body === 'object' && body !== null ? Reflect.get(body, 'details') : undefined
  throw new ApiError(typeof code === 'string' ? code : 'INTERNAL', typeof message === 'string' ? message : response.statusText, response.status, details)
}

export function ingestFileKb(
  kbId: string,
  file: File,
  extra: {
    title?: string
    docDate?: string
    effectiveFrom?: string
    effectiveUntil?: string
    folderPath?: string
    sourcePath?: string
    onDuplicate?: 'skip' | 'update'
  } = {}
): Promise<KbIngestResultView> {
  const path = `/api/kb/ingest/file${queryOf({
    kbId,
    fileName: file.name,
    title: extra.title,
    docDate: extra.docDate,
    effectiveFrom: extra.effectiveFrom,
    effectiveUntil: extra.effectiveUntil,
    folderPath: extra.folderPath,
    sourcePath: extra.sourcePath,
    onDuplicate: extra.onDuplicate
  })}`
  return authFetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: file
  }).then(async (response) => {
    if (!response.ok) await throwResponseError(response)
    const data: KbIngestResultView = await response.json()
    return data
  })
}

export function ingestZipKb(
  kbId: string,
  file: File,
  extra: { fileName?: string; folderPath?: string; onDuplicate?: 'skip' | 'update' } = {}
): Promise<KbZipBatchResult> {
  const path = `/api/kb/ingest/zip${queryOf({
    kbId,
    fileName: extra.fileName ?? file.name,
    folderPath: extra.folderPath,
    onDuplicate: extra.onDuplicate
  })}`
  return authFetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/zip' },
    body: file
  }).then(async (response) => {
    if (!response.ok) await throwResponseError(response)
    const data: KbZipBatchResponse = await response.json()
    return data.batch
  })
}

export function deleteDocument(docId: string): Promise<KbDocumentDeleteResultView> {
  return request<KbDocumentDeleteResultView>(`/api/kb/document/${encodeURIComponent(docId)}`, {
    method: 'DELETE'
  })
}

export function reparseDocument(docId: string): Promise<KbReparseResultView> {
  return request<KbReparseResultView>(`/api/kb/document/${encodeURIComponent(docId)}/reparse`, {
    method: 'POST'
  })
}

export function rebuildKbIndex(kbId: string): Promise<KbJobStartedView> {
  return request<KbJobStartedView>('/api/kb/rebuild', { method: 'POST', body: { kbId } })
}

export function rebuildKbVectors(kbId: string): Promise<KbJobStartedView> {
  return request<KbJobStartedView>('/api/kb/rebuild-vectors', { method: 'POST', body: { kbId } })
}

export async function fetchAssetBlobUrl(kbId: string, assetId: string, signal?: AbortSignal): Promise<string> {
  const response = await authFetch(
    `/api/kb/${encodeURIComponent(kbId)}/assets/${encodeURIComponent(assetId)}`,
    signal === undefined ? {} : { signal }
  )
  if (!response.ok) throw new Error(`asset unavailable (${response.status})`)
  const blob = await response.blob()
  return URL.createObjectURL(blob)
}

export async function fetchDocumentFileBlob(
  kbId: string,
  docId: string,
  options: { signal?: AbortSignal; download?: boolean } = {}
): Promise<Blob> {
  const path = `/api/kb/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(docId)}/file${options.download === true ? '?download=1' : ''}`
  const response = await authFetch(path, options.signal === undefined ? {} : { signal: options.signal })
  if (!response.ok) await throwResponseError(response)
  return response.blob()
}

/** Fetches the original document bytes into an object URL; the caller owns revoking the returned URL. */
export async function fetchDocumentFileBlobUrl(
  kbId: string,
  docId: string,
  signal?: AbortSignal
): Promise<string> {
  const blob = await fetchDocumentFileBlob(kbId, docId, signal === undefined ? {} : { signal })
  return URL.createObjectURL(blob)
}

export function visionReparseDocument(docId: string): Promise<KbJobStartedView> {
  return request<KbJobStartedView>(`/api/kb/document/${encodeURIComponent(docId)}/vision-reparse`, {
    method: 'POST',
    body: {}
  })
}
