#!/usr/bin/env node
/**
 * Build TypeScript sources in src/ into JavaScript files in lib/ without requiring
 * ChatLuna workspace packages.
 *
 * Type-checking is intentionally a separate maintainer check (`npm run typecheck`) when
 * the @chatluna/* peer packages are available from a ChatLuna workspace; public npm
 * does not publish those alpha packages, so CI/build must still be able to emit JS.
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const srcDir = join(root, 'src')
const outDir = join(root, 'lib')

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) out.push(full)
  }
  return out
}

function rewriteRelativeSpecifiers(code) {
  return code.replace(
    /(from\s+["']|import\s*\(\s*["']|import\s+["'])(\.\.?\/[^"']+)\.ts(["'])/g,
    '$1$2.js$3'
  )
}

const files = walk(srcDir)
rmSync(outDir, { recursive: true, force: true })
for (const file of files) {
  const source = readFileSync(file, 'utf8')
  const result = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: {
      target: ts.ScriptTarget.ES2024,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      verbatimModuleSyntax: true,
      isolatedModules: true,
      useDefineForClassFields: true
    }
  })
  const rel = relative(srcDir, file).replace(/\.ts$/, '.js')
  const target = join(outDir, rel)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, rewriteRelativeSpecifiers(result.outputText))
}

console.log(`[build] emitted ${files.length} files to lib/`)
