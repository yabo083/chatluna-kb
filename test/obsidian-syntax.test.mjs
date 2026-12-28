import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import {
  MAX_OBSIDIAN_COMMENT_CHARS,
  closingFenceOf,
  commentStrippedChunkTexts,
  fenceMatch,
  inlineCodeSpanEnd,
  openingFenceOf,
  parseImageToken,
  parseImageTokenInner,
  parseImageTokenSpec,
  projectImageSpec,
  scanFenceState,
  scanObsidianCommentRanges,
  stripObsidianComments,
  stripObsidianCommentsAcrossChunks,
  stripObsidianCommentsAcrossSegments
} from '../src/infra/obsidian-syntax.ts'

const SYNTAX_PATH = fileURLToPath(new URL('../src/infra/obsidian-syntax.ts', import.meta.url))
const CLIENT_PATH = fileURLToPath(new URL('../client/doc-markdown.tsx', import.meta.url))

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/gu, '$1')
}

test('obsidian-syntax.ts is dependency-free so the browser bundle can import it', async () => {
  const source = await readFile(SYNTAX_PATH, 'utf8')
  const code = stripComments(source)
  const specifiers = [
    ...code.matchAll(/\b(?:from\s*|import\s*\(\s*|import\s+|require\s*\(\s*)['"]([^'"]+)['"]/gu)
  ].map((match) => match[1])
  assert.deepEqual(specifiers, [])
  assert.equal(/\b(?:import|require)\s*\(/u.test(code), false)
  assert.equal(/\bfrom\s*['"]/u.test(code), false)
})

test('shared image token parsing matches server and client inner contracts', async () => {
  const cases = [
    'abc',
    ' kb-img:abc ',
    'abc|300',
    'abc|120x480',
    'abc|  diagram  ',
    'abc|',
    'abc|0',
    'abc|4096',
    'abc|4097',
    'abc|1x4096',
    'abc|5000x10',
    'abc|120X480',
    'abc|' + 'x'.repeat(200),
    'abc|' + 'x'.repeat(201),
    'abc|a[[b',
    'abc|line\nbreak',
    '|300',
    '|',
    ''
  ]
  for (const inner of cases) {
    const innerParsed = parseImageTokenInner(inner)
    const body = inner.startsWith('kb-img:') ? inner : `kb-img:${inner}`
    const token = parseImageToken(`[[${body}]]`, 0)
    if (innerParsed === undefined) {
      assert.equal(token, undefined, `expected invalid inner: ${JSON.stringify(inner)}`)
      continue
    }
    assert.ok(token !== undefined, `expected valid inner: ${JSON.stringify(inner)}`)
    assert.equal(token.assetId, innerParsed.assetId)
    assert.equal(token.spec, innerParsed.spec.spec)
    assert.equal(token.width, innerParsed.spec.width)
    assert.equal(token.height, innerParsed.spec.height)
    assert.equal(token.alt, innerParsed.spec.alt)
  }
  assert.deepEqual(parseImageTokenSpec('  diagram  '), {
    spec: 'diagram',
    width: null,
    height: null,
    alt: 'diagram'
  })
  assert.equal(parseImageToken('x [[kb-img:abc|300]]', 2)?.end, 20)
  assert.equal(parseImageToken('[[kb-img:abc', 0), undefined)

  assert.deepEqual(projectImageSpec(parseImageTokenInner('abc')?.spec ?? parseImageTokenSpec('')), {})
  assert.deepEqual(projectImageSpec(parseImageTokenInner('abc|300')?.spec ?? parseImageTokenSpec('')), {
    width: 300
  })
  assert.deepEqual(
    projectImageSpec(parseImageTokenInner('abc|120x480')?.spec ?? parseImageTokenSpec('')),
    { width: 120, height: 480 }
  )
  assert.deepEqual(
    projectImageSpec(parseImageTokenInner('abc|  diagram  ')?.spec ?? parseImageTokenSpec('')),
    { alt: 'diagram' }
  )

  const clientSource = await readFile(CLIENT_PATH, 'utf8')
  assert.match(clientSource, /from '\.\.\/src\/infra\/obsidian-syntax\.ts'/u)
  assert.match(clientSource, /export function parseImageToken\([\s\S]*?parseImageTokenInner\(/u)
  assert.match(clientSource, /export function parseImageToken\([\s\S]*?projectImageSpec\(/u)
  for (const duplicate of [
    'validImageDimension',
    'parseImageSpec',
    'openingFenceOf',
    'closingFenceOf',
    'scanFenceState',
    'commentRemovalRanges',
    'stripCommentsAcrossSections'
  ]) {
    assert.equal(
      new RegExp(`function\\s+${duplicate}\\b`, 'u').test(clientSource),
      false,
      `client doc-markdown.tsx must not redefine ${duplicate}`
    )
  }
})

test('fence state flows across chunk boundaries and respects marker lengths', () => {
  assert.deepEqual(openingFenceOf('```ts'), { char: '`', length: 3 })
  assert.deepEqual(openingFenceOf('  ~~~~'), { char: '~', length: 4 })
  assert.equal(openingFenceOf('``` js `'), undefined)
  assert.equal(openingFenceOf('    ```'), undefined)
  assert.deepEqual(closingFenceOf('```'), { char: '`', length: 3 })
  assert.deepEqual(closingFenceOf('  ~~~  '), { char: '~', length: 3 })
  assert.equal(closingFenceOf('```js'), undefined)
  assert.equal(fenceMatch('```js'), '`')
  assert.equal(fenceMatch('   ~~~'), '~')
  assert.equal(fenceMatch('    ```'), null)
  assert.equal(fenceMatch('plain text'), null)

  const opened = scanFenceState('intro\n```ts\nconst a = 1\n', undefined)
  assert.deepEqual(opened, { char: '`', length: 3 })
  const stillOpen = scanFenceState('const b = 2', opened)
  assert.deepEqual(stillOpen, { char: '`', length: 3 })
  assert.equal(scanFenceState('\n```\noutro', stillOpen), undefined)

  const fourTick = scanFenceState('````\ncode', undefined)
  assert.deepEqual(fourTick, { char: '`', length: 4 })
  assert.deepEqual(scanFenceState('\n```\n%%inside%%', fourTick), { char: '`', length: 4 })
  assert.equal(scanFenceState('\n````', fourTick), undefined)
  assert.deepEqual(scanFenceState('```\na\n```\n~~~\nb', undefined), { char: '~', length: 3 })

  assert.equal(inlineCodeSpanEnd('pre `code` post', 4), 10)
  assert.equal(inlineCodeSpanEnd('pre `code` post', 0), -1)
  assert.equal(inlineCodeSpanEnd('a ``b ` c`` d', 2), 11)
})

test('Obsidian comment scanning keeps code, unclosed and oversized spans and crosses chunks', () => {
  assert.deepEqual(scanObsidianCommentRanges('a %%hidden%% b'), [{ start: 2, end: 12 }])
  assert.equal(stripObsidianComments('a %%hidden%% b'), 'a  b')
  assert.equal(stripObsidianComments('`%%keep%%` %%drop%%'), '`%%keep%%` ')
  assert.equal(stripObsidianComments('a %%open'), 'a %%open')
  assert.equal(
    stripObsidianComments('```\n%%keep%%\n```\n%%drop%%'),
    '```\n%%keep%%\n```\n'
  )
  assert.equal(
    stripObsidianComments('> ```\n> %%keep%%\n> ```\n> %%drop%%'),
    '> ```\n> %%keep%%\n> ```\n> '
  )
  assert.equal(
    stripObsidianComments('````\n```\n%%keep%%\n````\n%%drop%%'),
    '````\n```\n%%keep%%\n````\n'
  )
  const oversized = `before %%${'x'.repeat(MAX_OBSIDIAN_COMMENT_CHARS + 1)}%% after`
  assert.equal(stripObsidianComments(oversized), oversized)
  assert.equal(
    stripObsidianComments(`before %%${'x'.repeat(MAX_OBSIDIAN_COMMENT_CHARS + 1)}%% after %%gone%% end`),
    `before %%${'x'.repeat(MAX_OBSIDIAN_COMMENT_CHARS + 1)}%% after  end`
  )

  assert.deepEqual(
    stripObsidianCommentsAcrossChunks(['head %%sec', 'ret%% tail']),
    ['head ', ' tail']
  )
  assert.deepEqual(
    stripObsidianCommentsAcrossChunks(['alpha %%hidden%% beta', 'hidden%% beta gamma']),
    ['alpha  beta', ' beta gamma']
  )
  assert.deepEqual(stripObsidianCommentsAcrossChunks(['plain', 'text']), ['plain', 'text'])
  const strippedMap = commentStrippedChunkTexts([
    { id: 'later', content: 'ret%% tail', chunk_index: 1 },
    { id: 'first', content: 'head %%sec', chunk_index: 0 },
    { id: 'plain', content: 'plain', chunk_index: 2 }
  ])
  assert.deepEqual([...strippedMap.entries()], [
    ['first', 'head '],
    ['later', ' tail']
  ])
})

test('non-overlapping reading segments never merge boundary fence lines', () => {
  const s0 = 'text\n\n```\ncode\n```'
  const s1 = '```\n%%inside%%\n```\n\nafter %%drop%%'
  const stripped = stripObsidianCommentsAcrossSegments([s0, s1])
  assert.deepEqual(stripped, [s0, '```\n%%inside%%\n```\n\nafter '])
  assert.deepEqual(stripObsidianCommentsAcrossSegments(['plain', 'text']), ['plain', 'text'])
  assert.deepEqual(stripObsidianCommentsAcrossSegments(['a %%open', 'close%% b']), ['a ', ' b'])
})

test('blockquote fences compare marker lengths and unclosed comments stay raw across chunks', () => {
  const quoted = '> ````\n> code\n> ```\n> %%keep%%\n> ````\n> %%drop%%'
  assert.equal(stripObsidianComments(quoted), '> ````\n> code\n> ```\n> %%keep%%\n> ````\n> ')
  assert.deepEqual(
    stripObsidianCommentsAcrossChunks(['head %%unclosed', 'still open no close']),
    ['head %%unclosed', 'still open no close']
  )
  assert.deepEqual(
    stripObsidianCommentsAcrossSegments(['head %%unclosed', 'still open no close']),
    ['head %%unclosed', 'still open no close']
  )
})
