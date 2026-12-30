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

/**
 * Facade over the host `chatluna` namespace verbs. Methods return `unknown`:
 * host output shape is validated by each caller before use.
 */
export interface HostChatLunaService {
  embed?(values: string | readonly string[], options?: HostEmbedOptions): unknown
  rerank?(
    query: string,
    docs: readonly (string | { text: string })[],
    options?: HostRerankOptions
  ): unknown
  listen?(audio: Uint8Array | Buffer, options?: HostListenOptions): unknown
  chat?(options: HostChatOptions): unknown
}

type ChatLunaVerb = 'embed' | 'rerank' | 'listen' | 'chat'

type ChatLunaVerbFn = (...args: unknown[]) => unknown

interface ResolvedChatLunaVerb {
  readonly fn: ChatLunaVerbFn
  readonly receiver: unknown
}

function isChatLunaVerbFn(value: unknown): value is ChatLunaVerbFn {
  return typeof value === 'function'
}

/**
 * Resolve one `chatluna.<verb>` host accessor. Cordis 4 exposes namespace verbs
 * as `ctx.chatluna.<verb>` accessors (`chatluna:<verb>` on the context), while
 * plain mocks expose a `chatluna` namespace object directly. Every probe is
 * guarded: reading a missing namespace accessor throws on real contexts.
 */
function resolveChatLunaVerb(ctx: HostContextLike, verb: ChatLunaVerb): ResolvedChatLunaVerb | undefined {
  if (typeof ctx !== 'object' || ctx === null) return undefined
  try {
    const direct: unknown = Reflect.get(ctx, `chatluna:${verb}`)
    if (isChatLunaVerbFn(direct)) return { fn: direct, receiver: ctx }
  } catch {
    // fall through to the namespace property probe
  }
  let namespace: unknown
  try {
    namespace = Reflect.get(ctx, 'chatluna')
  } catch {
    return undefined
  }
  if (typeof namespace !== 'object' || namespace === null) return undefined
  try {
    const member: unknown = Reflect.get(namespace, verb)
    if (isChatLunaVerbFn(member)) return { fn: member, receiver: namespace }
  } catch {
    return undefined
  }
  return undefined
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
  const embed = resolveChatLunaVerb(ctx, 'embed')
  const rerank = resolveChatLunaVerb(ctx, 'rerank')
  const listen = resolveChatLunaVerb(ctx, 'listen')
  const chat = resolveChatLunaVerb(ctx, 'chat')
  if (embed === undefined && rerank === undefined && listen === undefined && chat === undefined) {
    return undefined
  }
  const facade: HostChatLunaService = {}
  if (embed !== undefined) {
    facade.embed = (values, options) =>
      Reflect.apply(embed.fn, embed.receiver, options === undefined ? [values] : [values, options])
  }
  if (rerank !== undefined) {
    facade.rerank = (query, docs, options) =>
      Reflect.apply(rerank.fn, rerank.receiver, options === undefined ? [query, docs] : [query, docs, options])
  }
  if (listen !== undefined) {
    facade.listen = (audio, options) =>
      Reflect.apply(listen.fn, listen.receiver, options === undefined ? [audio] : [audio, options])
  }
  if (chat !== undefined) {
    facade.chat = (options) => Reflect.apply(chat.fn, chat.receiver, [options])
  }
  return facade
}

export function getHostAi(ctx: HostContextLike): HostAiService | undefined {
  return resolveHostService(ctx, 'ai', isHostAiService)
}

export function getHostStorage(ctx: HostContextLike): HostStorageService | undefined {
  return resolveHostService(ctx, 'chatluna:storage', isHostStorageService)
}

export function getHostConfig(ctx: HostContextLike): HostConfigService | undefined {
  return resolveHostService(ctx, 'chatluna:config', isHostConfigService)
}

export function getHostRouting(ctx: HostContextLike): HostRoutingService | undefined {
  return resolveHostService(ctx, 'chatluna:routing', isHostRoutingService)
}

export function getHostCredentials(ctx: HostContextLike): HostCredentialsService | undefined {
  return resolveHostService(ctx, 'chatluna:credentials', isHostCredentialsService)
}

export function getHostWebUi(ctx: HostContextLike): HostWebUiService | undefined {
  return resolveHostService(ctx, 'chatluna:webui', isHostWebUiService)
}

export function getHostCalendar(ctx: HostContextLike): HostCalendarService | undefined {
  return resolveHostService(ctx, 'calendar', isHostCalendarService)
}

export function getHostAgents(ctx: HostContextLike): HostAgentsService | undefined {
  return resolveHostService(ctx, 'agents', isHostAgentsService)
}

export function getHostModelSelection(ctx: HostContextLike): HostModelSelectionService | undefined {
  return resolveHostService(ctx, 'chatluna:model_selection', isHostModelSelectionService)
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
