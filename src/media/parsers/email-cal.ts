/**
 * Email (EML via `postal-mime`), iCalendar (ICS), and Jupyter Notebook (IPYNB) parsers.
 */
import PostalMime from 'postal-mime'
import type { Address } from 'postal-mime'
import { isRecord, readField } from '../../infra/unknown.ts'
import { htmlToText } from './html.ts'
import { stripAnsi } from './shared.ts'

// ---------------------------------------------------------------------------
// EML (RFC 5322 / MIME via postal-mime)
// ---------------------------------------------------------------------------

function formatAddress(entry: Address): string {
  const name = (entry.name ?? '').trim()
  const address = (entry.address ?? '').trim()
  if (name !== '' && address !== '') return `${name} <${address}>`
  if (name !== '') return name
  if (address !== '') return address
  if (Array.isArray(entry.group) && entry.group.length > 0) {
    return entry.group.map((member) => formatAddress(member)).filter((item) => item !== '').join(', ')
  }
  return ''
}

function formatAddressList(entries: readonly Address[] | undefined): string {
  if (entries === undefined || entries.length === 0) return ''
  return entries.map((entry) => formatAddress(entry)).filter((item) => item !== '').join(', ')
}

export async function parseEml(bytes: Uint8Array): Promise<string> {
  const email = await PostalMime.parse(bytes, { maxNestingDepth: 8 })
  const plainText = (email.text ?? '').replace(/\r\n?/gu, '\n').trim()
  const htmlText = email.html === undefined ? '' : htmlToText(email.html, { preserveHeader: true })
  const bodyText = plainText !== '' ? plainText : htmlText

  const lines: string[] = []
  const subject = (email.subject ?? '').trim()
  if (subject !== '') lines.push(`Subject: ${subject}`)
  const from = email.from === undefined ? '' : formatAddress(email.from)
  if (from !== '') lines.push(`From: ${from}`)
  const to = formatAddressList(email.to)
  if (to !== '') lines.push(`To: ${to}`)
  const rawDate = email.headers.find((header) => header.key === 'date')?.value?.trim() ?? ''
  const date = rawDate !== '' ? rawDate : (email.date ?? '').trim()
  if (date !== '') lines.push(`Date: ${date}`)

  const headerOut = lines.join('\n')
  if (headerOut === '') return bodyText
  if (bodyText === '') return headerOut
  return `${headerOut}\n\n${bodyText}`
}

// ---------------------------------------------------------------------------
// ICS
// ---------------------------------------------------------------------------

function unescapeIcsText(value: string): string {
  return value.replace(/\\([nN,;\\])/gu, (_match, char: string) => {
    if (char === 'n' || char === 'N') return '\n'
    return char
  })
}

function parseIcsDate(raw: string): { display: string; date: string } | undefined {
  const value = raw.trim()
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?Z?)?$/u.exec(value)
  if (match === null) return undefined
  const year = match[1] ?? ''
  const month = match[2] ?? ''
  const day = match[3] ?? ''
  const monthNum = Number.parseInt(month, 10)
  const dayNum = Number.parseInt(day, 10)
  if (!Number.isFinite(monthNum) || !Number.isFinite(dayNum)) return undefined
  if (monthNum < 1 || monthNum > 12 || dayNum < 1 || dayNum > 31) return undefined
  const date = `${year}-${month}-${day}`
  const hour = match[4]
  const minute = match[5]
  if (hour === undefined || minute === undefined) return { display: date, date }
  const utc = value.endsWith('Z') ? ' UTC' : ''
  return { display: `${date} ${hour}:${minute}${utc}`, date }
}

function splitIcsProperty(line: string): { name: string; value: string } | undefined {
  let quote = ''
  let colon = -1
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? ''
    if (quote !== '') {
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"') {
      quote = ch
      continue
    }
    if (ch === ':') {
      colon = i
      break
    }
  }
  if (colon <= 0) return undefined
  const head = line.slice(0, colon)
  const value = line.slice(colon + 1)
  const name = (head.split(';')[0] ?? '').trim().toUpperCase()
  if (name === '') return undefined
  return { name, value }
}

interface IcsEvent {
  summary: string
  start: string
  end: string
  location: string
  description: string
}

export function parseIcs(text: string): { content: string; docDate?: string } {
  const normalized = text.replace(/^\uFEFF/u, '').replace(/\r?\n[ \t]/gu, '').replace(/\r\n?/gu, '\n')
  const events: IcsEvent[] = []
  let current: IcsEvent | undefined
  let inEvent = false
  let inAlarm = false
  let docDate: string | undefined
  for (const line of normalized.split('\n')) {
    const upper = line.trim().toUpperCase()
    if (inAlarm) {
      if (upper === 'END:VALARM') inAlarm = false
      continue
    }
    if (upper === 'BEGIN:VALARM') {
      if (inEvent) inAlarm = true
      continue
    }
    if (upper === 'BEGIN:VEVENT') {
      inEvent = true
      current = { summary: '', start: '', end: '', location: '', description: '' }
      continue
    }
    if (upper === 'END:VEVENT') {
      if (current !== undefined) events.push(current)
      current = undefined
      inEvent = false
      continue
    }
    if (!inEvent || current === undefined) continue
    const prop = splitIcsProperty(line)
    if (prop === undefined) continue
    switch (prop.name) {
      case 'SUMMARY':
        current.summary = unescapeIcsText(prop.value).trim()
        break
      case 'DTSTART': {
        const parsed = parseIcsDate(prop.value)
        current.start = parsed === undefined ? prop.value.trim() : parsed.display
        if (docDate === undefined && parsed !== undefined) docDate = parsed.date
        break
      }
      case 'DTEND': {
        const parsed = parseIcsDate(prop.value)
        current.end = parsed === undefined ? prop.value.trim() : parsed.display
        break
      }
      case 'LOCATION':
        current.location = unescapeIcsText(prop.value).trim()
        break
      case 'DESCRIPTION':
        current.description = unescapeIcsText(prop.value).trim()
        break
      default:
        break
    }
  }
  const blocks = events.map((event) => {
    const lines: string[] = [event.summary === '' ? '## (untitled event)' : `## ${event.summary}`]
    const times: string[] = []
    if (event.start !== '') times.push(event.start)
    if (event.end !== '') times.push(event.end)
    if (times.length > 0) lines.push(`Time: ${times.join(' - ')}`)
    if (event.location !== '') lines.push(`Location: ${event.location}`)
    if (event.description !== '') lines.push(`Description: ${event.description}`)
    return lines.join('\n')
  })
  const content = blocks.join('\n\n')
  if (docDate === undefined) return { content }
  return { content, docDate }
}

// ---------------------------------------------------------------------------
// IPYNB
// ---------------------------------------------------------------------------

const MAX_IPYNB_OUTPUT_CHARS = 20_000
const MAX_IPYNB_TOTAL_CHARS = 200_000

function notebookSource(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value.filter((line): line is string => typeof line === 'string').join('')
  }
  return ''
}

function truncateNotebookText(text: string, limit: number): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n… [已截断 / truncated]`
}

function notebookOutputBlocks(output: unknown): string[] {
  if (!isRecord(output)) return []
  const blocks: string[] = []
  const type = readField(output, 'output_type')
  if (type === 'stream') {
    const text = notebookSource(readField(output, 'text'))
    if (text.trim() !== '') blocks.push(truncateNotebookText(text.trimEnd(), MAX_IPYNB_OUTPUT_CHARS))
    return blocks
  }
  if (type === 'error') {
    const tracebackRaw = readField(output, 'traceback')
    const traceback = Array.isArray(tracebackRaw)
      ? tracebackRaw.filter((line): line is string => typeof line === 'string').join('\n')
      : notebookSource(tracebackRaw)
    const cleaned = stripAnsi(traceback).trim()
    const ename = readField(output, 'ename')
    const evalue = readField(output, 'evalue')
    const fallback = `${typeof ename === 'string' ? ename : ''}: ${typeof evalue === 'string' ? evalue : ''}`.trim()
    const text = cleaned !== '' ? cleaned : fallback.replace(/^:\s*$/u, '')
    if (text !== '') blocks.push(truncateNotebookText(text, MAX_IPYNB_OUTPUT_CHARS))
    return blocks
  }
  if (type === 'execute_result' || type === 'display_data') {
    const data = readField(output, 'data')
    if (!isRecord(data)) return blocks
    const textPlain = notebookSource(readField(data, 'text/plain'))
    if (textPlain.trim() !== '') {
      blocks.push(truncateNotebookText(textPlain.trimEnd(), MAX_IPYNB_OUTPUT_CHARS))
    }
    const hasImage = Object.keys(data).some((key) => key.toLowerCase().startsWith('image/'))
    if (hasImage) blocks.push('[图像输出已省略]')
    return blocks
  }
  return blocks
}

export function parseIpynb(text: string): string {
  const parsed: unknown = JSON.parse(text)
  const cells = readField(parsed, 'cells')
  if (!Array.isArray(cells)) throw new Error('notebook cells are missing or invalid')
  const blocks: string[] = []
  for (const rawCell of cells) {
    if (!isRecord(rawCell)) continue
    const cellType = readField(rawCell, 'cell_type')
    const source = notebookSource(readField(rawCell, 'source'))
    if (cellType === 'markdown') {
      const markdown = source.trim()
      if (markdown !== '') blocks.push(markdown)
      continue
    }
    if (cellType === 'raw') {
      const rawText = source.trim()
      if (rawText !== '') blocks.push(rawText)
      continue
    }
    if (cellType !== 'code') continue
    const code = source.trimEnd()
    if (code.trim() !== '') blocks.push(`\`\`\`\n${code}\n\`\`\``)
    const outputs = readField(rawCell, 'outputs')
    if (!Array.isArray(outputs)) continue
    for (const output of outputs) {
      for (const block of notebookOutputBlocks(output)) blocks.push(block)
    }
  }
  const content = blocks.join('\n\n')
  if (content.length <= MAX_IPYNB_TOTAL_CHARS) return content
  return `${content.slice(0, MAX_IPYNB_TOTAL_CHARS)}\n\n… [内容已截断 / content truncated]`
}
