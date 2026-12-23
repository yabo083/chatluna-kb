/** Shared tag limits and lenient normalization for stored metadata and vector payloads. */

export const MAX_TAG_CHARS = 64
export const MAX_TAGS = 20

/**
 * Normalize stored/legacy tag arrays: trim strings, drop empty/oversized/non-string
 * entries, dedupe in first-seen order and cap at MAX_TAGS.
 */
export function sanitizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const tag = item.trim()
    if (tag === '' || tag.length > MAX_TAG_CHARS || seen.has(tag)) continue
    seen.add(tag)
    out.push(tag)
    if (out.length >= MAX_TAGS) break
  }
  return out
}
