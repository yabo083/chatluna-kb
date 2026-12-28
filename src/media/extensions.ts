/**
 * Bounded extractor/enricher registration bus.
 *
 * Invariants:
 * - At most MAX_KB_EXTENSIONS extractors and MAX_KB_EXTENSIONS enrichers exist.
 * - Ids are unique per kind; a rejected duplicate leaves the registry untouched.
 * - A disposer removes only its own registration and is idempotent, so a stale
 *   disposer can never remove a newer registration that reuses the same id.
 * - Selection order is priority descending, then registration order ascending.
 */

import { InvalidArgumentError } from '../infra/policy/acl.ts'
import type { KbDocKind, KbEnricher, KbExtractor } from '../types.ts'

export const MAX_KB_EXTENSIONS = 64
export const EXTRACTOR_TIMEOUT_DEFAULT_MS = 60_000
export const ENRICHER_TIMEOUT_DEFAULT_MS = 30_000
export const EXTENSION_TIMEOUT_MIN_MS = 1_000
export const EXTENSION_TIMEOUT_MAX_MS = 120_000
const MAX_EXTENSION_ID_CHARS = 128
const MAX_EXTENSION_TOKENS = 64

export interface RegisteredExtractor {
  readonly id: string
  readonly seq: number
  readonly priority: number
  readonly timeoutMs: number
  readonly exts: readonly string[]
  readonly mimes: readonly string[]
  readonly matchUrl: ((url: URL) => boolean) | undefined
  readonly extractor: KbExtractor
  active: boolean
}

export interface RegisteredEnricher {
  readonly id: string
  readonly seq: number
  readonly priority: number
  readonly timeoutMs: number
  readonly kinds: readonly KbDocKind[] | undefined
  readonly enricher: KbEnricher
  active: boolean
}

export interface ExtractorSelectionRequest {
  ext?: string | undefined
  mime?: string | undefined
  sourceUrl?: string | undefined
}

export function normalizeExtToken(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\.+/u, '')
}

export function normalizeMimeToken(raw: string): string {
  return raw.trim().toLowerCase()
}

function validateId(raw: unknown, kind: string): string {
  if (typeof raw !== 'string') throw new InvalidArgumentError(`${kind} id must be a string`)
  const id = raw.trim()
  if (id === '') throw new InvalidArgumentError(`${kind} id is required`)
  if (id.length > MAX_EXTENSION_ID_CHARS) {
    throw new InvalidArgumentError(`${kind} id exceeds ${MAX_EXTENSION_ID_CHARS} characters`)
  }
  return id
}

function normalizePriority(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0
}

function normalizeTimeout(raw: unknown, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  return Math.trunc(Math.min(EXTENSION_TIMEOUT_MAX_MS, Math.max(EXTENSION_TIMEOUT_MIN_MS, raw)))
}

function normalizeTokenList(
  raw: unknown,
  kind: string,
  field: string,
  normalize: (value: string) => string
): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new InvalidArgumentError(`${kind} ${field} must be an array of strings`)
  if (raw.length > MAX_EXTENSION_TOKENS) {
    throw new InvalidArgumentError(`${kind} ${field} allows at most ${MAX_EXTENSION_TOKENS} entries`)
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new InvalidArgumentError(`${kind} ${field} must contain strings`)
    }
    const token = normalize(item)
    if (token === '' || seen.has(token)) continue
    seen.add(token)
    out.push(token)
  }
  return out
}

function isDocKind(value: unknown): value is KbDocKind {
  return value === 'text' || value === 'image' || value === 'pdf' || value === 'audio'
}

function normalizeKinds(raw: unknown): KbDocKind[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) throw new InvalidArgumentError('enricher kinds must be an array')
  const out: KbDocKind[] = []
  for (const item of raw) {
    if (!isDocKind(item)) {
      throw new InvalidArgumentError('enricher kinds must be text, image, pdf or audio')
    }
    if (!out.includes(item)) out.push(item)
  }
  return out.length > 0 ? out : undefined
}

function matchesExtractor(
  registration: RegisteredExtractor,
  ext: string,
  mime: string,
  url: URL | undefined
): boolean {
  if (ext !== '' && registration.exts.includes(ext)) return true
  if (mime !== '' && registration.mimes.includes(mime)) return true
  const matchUrl = registration.matchUrl
  if (url !== undefined && matchUrl !== undefined) {
    try {
      if (matchUrl(url) === true) return true
    } catch {
      return false
    }
  }
  return false
}

export class KbExtensionRegistry {
  private readonly extractors: RegisteredExtractor[] = []
  private readonly enrichers: RegisteredEnricher[] = []
  private seq = 0

  registerExtractor(extractor: KbExtractor): () => void {
    if (typeof extractor !== 'object' || extractor === null) {
      throw new InvalidArgumentError('extractor must be an object')
    }
    const id = validateId(extractor.id, 'extractor')
    if (typeof extractor.extract !== 'function') {
      throw new InvalidArgumentError('extractor.extract must be a function')
    }
    if (extractor.matchUrl !== undefined && typeof extractor.matchUrl !== 'function') {
      throw new InvalidArgumentError('extractor.matchUrl must be a function')
    }
    const exts = normalizeTokenList(extractor.ext, 'extractor', 'ext', normalizeExtToken)
    const mimes = normalizeTokenList(extractor.mime, 'extractor', 'mime', normalizeMimeToken)
    if (exts.length === 0 && mimes.length === 0 && extractor.matchUrl === undefined) {
      throw new InvalidArgumentError('extractor requires at least one of ext, mime or matchUrl')
    }
    if (this.extractors.some((entry) => entry.id === id)) {
      throw new InvalidArgumentError(`extractor already registered: ${id}`)
    }
    if (this.extractors.length >= MAX_KB_EXTENSIONS) {
      throw new InvalidArgumentError(`at most ${MAX_KB_EXTENSIONS} extractors are allowed`)
    }
    const registration: RegisteredExtractor = {
      id,
      seq: ++this.seq,
      priority: normalizePriority(extractor.priority),
      timeoutMs: normalizeTimeout(extractor.timeoutMs, EXTRACTOR_TIMEOUT_DEFAULT_MS),
      exts,
      mimes,
      matchUrl: extractor.matchUrl,
      extractor,
      active: true
    }
    this.extractors.push(registration)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      registration.active = false
      const index = this.extractors.indexOf(registration)
      if (index !== -1) this.extractors.splice(index, 1)
    }
  }

  registerEnricher(enricher: KbEnricher): () => void {
    if (typeof enricher !== 'object' || enricher === null) {
      throw new InvalidArgumentError('enricher must be an object')
    }
    const id = validateId(enricher.id, 'enricher')
    if (typeof enricher.enrich !== 'function') {
      throw new InvalidArgumentError('enricher.enrich must be a function')
    }
    const kinds = normalizeKinds(enricher.kinds)
    if (this.enrichers.some((entry) => entry.id === id)) {
      throw new InvalidArgumentError(`enricher already registered: ${id}`)
    }
    if (this.enrichers.length >= MAX_KB_EXTENSIONS) {
      throw new InvalidArgumentError(`at most ${MAX_KB_EXTENSIONS} enrichers are allowed`)
    }
    const registration: RegisteredEnricher = {
      id,
      seq: ++this.seq,
      priority: normalizePriority(enricher.priority),
      timeoutMs: normalizeTimeout(enricher.timeoutMs, ENRICHER_TIMEOUT_DEFAULT_MS),
      kinds,
      enricher,
      active: true
    }
    this.enrichers.push(registration)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      registration.active = false
      const index = this.enrichers.indexOf(registration)
      if (index !== -1) this.enrichers.splice(index, 1)
    }
  }

  selectExtractor(request: ExtractorSelectionRequest): RegisteredExtractor | undefined {
    const ext = normalizeExtToken(request.ext ?? '')
    const mime = normalizeMimeToken(request.mime ?? '')
    let url: URL | undefined
    const rawUrl = (request.sourceUrl ?? '').trim()
    if (rawUrl !== '') {
      try {
        url = new URL(rawUrl)
      } catch {
        url = undefined
      }
    }
    let best: RegisteredExtractor | undefined
    for (const registration of this.extractors) {
      if (!registration.active) continue
      if (!matchesExtractor(registration, ext, mime, url)) continue
      if (
        best === undefined ||
        registration.priority > best.priority ||
        (registration.priority === best.priority && registration.seq < best.seq)
      ) {
        best = registration
      }
    }
    return best
  }

  extractorForExtension(ext: string): RegisteredExtractor | undefined {
    const token = normalizeExtToken(ext)
    if (token === '') return undefined
    return this.selectExtractor({ ext: token })
  }

  enrichersForKind(kind: KbDocKind): RegisteredEnricher[] {
    const out: RegisteredEnricher[] = []
    for (const registration of this.enrichers) {
      if (!registration.active) continue
      if (registration.kinds !== undefined && !registration.kinds.includes(kind)) continue
      out.push(registration)
    }
    out.sort((left, right) => right.priority - left.priority || left.seq - right.seq)
    return out
  }

  isExtractorCurrent(registration: RegisteredExtractor): boolean {
    return registration.active && this.extractors.includes(registration)
  }

  isEnricherCurrent(registration: RegisteredEnricher): boolean {
    return registration.active && this.enrichers.includes(registration)
  }

  hasEnrichers(): boolean {
    return this.enrichers.length > 0
  }

  clear(): void {
    for (const registration of this.extractors) registration.active = false
    for (const registration of this.enrichers) registration.active = false
    this.extractors.length = 0
    this.enrichers.length = 0
  }
}
