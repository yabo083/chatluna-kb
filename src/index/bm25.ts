/**
 * Compatibility barrel re-exporting active retrieval fusion helpers and the
 * fallback in-memory BM25 index.
 */
export {
  PROBE_BACKGROUND_DF_RATIO,
  PROBE_BACKGROUND_MIN_DOCS,
  PROBE_HIT_LIMIT,
  PROBE_MIN_SCORE,
  QUERY_MAX_CHARS,
  QUERY_MAX_TERMS,
  RRF_K,
  guardQuery,
  orderCosineAscending,
  probeCoverageNeed,
  probeHitAccepted,
  rrfFuse,
  type Bm25Hit,
  type Bm25InputDocument,
  type Bm25Probe,
  type Bm25ProbeHit,
  type Bm25ProbePlan,
  type GuardedQuery,
  type RrfFused,
  type RrfRankingEntry
} from './fusion.ts'
export { Bm25Index, type Bm25Options } from './bm25-index.ts'
export { tokenize } from './tokenize.ts'
