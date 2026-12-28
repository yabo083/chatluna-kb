/**
 * Typed host Cordis service contracts and safe resolvers.
 *
 * Host services are optional runtime probes: every resolver swallows `ctx.get`
 * failures and rejects non-object values. All members are declared optional
 * where the host may expose only part of the contract, so callers narrow each
 * capability with `typeof`/property checks instead of reflective glue.
 *
 * Layer: `infra/` — depends ONLY on `../types.ts` and sibling `infra/*` modules.
 */

import { isRecord } from './unknown.ts'

export interface HostContextLike {
  get(name: string): unknown
}

export interface HostEmbedOptions {
  model?: string
  signal?: AbortSignal
  timeout?: unknown
}

export interface HostEmbedResult {
  embeddings: readonly (readonly number[])[]
}

export interface HostRerankOptions {
  model?: string
  topN?: number
  signal?: AbortSignal
  timeout?: unknown
}

export interface HostRerankResult {
  scores: readonly number[]
}

export interface HostListenOptions {
  model?: string
  mimeType?: string
  signal?: AbortSignal
  timeout?: unknown
}

export interface HostListenResult {
  text: string
}

export interface HostChatOptions {
  model?: string
  messages: readonly unknown[]
  timeout?: unknown
  cache?: boolean
}

export interface HostAiBindOptions {
  signal?: AbortSignal
  timeout?: unknown
}

export interface HostAiEmbedParams {
  values: readonly string[]
}

export interface HostAiRerankParams {
  query: string
  documents: readonly string[]
  topN?: number
}

export interface HostAiListenParams {
  audio: unknown
}

export interface HostAiChatParams {
  messages: readonly unknown[]
  cache?: boolean
}

export interface HostAiBoundCall<Params, Result> {
  call(params: Params): Result
}

export interface HostAiOperation<Params, Result> {
  bind(options?: HostAiBindOptions): PromiseLike<HostAiBoundCall<Params, Result>> | HostAiBoundCall<Params, Result>
}

export interface HostChatLunaService {
  embed?(values: string | readonly string[], options?: HostEmbedOptions): Promise<HostEmbedResult>
  rerank?(
    query: string,
    docs: readonly (string | { text: string })[],
    options?: HostRerankOptions
  ): Promise<HostRerankResult>
  listen?(audio: Uint8Array | Buffer, options?: HostListenOptions): Promise<HostListenResult>
  chat?(options: HostChatOptions): unknown
}

export interface HostAiService {
  embed?(address: string): HostAiOperation<HostAiEmbedParams, Promise<HostEmbedResult>>
  rerank?(address: string): HostAiOperation<HostAiRerankParams, Promise<HostRerankResult>>
  listen?(address: string): HostAiOperation<HostAiListenParams, Promise<HostListenResult>>
  chat?(address: string): HostAiOperation<HostAiChatParams, AsyncIterable<unknown>>
  caps?(address: string, signal?: AbortSignal): Promise<Record<string, unknown>>
}

export interface HostStorageTempFile {
  data: Promise<Uint8Array> | Uint8Array
  name?: string
  type?: string
  size?: number
}

export interface HostStorageService {
  getTempFile?(
    id: string
  ): Promise<HostStorageTempFile | null | undefined> | HostStorageTempFile | null | undefined
  createTempFile?(
    data: Buffer,
    name: string,
    opts?: { expireHours?: number; mimeType?: string }
  ): Promise<{ id: string } | undefined>
}

export interface HostConfigService {
  entry(id: string): unknown
  create(input: unknown): Promise<unknown>
  change(input: unknown): Promise<unknown>
  erase?(id: string, opts?: unknown): Promise<unknown>
}

export interface HostRoutingService {
  rule(id: string): unknown
  patch?(...args: unknown[]): Promise<unknown> | unknown
  save?(...args: unknown[]): Promise<unknown> | unknown
}

export interface HostCredentialsService {
  available?: boolean
  rewrite?(input: unknown): unknown
  revokeReference?(id: string): boolean
}

export interface HostWebUiService {
  refresh?(section: string): unknown
}

export interface HostCalendarService {
  registerSource(provider: unknown): unknown
}

export interface HostAgentsService {
  get?(id: string): unknown
}

export interface HostModelSelectionService {
  get?(agent: unknown): unknown
}

function isHostChatLunaService(value: unknown): value is HostChatLunaService {
  return isRecord(value)
}

function isHostAiService(value: unknown): value is HostAiService {
  return isRecord(value)
}

function isHostStorageService(value: unknown): value is HostStorageService {
  return isRecord(value)
}

function isHostConfigService(value: unknown): value is HostConfigService {
  return (
    isRecord(value) &&
    typeof value['entry'] === 'function' &&
    typeof value['create'] === 'function' &&
    typeof value['change'] === 'function'
  )
}

function isHostRoutingService(value: unknown): value is HostRoutingService {
  return isRecord(value) && typeof value['rule'] === 'function'
}

function isHostCredentialsService(value: unknown): value is HostCredentialsService {
  return isRecord(value)
}

function isHostWebUiService(value: unknown): value is HostWebUiService {
  return isRecord(value)
}

function isHostCalendarService(value: unknown): value is HostCalendarService {
  return isRecord(value) && typeof value['registerSource'] === 'function'
}

function isHostAgentsService(value: unknown): value is HostAgentsService {
  return isRecord(value)
}

function isHostModelSelectionService(value: unknown): value is HostModelSelectionService {
  return isRecord(value)
}

/** Safely resolve one optional host service by name. */
export function resolveHostService<T>(
  ctx: HostContextLike | undefined,
  name: string,
  guard: (value: unknown) => value is T
): T | undefined {
  if (ctx === undefined || ctx === null || typeof ctx.get !== 'function') return undefined
  let value: unknown
  try {
    value = ctx.get(name)
  } catch {
    return undefined
  }
  return guard(value) ? value : undefined
}

export function getHostChatLuna(ctx: HostContextLike): HostChatLunaService | undefined {
  return resolveHostService(ctx, 'chatluna', isHostChatLunaService)
}

export function getHostAi(ctx: HostContextLike): HostAiService | undefined {
  return resolveHostService(ctx, 'ai', isHostAiService)
}

export function getHostStorage(ctx: HostContextLike): HostStorageService | undefined {
  return resolveHostService(ctx, 'chatluna_storage', isHostStorageService)
}

export function getHostConfig(ctx: HostContextLike): HostConfigService | undefined {
  return resolveHostService(ctx, 'chatluna_config', isHostConfigService)
}

export function getHostRouting(ctx: HostContextLike): HostRoutingService | undefined {
  return resolveHostService(ctx, 'routing', isHostRoutingService)
}

export function getHostCredentials(ctx: HostContextLike): HostCredentialsService | undefined {
  return resolveHostService(ctx, 'chatluna_credentials', isHostCredentialsService)
}

export function getHostWebUi(ctx: HostContextLike): HostWebUiService | undefined {
  return resolveHostService(ctx, 'chatluna_webui', isHostWebUiService)
}

export function getHostCalendar(ctx: HostContextLike): HostCalendarService | undefined {
  return resolveHostService(ctx, 'calendar', isHostCalendarService)
}

export function getHostAgents(ctx: HostContextLike): HostAgentsService | undefined {
  return resolveHostService(ctx, 'agents', isHostAgentsService)
}

export function getHostModelSelection(ctx: HostContextLike): HostModelSelectionService | undefined {
  return resolveHostService(ctx, 'model_selection', isHostModelSelectionService)
}

export function isHostAiOperation<Params, Result>(
  value: unknown
): value is HostAiOperation<Params, Result> {
  return isRecord(value) && typeof value['bind'] === 'function'
}

export function isHostAiBoundCall<Params, Result>(
  value: unknown
): value is HostAiBoundCall<Params, Result> {
  return isRecord(value) && typeof value['call'] === 'function'
}

/**
 * Bind one typed `ctx.ai.<verb>(address)` operation. Returns undefined when the
 * host operation or its bound call handle is malformed.
 */
export async function bindHostAiOperation<Params, Result>(
  operation: HostAiOperation<Params, Result> | undefined,
  options: HostAiBindOptions
): Promise<HostAiBoundCall<Params, Result> | undefined> {
  if (!isHostAiOperation<Params, Result>(operation)) return undefined
  const bound: unknown = await Promise.resolve(operation.bind(options))
  return isHostAiBoundCall<Params, Result>(bound) ? bound : undefined
}

interface AbortableHostRun {
  abort(reason?: string): void
}

function isAbortableHostRun(value: unknown): value is AbortableHostRun {
  return isRecord(value) && typeof value['abort'] === 'function'
}

/** Best-effort abort of a `ctx.chatluna.chat` Run object. */
export function abortHostChatRun(run: unknown, reason = 'aborted'): void {
  if (!isAbortableHostRun(run)) return
  run.abort(reason)
}
