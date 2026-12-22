/**
 * Deterministic, zero-token secret/PII redaction applied before persistence
 * and indexing. No model call, no network, bounded linear regexes.
 *
 * Replacements always use the `[REDACTED:<TYPE>]` form so the audit trail can
 * record only counts, never the original value.
 */

export interface RedactionCount {
  readonly type: string
  readonly count: number
}

export interface RedactionResult {
  readonly text: string
  readonly redacted: boolean
  readonly counts: readonly RedactionCount[]
}

interface RedactionPattern {
  readonly type: string
  readonly pattern: RegExp
  readonly replacement: string
}

const PATTERNS: readonly RedactionPattern[] = [
  {
    type: 'PEM',
    // Bounded non-backtracking body avoids superlinear ReDoS on repeated unclosed headers.
    pattern: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[^-]{0,8192}-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/gu,
    replacement: '[REDACTED:PEM]'
  },
  {
    type: 'TOKEN',
    pattern: /\b(Bearer)(\s+)[A-Za-z0-9._~+/=-]{8,}/giu,
    replacement: '$1$2[REDACTED:TOKEN]'
  },
  {
    type: 'SECRET',
    pattern: /"([^"]*(?:password|passwd|pwd|secret|token|api[_-]?key)[^"]*)"(\s*:\s*)"(?:[^"\\]|\\.)*"/giu,
    replacement: '"$1"$2"[REDACTED:SECRET]"'
  },
  {
    type: 'SECRET',
    pattern: /\b(api[_-]?key|password|passwd|pwd|secret|token)\b(\s*[:=]\s*)(["']?)([A-Za-z0-9._~+/-]{8,})\3/giu,
    replacement: '$1$2[REDACTED:SECRET]'
  },
  {
    type: 'API_KEY',
    pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/gu,
    replacement: '[REDACTED:API_KEY]'
  },
  {
    type: 'API_KEY',
    pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/gu,
    replacement: '[REDACTED:API_KEY]'
  },
  {
    type: 'API_KEY',
    pattern: /\bAKIA[0-9A-Z]{16}\b/gu,
    replacement: '[REDACTED:API_KEY]'
  },
  {
    type: 'API_KEY',
    pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/gu,
    replacement: '[REDACTED:API_KEY]'
  },
  {
    type: 'API_KEY',
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gu,
    replacement: '[REDACTED:API_KEY]'
  },
  {
    type: 'API_KEY',
    pattern: /\b(?:glpat|npm)_[A-Za-z0-9_-]{20,}\b/gu,
    replacement: '[REDACTED:API_KEY]'
  },
  {
    type: 'ID_CARD',
    pattern: /(?<![0-9A-Za-z])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])/gu,
    replacement: '[REDACTED:ID_CARD]'
  },
  {
    type: 'BANK_CARD',
    pattern: /(?<!\d)(?:\d{4}[ -]?){3}\d{4,7}(?!\d)/gu,
    replacement: '[REDACTED:BANK_CARD]'
  },
  {
    type: 'PHONE',
    pattern: /(?<!\d)(?:\+?86[ -]?)?1[3-9]\d(?:[ -]?\d{4}){2}(?!\d)/gu,
    replacement: '[REDACTED:PHONE]'
  }
]

export function redactSecrets(input: string): RedactionResult {
  if (input === '') return { text: '', redacted: false, counts: [] }
  let text = input
  const counts = new Map<string, number>()
  for (const entry of PATTERNS) {
    entry.pattern.lastIndex = 0
    const matches = text.match(entry.pattern)
    if (matches === null || matches.length === 0) continue
    counts.set(entry.type, (counts.get(entry.type) ?? 0) + matches.length)
    entry.pattern.lastIndex = 0
    text = text.replace(entry.pattern, entry.replacement)
  }
  const summary = [...counts.entries()].map(([type, count]) => ({ type, count }))
  return { text, redacted: summary.length > 0, counts: summary }
}
