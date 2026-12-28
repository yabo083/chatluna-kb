/**
 * Code-language symbol detection and symbol-aware code chunking.
 *
 * Extracted from `chunker.ts`: maps file names to languages, detects top-level
 * declarations (tracking strings, comments, heredocs and SQL routine bodies)
 * and splits long code lines with overlap.
 */

import type { KbChunkDraft, KbTocEntry } from '../types.ts'
import { buildContextPrefix, countChars } from './text-metrics.ts'
import type { ChunkDocumentInput, ChunkDocumentResult } from './text-metrics.ts'

export type CodeLanguage =
  | 'js'
  | 'python'
  | 'go'
  | 'rust'
  | 'jvm'
  | 'csharp'
  | 'swift'
  | 'dart'
  | 'c'
  | 'ruby'
  | 'php'
  | 'lua'
  | 'r'
  | 'zig'
  | 'shell'
  | 'powershell'
  | 'batch'
  | 'sql'
  | 'proto'
  | 'graphql'
  | 'prisma'
  | 'hcl'
  | 'nix'
  | 'dockerfile'
  | 'makefile'

const CODE_LANGUAGE_BY_EXT: Readonly<Record<string, CodeLanguage>> = {
  js: 'js',
  mjs: 'js',
  cjs: 'js',
  ts: 'js',
  tsx: 'js',
  jsx: 'js',
  vue: 'js',
  svelte: 'js',
  py: 'python',
  go: 'go',
  rs: 'rust',
  java: 'jvm',
  kt: 'jvm',
  kts: 'jvm',
  scala: 'jvm',
  cs: 'csharp',
  swift: 'swift',
  dart: 'dart',
  c: 'c',
  cc: 'c',
  cpp: 'c',
  h: 'c',
  hpp: 'c',
  rb: 'ruby',
  php: 'php',
  lua: 'lua',
  r: 'r',
  zig: 'zig',
  ps1: 'powershell',
  psm1: 'powershell',
  bat: 'batch',
  cmd: 'batch',
  sql: 'sql',
  proto: 'proto',
  graphql: 'graphql',
  gql: 'graphql',
  prisma: 'prisma',
  tf: 'hcl',
  tfvars: 'hcl',
  hcl: 'hcl',
  nix: 'nix',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  mk: 'makefile'
}

const BLOCK_COMMENT_LANGUAGES: Readonly<Partial<Record<CodeLanguage, true>>> = {
  js: true,
  go: true,
  rust: true,
  jvm: true,
  csharp: true,
  swift: true,
  dart: true,
  c: true,
  php: true,
  zig: true,
  sql: true,
  proto: true,
  graphql: true,
  prisma: true,
  hcl: true,
  nix: true,
  dockerfile: true
}

const AT_DECORATOR_LANGUAGES: Readonly<Partial<Record<CodeLanguage, true>>> = {
  js: true,
  python: true,
  jvm: true,
  swift: true,
  dart: true
}

export function codeLanguageOf(fileName: string | null | undefined): CodeLanguage | null {
  if (fileName === undefined || fileName === null) return null
  const clean = fileName.replace(/[?#].*$/u, '').replace(/\\/gu, '/')
  const slash = clean.lastIndexOf('/')
  const base = (slash === -1 ? clean : clean.slice(slash + 1)).toLowerCase()
  if (base === '') return null
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile'
  if (base === 'makefile' || base === 'gnumakefile') return 'makefile'
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return null
  const ext = base.slice(dot + 1)
  if (!Object.hasOwn(CODE_LANGUAGE_BY_EXT, ext)) return null
  return CODE_LANGUAGE_BY_EXT[ext] ?? null
}

const LINE_COMMENT_PREFIXES: Readonly<Partial<Record<CodeLanguage, readonly string[]>>> = {
  js: ['//'],
  go: ['//'],
  rust: ['//'],
  jvm: ['//'],
  csharp: ['//'],
  swift: ['//'],
  dart: ['//'],
  c: ['//'],
  php: ['//', '#'],
  lua: ['--'],
  r: ['#'],
  zig: ['//'],
  shell: ['#'],
  powershell: ['#'],
  sql: ['--', '#'],
  proto: ['//'],
  graphql: ['#'],
  prisma: ['//'],
  hcl: ['#', '//'],
  nix: ['#'],
  python: ['#'],
  ruby: ['#'],
  dockerfile: ['#'],
  makefile: ['#']
}

function isLineCommentStart(language: CodeLanguage, line: string): boolean {
  const trimmed = line.trimStart()
  if (trimmed === '') return false
  if (language === 'batch') return /^(?:rem\b|::)/iu.test(trimmed)
  const prefixes = LINE_COMMENT_PREFIXES[language]
  if (prefixes === undefined) return false
  for (const prefix of prefixes) {
    if (trimmed.startsWith(prefix)) return true
  }
  return false
}

function bracketDelta(line: string): number {
  let delta = 0
  let quote: string | null = null
  for (let index = 0; index < line.length; index += 1) {
    const char = line.charAt(index)
    if (quote !== null) {
      if (char === '\\') {
        index += 1
        continue
      }
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char
      continue
    }
    if (char === '(' || char === '[' || char === '{') delta += 1
    else if (char === ')' || char === ']' || char === '}') delta -= 1
  }
  return delta
}

interface DecoratorPrefix {
  rest: string
  openBalance: number
}

interface BalancedScan {
  end: number
  closed: boolean
  balance: number
}

function scanBalancedFrom(line: string, start: number): BalancedScan {
  let depth = 0
  let quote: string | null = null
  let index = start
  while (index < line.length) {
    const char = line.charAt(index)
    if (quote !== null) {
      if (char === '\\') {
        index += 2
        continue
      }
      if (char === quote) quote = null
      index += 1
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char
      index += 1
      continue
    }
    if (char === '(' || char === '[' || char === '{') {
      depth += 1
    } else if (char === ')' || char === ']' || char === '}') {
      depth -= 1
      if (depth === 0) return { end: index + 1, closed: true, balance: 0 }
      if (depth < 0) return { end: index + 1, closed: false, balance: 0 }
    }
    index += 1
  }
  return { end: line.length, closed: false, balance: depth }
}

function stripDecoratorPrefixes(language: CodeLanguage, line: string): DecoratorPrefix | null {
  const supportsAt = AT_DECORATOR_LANGUAGES[language] === true
  const supportsRust = language === 'rust'
  const supportsCsharp = language === 'csharp'
  if (!supportsAt && !supportsRust && !supportsCsharp) return null
  const firstChar = line.charAt(0)
  if (supportsAt && firstChar !== '@') return null
  if (supportsRust && !line.startsWith('#[')) return null
  if (supportsCsharp && firstChar !== '[') return null

  let index = 0
  let hadDecorator = false
  while (index < line.length) {
    while (index < line.length && (line.charAt(index) === ' ' || line.charAt(index) === '\t')) index += 1
    if (index >= line.length) break
    const char = line.charAt(index)
    if (supportsAt && char === '@') {
      if (/^@interface\b/u.test(line.slice(index))) break
      const match = /^@([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/u.exec(line.slice(index))
      if (match === null) break
      hadDecorator = true
      index += match[0].length
      let probe = index
      while (probe < line.length && (line.charAt(probe) === ' ' || line.charAt(probe) === '\t')) probe += 1
      if (line.charAt(probe) === '(') {
        const scan = scanBalancedFrom(line, probe)
        if (!scan.closed) return { rest: '', openBalance: scan.balance }
        index = scan.end
      }
      continue
    }
    if (supportsRust && char === '#' && line.charAt(index + 1) === '[') {
      hadDecorator = true
      const scan = scanBalancedFrom(line, index + 1)
      if (!scan.closed) return { rest: '', openBalance: scan.balance }
      index = scan.end
      continue
    }
    if (supportsCsharp && char === '[') {
      hadDecorator = true
      const scan = scanBalancedFrom(line, index)
      if (!scan.closed) return { rest: '', openBalance: scan.balance }
      index = scan.end
      continue
    }
    break
  }
  if (!hadDecorator) return null
  return { rest: line.slice(index), openBalance: 0 }
}

function scanBacktickState(line: string, inside: boolean, allowEscape: boolean): boolean {
  let index = 0
  let inTemplate = inside
  while (index < line.length) {
    const char = line.charAt(index)
    if (inTemplate) {
      if (allowEscape && char === '\\') {
        index += 2
        continue
      }
      if (char === '`') {
        inTemplate = false
        index += 1
        continue
      }
      index += 1
      continue
    }
    if (char === '`') {
      inTemplate = true
      index += 1
      continue
    }
    if (char === '"' || char === "'") {
      const quote = char
      index += 1
      while (index < line.length) {
        const inner = line.charAt(index)
        if (inner === '\\') {
          index += 2
          continue
        }
        index += 1
        if (inner === quote) break
      }
      continue
    }
    if (char === '/' && line.charAt(index + 1) === '/') break
    if (char === '/' && line.charAt(index + 1) === '*') {
      const close = line.indexOf('*/', index + 2)
      if (close === -1) break
      index = close + 2
      continue
    }
    index += 1
  }
  return inTemplate
}

type PythonTripleQuote = '"""' | "'''"

function scanPythonTripleState(line: string, state: PythonTripleQuote | null): PythonTripleQuote | null {
  let current = state
  let index = 0
  while (index < line.length) {
    const char = line.charAt(index)
    if (current !== null) {
      if (char === '\\') {
        index += 2
        continue
      }
      if (line.startsWith(current, index)) {
        current = null
        index += 3
        continue
      }
      index += 1
      continue
    }
    if (char === '#') break
    if (char === '"' || char === "'") {
      if (line.startsWith(char.repeat(3), index)) {
        current = char === '"' ? '"""' : "'''"
        index += 3
        continue
      }
      const quote = char
      index += 1
      while (index < line.length) {
        const inner = line.charAt(index)
        if (inner === '\\') {
          index += 2
          continue
        }
        index += 1
        if (inner === quote) break
      }
      continue
    }
    index += 1
  }
  return current
}

function findHclHeredocStart(line: string): string | null {
  let index = 0
  let quote: string | null = null
  while (index < line.length) {
    const char = line.charAt(index)
    if (quote !== null) {
      if (char === '\\') {
        index += 2
        continue
      }
      if (char === quote) quote = null
      index += 1
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      index += 1
      continue
    }
    if (char === '#') break
    if (char === '/' && line.charAt(index + 1) === '/') break
    if (char === '/' && line.charAt(index + 1) === '*') {
      const close = line.indexOf('*/', index + 2)
      if (close === -1) break
      index = close + 2
      continue
    }
    if (char === '<' && line.charAt(index + 1) === '<') {
      const match = /^<<-?"?([A-Za-z_][\w-]*)"?/u.exec(line.slice(index))
      if (match !== null && match[1] !== undefined) return match[1]
    }
    index += 1
  }
  return null
}

interface ShellHeredocStart {
  terminator: string
  stripTabs: boolean
}

function findShellHeredocStart(line: string): ShellHeredocStart | null {
  let index = 0
  let quote: string | null = null
  while (index < line.length) {
    const char = line.charAt(index)
    if (quote !== null) {
      if (quote === '"' && char === '\\') {
        index += 2
        continue
      }
      if (char === quote) quote = null
      index += 1
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      index += 1
      continue
    }
    if (char === '#') {
      const previous = line.charAt(index - 1)
      if (index === 0 || previous === ' ' || previous === '\t') break
      index += 1
      continue
    }
    if (char === '$' && line.charAt(index + 1) === '(' && line.charAt(index + 2) === '(') {
      const scan = scanBalancedFrom(line, index + 1)
      if (!scan.closed) break
      index = scan.end
      continue
    }
    if (char === '(' && line.charAt(index + 1) === '(') {
      const scan = scanBalancedFrom(line, index)
      if (!scan.closed) break
      index = scan.end
      continue
    }
    if (char === '<' && line.charAt(index + 1) === '<') {
      if (line.charAt(index + 2) === '<') {
        index += 3
        continue
      }
      const match = /^<<(-?)\s*(?:(['"])([A-Za-z_][\w-]*)\2|([A-Za-z_][\w-]*))/u.exec(line.slice(index))
      if (match !== null) {
        const terminator = match[3] ?? match[4]
        if (terminator !== undefined && terminator !== '') {
          return { terminator, stripTabs: match[1] === '-' }
        }
      }
    }
    index += 1
  }
  return null
}

function stripSqlStringsAndComments(line: string): string {
  let cleaned = ''
  let index = 0
  while (index < line.length) {
    const char = line.charAt(index)
    if (char === "'" || char === '"' || char === '`') {
      const quote = char
      index += 1
      while (index < line.length) {
        const inner = line.charAt(index)
        if (inner === quote) {
          if (line.charAt(index + 1) === quote) {
            index += 2
            continue
          }
          index += 1
          break
        }
        index += 1
      }
      cleaned += ' '
      continue
    }
    if (char === '-' && line.charAt(index + 1) === '-') break
    if (char === '#') break
    if (char === '/' && line.charAt(index + 1) === '*') {
      const close = line.indexOf('*/', index + 2)
      if (close === -1) break
      cleaned += ' '
      index = close + 2
      continue
    }
    cleaned += char
    index += 1
  }
  return cleaned
}

interface SqlRoutineDepth {
  beginDepth: number
  caseDepth: number
}

function sqlDepthStep(cleaned: string, beginDepth: number, caseDepth: number): SqlRoutineDepth {
  let begin = beginDepth
  let cases = caseDepth
  for (const match of cleaned.matchAll(
    /\b(?:end\s+(?:if|loop|while|repeat)\b|end\s+case\b|begin\b|case\b|end\b)/giu
  )) {
    const token = (match[0] ?? '').toLowerCase()
    if (token === 'begin') {
      begin += 1
      continue
    }
    if (token === 'case') {
      cases += 1
      continue
    }
    if (token !== 'end' && !/^end\s+case$/u.test(token)) continue
    if (cases > 0) cases -= 1
    else begin = Math.max(0, begin - 1)
  }
  return { beginDepth: begin, caseDepth: cases }
}

interface CodeSymbolMatch {
  name: string
  parent?: string
}

interface CodeSymbol {
  startLine: number
  name: string
  parent?: string
}

function firstMatchName(line: string, patterns: readonly RegExp[]): string | null {
  for (const pattern of patterns) {
    const match = pattern.exec(line)
    if (match === null) continue
    const name = (match[1] ?? '').trim()
    if (name !== '') return name
  }
  return null
}

const JVM_MODIFIERS =
  '(?:(?:public|protected|private|internal|fileprivate|open|abstract|sealed|final|static|readonly|partial|data|export|declare|default|value|inline|annotation|strictfp|unsafe|override|virtual|async|suspend|const|lateinit|external|synchronized|native|transient|volatile|tailrec|infix|operator|mutating|nonmutating|weak|unowned|lazy|required|convenience|dynamic|nonisolated|distributed|isolated)\\s+)*'

const JVM_TYPE_DECLARATION = new RegExp(
  `^${JVM_MODIFIERS}(?:enum\\s+(?:class|struct)|record\\s+(?:struct|class)|mixin\\s+class|interface\\s+class|base\\s+mixin\\s+class|base\\s+(?:class|mixin)|ref\\s+(?:struct|class)|extension\\s+type|fun\\s+interface|typealias|class|interface|enum|struct|object|record|trait|protocol|actor|extension|mixin|union)\\s+([A-Za-z_]\\w*)`,
  'u'
)
const JVM_ANNOTATION_DECLARATION = new RegExp(`^${JVM_MODIFIERS}@interface\\s+([A-Za-z_]\\w*)`, 'u')
const JVM_DEF_DECLARATION = new RegExp(`^${JVM_MODIFIERS}def\\s+([A-Za-z_]\\w*)`, 'u')
const JVM_FUN_DECLARATION = new RegExp(
  `^${JVM_MODIFIERS}fun\\s+(?!interface\\b)(?:<[^>]*>\\s*)?(?:[A-Za-z_][\\w<>?,.*]*\\.)?([A-Za-z_]\\w*)`,
  'u'
)
const JVM_FUNC_DECLARATION = new RegExp(`^${JVM_MODIFIERS}func\\s+([A-Za-z_]\\w*)`, 'u')

const C_FUNCTION_KEYWORDS: Readonly<Record<string, true>> = {
  if: true,
  for: true,
  while: true,
  switch: true,
  do: true,
  else: true,
  try: true,
  catch: true,
  return: true,
  sizeof: true,
  case: true,
  default: true,
  struct: true,
  class: true,
  enum: true,
  union: true,
  namespace: true,
  typedef: true,
  using: true,
  template: true,
  operator: true,
  new: true,
  delete: true
}

function detectJsSymbol(line: string): CodeSymbolMatch | null {
  const prefix = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?/u.exec(line)
  const rest = line.slice(prefix?.[0]?.length ?? 0)
  const match = firstMatchName(rest, [
    /^@interface\s+([A-Za-z_$][\w$]*)/u,
    /^function\s*\*?\s*([A-Za-z_$][\w$]*)/u,
    /^class\s+([A-Za-z_$][\w$]*)/u,
    /^interface\s+([A-Za-z_$][\w$]*)/u,
    /^type\s+([A-Za-z_$][\w$]*)/u,
    /^const\s+enum\s+([A-Za-z_$][\w$]*)/u,
    /^enum\s+([A-Za-z_$][\w$]*)/u,
    /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)/u
  ])
  if (match !== null) return { name: match }
  if (/^export\s+default\b/u.test(line) && /^(?:function\s*\*?\s*\(|class\s*\{)/u.test(rest)) {
    return { name: 'default' }
  }
  return null
}

function detectRustImplName(working: string): string | null {
  const prefix = /^impl(?:<[^>]*>)?\s+/u.exec(working)
  if (prefix === null) return null
  let header = working.slice(prefix[0].length)
  const braceIndex = header.indexOf('{')
  if (braceIndex !== -1) header = header.slice(0, braceIndex)
  const whereMatch = /\bwhere\b/u.exec(header)
  if (whereMatch !== null && whereMatch.index !== undefined) header = header.slice(0, whereMatch.index)
  const forMatch = /\s+for\s+/u.exec(header)
  let target = forMatch === null || forMatch.index === undefined ? header : header.slice(forMatch.index + forMatch[0].length)
  target = target.trim()
  while (target !== '') {
    const next = target
      .replace(/^&\s*/u, '')
      .replace(/^'(?:[A-Za-z_]\w*)?\s*/u, '')
      .replace(/^(?:mut|dyn)\s+/u, '')
      .trim()
    if (next === target) break
    target = next
  }
  const withoutGenerics = target.replace(/<[^>]*>/gu, '')
  const parts = withoutGenerics.split('::')
  const leaf = (parts[parts.length - 1] ?? withoutGenerics).trim()
  const match = /^([A-Za-z_]\w*)/u.exec(leaf)
  return match?.[1] ?? null
}

function detectRustSymbol(line: string): CodeSymbolMatch | null {
  const visibility = /^(?:pub(?:\([^)]*\))?\s+)?/u.exec(line)
  let working = line.slice(visibility?.[0]?.length ?? 0)
  while (true) {
    const prefix = /^(?:async|unsafe|const|default|extern(?:\s+"[^"]*")?)\s+/u.exec(working)
    if (prefix === null) break
    working = working.slice(prefix[0].length)
  }
  if (working.startsWith('impl')) {
    const name = detectRustImplName(working)
    return name === null ? null : { name }
  }
  const name = firstMatchName(working, [
    /^fn\s+([A-Za-z_]\w*)/u,
    /^struct\s+([A-Za-z_]\w*)/u,
    /^enum\s+([A-Za-z_]\w*)/u,
    /^trait\s+([A-Za-z_]\w*)/u,
    /^mod\s+([A-Za-z_]\w*)/u
  ])
  return name === null ? null : { name }
}

function detectGoSymbol(line: string): CodeSymbolMatch | null {
  const func = /^func\s+(?:\(([^)]*)\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/u.exec(line)
  if (func !== null && func[2] !== undefined) {
    const methodName = func[2]
    const receiver = func[1]
    let parent: string | undefined
    if (receiver !== undefined) {
      const typeMatch = /([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*$/u.exec(receiver)
      parent = typeMatch?.[1]
    }
    return parent === undefined || parent === '' ? { name: methodName } : { name: methodName, parent }
  }
  const type = /^type\s+([A-Za-z_]\w*)\b/u.exec(line)
  if (type === null || type[1] === undefined) return null
  return { name: type[1] }
}

function detectCSymbol(line: string): CodeSymbolMatch | null {
  const typeDecl =
    /^(?:template\s*<[^>]*>\s*)?(?:class|struct|enum(?:\s+(?:class|struct))?|union|namespace)\s+([A-Za-z_]\w*)(?=\s*(?:final\b\s*)?(?:\{|:|;|$))/u.exec(
      line
    )
  if (typeDecl !== null && typeDecl[1] !== undefined) return { name: typeDecl[1] }
  const fn = /^(?:[A-Za-z_~][\w\s:*&<>~,]*?)\b([A-Za-z_]\w*)\s*\([^;{}]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?(?::[^{};]*)?\{/u.exec(line)
  const name = fn?.[1]
  if (name === undefined || C_FUNCTION_KEYWORDS[name] === true) return null
  return { name }
}

const DART_STATEMENT_KEYWORDS =
  /^(?:abstract|assert|async|await|break|case|catch|class|const|continue|covariant|default|do|else|enum|export|extends|extension|factory|final|for|if|import|in|is|late|library|mixin|new|operator|part|rethrow|return|static|super|switch|sync|throw|try|typedef|var|while|with|yield)\b/u

function detectDartFunction(line: string): CodeSymbolMatch | null {
  if (line.length === 0 || line.charAt(0) === ' ' || line.charAt(0) === '\t') return null
  if (DART_STATEMENT_KEYWORDS.test(line)) return null
  const getter =
    /^(?:(?:external|static)\s+)*(?:([A-Za-z_][\w<>,?.\s]*?)\s+)?get\s+([A-Za-z_]\w*)\s*(?:\{|=>)/u.exec(
      line
    )
  if (getter?.[2] !== undefined) return { name: getter[2] }
  const head =
    /^(?:(?:external|static)\s+)*(?:([A-Za-z_][\w<>,?.\s]*?)\s+)?([A-Za-z_]\w*)\s*(?:<[^>]*>)?\s*\(/u.exec(
      line
    )
  if (head === null || head[2] === undefined) return null
  const scan = scanBalancedFrom(line, head[0].length - 1)
  if (!scan.closed) return null
  const tail = line.slice(scan.end)
  if (!/^\s*(?:(?:async\*?|sync\*?)\s*)?(?:\{|=>)/u.test(tail)) return null
  return { name: head[2] }
}

function detectHclSymbol(line: string): CodeSymbolMatch | null {
  const block = /^(resource|data)\s+"([^"]+)"(?:\s+"([^"]+)")?/u.exec(line)
  if (block !== null && block[2] !== undefined) {
    const kind = block[1]
    const blockType = block[2]
    const label = block[3]
    if (label !== undefined) {
      return { name: kind === 'data' ? `data.${blockType}.${label}` : `${blockType}.${label}` }
    }
    return { name: kind === 'data' ? `data.${blockType}` : blockType }
  }
  const named = /^(variable|output|module|provider)\s+"([^"]+)"/u.exec(line)
  if (named !== null && named[2] !== undefined) return { name: named[2] }
  const plain = /^(terraform|locals)\s*\{/u.exec(line)
  if (plain !== null && plain[1] !== undefined) return { name: plain[1] }
  const assignment = /^([A-Za-z_][\w-]*)\s*=\s*/u.exec(line)
  if (assignment === null || assignment[1] === undefined) return null
  return { name: assignment[1] }
}

function detectCodeSymbol(language: CodeLanguage, line: string): CodeSymbolMatch | null {
  switch (language) {
    case 'js':
      return detectJsSymbol(line)
    case 'python': {
      const name = firstMatchName(line, [
        /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/u,
        /^class\s+([A-Za-z_]\w*)\b/u
      ])
      return name === null ? null : { name }
    }
    case 'go':
      return detectGoSymbol(line)
    case 'rust':
      return detectRustSymbol(line)
    case 'jvm':
    case 'csharp':
    case 'swift': {
      const name = firstMatchName(line, [
        JVM_TYPE_DECLARATION,
        JVM_ANNOTATION_DECLARATION,
        JVM_DEF_DECLARATION,
        JVM_FUN_DECLARATION,
        JVM_FUNC_DECLARATION
      ])
      return name === null ? null : { name }
    }
    case 'dart': {
      const name = firstMatchName(line, [
        JVM_TYPE_DECLARATION,
        JVM_ANNOTATION_DECLARATION,
        JVM_DEF_DECLARATION,
        JVM_FUN_DECLARATION,
        JVM_FUNC_DECLARATION
      ])
      if (name !== null) return { name }
      return detectDartFunction(line)
    }
    case 'c':
      return detectCSymbol(line)
    case 'ruby': {
      const name = firstMatchName(line, [
        /^(?:class|module)\s+([A-Za-z_][\w:]*)/u,
        /^def\s+(?:self\.)?([A-Za-z_]\w*[!?=]?)/u
      ])
      return name === null ? null : { name }
    }
    case 'php': {
      const name = firstMatchName(line, [
        /^(?:(?:abstract|final|readonly)\s+)*(?:class|interface|trait|enum)\s+([A-Za-z_]\w*)/iu,
        /^(?:(?:public|protected|private|static|abstract|final)\s+)*function\s+&?\s*([A-Za-z_]\w*)/iu
      ])
      return name === null ? null : { name }
    }
    case 'lua': {
      const name = firstMatchName(line, [
        /^(?:local\s+)?function\s+([A-Za-z_][\w.:]*)/u,
        /^local\s+([A-Za-z_]\w*)\s*=\s*function\b/u
      ])
      return name === null ? null : { name }
    }
    case 'r': {
      const name = firstMatchName(line, [/^([A-Za-z.][A-Za-z0-9._]*)\s*(?:<-|=)\s*function\b/u])
      return name === null ? null : { name }
    }
    case 'zig': {
      const name = firstMatchName(line, [
        /^(?:pub\s+)?(?:export\s+)?(?:inline\s+)?(?:extern(?:\s+"[^"]*")?\s+)?(?:fn|const|var)\s+([A-Za-z_]\w*)/u
      ])
      return name === null ? null : { name }
    }
    case 'shell': {
      const name = firstMatchName(line, [
        /^function\s+([A-Za-z_][\w:-]*)\b/u,
        /^([A-Za-z_][A-Za-z0-9_:-]*)\s*\(\s*\)\s*(?:\{|$)/u
      ])
      return name === null ? null : { name }
    }
    case 'powershell': {
      const name = firstMatchName(line, [
        /^(?:function|filter|class|enum)\s+(?:(?:global|script|local|private):)?([A-Za-z_][\w-]*)/iu
      ])
      return name === null ? null : { name }
    }
    case 'batch': {
      const match = /^:([A-Za-z_][\w-]*)/u.exec(line)
      if (match === null || match[1] === undefined) return null
      return { name: match[1] }
    }
    case 'sql': {
      const match =
        /^create\s+(?:or\s+replace\s+)?(?:(?:global|local)\s+)?(?:(?:temp|temporary)\s+)?(?:materialized\s+view|(?:unique\s+)?index|table|view|function|procedure|trigger|type|schema|sequence)\s+(?:if\s+not\s+exists\s+)?([`"\[\]\w.$]+)/iu.exec(
          line
        )
      if (match === null || match[1] === undefined) return null
      const name = match[1].replace(/^["`\[]+|[\]"`]+$/gu, '')
      return name === '' ? null : { name }
    }
    case 'proto': {
      const name = firstMatchName(line, [/^(?:message|enum|service)\s+([A-Za-z_]\w*)/u])
      return name === null ? null : { name }
    }
    case 'graphql': {
      const name = firstMatchName(line, [
        /^fragment\s+([A-Za-z_]\w*)/u,
        /^(?:extend\s+)?(?:type|interface|input|enum|scalar|union|schema)\s+([A-Za-z_]\w*)/u,
        /^directive\s+@?([A-Za-z_]\w*)/u
      ])
      return name === null ? null : { name }
    }
    case 'prisma': {
      const name = firstMatchName(line, [
        /^(?:model|enum|type|view|generator|datasource)\s+([A-Za-z_]\w*)/u
      ])
      return name === null ? null : { name }
    }
    case 'hcl':
      return detectHclSymbol(line)
    case 'nix': {
      const name = firstMatchName(line, [/^([A-Za-z_][\w'-]*)\s*=\s*/u])
      return name === null ? null : { name }
    }
    case 'dockerfile': {
      const match = /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/iu.exec(line)
      if (match === null || match[1] === undefined) return null
      return { name: match[2] ?? match[1] }
    }
    case 'makefile': {
      const match = /^([A-Za-z0-9_./%+-]+(?:\s+[A-Za-z0-9_./%+-]+)*)\s*:(?!=)/u.exec(line)
      const targets = match?.[1]
      if (targets === undefined) return null
      const first = targets.trim().split(/\s+/u)[0]
      return first === undefined || first === '' ? null : { name: first }
    }
    default:
      return null
  }
}

function extractTopLevelSymbols(language: CodeLanguage, lines: readonly string[]): CodeSymbol[] {
  const symbols: CodeSymbol[] = []
  const supportsBlockComments = BLOCK_COMMENT_LANGUAGES[language] === true
  const tracksBacktick = language === 'js' || language === 'go'
  let inBlockComment = false
  let blockCommentAtColumnZero = false
  let inBacktick = false
  let pythonTriple: PythonTripleQuote | null = null
  let heredocTerminator: string | null = null
  let shellHeredocTerminator: string | null = null
  let shellHeredocStripTabs = false
  let sqlBeginDepth = 0
  let sqlCaseDepth = 0
  let sqlRoutinePending = false
  let pendingStart: number | undefined
  let pendingBalance = 0

  const advanceStringState = (text: string): void => {
    if (tracksBacktick) {
      inBacktick = scanBacktickState(text, inBacktick, language === 'js')
    } else if (language === 'python') {
      pythonTriple = scanPythonTripleState(text, pythonTriple)
    } else if (language === 'hcl') {
      const terminator = findHclHeredocStart(text)
      if (terminator !== null) heredocTerminator = terminator
    } else if (language === 'shell') {
      const start = findShellHeredocStart(text)
      if (start !== null) {
        shellHeredocTerminator = start.terminator
        shellHeredocStripTabs = start.stripTabs
      }
    }
  }

  const pushSymbol = (startLine: number, detected: CodeSymbolMatch): void => {
    symbols.push(
      detected.parent === undefined
        ? { startLine, name: detected.name }
        : { startLine, name: detected.name, parent: detected.parent }
    )
    pendingStart = undefined
    pendingBalance = 0
  }

  const advanceSqlRoutine = (lineText: string): void => {
    if (
      !/^create\s+(?:or\s+replace\s+)?(?:(?:global|local)\s+)?(?:(?:temp|temporary)\s+)?(?:function|procedure|trigger)\b/iu.test(
        lineText
      )
    ) {
      return
    }
    const cleaned = stripSqlStringsAndComments(lineText)
    if (/\bbegin\b/iu.test(cleaned)) {
      const next = sqlDepthStep(cleaned, 0, 0)
      sqlBeginDepth = next.beginDepth
      sqlCaseDepth = next.caseDepth
      sqlRoutinePending = false
      return
    }
    sqlBeginDepth = 0
    sqlCaseDepth = 0
    sqlRoutinePending = true
  }

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? ''
    let line = rawLine

    if (inBacktick) {
      inBacktick = scanBacktickState(rawLine, true, language === 'js')
      continue
    }
    if (pythonTriple !== null) {
      pythonTriple = scanPythonTripleState(rawLine, pythonTriple)
      continue
    }
    if (heredocTerminator !== null) {
      if (rawLine.trim() === heredocTerminator) heredocTerminator = null
      continue
    }
    if (shellHeredocTerminator !== null) {
      const terminatorLine = shellHeredocStripTabs ? rawLine.replace(/^\t+/u, '') : rawLine
      if (terminatorLine === shellHeredocTerminator) {
        shellHeredocTerminator = null
        shellHeredocStripTabs = false
      }
      continue
    }
    if (supportsBlockComments) {
      if (inBlockComment) {
        const closeIndex = rawLine.indexOf('*/')
        if (closeIndex === -1) continue
        inBlockComment = false
        const atColumnZero = blockCommentAtColumnZero
        blockCommentAtColumnZero = false
        if (!atColumnZero) continue
        const remainder = rawLine.slice(closeIndex + 2).trimStart()
        if (remainder === '') continue
        line = remainder
      } else if (rawLine.trimStart().startsWith('/*')) {
        const sqlActive = language === 'sql' && (sqlBeginDepth > 0 || sqlRoutinePending)
        const atColumnZero = rawLine.charAt(0) !== ' ' && rawLine.charAt(0) !== '\t'
        if (!sqlActive && atColumnZero && pendingStart === undefined) pendingStart = index
        const commentStart = rawLine.indexOf('/*')
        const closeIndex = rawLine.indexOf('*/', commentStart + 2)
        if (closeIndex === -1) {
          inBlockComment = true
          blockCommentAtColumnZero = atColumnZero
          continue
        }
        if (!atColumnZero) continue
        const remainder = rawLine.slice(closeIndex + 2).trimStart()
        if (remainder === '') continue
        line = remainder
      }
    }
    if (language === 'sql' && sqlBeginDepth > 0) {
      const cleaned = stripSqlStringsAndComments(line)
      const next = sqlDepthStep(cleaned, sqlBeginDepth, sqlCaseDepth)
      sqlBeginDepth = next.beginDepth
      sqlCaseDepth = next.caseDepth
      if (sqlBeginDepth === 0) sqlCaseDepth = 0
      continue
    }
    if (language === 'sql' && sqlRoutinePending) {
      if (/^create\b/iu.test(line)) {
        sqlRoutinePending = false
      } else {
        const trimmed = line.trim()
        if (trimmed === '' || isLineCommentStart(language, line)) continue
        const cleaned = stripSqlStringsAndComments(line)
        if (/\bbegin\b/iu.test(cleaned)) {
          sqlRoutinePending = false
          const next = sqlDepthStep(cleaned, 0, 0)
          sqlBeginDepth = next.beginDepth
          sqlCaseDepth = next.caseDepth
          continue
        }
        continue
      }
    }
    if (isLineCommentStart(language, line)) {
      const atColumnZero = line.charAt(0) !== ' ' && line.charAt(0) !== '\t'
      if (atColumnZero && pendingStart === undefined) pendingStart = index
      continue
    }
    if (line.trim() === '') continue
    if (pendingBalance > 0) {
      pendingBalance = Math.max(0, pendingBalance + bracketDelta(line))
      continue
    }

    const directDetected = detectCodeSymbol(language, line)
    if (directDetected !== null) {
      pushSymbol(pendingStart ?? index, directDetected)
      if (language === 'sql') advanceSqlRoutine(line)
      advanceStringState(line)
      continue
    }

    const strippedDecorator = stripDecoratorPrefixes(language, line)
    if (strippedDecorator !== null) {
      if (strippedDecorator.openBalance > 0) {
        if (pendingStart === undefined) pendingStart = index
        pendingBalance = strippedDecorator.openBalance
        continue
      }
      const rest = strippedDecorator.rest.trimStart()
      if (rest !== '') {
        const inlineDetected = detectCodeSymbol(language, rest)
        if (inlineDetected !== null) {
          pushSymbol(pendingStart ?? index, inlineDetected)
          advanceStringState(rest)
          continue
        }
      }
      if (pendingStart === undefined) pendingStart = index
      pendingBalance = 0
      continue
    }

    pendingStart = undefined
    pendingBalance = 0
    advanceStringState(line)
  }
  return symbols
}

function previousCodePointStart(text: string, index: number): number {
  if (index <= 0) return 0
  const last = text.charCodeAt(index - 1)
  if (last >= 0xdc00 && last <= 0xdfff && index >= 2) {
    const previous = text.charCodeAt(index - 2)
    if (previous >= 0xd800 && previous <= 0xdbff) return index - 2
  }
  return index - 1
}

function splitLongCodeLine(line: string, maxChars: number, overlap: number): string[] {
  const pieces: string[] = []
  let start = 0
  while (start < line.length) {
    let end = start
    let count = 0
    while (end < line.length && count < maxChars) {
      const code = line.codePointAt(end) ?? 0
      end += code > 0xffff ? 2 : 1
      count += 1
    }
    if (end >= line.length) {
      pieces.push(line.slice(start))
      break
    }
    pieces.push(line.slice(start, end))
    let nextStart = end
    let back = overlap
    while (back > 0 && nextStart > start) {
      nextStart = previousCodePointStart(line, nextStart)
      back -= 1
    }
    if (nextStart <= start) {
      const code = line.codePointAt(start) ?? 0
      nextStart = start + (code > 0xffff ? 2 : 1)
    }
    start = nextStart
  }
  return pieces
}

function splitCodeText(text: string, maxChars: number, overlap: number): string[] {
  if (countChars(text) <= maxChars) return [text]
  const lines = text.split('\n')
  const chunks: string[] = []
  let current: string[] = []
  let currentChars = 0

  const flushCurrent = (): { tail: string[]; tailChars: number } => {
    chunks.push(current.join('\n'))
    const tail: string[] = []
    let tailChars = 0
    if (overlap > 0) {
      for (let index = current.length - 1; index >= 0; index -= 1) {
        const line = current[index] ?? ''
        const lineChars = countChars(line)
        const addition = tail.length === 0 ? lineChars : lineChars + 1
        if (tailChars + addition > overlap) break
        tail.unshift(line)
        tailChars += addition
      }
    }
    current = []
    currentChars = 0
    return { tail, tailChars }
  }

  for (const line of lines) {
    const lineChars = countChars(line)
    if (lineChars > maxChars) {
      if (current.length > 0) flushCurrent()
      for (const piece of splitLongCodeLine(line, maxChars, overlap)) chunks.push(piece)
      continue
    }
    const separator = current.length > 0 ? 1 : 0
    if (currentChars + separator + lineChars <= maxChars) {
      current.push(line)
      currentChars += separator + lineChars
      continue
    }
    const flushed = flushCurrent()
    let hasTail = false
    if (flushed.tail.length > 0 && flushed.tailChars + 1 + lineChars <= maxChars) {
      current = [...flushed.tail]
      hasTail = true
    }
    current.push(line)
    currentChars = hasTail ? flushed.tailChars + 1 + lineChars : lineChars
  }
  if (current.length > 0) chunks.push(current.join('\n'))
  return chunks
}

export function chunkCodeDocument(
  input: ChunkDocumentInput,
  title: string,
  language: CodeLanguage,
  maxChars: number,
  overlap: number
): ChunkDocumentResult | null {
  const normalized = input.content.replace(/\r\n?/gu, '\n')
  const lines = normalized.split('\n')
  const symbols = extractTopLevelSymbols(language, lines)
  if (symbols.length === 0) return null

  const chunks: KbChunkDraft[] = []
  const toc: KbTocEntry[] = []
  const pageNo = input.pageNo ?? null
  const docDate = input.docDate ?? null

  const pushSection = (
    sectionTitle: string,
    headingPath: string,
    level: number,
    bodyLines: readonly string[]
  ): void => {
    if (!bodyLines.some((line) => line.trim() !== '')) return
    const body = bodyLines.join('\n')
    const pieces = splitCodeText(body, maxChars, overlap)
    if (pieces.length === 0) return
    const startChunkIndex = chunks.length
    let sectionChars = 0
    const contextPrefix = buildContextPrefix(title, headingPath, docDate)
    for (const piece of pieces) {
      const pieceChars = countChars(piece)
      chunks.push({
        section_title: sectionTitle,
        heading_path: headingPath,
        heading_level: level,
        page_no: pageNo,
        context_prefix: contextPrefix,
        char_count: pieceChars,
        content: piece
      })
      sectionChars += pieceChars
    }
    if (chunks.length === startChunkIndex) return
    if (level >= 1) {
      toc.push({
        title: sectionTitle,
        level,
        heading_path: headingPath,
        start_chunk_index: startChunkIndex,
        end_chunk_index: chunks.length - 1,
        char_count: sectionChars
      })
    }
  }

  const firstStart = symbols[0]?.startLine ?? 0
  pushSection(title, '', 0, lines.slice(0, firstStart))
  for (let index = 0; index < symbols.length; index += 1) {
    const symbol = symbols[index]
    if (symbol === undefined) continue
    const endLine = symbols[index + 1]?.startLine ?? lines.length
    const headingPath = symbol.parent === undefined ? symbol.name : `${symbol.parent} > ${symbol.name}`
    pushSection(symbol.name, headingPath, 1, lines.slice(symbol.startLine, endLine))
  }
  return { chunks, toc, charCount: countChars(input.content) }
}
