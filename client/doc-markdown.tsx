import * as React from 'react'
import {
  Badge,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Separator
} from '@chatluna/ui-kit'
import { useTranslate } from '@chatluna/ui-client/client'
import { IconChevronDown } from '@tabler/icons-react'
import { Lexer, lexer } from 'marked'
import {
  IMAGE_TOKEN_PREFIX,
  MAX_OBSIDIAN_COMMENT_CHARS,
  closingFenceOf,
  parseImageTokenInner,
  projectImageSpec,
  scanFenceState,
  stripObsidianCommentsAcrossSegments
} from '../src/infra/obsidian-syntax.ts'
import type { FenceState } from '../src/infra/obsidian-syntax.ts'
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

/**
 * Thin projection of the shared `parseImageTokenInner` onto the renderer's
 * optional-field spec shape (invalid specs invalidate the whole token).
 */
export function parseImageToken(inner: string): ParsedImageToken | undefined {
  const parsed = parseImageTokenInner(inner)
  if (parsed === undefined) return undefined
  return { assetId: parsed.assetId, spec: projectImageSpec(parsed.spec) }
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
  const [open, setOpen] = React.useState(false)
  return (
    <Collapsible className="kb-md-frontmatter" open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger
        render={<Button type="button" variant="ghost" size="sm" className="kb-md-frontmatter-summary" />}
      >
        <span>{t('md.frontmatter')}</span>
        <Badge variant="secondary" className="kb-md-frontmatter-count">
          {entries.length}
        </Badge>
        <IconChevronDown size={15} aria-hidden="true" className="kb-md-frontmatter-chevron" />
      </CollapsibleTrigger>
      <CollapsibleContent className="kb-md-frontmatter-content">
        <Separator />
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
      </CollapsibleContent>
    </Collapsible>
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
  const strippedSectionTexts = markdown ? stripObsidianCommentsAcrossSegments(rawSectionTexts) : rawSectionTexts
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
