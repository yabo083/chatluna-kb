/**
 * Runtime-layer capability & configuration contracts.
 *
 * Layer: `runtime/` — depends ONLY on `../types.ts`, `../infra/*`, and
 * sibling `runtime/*` modules.
 */

import type { ScopeRule } from '../infra/policy/scope.ts'
import type { SafeFetchOptions } from '../infra/security.ts'
import type {
  KbEg2Settings,
  KbEg2Topology,
  KbEmbedMultimodalFunction,
  KbListenFunction,
  KbParseJob,
  KbParserPoolSource,
  KbSettings,
  KbVectorStore,
  KbVisionFunction,
  ParsedDocument
} from '../types.ts'
import type { Eg2EmbedRouter } from './embed-router.ts'
import type { KbStore } from './store.ts'

export interface KbConfigEntry {
  id: string
  name: string
  description: string
  embeddingModel?: string | undefined
  embeddingDim?: number | undefined
}

export type EmbedFunction = (
  texts: readonly string[],
  model?: string | undefined
) => Promise<readonly (readonly number[])[]>

export interface KbFrameworkEmbedSyncInput {
  topology: KbEg2Topology
  baseURL: string
  apiKey: string
  providerId: string
  routeId: string
  modelId: string
  modelAddress: string
}

export interface KbFrameworkEmbedSyncOutcome {
  providerId: string
  modelAddress: string
  previousEmbedModel: string | null
}

export interface KbFrameworkEmbedController {
  isAvailable(): boolean
  readEmbedModel(): string | null
  syncFrameworkEmbed(input: KbFrameworkEmbedSyncInput): Promise<KbFrameworkEmbedSyncOutcome>
}

export type ParserFunction = (job: KbParseJob) => Promise<ParsedDocument>

export interface KbLogger {
  warn?(message: string): void
  info?(message: string): void
  error?(message: string): void
}

export interface KbDocBriefScope {
  readonly readableKbs?: readonly string[] | string | undefined
}

export interface KbRuntimeOptions {
  store: KbStore
  parser: ParserFunction
  parserPool?: KbParserPoolSource | undefined
  kbs?: readonly KbConfigEntry[] | undefined
  defaultKbId?: string | undefined
  rules?: readonly ScopeRule[] | undefined
  embeddingModel?: string | undefined
  embeddingDim?: number | undefined
  toolPrefix?: string | undefined
  exact?: boolean | undefined
  vectorExact?: boolean | null | undefined
  readVector?: (() => unknown) | undefined
  concurrency?: number | undefined
  vector?: KbVectorStore | undefined
  embed?: EmbedFunction | undefined
  vision?: KbVisionFunction | undefined
  listen?: KbListenFunction | undefined
  embedMultimodal?: KbEmbedMultimodalFunction | undefined
  eg2Router?: Eg2EmbedRouter | undefined
  frameworkEmbed?: KbFrameworkEmbedController | undefined
  eg2?: Partial<KbEg2Settings> | undefined
  settings?: Partial<KbSettings> | undefined
  safeFetchOptions?: SafeFetchOptions | undefined
  now?: (() => number) | undefined
  logger?: KbLogger | undefined
  maxCachedKbIndexes?: number | undefined
  maxCachedTotalChunks?: number | undefined
}
