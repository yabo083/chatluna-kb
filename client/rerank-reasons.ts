/** Shared, ordered mapping of backend rerank degradation codes to locale key suffixes. */

export interface RerankReasonEntry {
  readonly code: string
  readonly suffix: string
}

export const RERANK_REASONS: readonly RerankReasonEntry[] = [
  { code: 'timeout', suffix: 'timeout' },
  { code: 'invalid_response', suffix: 'invalidResponse' },
  { code: 'model_unavailable', suffix: 'modelUnavailable' },
  { code: 'upstream_error', suffix: 'upstreamError' },
  { code: 'circuit_open', suffix: 'circuitOpen' },
  { code: 'concurrency_limited', suffix: 'concurrencyLimited' },
  { code: 'degraded', suffix: 'degraded' }
]

/**
 * Localizes a backend rerank degradation reason under `<prefix>.<suffix>`.
 * Returns undefined for an empty reason and falls back to the raw code for unknown values.
 */
export function rerankReasonLabel(
  reason: string | undefined,
  prefix: string,
  t: (key: string) => string
): string | undefined {
  if (reason === undefined || reason === '') return undefined
  const entry = RERANK_REASONS.find((item) => item.code === reason)
  return entry === undefined ? reason : t(`${prefix}.${entry.suffix}`)
}
