import test from 'node:test'
import assert from 'node:assert/strict'
import { chunkDocument, countChars } from '../src/infra/chunker.ts'

function sourceLinesPresent(source, chunks) {
  const present = new Set()
  for (const chunk of chunks) {
    for (const line of chunk.content.split('\n')) present.add(line)
  }
  for (const line of source.split('\n')) {
    assert.ok(present.has(line), `missing source line: ${JSON.stringify(line)}`)
  }
}

function assertChunkInvariants(result, source, maxChars) {
  assert.equal(result.charCount, countChars(source))
  for (const chunk of result.chunks) {
    assert.equal(chunk.char_count, countChars(chunk.content))
    assert.ok(chunk.char_count <= maxChars, `chunk too large: ${chunk.char_count} > ${maxChars}`)
    assert.ok(chunk.content.trim() !== '')
  }
  for (const entry of result.toc) {
    assert.ok(entry.start_chunk_index >= 0)
    assert.ok(entry.end_chunk_index >= entry.start_chunk_index)
    assert.ok(entry.end_chunk_index < result.chunks.length)
    assert.ok(entry.level >= 1)
    const startChunk = result.chunks[entry.start_chunk_index]
    assert.equal(startChunk.section_title, entry.title)
    assert.equal(startChunk.heading_level, entry.level)
  }
}

test('TypeScript and JavaScript files chunk by top-level symbols with toc and context prefixes', () => {
  const tsSource = [
    "import { readFile } from 'node:fs/promises'",
    '',
    'export type ServiceOptions = { retries: number }',
    '',
    '@sealed',
    'export class Service {',
    '  private attempts = 0',
    '',
    '  run(input: string): string {',
    '    this.attempts += 1',
    '    return input.toUpperCase()',
    '  }',
    '}',
    '',
    'export async function loadService(): Promise<Service> {',
    '  return new Service()',
    '}',
    '',
    'const format = (value: string) => value.trim()',
    ''
  ].join('\n')

  const result = chunkDocument({
    title: 'Service Module',
    fileName: 'src/service.ts',
    docDate: '2026-12-22',
    content: tsSource
  })

  assertChunkInvariants(result, tsSource, 512)
  sourceLinesPresent(tsSource, result.chunks)
  assert.deepEqual(
    result.toc.map((entry) => [entry.title, entry.level, entry.heading_path]),
    [
      ['ServiceOptions', 1, 'ServiceOptions'],
      ['Service', 1, 'Service'],
      ['loadService', 1, 'loadService'],
      ['format', 1, 'format']
    ]
  )

  const preamble = result.chunks[0]
  assert.equal(preamble.section_title, 'Service Module')
  assert.equal(preamble.heading_path, '')
  assert.equal(preamble.heading_level, 0)
  assert.equal(preamble.context_prefix, '[Service Module | 2026-12-22]')
  assert.ok(preamble.content.includes("import { readFile } from 'node:fs/promises'"))

  const serviceChunk = result.chunks.find((chunk) => chunk.section_title === 'Service')
  assert.ok(serviceChunk !== undefined)
  assert.equal(serviceChunk.heading_path, 'Service')
  assert.equal(serviceChunk.heading_level, 1)
  assert.equal(serviceChunk.context_prefix, '[Service Module | Service | 2026-12-22]')
  assert.ok(serviceChunk.content.includes('@sealed'))
  assert.ok(serviceChunk.content.includes('export class Service'))
  assert.ok(serviceChunk.content.includes('run(input: string)'))

  const loadChunk = result.chunks.find((chunk) => chunk.section_title === 'loadService')
  assert.ok(loadChunk !== undefined)
  assert.equal(loadChunk.context_prefix, '[Service Module | loadService | 2026-12-22]')
  assert.ok(loadChunk.content.includes('export async function loadService'))

  const jsSource = [
    'export default class Widget {',
    '  render() {',
    "    return 'widget'",
    '  }',
    '}',
    '',
    'export function helper(value) {',
    '  return value * 2',
    '}',
    ''
  ].join('\n')
  const jsResult = chunkDocument({
    title: 'Widget',
    fileName: 'widget.mjs',
    content: jsSource,
    overlapChars: 20
  })
  assertChunkInvariants(jsResult, jsSource, 512)
  sourceLinesPresent(jsSource, jsResult.chunks)
  assert.deepEqual(
    jsResult.toc.map((entry) => [entry.title, entry.level]),
    [
      ['Widget', 1],
      ['helper', 1]
    ]
  )
  const widgetChunk = jsResult.chunks.find((chunk) => chunk.section_title === 'Widget')
  assert.ok(widgetChunk !== undefined)
  assert.equal(widgetChunk.context_prefix, '[Widget | Widget]')
})

test('Python files chunk by top-level class and functions without treating indented methods as top-level', () => {
  const source = [
    'import sys',
    '',
    '@cached',
    'class Worker:',
    '    def __init__(self, name: str) -> None:',
    '        self.name = name',
    '',
    '    def run(self) -> str:',
    '        return self.name',
    '',
    'async def fetch(url: str) -> str:',
    '    return url',
    '',
    'def helper(value: int) -> int:',
    '    return value + 1',
    ''
  ].join('\n')

  const result = chunkDocument({
    title: 'Python Worker',
    fileName: 'worker.py',
    docDate: '2026-12-22',
    content: source
  })

  assertChunkInvariants(result, source, 512)
  sourceLinesPresent(source, result.chunks)
  assert.deepEqual(
    result.toc.map((entry) => entry.title),
    ['Worker', 'fetch', 'helper']
  )
  assert.ok(result.toc.every((entry) => entry.level === 1))
  const worker = result.chunks.find((chunk) => chunk.section_title === 'Worker')
  assert.ok(worker !== undefined)
  assert.equal(worker.heading_path, 'Worker')
  assert.equal(worker.context_prefix, '[Python Worker | Worker | 2026-12-22]')
  assert.ok(worker.content.includes('@cached'))
  assert.ok(worker.content.includes('    def run(self) -> str:'))
  const fetch = result.chunks.find((chunk) => chunk.section_title === 'fetch')
  assert.ok(fetch !== undefined)
  assert.equal(fetch.heading_path, 'fetch')
  assert.ok(fetch.context_prefix.includes('fetch'))
})

test('Go and Rust files detect top-level declarations and receiver hierarchy', () => {
  const goSource = [
    'package main',
    '',
    'import "fmt"',
    '',
    'type Server struct {',
    '    Name string',
    '}',
    '',
    'func (s *Server) Serve() string {',
    '    return s.Name',
    '}',
    '',
    'func main() {',
    '    fmt.Println("hi")',
    '}',
    ''
  ].join('\n')

  const goResult = chunkDocument({
    title: 'Go Server',
    fileName: 'server.go',
    docDate: '2026-12-22',
    content: goSource
  })
  assertChunkInvariants(goResult, goSource, 512)
  sourceLinesPresent(goSource, goResult.chunks)
  assert.deepEqual(
    goResult.toc.map((entry) => entry.title),
    ['Server', 'Serve', 'main']
  )
  const serve = goResult.chunks.find((chunk) => chunk.section_title === 'Serve')
  assert.ok(serve !== undefined)
  assert.equal(serve.heading_path, 'Server > Serve')
  assert.equal(serve.heading_level, 1)
  assert.equal(serve.context_prefix, '[Go Server | Server > Serve | 2026-12-22]')
  const mainToc = goResult.toc.find((entry) => entry.title === 'main')
  assert.ok(mainToc !== undefined)
  assert.equal(mainToc.level, 1)

  const rustSource = [
    'use std::fmt;',
    '',
    '#[derive(Debug)]',
    'pub struct Point {',
    '    x: i32,',
    '}',
    '',
    'pub trait Drawable {',
    '    fn draw(&self);',
    '}',
    '',
    'impl Drawable for Point {',
    '    fn draw(&self) {}',
    '}',
    '',
    'pub fn distance(a: i32, b: i32) -> i32 {',
    '    a - b',
    '}',
    ''
  ].join('\n')

  const rustResult = chunkDocument({
    title: 'Rust Geometry',
    fileName: 'geometry.rs',
    docDate: '2026-12-22',
    content: rustSource
  })
  assertChunkInvariants(rustResult, rustSource, 512)
  sourceLinesPresent(rustSource, rustResult.chunks)
  assert.deepEqual(
    rustResult.toc.map((entry) => entry.title),
    ['Point', 'Drawable', 'Point', 'distance']
  )
  assert.ok(rustResult.toc.every((entry) => entry.level === 1))
  const point = rustResult.chunks.find((chunk) => chunk.section_title === 'Point')
  assert.ok(point !== undefined)
  assert.ok(point.content.includes('#[derive(Debug)]'))
  assert.ok(point.context_prefix.includes('Point'))
})

test('PowerShell and shell scripts chunk by top-level function declarations', () => {
  const psSource = [
    'param(',
    "    [string]$Name = 'world'",
    ')',
    '',
    'function Get-Greeting {',
    '    param([string]$Who)',
    '    Write-Output "Hello $Who"',
    '}',
    '',
    'function Set-Greeting {',
    '    param([string]$Value)',
    '    $script:Greeting = $Value',
    '}',
    ''
  ].join('\n')

  const psResult = chunkDocument({
    title: 'Greeting Script',
    fileName: 'greeting.ps1',
    docDate: '2026-12-22',
    content: psSource
  })
  assertChunkInvariants(psResult, psSource, 512)
  sourceLinesPresent(psSource, psResult.chunks)
  assert.deepEqual(
    psResult.toc.map((entry) => [entry.title, entry.level]),
    [
      ['Get-Greeting', 1],
      ['Set-Greeting', 1]
    ]
  )
  const getGreeting = psResult.chunks.find((chunk) => chunk.section_title === 'Get-Greeting')
  assert.ok(getGreeting !== undefined)
  assert.equal(getGreeting.context_prefix, '[Greeting Script | Get-Greeting | 2026-12-22]')
  assert.equal(psResult.chunks[0].heading_level, 0)

  const shSource = [
    '#!/bin/sh',
    'set -euo pipefail',
    '',
    'deploy_service() {',
    '    echo "deploying"',
    '}',
    '',
    'function cleanup {',
    '    echo "cleanup"',
    '}',
    ''
  ].join('\n')
  const shResult = chunkDocument({
    title: 'Deploy Script',
    fileName: 'deploy.sh',
    docDate: '2026-12-22',
    content: shSource
  })
  assertChunkInvariants(shResult, shSource, 512)
  sourceLinesPresent(shSource, shResult.chunks)
  assert.deepEqual(
    shResult.toc.map((entry) => entry.title),
    ['deploy_service', 'cleanup']
  )
  const cleanup = shResult.chunks.find((chunk) => chunk.section_title === 'cleanup')
  assert.ok(cleanup !== undefined)
  assert.equal(cleanup.context_prefix, '[Deploy Script | cleanup | 2026-12-22]')
})

test('huge functions split with overlap and keep code point char counts bounded', () => {
  const lines = ['export function huge(values: number[]): number {']
  for (let index = 0; index < 40; index += 1) {
    lines.push(`  const item${index} = values.length + ${index}`)
  }
  lines.push('  return values.reduce((sum, item) => sum + item, 0)')
  lines.push('}')
  const source = lines.join('\n')

  const result = chunkDocument({
    title: 'Huge Module',
    fileName: 'huge.ts',
    docDate: '2026-12-22',
    content: source,
    maxChars: 200,
    overlapChars: 40
  })

  assert.ok(result.chunks.length > 1)
  assertChunkInvariants(result, source, 200)
  sourceLinesPresent(source, result.chunks)
  assert.equal(result.toc.length, 1)
  assert.equal(result.toc[0].title, 'huge')
  assert.equal(result.toc[0].level, 1)
  assert.equal(result.toc[0].start_chunk_index, 0)
  assert.equal(result.toc[0].end_chunk_index, result.chunks.length - 1)
  assert.ok(result.chunks.every((chunk) => chunk.section_title === 'huge'))
  assert.ok(result.chunks.every((chunk) => chunk.context_prefix === '[Huge Module | huge | 2026-12-22]'))

  const firstLines = new Set(result.chunks[0].content.split('\n'))
  const shared = result.chunks[1].content.split('\n').filter((line) => firstLines.has(line) && line.trim() !== '')
  assert.ok(shared.length > 0, 'adjacent split chunks should overlap')

  const unicodeSource = `export const emoji = "${'😀'.repeat(120)}"`
  const unicodeResult = chunkDocument({
    title: 'Unicode',
    fileName: 'unicode.ts',
    content: unicodeSource,
    maxChars: 80,
    overlapChars: 10
  })
  assert.ok(unicodeResult.chunks.length > 1)
  assertChunkInvariants(unicodeResult, unicodeSource, 80)
  assert.equal(unicodeResult.chunks[0].char_count, 80)
  assert.ok(unicodeResult.chunks.every((chunk) => !chunk.content.includes('\ufffd')))
  assert.ok(unicodeResult.chunks[0].content.startsWith('export const emoji = "'))
  assert.ok(unicodeResult.chunks[unicodeResult.chunks.length - 1].content.endsWith('"'))
})

test('code files without symbols and non-code markdown fall back to the existing chunker', () => {
  const markdown = ['# Chapter One', '', 'First paragraph.', '', '## Section A', '', 'Second paragraph.'].join('\n')
  const baseline = chunkDocument({ title: 'Notes', docDate: '2026-12-22', content: markdown })
  const mdWithName = chunkDocument({
    title: 'Notes',
    docDate: '2026-12-22',
    fileName: 'NOTES.md',
    content: markdown
  })
  assert.deepEqual(mdWithName, baseline)

  const plainWithCodeName = chunkDocument({
    title: 'Notes',
    docDate: '2026-12-22',
    fileName: 'README.txt',
    content: markdown
  })
  assert.deepEqual(plainWithCodeName, baseline)

  const symbolFreeTs = ['// no declarations here', '', 'Just some prose that is not a declaration.', ''].join('\n')
  const fallbackBaseline = chunkDocument({ title: 'Notes', content: symbolFreeTs })
  const fallbackWithName = chunkDocument({ title: 'Notes', fileName: 'notes.ts', content: symbolFreeTs })
  assert.deepEqual(fallbackWithName, fallbackBaseline)
})

test('leading line and block comments attach to the following symbol instead of the previous chunk or preamble', () => {
  const source = [
    '/** File header */',
    '',
    "import { readFile } from 'node:fs/promises'",
    '',
    '/**',
    ' * Adds two numbers.',
    ' */',
    'export function add(a: number, b: number): number {',
    '  return a + b',
    '}',
    '',
    '// Multiplies two numbers.',
    'export const multiply = (a: number, b: number): number => a * b',
    ''
  ].join('\n')

  const result = chunkDocument({ title: 'Math', fileName: 'math.ts', content: source })
  assertChunkInvariants(result, source, 512)
  sourceLinesPresent(source, result.chunks)
  assert.deepEqual(result.toc.map((entry) => entry.title), ['add', 'multiply'])

  const preamble = result.chunks[0]
  assert.equal(preamble.heading_level, 0)
  assert.ok(preamble.content.includes('/** File header */'))
  assert.ok(preamble.content.includes("import { readFile } from 'node:fs/promises'"))
  assert.ok(!preamble.content.includes('Adds two numbers.'))

  const addChunk = result.chunks.find((chunk) => chunk.section_title === 'add')
  assert.ok(addChunk !== undefined)
  assert.ok(addChunk.content.startsWith('/**\n * Adds two numbers.'))
  assert.ok(addChunk.content.includes('export function add'))
  assert.ok(!addChunk.content.includes('// Multiplies two numbers.'))

  const multiplyChunk = result.chunks.find((chunk) => chunk.section_title === 'multiply')
  assert.ok(multiplyChunk !== undefined)
  assert.ok(multiplyChunk.content.startsWith('// Multiplies two numbers.'))
  assert.ok(multiplyChunk.content.includes('export const multiply'))
})

test('inline decorators, annotations and modifier-prefixed declarations keep their symbols', () => {
  const tsSource = [
    '@sealed export class Foo {',
    '  value = 1',
    '}',
    '',
    '@sealed @tracked export function bar() {',
    '  return 1',
    '}',
    '',
    '@interface Marker',
    ''
  ].join('\n')
  const tsResult = chunkDocument({ title: 'TS Decorators', fileName: 'decorated.ts', content: tsSource })
  assertChunkInvariants(tsResult, tsSource, 512)
  sourceLinesPresent(tsSource, tsResult.chunks)
  assert.deepEqual(tsResult.toc.map((entry) => entry.title), ['Foo', 'bar', 'Marker'])
  const fooChunk = tsResult.chunks.find((chunk) => chunk.section_title === 'Foo')
  assert.ok(fooChunk !== undefined)
  assert.ok(fooChunk.content.startsWith('@sealed export class Foo'))
  const barChunk = tsResult.chunks.find((chunk) => chunk.section_title === 'bar')
  assert.ok(barChunk !== undefined)
  assert.ok(barChunk.content.startsWith('@sealed @tracked export function bar'))
  const markerChunk = tsResult.chunks.find((chunk) => chunk.section_title === 'Marker')
  assert.ok(markerChunk !== undefined)
  assert.ok(markerChunk.content.startsWith('@interface Marker'))

  const javaSource = [
    '@Deprecated public class Legacy {',
    '    int value;',
    '}',
    '',
    '@interface Simple {',
    '}',
    '',
    'public @interface PublicMarker {',
    '}',
    ''
  ].join('\n')
  const javaResult = chunkDocument({ title: 'Java Decorators', fileName: 'Legacy.java', content: javaSource })
  assertChunkInvariants(javaResult, javaSource, 512)
  sourceLinesPresent(javaSource, javaResult.chunks)
  assert.deepEqual(javaResult.toc.map((entry) => entry.title), ['Legacy', 'Simple', 'PublicMarker'])
  const legacyChunk = javaResult.chunks.find((chunk) => chunk.section_title === 'Legacy')
  assert.ok(legacyChunk !== undefined)
  assert.ok(legacyChunk.content.startsWith('@Deprecated public class Legacy'))
})

test('composite type keywords capture the declared identifier', () => {
  const kotlinSource = [
    'enum class Color {',
    '    RED,',
    '    GREEN',
    '}',
    '',
    'fun interface Predicate {',
    '    fun test(value: Int): Boolean',
    '}',
    '',
    'class Plain',
    ''
  ].join('\n')
  const kotlinResult = chunkDocument({ title: 'Kotlin Types', fileName: 'Types.kt', content: kotlinSource })
  assertChunkInvariants(kotlinResult, kotlinSource, 512)
  sourceLinesPresent(kotlinSource, kotlinResult.chunks)
  assert.deepEqual(kotlinResult.toc.map((entry) => entry.title), ['Color', 'Predicate', 'Plain'])

  const csharpSource = [
    'public record struct Point(int X, int Y);',
    '',
    'record class Person(string Name);',
    '',
    'public readonly record struct Size(int W, int H);',
    ''
  ].join('\n')
  const csharpResult = chunkDocument({ title: 'C# Types', fileName: 'Types.cs', content: csharpSource })
  assertChunkInvariants(csharpResult, csharpSource, 512)
  sourceLinesPresent(csharpSource, csharpResult.chunks)
  assert.deepEqual(csharpResult.toc.map((entry) => entry.title), ['Point', 'Person', 'Size'])

  const dartSource = [
    'mixin class Logger {',
    '  void log(String message) {',
    '    print(message);',
    '  }',
    '}',
    '',
    'extension type UserId(int value) {',
    '  bool get isValid => value > 0;',
    '}',
    '',
    'base mixin class Foo {',
    '}',
    '',
    'abstract base mixin class Bar {',
    '}',
    ''
  ].join('\n')
  const dartResult = chunkDocument({ title: 'Dart Types', fileName: 'logger.dart', content: dartSource })
  assertChunkInvariants(dartResult, dartSource, 512)
  sourceLinesPresent(dartSource, dartResult.chunks)
  assert.deepEqual(dartResult.toc.map((entry) => entry.title), ['Logger', 'UserId', 'Foo', 'Bar'])
})

test('Rust impl declarations resolve the receiver type after for references and generics', () => {
  const source = [
    'pub trait Shape {}',
    '',
    'impl Shape for &Point {',
    '    fn draw(&self) {}',
    '}',
    '',
    'impl Shape for &mut Point {',
    '    fn draw(&self) {}',
    '}',
    '',
    'impl<T> Shape for &mut Point<T> {',
    '    fn draw(&self) {}',
    '}',
    '',
    "impl Shape for &'a mut Point {",
    '    fn draw(&self) {}',
    '}',
    '',
    'impl Shape for &dyn Point {',
    '    fn draw(&self) {}',
    '}',
    ''
  ].join('\n')

  const result = chunkDocument({ title: 'Rust Impl', fileName: 'impl.rs', content: source })
  assertChunkInvariants(result, source, 512)
  sourceLinesPresent(source, result.chunks)
  assert.deepEqual(result.toc.map((entry) => entry.title), ['Shape', 'Point', 'Point', 'Point', 'Point', 'Point'])
  assert.ok(result.toc.every((entry) => entry.level === 1))
  assert.ok(result.chunks.some((chunk) => chunk.section_title === 'Point' && chunk.context_prefix.includes('Point')))
})

test('C and C++ function return types are not mistaken for type declarations', () => {
  const source = [
    '#include <stdio.h>',
    '',
    'struct Point make_point(int x) {',
    '    struct Point p = { x };',
    '    return p;',
    '}',
    '',
    'enum Color get_color(void) {',
    '    return RED;',
    '}',
    '',
    'struct Point {',
    '    int x;',
    '};',
    '',
    'class Box : public Base {',
    'public:',
    '    int value;',
    '};',
    ''
  ].join('\n')

  const result = chunkDocument({ title: 'Geometry C', fileName: 'geometry.c', content: source })
  assertChunkInvariants(result, source, 512)
  sourceLinesPresent(source, result.chunks)
  assert.deepEqual(result.toc.map((entry) => entry.title), ['make_point', 'get_color', 'Point', 'Box'])
  const makePoint = result.chunks.find((chunk) => chunk.section_title === 'make_point')
  assert.ok(makePoint !== undefined)
  assert.ok(makePoint.content.includes('struct Point p = { x };'))
  const getColor = result.chunks.find((chunk) => chunk.section_title === 'get_color')
  assert.ok(getColor !== undefined)
  assert.ok(getColor.content.includes('return RED;'))
})

test('fake declarations inside template literals, triple-quoted strings and heredocs do not become symbols', () => {
  const tsSource = [
    'export const template = `',
    'function fake() {',
    '  return 1',
    '}',
    '`;',
    '',
    'export function real(): number {',
    '  return 2',
    '}',
    ''
  ].join('\n')
  const tsResult = chunkDocument({ title: 'Template', fileName: 'template.ts', content: tsSource })
  assertChunkInvariants(tsResult, tsSource, 512)
  sourceLinesPresent(tsSource, tsResult.chunks)
  assert.deepEqual(tsResult.toc.map((entry) => entry.title), ['template', 'real'])
  const templateChunk = tsResult.chunks.find((chunk) => chunk.section_title === 'template')
  assert.ok(templateChunk !== undefined)
  assert.ok(templateChunk.content.includes('function fake() {'))

  const pySource = [
    'DOC = """',
    'def fake():',
    '    return 1',
    '"""',
    '',
    'def real():',
    '    return 2',
    ''
  ].join('\n')
  const pyResult = chunkDocument({ title: 'Triple', fileName: 'triple.py', content: pySource })
  assertChunkInvariants(pyResult, pySource, 512)
  sourceLinesPresent(pySource, pyResult.chunks)
  assert.deepEqual(pyResult.toc.map((entry) => entry.title), ['real'])

  const hclSource = [
    'locals {',
    '  body = <<-EOF',
    'foo = bar',
    'x = 1',
    'EOF',
    '}',
    '',
    'variable "region" {',
    '  default = "us-east-1"',
    '}',
    ''
  ].join('\n')
  const hclResult = chunkDocument({ title: 'Heredoc', fileName: 'main.tf', content: hclSource })
  assertChunkInvariants(hclResult, hclSource, 512)
  sourceLinesPresent(hclSource, hclResult.chunks)
  assert.deepEqual(hclResult.toc.map((entry) => entry.title), ['locals', 'region'])
  const localsChunk = hclResult.chunks.find((chunk) => chunk.section_title === 'locals')
  assert.ok(localsChunk !== undefined)
  assert.ok(localsChunk.content.includes('foo = bar'))
  assert.ok(localsChunk.content.includes('x = 1'))
})

test('SQL nested CREATE statements inside routine BEGIN/END bodies stay in the routine symbol', () => {
  const source = [
    'CREATE FUNCTION refresh_schema() RETURNS void AS $$',
    'DECLARE',
    '  counter INT;',
    '  label TEXT;',
    'BEGIN',
    'CREATE TEMP TABLE tmp_items (id INT);',
    '  CREATE TEMP TABLE tmp_indented (id INT);',
    '  RETURN CASE',
    "    WHEN counter > 0 THEN 'yes'",
    "    ELSE 'no'",
    '  END;',
    'END;',
    '$$ LANGUAGE plpgsql;',
    '',
    'CREATE TABLE audit (id INT);',
    ''
  ].join('\n')

  const result = chunkDocument({ title: 'Schema', fileName: 'schema.sql', content: source })
  assertChunkInvariants(result, source, 512)
  sourceLinesPresent(source, result.chunks)
  assert.deepEqual(result.toc.map((entry) => entry.title), ['refresh_schema', 'audit'])
  const refresh = result.chunks.find((chunk) => chunk.section_title === 'refresh_schema')
  assert.ok(refresh !== undefined)
  assert.ok(refresh.content.includes('CREATE TEMP TABLE tmp_items (id INT);'))
  assert.ok(!result.chunks.some((chunk) => chunk.section_title === 'tmp_items'))
  const audit = result.chunks.find((chunk) => chunk.section_title === 'audit')
  assert.ok(audit !== undefined)
  assert.ok(audit.context_prefix.includes('audit'))
})

test('SQL quoted identifiers and # comments do not disturb routine depth tracking', () => {
  const source = [
    'CREATE FUNCTION quoted_end() RETURNS void AS $$',
    'BEGIN',
    '  PERFORM "end";',
    '  # comment with "case" and `end`',
    'CREATE TEMP TABLE nested_end (id INT);',
    'END;',
    '$$ LANGUAGE plpgsql;',
    '',
    'CREATE FUNCTION quoted_case() RETURNS void AS $$',
    'BEGIN',
    '  PERFORM "case";',
    '  PERFORM "ca""se";',
    '  RETURN 1;',
    'END;',
    '$$ LANGUAGE plpgsql;',
    '',
    'CREATE TABLE after_case (id INT);',
    '',
    'CREATE FUNCTION backtick_case() RETURNS void AS $$',
    'BEGIN',
    '  SELECT `case` FROM t;',
    '  SELECT `ca``se` FROM t;',
    'END;',
    '$$ LANGUAGE plpgsql;',
    '',
    'CREATE TABLE after_backtick (id INT);',
    ''
  ].join('\n')

  const result = chunkDocument({ title: 'Quoted SQL', fileName: 'quoted.sql', content: source })
  assertChunkInvariants(result, source, 512)
  sourceLinesPresent(source, result.chunks)
  assert.deepEqual(
    result.toc.map((entry) => entry.title),
    ['quoted_end', 'quoted_case', 'after_case', 'backtick_case', 'after_backtick']
  )
  assert.ok(!result.chunks.some((chunk) => chunk.section_title === 'nested_end'))
  const quotedEnd = result.chunks.find((chunk) => chunk.section_title === 'quoted_end')
  assert.ok(quotedEnd !== undefined)
  assert.ok(quotedEnd.content.includes('CREATE TEMP TABLE nested_end (id INT);'))
  assert.ok(quotedEnd.content.includes('# comment with "case" and `end`'))
})

test('Dart keywordless functions and GraphQL fragments are detected as symbols', () => {
  const dartSource = [
    'void main() {',
    "  print('hello');",
    '}',
    '',
    'void log({required String name, int? count}) {',
    '  print(name);',
    '}',
    '',
    'Future<int> compute(int value) async {',
    '  return value * 2;',
    '}',
    '',
    'Stream<int> countdown(int start) async* {',
    '  yield start;',
    '}',
    '',
    'Iterable<int> repeat(int value) sync* {',
    '  yield value;',
    '}',
    '',
    'int add(int a, int b) => a + b;',
    '',
    "String get title => 'untitled';",
    ''
  ].join('\n')
  const dartResult = chunkDocument({ title: 'Dart Main', fileName: 'main.dart', content: dartSource })
  assertChunkInvariants(dartResult, dartSource, 512)
  sourceLinesPresent(dartSource, dartResult.chunks)
  assert.deepEqual(dartResult.toc.map((entry) => entry.title), [
    'main',
    'log',
    'compute',
    'countdown',
    'repeat',
    'add',
    'title'
  ])
  for (const name of ['main', 'log', 'compute', 'countdown', 'repeat', 'add', 'title']) {
    assert.ok(dartResult.chunks.some((chunk) => chunk.section_title === name && chunk.context_prefix.includes(name)))
  }

  const gqlSource = [
    'type Query {',
    '  user: User',
    '}',
    '',
    'fragment UserFields on User {',
    '  id',
    '  name',
    '}',
    ''
  ].join('\n')
  const gqlResult = chunkDocument({ title: 'GraphQL Schema', fileName: 'schema.graphql', content: gqlSource })
  assertChunkInvariants(gqlResult, gqlSource, 512)
  sourceLinesPresent(gqlSource, gqlResult.chunks)
  assert.deepEqual(gqlResult.toc.map((entry) => entry.title), ['Query', 'UserFields'])
})

test('Python top-level comments attach to symbols while indented body comments are ignored', () => {
  const source = [
    '# module doc',
    'def first():',
    '    value = 1',
    '    # trailing comment inside first',
    'def second():',
    '    # indented comment inside second',
    '    return 2',
    '# second doc',
    'def third():',
    '    return 3',
    ''
  ].join('\n')

  const result = chunkDocument({ title: 'Python Comments', fileName: 'comments.py', content: source })
  assertChunkInvariants(result, source, 512)
  sourceLinesPresent(source, result.chunks)
  assert.deepEqual(result.toc.map((entry) => entry.title), ['first', 'second', 'third'])

  const first = result.chunks.find((chunk) => chunk.section_title === 'first')
  assert.ok(first !== undefined)
  assert.ok(first.content.startsWith('# module doc\ndef first():'))
  assert.ok(first.content.includes('# trailing comment inside first'))
  const second = result.chunks.find((chunk) => chunk.section_title === 'second')
  assert.ok(second !== undefined)
  assert.ok(second.content.startsWith('def second():'))
  assert.ok(!second.content.includes('# trailing comment inside first'))
  const third = result.chunks.find((chunk) => chunk.section_title === 'third')
  assert.ok(third !== undefined)
  assert.ok(third.content.startsWith('# second doc\ndef third():'))
})

test('C++ final classes and structs are detected as type symbols', () => {
  const source = [
    'class Foo final {',
    'public:',
    '    int value;',
    '};',
    '',
    'struct Bar final : public Base {',
    '    int x;',
    '};',
    ''
  ].join('\n')

  const result = chunkDocument({ title: 'C++ Final', fileName: 'final.cpp', content: source })
  assertChunkInvariants(result, source, 512)
  sourceLinesPresent(source, result.chunks)
  assert.deepEqual(result.toc.map((entry) => entry.title), ['Foo', 'Bar'])
  const foo = result.chunks.find((chunk) => chunk.section_title === 'Foo')
  assert.ok(foo !== undefined)
  assert.ok(foo.content.startsWith('class Foo final {'))
  const bar = result.chunks.find((chunk) => chunk.section_title === 'Bar')
  assert.ok(bar !== undefined)
  assert.ok(bar.content.startsWith('struct Bar final : public Base {'))
})

test('shell heredoc bodies do not create top-level function symbols or truncate the outer function', () => {
  const source = [
    'deploy() {',
    '  cat <<-EOF',
    'helper() {',
    '  echo ignored',
    '}',
    '\tEOF',
    "  cat <<'RAW'",
    'fake() {',
    '  echo raw',
    '}',
    'RAW',
    '  echo done',
    '}',
    '',
    'restart() {',
    '  echo restart',
    '}',
    ''
  ].join('\n')

  const result = chunkDocument({ title: 'Shell Heredoc', fileName: 'deploy.sh', content: source })
  assertChunkInvariants(result, source, 512)
  sourceLinesPresent(source, result.chunks)
  assert.deepEqual(result.toc.map((entry) => entry.title), ['deploy', 'restart'])
  const deploy = result.chunks.find((chunk) => chunk.section_title === 'deploy')
  assert.ok(deploy !== undefined)
  assert.ok(deploy.content.startsWith('deploy() {'))
  assert.ok(deploy.content.includes('helper() {'))
  assert.ok(deploy.content.includes('fake() {'))
  assert.ok(deploy.content.includes('  echo done'))
  assert.ok(!result.chunks.some((chunk) => chunk.section_title === 'helper'))
  assert.ok(!result.chunks.some((chunk) => chunk.section_title === 'fake'))
})

test('shell arithmetic left shifts are not mistaken for heredocs', () => {
  const source = [
    'shift_values() {',
    '  local a=$((1 << 3))',
    '  local b=$((a << shift))',
    '  local c=$(((a << shift) + 1))',
    '  local d=$((a<<shift))',
    '  ((a<<shift))',
    '  echo $b $c $d',
    '}',
    '',
    'with_heredoc() {',
    '  echo $((1 << 2)) && cat <<EOF',
    'fake() {',
    '  echo ignored',
    '}',
    'EOF',
    '  echo done',
    '}',
    '',
    'real() {',
    '  echo real',
    '}',
    ''
  ].join('\n')

  const result = chunkDocument({ title: 'Shell Arithmetic', fileName: 'math.sh', content: source })
  assertChunkInvariants(result, source, 512)
  sourceLinesPresent(source, result.chunks)
  assert.deepEqual(result.toc.map((entry) => entry.title), ['shift_values', 'with_heredoc', 'real'])
  const withHeredoc = result.chunks.find((chunk) => chunk.section_title === 'with_heredoc')
  assert.ok(withHeredoc !== undefined)
  assert.ok(withHeredoc.content.includes('fake() {'))
  assert.ok(withHeredoc.content.includes('  echo done'))
  assert.ok(!result.chunks.some((chunk) => chunk.section_title === 'fake'))
})

test('declarations after inline or multiline block comments are still detected', () => {
  const source = [
    '/* helper */ int foo(void) {',
    '    return 1;',
    '}',
    '',
    '/* multi-line',
    '   doc */ int bar(void) {',
    '    return 2;',
    '}',
    ''
  ].join('\n')

  const result = chunkDocument({ title: 'Block Comment', fileName: 'comments.c', content: source })
  assertChunkInvariants(result, source, 512)
  sourceLinesPresent(source, result.chunks)
  assert.deepEqual(result.toc.map((entry) => entry.title), ['foo', 'bar'])
  const foo = result.chunks.find((chunk) => chunk.section_title === 'foo')
  assert.ok(foo !== undefined)
  assert.ok(foo.content.startsWith('/* helper */ int foo(void) {'))
  const bar = result.chunks.find((chunk) => chunk.section_title === 'bar')
  assert.ok(bar !== undefined)
  assert.ok(bar.content.startsWith('/* multi-line'))
  assert.ok(bar.content.includes('doc */ int bar(void) {'))
})
