#!/usr/bin/env node
/**
 * Build the ChatLuna WebUI client entry and dynamic page chunk into dist/.
 * The server-side addEntry() points at ../dist/client.js; without this bundle
 * the plugin loads on the server but contributes no WebUI route/tab.
 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import unyaml from '@cordisjs/unyaml/vite'
import { build } from 'vite'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(root, 'dist')
const PLATFORM_MODULES = new Set([
  '@chatluna/ui-client/client',
  '@chatluna/ui-kit',
  '@chatluna/ui-storage',
  'react',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
  'react-dom',
  'react-dom/client',
  'react-router'
])

await build({
  root,
  configFile: false,
  logLevel: 'warn',
  plugins: [unyaml()],
  esbuild: { jsx: 'automatic' },
  build: {
    outDir,
    emptyOutDir: true,
    cssCodeSplit: true,
    minify: true,
    manifest: true,
    lib: {
      entry: join(root, 'client/index.ts'),
      formats: ['es'],
      fileName: () => 'client.js',
      cssFileName: 'client'
    },
    rollupOptions: {
      external: (id) => PLATFORM_MODULES.has(id),
      output: {
        entryFileNames: 'client.js',
        chunkFileNames: '[name]-[hash].js',
        assetFileNames: (asset) => {
          const name = asset.names?.[0] ?? ''
          return name.endsWith('.css') ? 'client.css' : '[name][extname]'
        }
      }
    }
  }
})

const revisions = {}
for (const name of readdirSync(outDir)) {
  const file = join(outDir, name)
  if (!statSync(file).isFile() || name === 'revisions.json') continue
  revisions[name] = createHash('sha1').update(readFileSync(file)).digest('hex').slice(0, 12)
}
writeFileSync(join(outDir, 'revisions.json'), JSON.stringify(revisions, null, 2) + '\n')
console.log(`[build-client] dist entries: ${Object.keys(revisions).join(', ')}`)
