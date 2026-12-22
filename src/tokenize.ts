/**
 * Resolves `@chatluna/search-text` `tokenize()` at module load. The package is a
 * declared dependency in production; the local mirror of its exact algorithm
 * keeps unit tests runnable from a bare worktree without node_modules.
 */

export type Tokenize = (text: string) => string[]

const segmenter = new Intl.Segmenter('en', { granularity: 'word' })
const DENSE_SCRIPT = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+$/u

export function tokenizeLocal(text: string): string[] {
  const tokens: string[] = []
  let run = ''
  const flush = (): void => {
    const chars = [...run]
    for (let index = 0; index + 1 < chars.length; index += 1) {
      const left = chars[index]
      const right = chars[index + 1]
      if (left !== undefined && right !== undefined) tokens.push(left + right)
    }
    run = ''
  }
  const normalized = text
    .replace(/(\p{Ll}|\d)(\p{Lu})/gu, '$1 $2')
    .replace(/_/gu, ' ')
  for (const { segment, isWordLike } of segmenter.segment(normalized)) {
    if (!isWordLike) {
      flush()
      continue
    }
    const word = segment.toLowerCase()
    tokens.push(word)
    if (DENSE_SCRIPT.test(word)) run += word
    else flush()
  }
  flush()
  return tokens
}

function asTokenize(value: unknown): Tokenize | undefined {
  if (typeof value !== 'function') return undefined
  return (text) => {
    const result: unknown = Reflect.apply(value, undefined, [text])
    if (!Array.isArray(result)) return []
    return result.filter((item): item is string => typeof item === 'string')
  }
}

let resolved: Tokenize = tokenizeLocal
try {
  const mod: unknown = await import('@chatluna/search-text')
  const candidate = typeof mod === 'object' && mod !== null ? Reflect.get(mod, 'tokenize') : undefined
  const imported = asTokenize(candidate)
  if (imported !== undefined) resolved = imported
} catch {
  // Bare worktree / tests without installed dependencies: keep the exact local mirror.
}

export const tokenize: Tokenize = resolved
