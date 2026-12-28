/**
 * Streaming HTML -> clean Markdown/text converter backed by `htmlparser2`.
 * Shared across Tier-1 HTML, legacy HTML-masqueraded Office files, EPUB XHTML, and EML HTML bodies.
 */
import { Parser } from 'htmlparser2'
import { boundedTableRows, rowsToMarkdownTable, SHEET_MAX_CELLS } from './shared.ts'

const SKIP_TAGS: Readonly<Record<string, true>> = {
  script: true,
  style: true,
  noscript: true,
  template: true,
  svg: true,
  iframe: true,
  form: true,
  nav: true,
  aside: true,
  footer: true,
  header: true,
  head: true
}

const SKIP_ROLES: Readonly<Record<string, true>> = {
  navigation: true,
  banner: true,
  contentinfo: true
}

const BLOCK_TAGS: Readonly<Record<string, true>> = {
  p: true,
  div: true,
  section: true,
  article: true,
  main: true,
  blockquote: true,
  ul: true,
  ol: true,
  dl: true,
  dt: true,
  dd: true,
  figure: true,
  figcaption: true
}

function headingLevel(tag: string): number | undefined {
  if (tag.length !== 2 || tag.charCodeAt(0) !== 0x68) return undefined
  const level = tag.charCodeAt(1) - 0x30
  return level >= 1 && level <= 6 ? level : undefined
}

export interface HtmlToTextOptions {
  /** Keep `<header>` elements (e.g. EPUB3 chapter headers and email mastheads). */
  preserveHeader?: boolean
}

function isHiddenElement(
  tag: string,
  attribs: Readonly<Record<string, string>>,
  preserveHeader: boolean
): boolean {
  if (tag === 'header' && preserveHeader) return false
  if (SKIP_TAGS[tag] === true) return true
  const role = (attribs['role'] ?? '').trim().toLowerCase()
  if (role !== '' && SKIP_ROLES[role] === true) return true
  const ariaHidden = (attribs['aria-hidden'] ?? '').trim().toLowerCase()
  if (ariaHidden === 'true' || ariaHidden === '1') return true
  return false
}

interface TableState {
  rows: string[][]
  currentRow: string[] | undefined
  currentCell: string[] | undefined
}

function restorePlaceholders(text: string, blocks: readonly string[]): string {
  if (blocks.length === 0) return text
  return text.replace(/\uE000(\d+)\uE001/gu, (match, index: string) => blocks[Number(index)] ?? match)
}

/** Convert HTML/XHTML to readable Markdown/text in a single linear streaming pass. */
export function htmlToText(html: string, options: HtmlToTextOptions = {}): string {
  const preserveHeader = options.preserveHeader === true
  const parts: string[] = []
  const blocks: string[] = []
  const storeBlock = (text: string): string => {
    const token = `\uE000${blocks.length}\uE001`
    blocks.push(text)
    return token
  }

  let skipDepth = 0
  let preDepth = 0
  let preChunks: string[] = []
  let inlineCodeDepth = 0
  let inlineCodeChunks: string[] = []
  const tableStack: TableState[] = []

  const pushText = (value: string): void => {
    if (skipDepth > 0) return
    if (preDepth > 0) {
      preChunks.push(value)
      return
    }
    if (inlineCodeDepth > 0) {
      inlineCodeChunks.push(value)
      return
    }
    const table = tableStack[tableStack.length - 1]
    if (table !== undefined) {
      if (table.currentCell !== undefined) table.currentCell.push(value)
      return
    }
    parts.push(value)
  }

  const flushCell = (table: TableState): void => {
    if (table.currentCell === undefined) return
    const text = table.currentCell.join('').replace(/\s+/gu, ' ').trim()
    if (table.currentRow === undefined) table.currentRow = []
    table.currentRow.push(text)
    table.currentCell = undefined
  }

  const flushRow = (table: TableState): void => {
    flushCell(table)
    if (table.currentRow !== undefined && table.currentRow.length > 0) {
      table.rows.push(table.currentRow)
    }
    table.currentRow = undefined
  }

  const parser = new Parser(
    {
      onopentag(rawName, attribs) {
        const tag = rawName.toLowerCase()
        if (skipDepth > 0) {
          skipDepth += 1
          return
        }
        if (isHiddenElement(tag, attribs, preserveHeader)) {
          skipDepth = 1
          return
        }
        if (tag === 'pre') {
          if (preDepth === 0) preChunks = []
          preDepth += 1
          return
        }
        if (preDepth > 0) {
          if (tag === 'br' || BLOCK_TAGS[tag] === true) preChunks.push('\n')
          return
        }
        if (tag === 'table') {
          tableStack.push({ rows: [], currentRow: undefined, currentCell: undefined })
          return
        }
        const activeTable = tableStack[tableStack.length - 1]
        if (activeTable !== undefined) {
          if (tag === 'tr') {
            flushRow(activeTable)
            activeTable.currentRow = []
          } else if (tag === 'td' || tag === 'th') {
            flushCell(activeTable)
            if (activeTable.currentRow === undefined) activeTable.currentRow = []
            activeTable.currentCell = []
          } else if (tag === 'br' || BLOCK_TAGS[tag] === true) {
            if (activeTable.currentCell !== undefined) activeTable.currentCell.push(' ')
          }
          return
        }
        if (tag === 'code') {
          if (inlineCodeDepth === 0) inlineCodeChunks = []
          inlineCodeDepth += 1
          return
        }
        if (inlineCodeDepth > 0) {
          if (tag === 'br') inlineCodeChunks.push(' ')
          return
        }
        const level = headingLevel(tag)
        if (level !== undefined) {
          parts.push(`\n\n${'#'.repeat(level)} `)
          return
        }
        if (tag === 'li') {
          parts.push('\n- ')
          return
        }
        if (tag === 'br' || tag === 'hr' || BLOCK_TAGS[tag] === true) {
          parts.push('\n')
        }
      },
      ontext(data) {
        const normalized = data.replace(/\u00a0/gu, ' ')
        pushText(normalized)
      },
      onclosetag(rawName) {
        const tag = rawName.toLowerCase()
        if (skipDepth > 0) {
          skipDepth -= 1
          return
        }
        if (preDepth > 0) {
          if (tag === 'pre') {
            preDepth -= 1
            if (preDepth === 0) {
              const code = preChunks
                .join('')
                .replace(/\r\n?/gu, '\n')
                .replace(/^\n+|\n+$/gu, '')
              preChunks = []
              if (code.trim() !== '') {
                const fence = code.includes('```') ? '````' : '```'
                const token = storeBlock(`${fence}\n${code}\n${fence}`)
                const activeTable = tableStack[tableStack.length - 1]
                if (activeTable?.currentCell !== undefined) activeTable.currentCell.push(token)
                else parts.push(`\n\n${token}\n\n`)
              }
            }
          }
          return
        }
        const activeTable = tableStack[tableStack.length - 1]
        if (activeTable !== undefined) {
          if (tag === 'td' || tag === 'th') {
            flushCell(activeTable)
          } else if (tag === 'tr') {
            flushRow(activeTable)
          } else if (tag === 'table') {
            flushRow(activeTable)
            tableStack.pop()
            const markdown = rowsToMarkdownTable(boundedTableRows(activeTable.rows, SHEET_MAX_CELLS))
            if (markdown !== '') {
              const outerTable = tableStack[tableStack.length - 1]
              if (outerTable?.currentCell !== undefined) {
                outerTable.currentCell.push(markdown.replace(/\n+/gu, ' '))
              } else {
                parts.push(`\n\n${storeBlock(markdown)}\n\n`)
              }
            }
          }
          return
        }
        if (inlineCodeDepth > 0) {
          if (tag === 'code') {
            inlineCodeDepth -= 1
            if (inlineCodeDepth === 0) {
              const code = inlineCodeChunks.join('').replace(/\s+/gu, ' ').trim()
              inlineCodeChunks = []
              if (code !== '') parts.push(storeBlock(`\`${code}\``))
            }
          }
          return
        }
        const level = headingLevel(tag)
        if (level !== undefined) {
          parts.push('\n\n')
        } else if (tag === 'li' || BLOCK_TAGS[tag] === true) {
          parts.push('\n')
        }
      }
    },
    { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true }
  )

  parser.write(html)
  parser.end()

  const normalized = parts
    .join('')
    .replace(/\r\n?/gu, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/gu, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .replace(/\n{2,}(?=- )/gu, '\n')
    .trim()

  return restorePlaceholders(normalized, blocks).trim()
}
