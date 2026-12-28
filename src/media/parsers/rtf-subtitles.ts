/**
 * RTF and Subtitle/Lyrics (SRT, VTT, ASS, LRC) parsers.
 */
import { decodeHtmlEntities } from './shared.ts'

// ---------------------------------------------------------------------------
// RTF
// ---------------------------------------------------------------------------

const RTF_CODEPAGES: Readonly<Record<number, string>> = {
  874: 'windows-874',
  932: 'shift_jis',
  936: 'gb18030',
  949: 'euc-kr',
  950: 'big5',
  1250: 'windows-1250',
  1251: 'windows-1251',
  1252: 'windows-1252',
  1253: 'windows-1253',
  1254: 'windows-1254',
  1255: 'windows-1255',
  1256: 'windows-1256',
  1257: 'windows-1257',
  1258: 'windows-1258',
  54936: 'gb18030',
  65001: 'utf-8'
}

const RTF_SKIP_DESTINATIONS: Readonly<Record<string, true>> = {
  fonttbl: true,
  colortbl: true,
  stylesheet: true,
  info: true,
  pict: true,
  object: true,
  datafield: true,
  fldinst: true,
  shppict: true,
  filetbl: true,
  listtable: true,
  listoverridetable: true,
  rsidtbl: true,
  themedata: true,
  colorschememapping: true,
  latentstyles: true,
  datastore: true,
  xmlnstbl: true,
  generator: true,
  footnote: true,
  annotation: true,
  header: true,
  footer: true,
  headerl: true,
  headerr: true,
  headerf: true,
  footerl: true,
  footerr: true,
  footerf: true,
  mmathpr: true,
  pgdsctbl: true,
  revtbl: true
}

function createRtfDecoder(label: string): TextDecoder {
  try {
    return new TextDecoder(label)
  } catch {
    return new TextDecoder('utf-8')
  }
}

function rtfSkipGroup(raw: string, start: number): number {
  let depth = 0
  let i = start
  while (i < raw.length) {
    const ch = raw[i] ?? ''
    if (ch === '\\') {
      if ((raw[i + 1] ?? '') === "'") {
        i += 4
        continue
      }
      i += 2
      continue
    }
    if (ch === '{') {
      depth += 1
      i += 1
      continue
    }
    if (ch === '}') {
      depth -= 1
      i += 1
      if (depth <= 0) return i
      continue
    }
    i += 1
  }
  return raw.length
}

function rtfSkipFallback(raw: string, start: number, count: number): number {
  let i = start
  let remaining = Math.max(0, count)
  while (remaining > 0 && i < raw.length) {
    const ch = raw[i] ?? ''
    if (ch === '\r' || ch === '\n') {
      i += 1
      continue
    }
    if (ch === '\\') {
      const next = raw[i + 1] ?? ''
      if (next === "'") {
        const hex = raw.slice(i + 2, i + 4)
        if (/^[0-9a-fA-F]{2}$/u.test(hex)) {
          i += 4
          remaining -= 1
          continue
        }
        i += 2
        continue
      }
      if (next === '\\' || next === '{' || next === '}' || next === '~' || next === '-' || next === '_') {
        i += 2
        remaining -= 1
        continue
      }
      break
    }
    if (ch === '{' || ch === '}') break
    i += 1
    remaining -= 1
  }
  return i
}

function detectRtfCodepage(raw: string): string {
  const match = /\\ansicpg(\d+)/u.exec(raw)
  if (match === null) return 'windows-1252'
  const numeric = Number.parseInt(match[1] ?? '', 10)
  if (!Number.isFinite(numeric)) return 'windows-1252'
  return RTF_CODEPAGES[numeric] ?? 'windows-1252'
}

function normalizeRtfOutput(text: string): string {
  return text
    .replace(/\r\n?/gu, '\n')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n[ \t]+/gu, '\n')
    .replace(/[ \t]{2,}/gu, ' ')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

export function parseRtfBytes(bytes: Uint8Array): string {
  const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1')
  const decoder = createRtfDecoder(detectRtfCodepage(raw))
  const out: string[] = []
  const pending: number[] = []
  const flush = (): void => {
    if (pending.length === 0) return
    out.push(decoder.decode(new Uint8Array(pending)))
    pending.length = 0
  }
  let uc = 1
  let i = 0
  const len = raw.length
  while (i < len) {
    const ch = raw[i] ?? ''
    if (ch === '{') {
      let j = i + 1
      while (j < len && (raw[j] === ' ' || raw[j] === '\t' || raw[j] === '\r' || raw[j] === '\n')) j += 1
      if ((raw[j] ?? '') === '\\') {
        const mark = raw[j + 1] ?? ''
        if (mark === '*') {
          i = rtfSkipGroup(raw, i)
          continue
        }
        if (/[A-Za-z]/u.test(mark)) {
          let k = j + 1
          while (k < len && /[A-Za-z]/u.test(raw[k] ?? '')) k += 1
          const word = raw.slice(j + 1, k).toLowerCase()
          if (Object.hasOwn(RTF_SKIP_DESTINATIONS, word)) {
            i = rtfSkipGroup(raw, i)
            continue
          }
        }
      }
      i += 1
      continue
    }
    if (ch === '}' || ch === '\r' || ch === '\n') {
      i += 1
      continue
    }
    if (ch === '\\') {
      const next = raw[i + 1] ?? ''
      if (next === '') {
        i += 1
        continue
      }
      if (next === "'") {
        const hex = raw.slice(i + 2, i + 4)
        if (/^[0-9a-fA-F]{2}$/u.test(hex)) {
          pending.push(Number.parseInt(hex, 16))
          i += 4
          continue
        }
        i += 2
        continue
      }
      if (!/[A-Za-z]/u.test(next)) {
        if (next === '\\' || next === '{' || next === '}') {
          flush()
          out.push(next)
        } else if (next === '~') {
          flush()
          out.push(' ')
        } else if (next === '_') {
          flush()
          out.push('-')
        } else if (next === '\r' || next === '\n') {
          flush()
          out.push('\n')
          if (next === '\r' && (raw[i + 2] ?? '') === '\n') i += 1
        }
        i += 2
        continue
      }
      let k = i + 1
      while (k < len && /[A-Za-z]/u.test(raw[k] ?? '')) k += 1
      const word = raw.slice(i + 1, k).toLowerCase()
      let paramText = ''
      if (k < len && ((raw[k] ?? '') === '-' || /[0-9]/u.test(raw[k] ?? ''))) {
        let n = k + ((raw[k] ?? '') === '-' ? 1 : 0)
        while (n < len && /[0-9]/u.test(raw[n] ?? '')) n += 1
        paramText = raw.slice(k, n)
        k = n
      }
      if ((raw[k] ?? '') === ' ') k += 1
      i = k
      const num = paramText === '' ? undefined : Number.parseInt(paramText, 10)
      if (word === 'uc') {
        if (num !== undefined && Number.isFinite(num)) uc = Math.max(0, num)
        continue
      }
      if (word === 'u') {
        flush()
        const rawCode = num !== undefined && Number.isFinite(num) ? num : 0
        const codeUnit = rawCode < 0 ? rawCode + 65536 : rawCode
        out.push(String.fromCharCode(codeUnit))
        i = rtfSkipFallback(raw, i, uc)
        continue
      }
      flush()
      if (word === 'par' || word === 'line' || word === 'sect' || word === 'page' || word === 'row') {
        out.push('\n')
      } else if (word === 'tab') {
        out.push('\t')
      } else if (word === 'emdash') {
        out.push('—')
      } else if (word === 'endash') {
        out.push('–')
      } else if (word === 'bullet') {
        out.push('•')
      } else if (word === 'lquote') {
        out.push('‘')
      } else if (word === 'rquote') {
        out.push('’')
      } else if (word === 'ldblquote') {
        out.push('“')
      } else if (word === 'rdblquote') {
        out.push('”')
      } else if (word === 'bin') {
        if (num !== undefined && num > 0) i += num
      }
      continue
    }
    const code = ch.charCodeAt(0)
    if (code > 127) {
      pending.push(code & 0xff)
      i += 1
      continue
    }
    flush()
    out.push(ch)
    i += 1
  }
  flush()
  return normalizeRtfOutput(out.join(''))
}

// ---------------------------------------------------------------------------
// Subtitles: SRT / VTT / ASS / LRC
// ---------------------------------------------------------------------------

function stripBracedTags(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const open = text.indexOf('{', i)
    if (open === -1) {
      out += text.slice(i)
      break
    }
    if ((text[open + 1] ?? '') !== '\\') {
      out += text.slice(i, open + 1)
      i = open + 1
      continue
    }
    out += text.slice(i, open)
    const close = text.indexOf('}', open + 2)
    if (close === -1) {
      out += text.slice(open)
      break
    }
    i = close + 1
  }
  return out
}

function stripAngleTags(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const lt = text.indexOf('<', i)
    if (lt === -1) {
      out += text.slice(i)
      break
    }
    out += text.slice(i, lt)
    const gt = text.indexOf('>', lt + 1)
    if (gt === -1) {
      out += text.slice(lt)
      break
    }
    i = gt + 1
  }
  return out
}

function cleanSubtitleLine(line: string): string {
  const withoutTags = stripAngleTags(stripBracedTags(line))
  return decodeHtmlEntities(withoutTags).replace(/\s+/gu, ' ').trim()
}

const CJK_CHAR = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/u
const SENTENCE_END = /[.!?。！？…]["'”’」』）)]?$/u

function mergeSubtitleLines(rawLines: readonly string[]): string {
  const deduped: string[] = []
  for (const raw of rawLines) {
    const line = raw.replace(/\s+/gu, ' ').trim()
    if (line === '') continue
    if (deduped[deduped.length - 1] === line) continue
    deduped.push(line)
  }
  const paragraphs: string[] = []
  let current = ''
  for (const line of deduped) {
    if (current === '') {
      current = line
      continue
    }
    const left = current[current.length - 1] ?? ''
    const right = line[0] ?? ''
    const joiner = CJK_CHAR.test(left) || CJK_CHAR.test(right) ? '' : ' '
    current += joiner + line
    if (SENTENCE_END.test(current)) {
      paragraphs.push(current)
      current = ''
    }
  }
  if (current !== '') paragraphs.push(current)
  return paragraphs.join('\n')
}

export function parseSrt(text: string): string {
  const blocks = text.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n').split(/\n{2,}/u)
  const lines: string[] = []
  for (const block of blocks) {
    const blockLines = block.split('\n').map((line) => line.trim()).filter((line) => line !== '')
    if (blockLines.length === 0) continue
    let idx = 0
    if (/^\d+$/u.test(blockLines[0] ?? '')) idx = 1
    if ((blockLines[idx] ?? '').includes('-->')) idx += 1
    for (; idx < blockLines.length; idx += 1) {
      const line = blockLines[idx] ?? ''
      if (line.includes('-->')) continue
      const cleaned = cleanSubtitleLine(line)
      if (cleaned !== '') lines.push(cleaned)
    }
  }
  return mergeSubtitleLines(lines)
}

export function parseVtt(text: string): string {
  const blocks = text.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n').split(/\n{2,}/u)
  const lines: string[] = []
  let firstBlock = true
  for (const block of blocks) {
    const blockLines = block.split('\n').map((line) => line.trim()).filter((line) => line !== '')
    if (blockLines.length === 0) continue
    const first = blockLines[0] ?? ''
    if (firstBlock && /^WEBVTT\b/u.test(first)) {
      firstBlock = false
      if (!blockLines.some((line) => line.includes('-->'))) continue
    }
    firstBlock = false
    if (/^(?:NOTE|STYLE|REGION)\b/u.test(first)) continue
    const tsIndex = blockLines.findIndex((line) => line.includes('-->'))
    if (tsIndex === -1) continue
    for (let i = tsIndex + 1; i < blockLines.length; i += 1) {
      const cleaned = cleanSubtitleLine(blockLines[i] ?? '')
      if (cleaned !== '') lines.push(cleaned)
    }
  }
  return mergeSubtitleLines(lines)
}

function splitFields(value: string, sections: number): string[] {
  if (sections <= 1) return [value]
  const out: string[] = []
  let start = 0
  for (let i = 0; i < value.length && out.length < sections - 1; i += 1) {
    if (value[i] === ',') {
      out.push(value.slice(start, i))
      start = i + 1
    }
  }
  out.push(value.slice(start))
  return out
}

function cleanAssText(raw: string): string[] {
  const cleaned = stripBracedTags(raw)
    .replace(/\\[Nn]/gu, '\n')
    .replace(/\\h/gu, ' ')
  const out: string[] = []
  for (const part of cleaned.split('\n')) {
    const line = cleanSubtitleLine(part)
    if (line !== '') out.push(line)
  }
  return out
}

export function parseAss(text: string): string {
  const lines = text.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n').split('\n')
  const outLines: string[] = []
  let inEvents = false
  let formatFields: string[] = []
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line === '') continue
    if (line.startsWith('[') && line.endsWith(']')) {
      inEvents = line.toLowerCase() === '[events]'
      continue
    }
    if (!inEvents) continue
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trimStart()
    if (key === 'format') {
      formatFields = value.split(',').map((field) => field.trim().toLowerCase())
      continue
    }
    if (key !== 'dialogue') continue
    const sections = formatFields.length > 0 ? formatFields.length : 10
    const fields = splitFields(value, sections)
    const textIndex = formatFields.length > 0 ? formatFields.indexOf('text') : -1
    const textRaw = textIndex >= 0 ? (fields[textIndex] ?? '') : (fields[fields.length - 1] ?? '')
    outLines.push(...cleanAssText(textRaw))
  }
  return mergeSubtitleLines(outLines)
}

export function parseLrc(text: string): string {
  const rawLines = text.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n').split('\n')
  const timed: Array<{ time: number; text: string }> = []
  const plain: string[] = []
  for (const rawLine of rawLines) {
    const line = rawLine.trim()
    if (line === '') continue
    if (/^\[[a-zA-Z]{1,12}:[^\]]*\]$/u.test(line)) continue
    const times: number[] = []
    const withoutTimes = line.replace(
      /\[(?:(\d{1,3}):)?(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/gu,
      (
        match,
        hoursRaw: string | undefined,
        minRaw: string,
        secRaw: string,
        fracRaw: string | undefined
      ) => {
        const min = Number.parseInt(minRaw, 10)
        const sec = Number.parseInt(secRaw, 10)
        if (!Number.isFinite(min) || !Number.isFinite(sec)) return match
        let frac = 0
        if (fracRaw !== undefined && fracRaw !== '') {
          frac = Number.parseInt(fracRaw.padEnd(3, '0').slice(0, 3), 10) / 1000
        }
        const hours = hoursRaw === undefined ? 0 : Number.parseInt(hoursRaw, 10)
        times.push((Number.isFinite(hours) ? hours : 0) * 3600 + min * 60 + sec + frac)
        return ''
      }
    )
    const cleaned = cleanSubtitleLine(withoutTimes)
    if (times.length > 0) {
      if (cleaned === '') continue
      for (const time of times) timed.push({ time, text: cleaned })
    } else if (cleaned !== '') {
      plain.push(cleaned)
    }
  }
  if (timed.length === 0) return mergeSubtitleLines(plain)
  timed.sort((left, right) => left.time - right.time)
  return mergeSubtitleLines(timed.map((entry) => entry.text))
}
