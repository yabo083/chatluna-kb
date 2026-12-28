import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, posix, relative, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const SRC_ROOT = resolve(TEST_DIR, '..', 'src')

const ALLOWED_ROOT_FILES = new Set([
  'external-modules.d.ts',
  'index.ts',
  'service.ts',
  'types.ts'
])

const ALLOWED_ROOT_DIRS = new Set([
  'document',
  'http',
  'index',
  'infra',
  'media',
  'runtime',
  'search',
  'tools'
])

async function listTsFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const out = []
  for (const entry of entries) {
    const full = resolve(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await listTsFiles(full)))
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full)
  }
  return out
}

function toRelPosix(absPath) {
  return relative(SRC_ROOT, absPath).split('\\').join('/')
}

function extractRelativeImports(source) {
  // Strip single-line and block comments so comment examples never trigger false edges.
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/gu, '$1')
  const specs = []
  // Match each static import/export statement independently so an earlier
  // `import type ... from 'pkg'` never spans across into a later relative value import.
  const stmtPattern = /^[ \t]*(?:import|export)\b(?:(?!^[ \t]*(?:import|export)\b)[\s\S])*?\bfrom\s*['"](\.[^'"]+)['"]/gmu
  let match
  while ((match = stmtPattern.exec(stripped)) !== null) {
    const stmt = match[0]
    const isTypeOnly = /^[ \t]*(?:import|export)\s+type\b/u.test(stmt)
    specs.push({ spec: match[1], typeOnly: isTypeOnly })
  }
  const sideEffectPattern = /^[ \t]*import\s*['"](\.[^'"]+)['"]/gmu
  while ((match = sideEffectPattern.exec(stripped)) !== null) {
    specs.push({ spec: match[1], typeOnly: false })
  }
  const dynamicPattern = /\bimport\(\s*['"](\.[^'"]+)['"]\s*\)/gu
  while ((match = dynamicPattern.exec(stripped)) !== null) {
    specs.push({ spec: match[1], typeOnly: false })
  }
  return specs
}

function classifyLayer(relPath) {
  if (relPath === 'index.ts' || relPath.startsWith('http/') || relPath.startsWith('tools/')) {
    return 'entrypoint'
  }
  if (relPath === 'service.ts') return 'facade'
  if (relPath === 'types.ts' || relPath === 'external-modules.d.ts') return 'contracts'
  if (relPath.startsWith('infra/')) return 'infra'
  if (relPath.startsWith('runtime/')) return 'runtime'
  if (relPath.startsWith('index/')) return 'index'
  if (relPath.startsWith('document/')) return 'document'
  if (relPath.startsWith('search/')) return 'search'
  if (relPath.startsWith('media/')) return 'media'
  return `unclassified:${relPath}`
}

/**
 * Strict one-way domain DAG across the entire `src/` tree (zero legacy escape hatches):
 *   entrypoint (index.ts, http/*, tools/*)
 *     -> facade (service.ts)
 *       -> media -> document (write-tx only; ZERO document -> media!)
 *       -> search (ZERO search -> document|media!)
 *       -> document
 *         -> index (ZERO index -> document|search|media!)
 *           -> runtime (ZERO runtime -> index|document|search|media!)
 *             -> infra (leaf pure primitives)
 *               -> contracts (types.ts — ZERO relative imports!)
 */
const ALLOWED_EDGES = {
  entrypoint: new Set(['entrypoint', 'facade', 'runtime', 'index', 'document', 'search', 'media', 'infra', 'contracts']),
  facade: new Set(['facade', 'document', 'search', 'media', 'index', 'runtime', 'infra', 'contracts']),
  media: new Set(['media', 'document', 'index', 'runtime', 'infra', 'contracts']),
  search: new Set(['search', 'index', 'runtime', 'infra', 'contracts']),
  document: new Set(['document', 'index', 'runtime', 'infra', 'contracts']),
  index: new Set(['index', 'runtime', 'infra', 'contracts']),
  runtime: new Set(['runtime', 'infra', 'contracts']),
  infra: new Set(['infra', 'contracts']),
  contracts: new Set(['contracts'])
}

async function buildImportGraph() {
  const files = await listTsFiles(SRC_ROOT)
  const fileSet = new Set(files.map(toRelPosix))
  const edges = new Map()
  const unresolved = []
  for (const absPath of files) {
    const from = toRelPosix(absPath)
    const content = await readFile(absPath, 'utf8')
    const list = []
    for (const { spec, typeOnly } of extractRelativeImports(content)) {
      const resolved = posix.normalize(posix.join(posix.dirname(from), spec))
      const target = fileSet.has(resolved)
        ? resolved
        : fileSet.has(`${resolved}.ts`)
          ? `${resolved}.ts`
          : undefined
      if (target !== undefined) list.push({ target, typeOnly })
      else unresolved.push(`${from} -> ${spec}`)
    }
    edges.set(from, list)
  }
  return { fileSet, edges, unresolved }
}

test('architecture boundaries: src/ has zero runtime circular dependencies and zero unresolved imports', async () => {
  const { edges, unresolved } = await buildImportGraph()
  assert.deepEqual(unresolved, [], `unresolved relative imports detected:\n${unresolved.join('\n')}`)

  const state = new Map() // 0=unvisited, 1=visiting, 2=done
  const stack = []
  const cycles = []

  const dfs = (node) => {
    state.set(node, 1)
    stack.push(node)
    for (const edge of edges.get(node) ?? []) {
      if (edge.typeOnly) continue
      const next = edge.target
      const st = state.get(next) ?? 0
      if (st === 1) {
        const start = stack.indexOf(next)
        cycles.push([...stack.slice(start), next].join(' -> '))
      } else if (st === 0) {
        dfs(next)
      }
    }
    stack.pop()
    state.set(node, 2)
  }

  for (const node of [...edges.keys()].sort()) {
    if ((state.get(node) ?? 0) === 0) dfs(node)
  }
  assert.deepEqual(cycles, [], `runtime import cycles detected:\n${cycles.join('\n')}`)

  // Regression check: value imports preceded by external `import type` statements
  // must stay classified as runtime edges (not misclassified as typeOnly).
  const routesEdges = edges.get('http/routes.ts') ?? []
  assert.ok(
    routesEdges.some((edge) => edge.target === 'service.ts' && !edge.typeOnly),
    'http/routes.ts -> service.ts must be tracked as a runtime edge'
  )
  const vsEdges = edges.get('index/vector-sync.ts') ?? []
  assert.ok(
    vsEdges.some((edge) => edge.target === 'infra/chunker.ts' && !edge.typeOnly),
    'index/vector-sync.ts -> infra/chunker.ts must be tracked as a runtime edge'
  )

  // Synthetic parser checks: side-effect imports, external type-only followed by runtime value import,
  // explicit relative `export type`, and dynamic `import()`.
  const synthetic = extractRelativeImports(`
    import type { Context } from 'cordis'
    import { foo } from './val.ts'
    import './side-effect.ts'
    export type { Bar } from './type-only.ts'
    const lazy = () => import('./lazy.ts')
  `)
  assert.deepEqual(synthetic, [
    { spec: './val.ts', typeOnly: false },
    { spec: './type-only.ts', typeOnly: true },
    { spec: './side-effect.ts', typeOnly: false },
    { spec: './lazy.ts', typeOnly: false }
  ])
})

test('architecture boundaries: entire src/ enforces strict one-way domain DAG', async () => {
  const { edges } = await buildImportGraph()
  const violations = []
  for (const [from, list] of edges) {
    const fromLayer = classifyLayer(from)
    const allowed = ALLOWED_EDGES[fromLayer]
    if (allowed === undefined) {
      violations.push(`${from} [${fromLayer}] (file outside allowed architectural layers)`)
      continue
    }
    for (const { target } of list) {
      const toLayer = classifyLayer(target)
      if (!allowed.has(toLayer)) {
        violations.push(`${from} [${fromLayer}] -> ${target} [${toLayer}] (forbidden cross-layer import)`)
      }
    }
  }
  assert.deepEqual(violations, [], `layer boundary violations:\n${violations.join('\n')}`)
})

test('architecture boundaries: src/ root hygiene, single write-tx primitive, and thin service.ts facade', async () => {
  const rootEntries = await readdir(SRC_ROOT, { withFileTypes: true })
  const unexpectedRootFiles = []
  const unexpectedRootDirs = []
  for (const entry of rootEntries) {
    if (entry.isDirectory()) {
      if (!ALLOWED_ROOT_DIRS.has(entry.name)) unexpectedRootDirs.push(entry.name)
    } else if (entry.isFile()) {
      if (!ALLOWED_ROOT_FILES.has(entry.name)) unexpectedRootFiles.push(entry.name)
    }
  }
  assert.deepEqual(unexpectedRootFiles, [], `unexpected flat files in src/ root: ${unexpectedRootFiles.join(', ')}`)
  assert.deepEqual(unexpectedRootDirs, [], `unexpected directories in src/ root: ${unexpectedRootDirs.join(', ')}`)

  // Single write-tx invariant: only `document/write-tx.ts` may call `replaceChunks(` (outside `runtime/store.ts` definition).
  const files = await listTsFiles(SRC_ROOT)
  const replaceChunksCallers = []
  for (const absPath of files) {
    const rel = toRelPosix(absPath)
    if (rel === 'runtime/store.ts') continue
    const content = await readFile(absPath, 'utf8')
    if (/\breplaceChunks\s*\(/u.test(content)) replaceChunksCallers.push(rel)
  }
  assert.deepEqual(
    replaceChunksCallers,
    ['document/write-tx.ts'],
    `replaceChunks() must only be called from document/write-tx.ts, found: ${replaceChunksCallers.join(', ')}`
  )

  // Thin facade check: service.ts stays concise and free of giant callback bags.
  const serviceSrc = await readFile(resolve(SRC_ROOT, 'service.ts'), 'utf8')
  const serviceLines = serviceSrc.split(/\r?\n/u).length
  assert.ok(serviceLines <= 600, `service.ts should remain a thin facade (<=600 lines), got ${serviceLines}`)
})
