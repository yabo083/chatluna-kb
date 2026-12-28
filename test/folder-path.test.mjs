import test from 'node:test'
import assert from 'node:assert/strict'
import {
  folderMatches,
  MAX_FOLDER_PATH_CHARS,
  MAX_FOLDER_SUMMARIES,
  normalizeFolderPath,
  summarizeFolders
} from '../src/infra/folder-path.ts'

test('normalizeFolderPath: backslashes, duplicate slashes, spaces, leading/trailing and empty input', () => {
  assert.equal(normalizeFolderPath(undefined), '')
  assert.equal(normalizeFolderPath(null), '')
  assert.equal(normalizeFolderPath(42), '')
  assert.equal(normalizeFolderPath({ path: 'a/b' }), '')

  assert.equal(normalizeFolderPath('设计\\hd2IAS系统'), '设计/hd2IAS系统')
  assert.equal(normalizeFolderPath('/设计//hd2///系统/'), '设计/hd2/系统')
  assert.equal(normalizeFolderPath('  design /  notes  / docs '), 'design/notes/docs')
  assert.equal(normalizeFolderPath('///'), '')
  assert.equal(normalizeFolderPath('   '), '')
  assert.equal(normalizeFolderPath('.\\a\\b'), './a/b')
})

test('normalizeFolderPath: strips control characters and clamps overlong paths', () => {
  assert.equal(normalizeFolderPath('设计/\u0000hd2\u001f/\u007fnotes'), '设计/hd2/notes')
  assert.equal(normalizeFolderPath('a\u0001b/c'), 'ab/c')

  const longSegment = 'x'.repeat(500)
  const clamped = normalizeFolderPath(longSegment)
  assert.equal(clamped.length, MAX_FOLDER_PATH_CHARS)
  assert.equal(clamped, 'x'.repeat(MAX_FOLDER_PATH_CHARS))

  const slashBoundary = normalizeFolderPath(`${'a/'.repeat(200)}tail`)
  assert.ok(slashBoundary.length <= MAX_FOLDER_PATH_CHARS)
  assert.equal(slashBoundary.endsWith('/'), false)
  assert.equal(slashBoundary.startsWith('/'), false)
})

test('folderMatches: empty filter matches all and prefix matching respects segment boundaries', () => {
  assert.equal(folderMatches('a/b', ''), true)
  assert.equal(folderMatches('', ''), true)
  assert.equal(folderMatches('a/b', 'a'), true)
  assert.equal(folderMatches('a/b', 'a/b'), true)
  assert.equal(folderMatches('a/b/c', 'a/b'), true)
  assert.equal(folderMatches('a', 'a/b'), false)
  assert.equal(folderMatches('a/b', 'a/b/c'), false)
  assert.equal(folderMatches('ab', 'a'), false)
  assert.equal(folderMatches('a/bc', 'a/b'), false)
  assert.equal(folderMatches('', 'a'), false)
})

test('summarizeFolders: nested counts, intermediate nodes, dedupe and deterministic sorting', () => {
  const folders = summarizeFolders([
    '设计',
    '设计/hd2',
    '设计/hd2',
    '设计/hd2/sub',
    '设计/hd2-other',
    '设计\\hd2\\sub\\deep\\',
    '',
    'z/leaf'
  ])
  assert.deepEqual(folders, [
    { path: 'z', directCount: 0, totalCount: 1 },
    { path: 'z/leaf', directCount: 1, totalCount: 1 },
    { path: '设计', directCount: 1, totalCount: 6 },
    { path: '设计/hd2', directCount: 2, totalCount: 4 },
    { path: '设计/hd2-other', directCount: 1, totalCount: 1 },
    { path: '设计/hd2/sub', directCount: 1, totalCount: 2 },
    { path: '设计/hd2/sub/deep', directCount: 1, totalCount: 1 }
  ].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)))
})

test('summarizeFolders: caps folder count at 2000 and keeps every path within 300 chars', () => {
  const paths = []
  for (let index = 0; index < MAX_FOLDER_SUMMARIES + 150; index += 1) {
    paths.push(`dir-${String(index).padStart(4, '0')}/nested-${index}`)
  }
  paths.push('long/'.repeat(120) + 'tail'.repeat(50))
  const folders = summarizeFolders(paths)
  assert.equal(folders.length, MAX_FOLDER_SUMMARIES)
  assert.ok(folders.every((folder) => folder.path.length > 0 && folder.path.length <= MAX_FOLDER_PATH_CHARS))
  assert.equal(folders.some((folder) => folder.path.endsWith('/')), false)
  for (let index = 1; index < folders.length; index += 1) {
    assert.ok(folders[index - 1].path < folders[index].path)
  }
})
