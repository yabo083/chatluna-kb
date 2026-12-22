import * as React from 'react'
import { useTranslate } from '@chatluna/ui-client/client'
import { Lexer, lexer } from 'marked'
import type { KbFrontmatterEntryView } from './types.ts'

export interface MarkdownSection {
  key: string
  anchorId: string
  heading?: { level: number; title: string }
  markdown: string
}

export interface ImageSpec {
  width?: number
  height?: number
  alt?: string
}

export interface ParsedImageToken {
  assetId: string
  spec: ImageSpec
}

export interface MarkdownInlineContext {
  renderImage(assetId: string, spec?: ImageSpec): React.ReactNode
  renderWikiLink(target: string, heading: string, alias: string): React.ReactNode
}

/** Mirrors src/service.ts isMarkdownDocument: only markdown docs enable Obsidian syntax. */
export function isMarkdownFileName(fileName: string, mime: string): boolean {
  const name = fileName.trim().toLowerCase()
  if (name.endsWith('.md') || name.endsWith('.markdown') || name.endsWith('.mdx')) return true
  const mediaType = (mime.split(';')[0] ?? '').trim().toLowerCase()
  return mediaType === 'text/markdown' || mediaType === 'text/x-markdown' || mediaType === 'text/mdx'
}

const IMAGE_TOKEN_PREFIX = 'kb-img:'
const IMAGE_SPEC_MAX_ALT = 200
const IMAGE_SPEC_MIN_SIZE = 1
const IMAGE_SPEC_MAX_SIZE = 4096

/**
 * Mirrors src/obsidian.ts parseImageToken: accepts the token inner text
 * (`kb-img:<id>[|<spec>]`) and returns the asset id plus parsed display spec.
 */
export function parseImageToken(inner: string): ParsedImageToken | undefined {
  const body = inner.startsWith(IMAGE_TOKEN_PREFIX) ? inner.slice(IMAGE_TOKEN_PREFIX.length) : inner
  if (body.includes('\n') || body.includes('\r')) return undefined
  const pipe = body.indexOf('|')
  const assetId = (pipe === -1 ? body : body.slice(0, pipe)).trim()
  if (assetId === '') return undefined
  const spec = parseImageSpec(pipe === -1 ? undefined : body.slice(pipe + 1))
  if (spec === undefined) return undefined
  return { assetId, spec }
}

function validImageDimension(raw: string): number | undefined {
  if (!/^\d{1,4}$/u.test(raw)) return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value < IMAGE_SPEC_MIN_SIZE || value > IMAGE_SPEC_MAX_SIZE) {
    return undefined
  }
  return value
}

/** Mirrors src/obsidian.ts parseImageTokenSpec: invalid specs invalidate the whole token. */
function parseImageSpec(raw: string | undefined): ImageSpec | undefined {
  if (raw === undefined) return {}
  if (raw.includes('\n') || raw.includes('\r')) return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return {}
  if (/^\d+$/u.test(trimmed)) {
    const width = validImageDimension(trimmed)
    return width === undefined ? undefined : { width }
  }
  const pair = /^(\d+)x(\d+)$/iu.exec(trimmed)
  if (pair !== null) {
    const width = validImageDimension(pair[1] ?? '')
    const height = validImageDimension(pair[2] ?? '')
    if (width === undefined || height === undefined) return undefined
    return { width, height }
  }
  if (trimmed.length > IMAGE_SPEC_MAX_ALT) return undefined
  if (trimmed.includes('[[') || trimmed.includes(']]')) return undefined
  return { alt: trimmed }
}

export function cleanHeadingTitle(raw: string): string {
  let text = raw.trim()
  while (text.startsWith('#')) text = text.replace(/^#+\s*/u, '').trim()
  return text.replace(/\s+/gu, ' ')
}

type RawRecord = Record<string, unknown>

function isRecord(value: unknown): value is RawRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(record: RawRecord, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

function readNumber(record: RawRecord, key: string): number | undefined {
  const value = record[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function readBoolean(record: RawRecord, key: string): boolean | undefined {
  const value = record[key]
  return typeof value === 'boolean' ? value : undefined
}

function readList(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) return []
  const items: readonly unknown[] = value
  return items
}

function safeHref(raw: string): string | undefined {
  const url = raw.trim()
  if (/^https?:\/\//iu.test(url) || /^mailto:/iu.test(url)) return url
  if (url.startsWith('#') || url.startsWith('/')) return url
  return undefined
}

function isHtmlComment(text: string): boolean {
  return text.trimStart().startsWith('<!--')
}

interface FenceState {
  char: '`' | '~'
  length: number
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/u
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/u

function fenceCharOf(marker: string): '`' | '~' | undefined {
  const char = marker.charAt(0)
  return char === '`' || char === '~' ? char : undefined
}

function openingFenceOf(line: string): FenceState | undefined {
  const match = FENCE_OPEN.exec(line)
  if (match === null) return undefined
  const marker = match[1] ?? ''
  const char = fenceCharOf(marker)
  if (char === undefined) return undefined
  if (char === '`' && (match[2] ?? '').includes('`')) return undefined
  return { char, length: marker.length }
}

function closingFenceOf(line: string): FenceState | undefined {
  const match = FENCE_CLOSE.exec(line)
  if (match === null) return undefined
  const marker = match[1] ?? ''
  const char = fenceCharOf(marker)
  if (char === undefined) return undefined
  return { char, length: marker.length }
}

function scanFenceState(markdown: string, initial: FenceState | undefined): FenceState | undefined {
  let fence = initial
  for (const line of markdown.split(/\r\n|\r|\n/u)) {
    if (fence !== undefined) {
      const closing = closingFenceOf(line)
      if (closing !== undefined && closing.char === fence.char && closing.length >= fence.length) {
        fence = undefined
      }
      continue
    }
    const opening = openingFenceOf(line)
    if (opening !== undefined) fence = opening
  }
  return fence
}

function lastNonEmptyLine(markdown: string): string | undefined {
  const lines = markdown.split(/\r\n|\r|\n/u)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? ''
    if (line.trim() !== '') return line
  }
  return undefined
}

function stripDuplicatedLeadingFence(markdown: string, previousFenceLine: string | undefined): string {
  if (previousFenceLine === undefined) return markdown
  const lines = markdown.split(/\r\n|\r|\n/u)
  if ((lines[0] ?? '').trim() !== previousFenceLine.trim()) return markdown
  return lines.slice(1).join('\n')
}

function isEmptyCodeToken(token: unknown): boolean {
  if (!isRecord(token)) return false
  if (readString(token, 'type') !== 'code') return false
  return (readString(token, 'text') ?? '').trim() === ''
}

function filterBoundaryEmptyCode(
  rawTokens: readonly unknown[],
  prefixed: boolean,
  openAtEnd: boolean
): readonly unknown[] {
  if (rawTokens.length === 0) return rawTokens
  let start = 0
  let end = rawTokens.length
  if (prefixed && isEmptyCodeToken(rawTokens[0])) start = 1
  const lastIndex = end - 1
  if (openAtEnd && lastIndex >= start && isEmptyCodeToken(rawTokens[lastIndex])) end = lastIndex
  if (start === 0 && end === rawTokens.length) return rawTokens
  return rawTokens.slice(start, end)
}

function HeadingNode({ level, children }: { level: number; children: React.ReactNode }) {
  if (level <= 1) return <h1 className="kb-md-h kb-md-h1">{children}</h1>
  if (level === 2) return <h2 className="kb-md-h kb-md-h2">{children}</h2>
  if (level === 3) return <h3 className="kb-md-h kb-md-h3">{children}</h3>
  if (level === 4) return <h4 className="kb-md-h kb-md-h4">{children}</h4>
  if (level === 5) return <h5 className="kb-md-h kb-md-h5">{children}</h5>
  return <h6 className="kb-md-h kb-md-h6">{children}</h6>
}

function parseWikiInner(inner: string): { target: string; heading: string; alias: string } {
  const pipe = inner.indexOf('|')
  const left = (pipe === -1 ? inner : inner.slice(0, pipe)).trim()
  const alias = pipe === -1 ? '' : inner.slice(pipe + 1).trim()
  const hash = left.indexOf('#')
  return {
    target: (hash === -1 ? left : left.slice(0, hash)).trim(),
    heading: hash === -1 ? '' : left.slice(hash + 1).trim(),
    alias
  }
}

interface CustomInlineOptions {
  tags: boolean
  highlights: boolean
}

const DEFAULT_INLINE_OPTIONS: CustomInlineOptions = { tags: true, highlights: true }

const MEDIA_EXTENSION = /\.(?:png|jpe?g|gif|webp|bmp|svg|avif|ico|tiff?|heic|mp3|wav|ogg|oga|m4a|flac|aac|opus)$/iu
const TAG_BODY_CHAR = /^[\p{L}\p{N}_\-/]$/u
const TAG_HAS_LETTER = /\p{L}/u
const TAG_MAX_LENGTH = 128
const SPECIAL_INLINE = /\[\[|%%|==|#/u

function AttachmentMissing({ name }: { name: string }) {
  const t = useTranslate('kb')
  const label = t('viewer.attachmentMissing', { name })
  return (
    <span className="kb-inline-img-missing" title={label} aria-label={label}>
      {label}
    </span>
  )
}

function decodeDisplayName(raw: string): string {
  const trimmed = raw.trim()
  const stripped =
    trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1).trim() : trimmed
  try {
    return decodeURIComponent(stripped)
  } catch {
    return stripped
  }
}

function isMediaEmbedTarget(target: string): boolean {
  const hash = target.indexOf('#')
  const path = (hash === -1 ? target : target.slice(0, hash)).trim()
  return MEDIA_EXTENSION.test(path)
}

function isExternalOrDataHref(raw: string): boolean {
  const href = raw.trim()
  if (href === '') return true
  if (href.startsWith('#') || href.startsWith('/')) return true
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(href)
}

function tagEndAt(text: string, index: number): number {
  let cursor = index + 1
  let hasLetter = false
  while (cursor < text.length) {
    const char = text[cursor] ?? ''
    if (!TAG_BODY_CHAR.test(char)) break
    if (TAG_HAS_LETTER.test(char)) hasLetter = true
    cursor += 1
    if (cursor - index > TAG_MAX_LENGTH) return -1
  }
  if (cursor === index + 1 || !hasLetter) return -1
  let end = cursor
  while (end > index + 1 && text[end - 1] === '/') end -= 1
  return end > index + 1 ? end : -1
}

function isTagBoundary(text: string, index: number): boolean {
  if (index === 0) return true
  const prev = text[index - 1] ?? ''
  if (prev === '#' || prev === '/' || prev === '&' || prev === '\\') return false
  if (/[\p{L}\p{N}]/u.test(prev)) return false
  if (text.slice(Math.max(0, index - 3), index).endsWith('://')) return false
  return true
}

function renderCustomInline(
  text: string,
  context: MarkdownInlineContext,
  options: CustomInlineOptions = DEFAULT_INLINE_OPTIONS
): React.ReactNode[] {
  const nodes: React.ReactNode[] = []
  if (!SPECIAL_INLINE.test(text)) {
    nodes.push(text)
    return nodes
  }
  let buffer = ''
  let seq = 0
  const flush = (): void => {
    if (buffer !== '') {
      nodes.push(buffer)
      buffer = ''
    }
  }
  const push = (node: React.ReactNode, keyPrefix = 'custom'): void => {
    flush()
    nodes.push(<React.Fragment key={`${keyPrefix}-${seq}`}>{node}</React.Fragment>)
    seq += 1
  }
  let index = 0
  while (index < text.length) {
    if (text.startsWith('![[', index)) {
      const close = text.indexOf(']]', index + 3)
      if (close !== -1) {
        const inner = text.slice(index + 3, close)
        if (inner !== '' && !inner.includes('\n')) {
          const parts = parseWikiInner(inner)
          if (parts.target !== '' && isMediaEmbedTarget(parts.target)) {
            push(<AttachmentMissing name={decodeDisplayName(parts.target)} />, 'embed')
            index = close + 2
            continue
          }
          if (parts.target !== '' || parts.heading !== '' || parts.alias !== '') {
            push(context.renderWikiLink(parts.target, parts.heading, parts.alias), 'embed')
            index = close + 2
            continue
          }
        }
      }
    }
    if (text.startsWith('[[', index)) {
      const close = text.indexOf(']]', index + 2)
      if (close !== -1) {
        const inner = text.slice(index + 2, close)
        if (inner !== '' && !inner.includes('\n')) {
          if (inner.startsWith(IMAGE_TOKEN_PREFIX)) {
            const parsed = parseImageToken(inner)
            if (parsed !== undefined) {
              push(context.renderImage(parsed.assetId, parsed.spec), 'img')
              index = close + 2
              continue
            }
          } else {
            const parts = parseWikiInner(inner)
            if (parts.target !== '' || parts.heading !== '' || parts.alias !== '') {
              push(context.renderWikiLink(parts.target, parts.heading, parts.alias), 'wiki')
              index = close + 2
              continue
            }
          }
        }
      }
    }
    const char = text[index] ?? ''
    if (char === '%' && text.startsWith('%%', index)) {
      const close = text.indexOf('%%', index + 2)
      if (close !== -1) {
        if (close - (index + 2) <= MAX_OBSIDIAN_COMMENT_CHARS) {
          index = close + 2
          continue
        }
        buffer += text.slice(index, close + 2)
        index = close + 2
        continue
      }
    }
    if (options.highlights && text.startsWith('==', index) && text[index + 2] !== '=') {
      const close = text.indexOf('==', index + 2)
      if (close !== -1) {
        const inner = text.slice(index + 2, close)
        if (inner !== '' && inner.trim() !== '' && !inner.includes('\n')) {
          push(
            <mark className="kb-md-highlight">
              {renderCustomInline(inner, context, { ...options, highlights: false })}
            </mark>,
            'hl'
          )
          index = close + 2
          continue
        }
      }
    }
    if (options.tags && char === '#' && isTagBoundary(text, index)) {
      const end = tagEndAt(text, index)
      if (end !== -1) {
        push(<span className="kb-md-tag">{text.slice(index, end)}</span>, 'tag')
        index = end
        continue
      }
    }
    buffer += char
    index += 1
  }
  flush()
  return nodes
}

function TaskCheckbox({ checked }: { checked: boolean }) {
  return <input type="checkbox" className="kb-md-task-check" checked={checked} disabled readOnly />
}

function renderInlineChildren(
  token: RawRecord,
  context: MarkdownInlineContext,
  keyPrefix: string,
  options: CustomInlineOptions = DEFAULT_INLINE_OPTIONS
): React.ReactNode[] {
  const nested = readList(token['tokens'])
  if (nested.length > 0) return renderInlineTokens(nested, context, keyPrefix, '', options)
  return renderCustomInline(readString(token, 'text') ?? '', context, options)
}

function renderInlineToken(
  token: unknown,
  context: MarkdownInlineContext,
  keyPrefix: string,
  options: CustomInlineOptions = DEFAULT_INLINE_OPTIONS
): React.ReactNode {
  if (!isRecord(token)) {
    if (typeof token === 'string' || typeof token === 'number') return String(token)
    return undefined
  }
  const type = readString(token, 'type')
  switch (type) {
    case 'text': {
      const nested = readList(token['tokens'])
      if (nested.length > 0) return renderInlineTokens(nested, context, `${keyPrefix}-n`, '', options)
      const text = readString(token, 'text') ?? readString(token, 'raw') ?? ''
      return renderCustomInline(text, context, options)
    }
    case 'escape':
      return readString(token, 'text') ?? readString(token, 'raw') ?? ''
    case 'strong':
      return <strong>{renderInlineChildren(token, context, `${keyPrefix}-s`, options)}</strong>
    case 'em':
      return <em>{renderInlineChildren(token, context, `${keyPrefix}-e`, options)}</em>
    case 'del':
      return <del>{renderInlineChildren(token, context, `${keyPrefix}-d`, options)}</del>
    case 'codespan':
      return <code className="kb-md-code">{readString(token, 'text') ?? ''}</code>
    case 'br':
      return <br />
    case 'checkbox':
      return <TaskCheckbox checked={readBoolean(token, 'checked') === true} />
    case 'html': {
      const text = readString(token, 'text') ?? readString(token, 'raw') ?? ''
      if (isHtmlComment(text)) return undefined
      return text
    }
    case 'link':
    case 'autolink':
    case 'url': {
      const hrefRaw = readString(token, 'href') ?? readString(token, 'url') ?? ''
      const nested = readList(token['tokens'])
      const labelText = readString(token, 'text') ?? hrefRaw
      const linkOptions: CustomInlineOptions = { tags: false, highlights: false }
      const label =
        nested.length > 0
          ? renderInlineTokens(nested, context, `${keyPrefix}-l`, '', linkOptions)
          : renderCustomInline(labelText, context, linkOptions)
      const href = safeHref(hrefRaw)
      if (href === undefined) return <span className="kb-md-link-text">{label}</span>
      return (
        <a className="kb-md-link" href={href} target="_blank" rel="noreferrer noopener">
          {label}
        </a>
      )
    }
    case 'image': {
      const hrefRaw = readString(token, 'href') ?? readString(token, 'url') ?? ''
      const alt = readString(token, 'text') ?? ''
      const label = alt !== '' ? alt : hrefRaw
      if (!isExternalOrDataHref(hrefRaw)) {
        return <AttachmentMissing name={decodeDisplayName(hrefRaw)} />
      }
      const href = safeHref(hrefRaw)
      if (href === undefined) return <span className="kb-md-image-text">{label}</span>
      return (
        <a className="kb-md-link" href={href} target="_blank" rel="noreferrer noopener">
          {label}
        </a>
      )
    }
    default: {
      const nested = readList(token['tokens'])
      if (nested.length > 0) return renderInlineTokens(nested, context, `${keyPrefix}-u`, '', options)
      const text = readString(token, 'text') ?? readString(token, 'raw')
      if (text === undefined) return undefined
      return renderCustomInline(text, context, options)
    }
  }
}

function renderInlineTokens(
  rawTokens: unknown,
  context: MarkdownInlineContext,
  keyPrefix: string,
  fallbackText = '',
  options: CustomInlineOptions = DEFAULT_INLINE_OPTIONS
): React.ReactNode[] {
  const tokens = readList(rawTokens)
  if (tokens.length === 0) {
    return fallbackText === '' ? [] : renderCustomInline(fallbackText, context, options)
  }
  const nodes: React.ReactNode[] = []
  for (let index = 0; index < tokens.length; index += 1) {
    const rendered = renderInlineToken(tokens[index], context, `${keyPrefix}-${index}`, options)
    if (rendered !== undefined) {
      nodes.push(<React.Fragment key={`${keyPrefix}-${index}`}>{rendered}</React.Fragment>)
    }
  }
  return nodes
}

const BLOCK_TOKEN_TYPES: Record<string, true> = {
  blockquote: true,
  code: true,
  def: true,
  heading: true,
  hr: true,
  html: true,
  list: true,
  paragraph: true,
  space: true,
  table: true,
  text: true
}

function renderBlockChildren(
  token: RawRecord,
  context: MarkdownInlineContext,
  keyPrefix: string,
  options: CustomInlineOptions = DEFAULT_INLINE_OPTIONS
): React.ReactNode[] {
  const nested = readList(token['tokens'])
  if (nested.length > 0) return renderInlineTokens(nested, context, keyPrefix, '', options)
  const text = readString(token, 'text') ?? ''
  return text === '' ? [] : renderCustomInline(text, context, options)
}

function renderListItemToken(
  token: unknown,
  context: MarkdownInlineContext,
  keyPrefix: string
): React.ReactNode {
  if (isRecord(token) && readString(token, 'type') === 'text') {
    return renderBlockChildren(token, context, keyPrefix)
  }
  return renderBlockToken(token, context, keyPrefix)
}

function renderListItem(
  item: unknown,
  context: MarkdownInlineContext,
  keyPrefix: string
): React.ReactNode {
  if (!isRecord(item)) return undefined
  const tokens = readList(item['tokens'])
  const children: React.ReactNode[] = []
  for (let index = 0; index < tokens.length; index += 1) {
    const tokenKey = `${keyPrefix}-${index}`
    const rendered = renderListItemToken(tokens[index], context, tokenKey)
    if (rendered !== undefined) {
      children.push(<React.Fragment key={tokenKey}>{rendered}</React.Fragment>)
    }
  }
  return <li>{children}</li>
}

function renderList(token: RawRecord, context: MarkdownInlineContext, keyPrefix: string): React.ReactNode {
  const ordered = readBoolean(token, 'ordered') === true
  const start = readNumber(token, 'start')
  const items = readList(token['items'])
  const children: React.ReactNode[] = []
  for (let index = 0; index < items.length; index += 1) {
    const itemKey = `${keyPrefix}-i${index}`
    children.push(<React.Fragment key={itemKey}>{renderListItem(items[index], context, itemKey)}</React.Fragment>)
  }
  if (ordered) {
    return (
      <ol className="kb-md-list" {...(start !== undefined && start !== 1 ? { start } : {})}>
        {children}
      </ol>
    )
  }
  return <ul className="kb-md-list">{children}</ul>
}

function alignClassName(value: unknown): string | undefined {
  if (value === 'left') return 'kb-md-align-left'
  if (value === 'center') return 'kb-md-align-center'
  if (value === 'right') return 'kb-md-align-right'
  return undefined
}

function renderTableCell(
  cell: unknown,
  context: MarkdownInlineContext,
  key: string,
  header: boolean
): React.ReactNode {
  if (!isRecord(cell)) {
    const text = typeof cell === 'string' ? cell : ''
    return header ? <th key={key}>{text}</th> : <td key={key}>{text}</td>
  }
  const content = renderBlockChildren(cell, context, key)
  const className = alignClassName(cell['align'])
  if (header) {
    return (
      <th key={key} className={className}>
        {content}
      </th>
    )
  }
  return (
    <td key={key} className={className}>
      {content}
    </td>
  )
}

function renderTable(token: RawRecord, context: MarkdownInlineContext, keyPrefix: string): React.ReactNode {
  const headerCells = readList(token['header'])
  const rows = readList(token['rows'])
  return (
    <div className="kb-md-table-wrap">
      <table className="kb-md-table">
        <thead>
          <tr>
            {headerCells.map((cell, cellIndex) =>
              renderTableCell(cell, context, `${keyPrefix}-h${cellIndex}`, true)
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => {
            const cells = readList(row)
            return (
              <tr key={`${keyPrefix}-r${rowIndex}`}>
                {cells.map((cell, cellIndex) =>
                  renderTableCell(
                    cell,
                    context,
                    `${keyPrefix}-r${rowIndex}-c${cellIndex}`,
                    false
                  )
                )}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

const CALLOUT_TYPES: Record<string, string> = {
  note: 'md.callout.note',
  tip: 'md.callout.tip',
  info: 'md.callout.info',
  warning: 'md.callout.warning',
  caution: 'md.callout.caution',
  important: 'md.callout.important',
  danger: 'md.callout.danger',
  example: 'md.callout.example',
  quote: 'md.callout.quote',
  todo: 'md.callout.todo'
}

const CALLOUT_LINE = /^\[!([A-Za-z][A-Za-z0-9-]*)\]([+-])?(?:[ \t]+(.*))?$/u

interface CalloutInfo {
  type: string
  labelKey: string
  fold: '+' | '-' | undefined
  title: string
  body: string
}

function parseCallout(token: RawRecord): CalloutInfo | undefined {
  const inner = readString(token, 'text')
  if (inner === undefined) return undefined
  const newline = inner.indexOf('\n')
  const firstLine = (newline === -1 ? inner : inner.slice(0, newline)).trim()
  const match = CALLOUT_LINE.exec(firstLine)
  if (match === null) return undefined
  const type = (match[1] ?? '').toLowerCase()
  const labelKey = CALLOUT_TYPES[type]
  if (labelKey === undefined) return undefined
  const foldRaw = match[2] ?? ''
  const fold = foldRaw === '+' || foldRaw === '-' ? foldRaw : undefined
  return {
    type,
    labelKey,
    fold,
    title: (match[3] ?? '').trim(),
    body: newline === -1 ? '' : inner.slice(newline + 1)
  }
}

function CalloutTitle({ info, context, keyPrefix }: {
  info: CalloutInfo
  context: MarkdownInlineContext
  keyPrefix: string
}) {
  const t = useTranslate('kb')
  const label = info.title === '' ? t(info.labelKey) : info.title
  return (
    <span className="kb-md-callout-title">
      {renderInlineTokens(
        Lexer.lexInline(label, { gfm: true, breaks: false }),
        context,
        keyPrefix,
        label
      )}
    </span>
  )
}

function renderCallout(
  info: CalloutInfo,
  context: MarkdownInlineContext,
  keyPrefix: string
): React.ReactNode {
  const bodyTokens =
    info.body.trim() === ''
      ? []
      : lexer(info.body, { gfm: true, breaks: true })
  const body =
    bodyTokens.length === 0 ? undefined : (
      <div className="kb-md-callout-body">
        {renderBlockTokens(bodyTokens, context, `${keyPrefix}-c`)}
      </div>
    )
  if (info.fold !== undefined) {
    return (
      <details
        className="kb-md-callout kb-md-callout--fold"
        data-callout={info.type}
        open={info.fold === '+'}
      >
        <summary className="kb-md-callout-summary">
          <CalloutTitle info={info} context={context} keyPrefix={`${keyPrefix}-t`} />
        </summary>
        {body}
      </details>
    )
  }
  return (
    <aside className="kb-md-callout" data-callout={info.type}>
      <div className="kb-md-callout-head">
        <CalloutTitle info={info} context={context} keyPrefix={`${keyPrefix}-t`} />
      </div>
      {body}
    </aside>
  )
}

interface TextRange {
  start: number
  end: number
}

const MAX_OBSIDIAN_COMMENT_CHARS = 8192

function lineAt(text: string, lineStart: number): { content: string; lineEnd: number } {
  const nextNl = text.indexOf('\n', lineStart)
  const lineEnd = nextNl === -1 ? text.length : nextNl + 1
  const rawLine = text.slice(lineStart, nextNl === -1 ? text.length : nextNl)
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
  return { content: line.replace(/^(?: {0,3}> ?)*/u, ''), lineEnd }
}

/** Starts of lines that can open a fenced code block (used to bound inline code spans). */
function fenceCandidateStarts(text: string): number[] {
  const starts: number[] = []
  let lineStart = 0
  while (lineStart <= text.length) {
    const { content, lineEnd } = lineAt(text, lineStart)
    if (openingFenceOf(content) !== undefined) starts.push(lineStart)
    if (lineEnd >= text.length) break
    lineStart = lineEnd
  }
  return starts
}

/** Closing index (after the closing backtick run) for an inline span, bounded by `limit`. */
function inlineCodeEndAt(text: string, tick: number, limit: number): number {
  let runEnd = tick
  while (runEnd < limit && text[runEnd] === '`') runEnd += 1
  const runLength = runEnd - tick
  let search = runEnd
  while (search < limit) {
    const next = text.indexOf('`', search)
    if (next === -1 || next >= limit) return -1
    let end = next
    while (end < limit && text[end] === '`') end += 1
    if (end - next === runLength) return end
    search = end
  }
  return -1
}

/**
 * Mirrors src/obsidian.ts %%comment%% semantics: single- or multi-line, code
 * spans/fences untouched, unclosed or oversized comment spans preserved raw.
 * Sequential state machine: outside comments it skips fenced/inline code;
 * once a comment opens, backticks and fences no longer mask the closing `%%`.
 * Returns removal ranges so callers can strip sections without losing offsets.
 */
function commentRemovalRanges(text: string): TextRange[] {
  if (!text.includes('%%')) return []
  const fenceStarts = fenceCandidateStarts(text)
  const removals: TextRange[] = []
  let pos = 0
  let fence: FenceState | undefined
  let fenceCandidateIndex = 0
  let inComment = false
  let oversized = false
  let commentStart = -1
  let bufferLength = 0
  while (pos < text.length) {
    const atLineStart = pos === 0 || text[pos - 1] === '\n'
    if (!inComment && atLineStart) {
      const { content, lineEnd } = lineAt(text, pos)
      if (fence !== undefined) {
        const closing = closingFenceOf(content)
        if (closing !== undefined && closing.char === fence.char && closing.length >= fence.length) {
          fence = undefined
        }
        pos = lineEnd
        continue
      }
      const opening = openingFenceOf(content)
      if (opening !== undefined) {
        fence = opening
        pos = lineEnd
        continue
      }
    }
    if (inComment) {
      if (text.startsWith('%%', pos)) {
        if (!oversized) removals.push({ start: commentStart, end: pos + 2 })
        inComment = false
        oversized = false
        commentStart = -1
        bufferLength = 0
        pos += 2
        continue
      }
      bufferLength += 1
      if (bufferLength > MAX_OBSIDIAN_COMMENT_CHARS) oversized = true
      pos += 1
      continue
    }
    if (text[pos] === '`') {
      while (fenceCandidateIndex < fenceStarts.length && (fenceStarts[fenceCandidateIndex] ?? 0) <= pos) {
        fenceCandidateIndex += 1
      }
      const limit = fenceStarts[fenceCandidateIndex] ?? text.length
      const end = inlineCodeEndAt(text, pos, limit)
      if (end !== -1) {
        pos = end
        continue
      }
      let runEnd = pos
      while (runEnd < text.length && text[runEnd] === '`') runEnd += 1
      pos = runEnd
      continue
    }
    if (text.startsWith('%%', pos)) {
      inComment = true
      oversized = false
      commentStart = pos
      bufferLength = 0
      pos += 2
      continue
    }
    pos += 1
  }
  return removals
}

function applyCommentRemovals(text: string, baseOffset: number, removals: readonly TextRange[]): string {
  const sectionStart = baseOffset
  const sectionEnd = baseOffset + text.length
  let out = ''
  let cursor = 0
  for (const removal of removals) {
    if (removal.start >= sectionEnd) break
    const start = Math.max(removal.start, sectionStart)
    const end = Math.min(removal.end, sectionEnd)
    if (end <= start) continue
    const localStart = start - sectionStart
    const localEnd = end - sectionStart
    if (localStart > cursor) out += text.slice(cursor, localStart)
    if (localEnd > cursor) cursor = localEnd
  }
  if (cursor < text.length) out += text.slice(cursor)
  return out
}

/**
 * Strip Obsidian comments across the whole reading flow so a span split over
 * chunk/section boundaries is still hidden, then map removals back per section.
 */
function stripCommentsAcrossSections(sectionTexts: readonly string[]): string[] {
  if (sectionTexts.length === 0) return []
  if (!sectionTexts.some((text) => text.includes('%%'))) return [...sectionTexts]
  const offsets: number[] = []
  let combined = ''
  for (let index = 0; index < sectionTexts.length; index += 1) {
    offsets.push(combined.length)
    combined += sectionTexts[index] ?? ''
    if (index < sectionTexts.length - 1) combined += '\n'
  }
  const removals = commentRemovalRanges(combined)
  if (removals.length === 0) return [...sectionTexts]
  return sectionTexts.map((text, index) =>
    applyCommentRemovals(text, offsets[index] ?? 0, removals)
  )
}

function renderBlockToken(
  token: unknown,
  context: MarkdownInlineContext,
  keyPrefix: string
): React.ReactNode {
  if (!isRecord(token)) {
    if (typeof token === 'string' || typeof token === 'number') {
      return <p className="kb-md-p">{String(token)}</p>
    }
    return undefined
  }
  const type = readString(token, 'type')
  switch (type) {
    case 'space':
    case 'def':
      return undefined
    case 'heading': {
      const depth = readNumber(token, 'depth') ?? 1
      return (
        <HeadingNode level={depth}>
          {renderBlockChildren(token, context, `${keyPrefix}-h`, {
            tags: false,
            highlights: true
          })}
        </HeadingNode>
      )
    }
    case 'paragraph':
      return <p className="kb-md-p">{renderBlockChildren(token, context, `${keyPrefix}-p`)}</p>
    case 'text':
      return <p className="kb-md-p">{renderBlockChildren(token, context, `${keyPrefix}-t`)}</p>
    case 'code': {
      const text = readString(token, 'text') ?? readString(token, 'raw') ?? ''
      const lang = (readString(token, 'lang') ?? '').trim().split(/\s+/u)[0] ?? ''
      return (
        <pre className="kb-md-pre" {...(lang === '' ? {} : { 'data-lang': lang })}>
          <code>{text}</code>
        </pre>
      )
    }
    case 'blockquote': {
      const callout = parseCallout(token)
      if (callout !== undefined) return renderCallout(callout, context, `${keyPrefix}-callout`)
      return (
        <blockquote className="kb-md-quote">
          {renderBlockTokens(token['tokens'], context, `${keyPrefix}-q`)}
        </blockquote>
      )
    }
    case 'list':
      return renderList(token, context, keyPrefix)
    case 'table':
      return renderTable(token, context, keyPrefix)
    case 'hr':
      return <hr className="kb-md-hr" />
    case 'br':
      return <br />
    case 'checkbox':
      return <TaskCheckbox checked={readBoolean(token, 'checked') === true} />
    case 'html': {
      const text = readString(token, 'text') ?? readString(token, 'raw') ?? ''
      if (isHtmlComment(text)) return undefined
      return <p className="kb-md-p">{text}</p>
    }
    default: {
      const nested = readList(token['tokens'])
      if (nested.length > 0) {
        const hasBlock = nested.some((child) => {
          if (!isRecord(child)) return false
          const childType = readString(child, 'type')
          return childType !== undefined && BLOCK_TOKEN_TYPES[childType] === true
        })
        if (hasBlock) return <>{renderBlockTokens(nested, context, `${keyPrefix}-u`)}</>
        return <p className="kb-md-p">{renderInlineTokens(nested, context, `${keyPrefix}-u`)}</p>
      }
      const text = readString(token, 'text') ?? readString(token, 'raw')
      if (text === undefined || text === '') return undefined
      return <p className="kb-md-p">{renderCustomInline(text, context)}</p>
    }
  }
}

function renderBlockTokens(
  rawTokens: unknown,
  context: MarkdownInlineContext,
  keyPrefix: string
): React.ReactNode[] {
  const tokens = readList(rawTokens)
  const nodes: React.ReactNode[] = []
  for (let index = 0; index < tokens.length; index += 1) {
    const rendered = renderBlockToken(tokens[index], context, `${keyPrefix}-${index}`)
    if (rendered !== undefined) {
      nodes.push(<React.Fragment key={`${keyPrefix}-${index}`}>{rendered}</React.Fragment>)
    }
  }
  return nodes
}

const META_LABEL_KEYS: Record<string, string> = {
  title: 'md.meta.title',
  source: 'md.meta.source',
  created: 'md.meta.created',
  tags: 'md.meta.tags',
  date: 'md.meta.date',
  aliases: 'md.meta.aliases'
}

function isMetaValueEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return true
  if (typeof value === 'string') return value.trim() === ''
  if (Array.isArray(value)) return readList(value).length === 0
  if (isRecord(value)) return Object.keys(value).length === 0
  return false
}

function metaScalarText(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value)
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString()
  }
  return undefined
}

function metaUrlOf(text: string): string | undefined {
  const trimmed = text.trim()
  if (!/^(?:https?:\/\/|mailto:)/iu.test(trimmed)) return undefined
  return safeHref(trimmed)
}

function compactJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function renderMetaValue(value: unknown, keyPrefix: string): React.ReactNode {
  const scalar = metaScalarText(value)
  if (scalar !== undefined) {
    const href = metaUrlOf(scalar)
    if (href !== undefined) {
      return (
        <a className="kb-md-link" href={href} target="_blank" rel="noreferrer noopener">
          {scalar.trim()}
        </a>
      )
    }
    return <span className="kb-md-meta-text">{scalar}</span>
  }
  if (Array.isArray(value)) {
    const items = readList(value).filter((item) => !isMetaValueEmpty(item))
    if (items.length === 0) return undefined
    return (
      <span className="kb-md-meta-chips">
        {items.map((item, index) => {
          const itemText = metaScalarText(item)
          if (itemText !== undefined) {
            return (
              <span key={`${keyPrefix}-tag-${index}`} className="kb-md-meta-tag">
                {itemText}
              </span>
            )
          }
          return (
            <code key={`${keyPrefix}-json-${index}`} className="kb-md-meta-json">
              {compactJson(item)}
            </code>
          )
        })}
      </span>
    )
  }
  if (isRecord(value)) return <code className="kb-md-meta-json">{compactJson(value)}</code>
  return <span className="kb-md-meta-text">{String(value)}</span>
}

/**
 * Defensive legacy fallback: new servers strip frontmatter before chunking, but
 * legacy chunks may still start with a YAML block. Hide it without parsing.
 */
function stripLeadingFrontmatter(markdown: string): string {
  const source = markdown.charCodeAt(0) === 0xfeff ? markdown.slice(1) : markdown
  const lines = source.split(/\r\n|\r|\n/u)
  let open = 0
  while (open < lines.length && (lines[open] ?? '').trim() === '') open += 1
  if ((lines[open] ?? '').trim() !== '---') return markdown
  let close = -1
  for (let index = open + 1; index < lines.length; index += 1) {
    const line = (lines[index] ?? '').trim()
    if (line === '---' || line === '...') {
      close = index
      break
    }
  }
  if (close === -1) return markdown
  const yamlLines = lines.slice(open + 1, close)
  if (!yamlLines.some((line) => /^[^\s#][^:]*:/u.test(line))) return markdown
  return lines.slice(close + 1).join('\n')
}

function FrontmatterCard({ entries }: { entries: readonly KbFrontmatterEntryView[] }) {
  const t = useTranslate('kb')
  return (
    <details className="kb-md-frontmatter">
      <summary className="kb-md-frontmatter-summary">
        <span>{t('md.frontmatter')}</span>
        <span className="kb-md-frontmatter-count">{entries.length}</span>
      </summary>
      <dl className="kb-md-meta-list">
        {entries.map((entry, index) => {
          const rowKey = `meta-${index}`
          const labelKey = META_LABEL_KEYS[entry.key]
          return (
            <div key={rowKey} className="kb-md-meta-row">
              <dt className="kb-md-meta-key">{labelKey === undefined ? entry.key : t(labelKey)}</dt>
              <dd className="kb-md-meta-value">{renderMetaValue(entry.value, rowKey)}</dd>
            </div>
          )
        })}
      </dl>
    </details>
  )
}

function PlainSectionBody({ text, context }: { text: string; context: MarkdownInlineContext }) {
  const nodes: React.ReactNode[] = []
  let last = 0
  let seq = 0
  for (const match of text.matchAll(/\[\[kb-img:([^\n]+?)\]\]/gu)) {
    const index = match.index ?? 0
    if (index > last) nodes.push(text.slice(last, index))
    const parsed = parseImageToken(match[1] ?? '')
    if (parsed === undefined) {
      nodes.push(match[0])
    } else {
      nodes.push(
        <React.Fragment key={`plain-img-${seq}`}>
          {context.renderImage(parsed.assetId, parsed.spec)}
        </React.Fragment>
      )
    }
    seq += 1
    last = index + match[0].length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return (
    <div className="kb-md-plain" style={{ whiteSpace: 'pre-wrap' }}>
      {nodes}
    </div>
  )
}

function MarkdownArticleView({
  sections,
  context,
  frontmatter = [],
  markdown = true
}: {
  sections: readonly MarkdownSection[]
  context: MarkdownInlineContext
  frontmatter?: readonly KbFrontmatterEntryView[]
  markdown?: boolean
}) {
  const nodes: React.ReactNode[] = []
  if (markdown && frontmatter.length > 0) {
    nodes.push(<FrontmatterCard key="frontmatter" entries={frontmatter} />)
  }
  const rawSectionTexts = sections.map((section, index) =>
    markdown && index === 0 ? stripLeadingFrontmatter(section.markdown) : section.markdown
  )
  const strippedSectionTexts = markdown ? stripCommentsAcrossSections(rawSectionTexts) : rawSectionTexts
  let fence: FenceState | undefined
  let previousFenceLine: string | undefined
  for (let index = 0; index < sections.length; index += 1) {
    const section = sections[index]
    if (section === undefined) continue
    const keyPrefix = `s${index}-${section.key}`
    nodes.push(
      <span
        key={`anchor-${section.key}`}
        id={section.anchorId}
        className="kb-chunk-anchor"
        aria-hidden="true"
      />
    )
    const heading = section.heading
    if (heading !== undefined) {
      const title = cleanHeadingTitle(heading.title)
      if (title !== '') {
        nodes.push(
          <HeadingNode key={`${keyPrefix}-heading`} level={heading.level}>
            {markdown
              ? renderInlineTokens(
                  Lexer.lexInline(title, { gfm: true, breaks: true }),
                  context,
                  `${keyPrefix}-heading`,
                  title,
                  { tags: false, highlights: true }
                )
              : title}
          </HeadingNode>
        )
      }
    }
    const stripped = strippedSectionTexts[index] ?? ''
    if (!markdown) {
      nodes.push(
        <React.Fragment key={`${keyPrefix}-body`}>
          <PlainSectionBody text={stripped} context={context} />
        </React.Fragment>
      )
      continue
    }
    const sectionBody =
      fence === undefined
        ? stripDuplicatedLeadingFence(stripped, previousFenceLine)
        : stripped
    const prefixed = fence !== undefined
    const source =
      fence === undefined ? sectionBody : `${fence.char.repeat(fence.length)}\n${sectionBody}`
    const nextFence = scanFenceState(sectionBody, fence)
    const tokens = filterBoundaryEmptyCode(
      lexer(source, { gfm: true, breaks: true }),
      prefixed,
      nextFence !== undefined
    )
    nodes.push(
      <React.Fragment key={`${keyPrefix}-body`}>
        {renderBlockTokens(tokens, context, `${keyPrefix}-body`)}
      </React.Fragment>
    )
    previousFenceLine = undefined
    if (nextFence === undefined) {
      const tail = lastNonEmptyLine(sectionBody)
      if (tail !== undefined && closingFenceOf(tail) !== undefined) previousFenceLine = tail
    }
    fence = nextFence
  }
  return <div className="kb-article">{nodes}</div>
}

export const MarkdownArticle = React.memo(MarkdownArticleView)
