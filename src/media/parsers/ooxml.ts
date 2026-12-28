/**
 * Modern ZIP+XML Office parsers (DOCX, XLSX, PPTX, XMind) powered by streaming `saxes`.
 * Reuses `readZipDirectory` / `extractZipEntry` Zip-Bomb & Zip-Slip guards from `security.ts`.
 */
import type { SaxesTagPlain } from 'saxes'
import {
  decodeTextBytes,
  extractZipEntry,
  mimeForExtension,
  readZipDirectory,
  SecurityError
} from '../../infra/security.ts'
import type { KbParseJob, ParsedDocument } from '../../types.ts'
import { isRecord } from '../../infra/unknown.ts'
import {
  boundedTableRows,
  finishTextDocument,
  MAX_ZIP_TOTAL_EXTRACTED_BYTES,
  resolveExt,
  rowsToMarkdownTable,
  SHEET_MAX_CELLS,
  SHEET_MAX_COLUMNS,
  SHEET_MAX_ROWS
} from './shared.ts'
import { extractXmlTags, localName, runBoundedSaxes } from './xml.ts'

function attrValue(attrs: Readonly<Record<string, string>>, targetLocal: string): string | undefined {
  const lower = targetLocal.toLowerCase()
  for (const [key, value] of Object.entries(attrs)) {
    if (localName(key) === lower) return value
  }
  return undefined
}

// ---- DOCX -----------------------------------------------------------------

interface DocxParagraph {
  runs: string[]
  headingLevel: number | undefined
}

interface DocxTable {
  rows: string[][]
  currentRow: string[] | undefined
  currentCellParagraphs: string[] | undefined
  currentCellBareRuns: string[] | undefined
}

function docxText(xml: string): string {
  const lines: string[] = []
  const tables: DocxTable[] = []
  let skipDepth = 0
  let inText = false
  let paragraph: DocxParagraph | undefined

  const finishParagraph = (): void => {
    if (paragraph === undefined) return
    const text = paragraph.runs.join('').replace(/[ \t]+/gu, ' ').trim()
    const level = paragraph.headingLevel
    paragraph = undefined
    if (text === '') return
    const activeTable = tables[tables.length - 1]
    if (activeTable !== undefined) {
      if (activeTable.currentCellParagraphs !== undefined) {
        activeTable.currentCellParagraphs.push(text)
      }
      return
    }
    if (level === undefined) lines.push(text)
    else lines.push('', `${'#'.repeat(level)} ${text}`, '')
  }

  runBoundedSaxes(
    xml,
    {
      onOpenTag(tag: SaxesTagPlain) {
      const name = tag.name.toLowerCase()
      if (skipDepth > 0) {
        skipDepth += 1
        return
      }
      if (name === 'w:del' || name === 'w:deltext' || name === 'w:instrtext') {
        skipDepth = 1
        return
      }
      if (name === 'w:tbl') {
        tables.push({ rows: [], currentRow: undefined, currentCellParagraphs: undefined, currentCellBareRuns: undefined })
        return
      }
      const activeTable = tables[tables.length - 1]
      if (activeTable !== undefined) {
        if (name === 'w:tr') {
          activeTable.currentRow = []
          return
        }
        if (name === 'w:tc') {
          if (activeTable.currentRow === undefined) activeTable.currentRow = []
          activeTable.currentCellParagraphs = []
          activeTable.currentCellBareRuns = []
          return
        }
      }
      if (name === 'w:p') {
        paragraph = { runs: [], headingLevel: undefined }
        return
      }
      if (name === 'w:t') {
        inText = true
        return
      }
      if (paragraph === undefined) {
        if (activeTable?.currentCellBareRuns !== undefined) {
          if (name === 'w:tab') activeTable.currentCellBareRuns.push('\t')
          else if (name === 'w:br' || name === 'w:cr') activeTable.currentCellBareRuns.push('\n')
        }
        return
      }
      if (name === 'w:tab') {
        paragraph.runs.push('\t')
      } else if (name === 'w:br' || name === 'w:cr') {
        paragraph.runs.push('\n')
      } else if (name === 'w:pstyle' && paragraph.headingLevel === undefined) {
        const val = (attrValue(tag.attributes, 'val') ?? '').trim()
        const match = /^heading\s*([1-6])$/iu.exec(val)
        if (match !== null) paragraph.headingLevel = Number(match[1])
      } else if (name === 'w:outlinelvl' && paragraph.headingLevel === undefined) {
        const val = Number((attrValue(tag.attributes, 'val') ?? '').trim())
        if (Number.isInteger(val) && val >= 0 && val <= 5) paragraph.headingLevel = val + 1
      }
    },
    onText(text: string) {
      if (skipDepth > 0 || !inText) return
      if (paragraph !== undefined) {
        paragraph.runs.push(text)
        return
      }
      const activeTable = tables[tables.length - 1]
      if (activeTable?.currentCellBareRuns !== undefined) {
        activeTable.currentCellBareRuns.push(text)
      }
    },
    onCloseTag(tag: SaxesTagPlain) {
      const name = tag.name.toLowerCase()
      if (skipDepth > 0) {
        skipDepth -= 1
        return
      }
      if (name === 'w:t') {
        inText = false
        return
      }
      if (name === 'w:p') {
        finishParagraph()
        return
      }
      const activeTable = tables[tables.length - 1]
      if (activeTable === undefined) return
      if (name === 'w:tc') {
        const paraText = (activeTable.currentCellParagraphs ?? []).join(' ').trim()
        const bareText = (activeTable.currentCellBareRuns ?? []).join('').replace(/[ \t]+/gu, ' ').trim()
        const cellText = paraText !== '' ? paraText : bareText
        activeTable.currentCellParagraphs = undefined
        activeTable.currentCellBareRuns = undefined
        if (activeTable.currentRow === undefined) activeTable.currentRow = []
        activeTable.currentRow.push(cellText)
      } else if (name === 'w:tr') {
        if (activeTable.currentRow !== undefined && activeTable.currentRow.length > 0) {
          activeTable.rows.push(activeTable.currentRow)
        }
        activeTable.currentRow = undefined
      } else if (name === 'w:tbl') {
        tables.pop()
        const markdown = rowsToMarkdownTable(boundedTableRows(activeTable.rows, SHEET_MAX_CELLS))
        if (markdown !== '') {
          const outer = tables[tables.length - 1]
          if (outer?.currentCellParagraphs !== undefined) {
            outer.currentCellParagraphs.push(markdown.replace(/\n+/gu, ' '))
          } else {
            lines.push('', markdown, '')
          }
        }
      }
    }
    },
    { onLimit: 'stop' }
  )

  return lines
    .join('\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/gu, ''))
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

// ---- XLSX -----------------------------------------------------------------

function xlsxSharedStrings(xml: string): string[] {
  const values: string[] = []
  let inSi = false
  let rphDepth = 0
  let inT = false
  let chunks: string[] = []

  runBoundedSaxes(
    xml,
    {
      onOpenTag(tag: SaxesTagPlain) {
      const name = localName(tag.name)
      if (rphDepth > 0) {
        rphDepth += 1
        return
      }
      if (name === 'rph') {
        rphDepth = 1
        return
      }
      if (name === 'si') {
        inSi = true
        chunks = []
      } else if (inSi && name === 't') {
        inT = true
      }
    },
    onText(text: string) {
      if (inSi && inT && rphDepth === 0) chunks.push(text)
    },
    onCloseTag(tag: SaxesTagPlain) {
      const name = localName(tag.name)
      if (rphDepth > 0) {
        rphDepth -= 1
        return
      }
      if (name === 't') {
        inT = false
      } else if (name === 'si' && inSi) {
        inSi = false
        values.push(chunks.join('').trim())
        chunks = []
      }
    }
    },
    { onLimit: 'stop' }
  )
  return values
}

function xlsxColumnIndex(ref: string | undefined): number | undefined {
  if (ref === undefined) return undefined
  const letters = /^([A-Za-z]+)/u.exec(ref)?.[1]
  if (letters === undefined || letters.length > 3) return undefined
  let index = 0
  for (let offset = 0; offset < letters.length; offset += 1) {
    const code = letters.charCodeAt(offset)
    const upper = code >= 0x61 && code <= 0x7a ? code - 0x20 : code
    if (upper < 0x41 || upper > 0x5a) return undefined
    index = index * 26 + (upper - 0x40)
    if (index > 16384) return undefined
  }
  return index - 1
}

function xlsxSheetRows(xml: string, shared: readonly string[]): string[][] {
  const rows: string[][] = []
  let processedRows = 0
  let totalCells = 0
  let slotBudget = 0
  let rowValues: Map<number, string> | undefined
  let nextCol = 0
  let cellCol = -1
  let cellType = ''
  let cellTextTag: 'v' | 't' | undefined
  let cellBuf: string[] = []
  let skipRow = false

  runBoundedSaxes(
    xml,
    {
      onOpenTag(tag: SaxesTagPlain) {
      const name = localName(tag.name)
      if (name === 'row') {
        if (processedRows >= SHEET_MAX_ROWS || totalCells >= SHEET_MAX_CELLS || rows.length >= SHEET_MAX_ROWS) {
          skipRow = true
          return
        }
        skipRow = false
        processedRows += 1
        rowValues = new Map<number, string>()
        nextCol = 0
        return
      }
      if (skipRow || rowValues === undefined) return
      if (name === 'c') {
        cellCol = -1
        cellType = ''
        cellTextTag = undefined
        cellBuf = []
        if (totalCells >= SHEET_MAX_CELLS) return
        const colRef = attrValue(tag.attributes, 'r')
        let colIndex: number
        if (colRef === undefined || colRef === '') {
          colIndex = nextCol
        } else {
          const parsed = xlsxColumnIndex(colRef)
          if (parsed === undefined || parsed < 0 || parsed >= SHEET_MAX_COLUMNS) return
          colIndex = parsed
        }
        if (colIndex < 0 || colIndex >= SHEET_MAX_COLUMNS) return
        cellCol = colIndex
        nextCol = Math.min(colIndex + 1, SHEET_MAX_COLUMNS)
        cellType = attrValue(tag.attributes, 't') ?? ''
        return
      }
      if (cellCol === -1) return
      if (cellType === 'inlineStr' && name === 't') {
        cellTextTag = 't'
      } else if (cellType !== 'inlineStr' && name === 'v') {
        cellTextTag = 'v'
      }
    },
    onText(text: string) {
      if (cellTextTag !== undefined && cellCol !== -1) cellBuf.push(text)
    },
    onCloseTag(tag: SaxesTagPlain) {
      const name = localName(tag.name)
      if (name === 't' && cellTextTag === 't') {
        cellTextTag = undefined
        return
      }
      if (name === 'v' && cellTextTag === 'v') {
        cellTextTag = undefined
        return
      }
      if (name === 'c') {
        if (cellCol !== -1 && rowValues !== undefined) {
          const raw = cellBuf.join('').trim()
          let value = ''
          if (cellType === 's') {
            const index = Number(raw)
            value = raw !== '' && Number.isInteger(index) && index >= 0 ? (shared[index] ?? '') : ''
          } else {
            value = raw.replace(/\n/gu, ' ')
          }
          if (value !== '') {
            rowValues.set(cellCol, value)
            totalCells += 1
          }
        }
        cellCol = -1
        cellTextTag = undefined
        cellBuf = []
        return
      }
      if (name === 'row' && !skipRow && rowValues !== undefined) {
        if (rowValues.size > 0) {
          let rowWidth = 0
          for (const col of rowValues.keys()) {
            if (col + 1 > rowWidth) rowWidth = col + 1
          }
          if (slotBudget + rowWidth <= SHEET_MAX_CELLS) {
            const row: string[] = []
            for (let col = 0; col < rowWidth; col += 1) row.push(rowValues.get(col) ?? '')
            rows.push(row)
            slotBudget += rowWidth
          }
        }
        rowValues = undefined
      }
    }
    },
    { onLimit: 'stop' }
  )
  return rows
}

interface XlsxSheetRef {
  path: string
  name: string
}

function normalizeXlsxTarget(target: string): string {
  const normalized = target.replace(/\\/gu, '/')
  if (normalized.startsWith('/')) return normalized.replace(/^\/+/u, '').toLowerCase()
  const segments = ['xl', ...normalized.split('/')]
  const resolved: string[] = []
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      resolved.pop()
      continue
    }
    resolved.push(segment)
  }
  return resolved.join('/').toLowerCase()
}

function xlsxFallbackSheetName(path: string): string {
  const match = /sheet(\d+)\.xml$/u.exec(path)
  return match === null ? path : `Sheet${match[1]}`
}

function xlsxSheetRefs(workbookXml: string, relsXml: string): XlsxSheetRef[] {
  const targetsByRid = new Map<string, string>()
  runBoundedSaxes(relsXml, {
    onOpenTag(tag: SaxesTagPlain) {
      if (localName(tag.name) !== 'relationship') return
      const id = attrValue(tag.attributes, 'id')
      const target = attrValue(tag.attributes, 'target')
      if (id !== undefined && target !== undefined) targetsByRid.set(id, normalizeXlsxTarget(target))
    }
  })
  const refs: XlsxSheetRef[] = []
  runBoundedSaxes(workbookXml, {
    onOpenTag(tag: SaxesTagPlain) {
      if (localName(tag.name) !== 'sheet') return
      const name = (attrValue(tag.attributes, 'name') ?? '').trim()
      const rid = attrValue(tag.attributes, 'id')
      const target = rid === undefined ? undefined : targetsByRid.get(rid)
      if (target !== undefined) refs.push({ path: target, name: name || xlsxFallbackSheetName(target) })
    }
  })
  return refs
}

// ---- PPTX -----------------------------------------------------------------

function pptxText(xml: string): string {
  const chunks: string[] = []
  runBoundedSaxes(
    xml,
    {
      onOpenTag(tag: SaxesTagPlain) {
      if (tag.name.toLowerCase() === 'a:br') chunks.push('\n')
    },
    onText(text: string) {
      chunks.push(text)
    },
    onCloseTag(tag: SaxesTagPlain) {
      if (tag.name.toLowerCase() === 'a:p') chunks.push('\n')
    }
    },
    { onLimit: 'stop' }
  )
  return chunks
    .join('')
    .replace(/[ \t]+/gu, ' ')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

function normalizePptxTarget(target: string): string {
  const normalized = target.replace(/\\/gu, '/')
  const segments = normalized.startsWith('/')
    ? normalized.replace(/^\/+/u, '').split('/')
    : ['ppt', 'slides', ...normalized.split('/')]
  const resolved: string[] = []
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      resolved.pop()
      continue
    }
    resolved.push(segment)
  }
  return resolved.join('/').toLowerCase()
}

function findPptxNotesTarget(relsXml: string, wanted: ReadonlyMap<string, Uint8Array>): string | undefined {
  let found: string | undefined
  runBoundedSaxes(relsXml, {
    onOpenTag(tag: SaxesTagPlain) {
      if (found !== undefined || localName(tag.name) !== 'relationship') return
      const type = attrValue(tag.attributes, 'type') ?? ''
      if (!/notesslide/iu.test(type)) return
      const target = attrValue(tag.attributes, 'target')
      if (target === undefined) return
      const resolved = normalizePptxTarget(target)
      if (wanted.has(resolved)) found = resolved
    }
  })
  return found
}

// ---- XMind ----------------------------------------------------------------

function collectXmindStrings(value: unknown, out: string[], depth: number): void {
  if (depth > 12) return
  if (typeof value === 'string') {
    const text = value.trim()
    if (text !== '') out.push(text)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectXmindStrings(item, out, depth + 1)
    return
  }
  if (!isRecord(value)) return
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'title' || key === 'notes' || key === 'plain' || key === 'content') {
      collectXmindStrings(entry, out, depth + 1)
    } else if (
      key === 'children' ||
      key === 'attached' ||
      key === 'topic' ||
      key === 'rootTopic' ||
      key === 'sheet' ||
      key === 'sheets'
    ) {
      collectXmindStrings(entry, out, depth + 1)
    }
  }
}

function isRelevantZipEntry(ext: string, name: string): boolean {
  if (ext === 'docx') return name === 'word/document.xml' || /^word\/(?:header|footer)\d*\.xml$/u.test(name)
  if (ext === 'xlsx') {
    return (
      name === 'xl/workbook.xml' ||
      name === 'xl/_rels/workbook.xml.rels' ||
      name === 'xl/sharedstrings.xml' ||
      /^xl\/worksheets\/sheet\d+\.xml$/u.test(name)
    )
  }
  if (ext === 'pptx') {
    return (
      /^ppt\/slides\/slide\d+\.xml$/u.test(name) ||
      /^ppt\/notesslides\/notesslide\d+\.xml$/u.test(name) ||
      /^ppt\/slides\/_rels\/slide\d+\.xml\.rels$/u.test(name)
    )
  }
  if (ext === 'xmind') return name === 'content.json' || name === 'content.xml' || name === 'manifest.json'
  return false
}

export function parseZipOffice(job: KbParseJob): ParsedDocument {
  const ext = resolveExt(job)
  const mime = job.mime || mimeForExtension(ext)
  const archive = readZipDirectory(job.bytes)
  const wanted = new Map<string, Uint8Array>()
  let actualBytes = 0
  for (const entry of archive.entries) {
    if (entry.isDirectory) continue
    const name = entry.name.toLowerCase()
    if (!isRelevantZipEntry(ext, name)) continue
    const data = extractZipEntry(job.bytes, entry)
    actualBytes += data.byteLength
    if (actualBytes > MAX_ZIP_TOTAL_EXTRACTED_BYTES) {
      throw new SecurityError('ZIP_BOMB', 'zip uncompressed size exceeds limit')
    }
    wanted.set(name, data)
  }

  let content = ''
  if (ext === 'docx') {
    const sections: string[] = []
    const headerNames = [...wanted.keys()]
      .filter((name) => /^word\/header\d*\.xml$/u.test(name))
      .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
    const footerNames = [...wanted.keys()]
      .filter((name) => /^word\/footer\d*\.xml$/u.test(name))
      .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
    for (const name of headerNames) {
      const data = wanted.get(name)
      if (data !== undefined) sections.push(docxText(decodeTextBytes(data)))
    }
    const documentXml = wanted.get('word/document.xml')
    if (documentXml !== undefined) sections.push(docxText(decodeTextBytes(documentXml)))
    for (const name of footerNames) {
      const data = wanted.get(name)
      if (data !== undefined) sections.push(docxText(decodeTextBytes(data)))
    }
    content = sections.filter((section) => section !== '').join('\n\n')
  } else if (ext === 'xlsx') {
    const sharedBytes = wanted.get('xl/sharedstrings.xml')
    const shared = sharedBytes === undefined ? [] : xlsxSharedStrings(decodeTextBytes(sharedBytes))
    const workbookBytes = wanted.get('xl/workbook.xml')
    const relsBytes = wanted.get('xl/_rels/workbook.xml.rels')
    const refs =
      workbookBytes !== undefined && relsBytes !== undefined
        ? xlsxSheetRefs(decodeTextBytes(workbookBytes), decodeTextBytes(relsBytes))
        : []
    const ordered: { name: string; path: string; data: Uint8Array }[] = []
    const used = new Set<string>()
    for (const ref of refs) {
      const data = wanted.get(ref.path)
      if (data === undefined) continue
      used.add(ref.path)
      ordered.push({ name: ref.name, path: ref.path, data })
    }
    const fallback = [...wanted.entries()]
      .filter(([path]) => /^xl\/worksheets\/sheet\d+\.xml$/u.test(path) && !used.has(path))
      .sort(([left], [right]) => left.localeCompare(right, undefined, { numeric: true }))
    for (const [path, data] of fallback) {
      ordered.push({ name: xlsxFallbackSheetName(path), path, data })
    }
    const sections: string[] = []
    for (const sheet of ordered) {
      const table = rowsToMarkdownTable(
        boundedTableRows(xlsxSheetRows(decodeTextBytes(sheet.data), shared), SHEET_MAX_CELLS)
      )
      if (table !== '') sections.push(`## ${sheet.name}\n\n${table}`)
    }
    content = sections.join('\n\n')
  } else if (ext === 'pptx') {
    const slideEntries = [...wanted.entries()]
      .filter(([name]) => /^ppt\/slides\/slide\d+\.xml$/u.test(name))
      .sort(([left], [right]) => left.localeCompare(right, undefined, { numeric: true }))
    const slides: string[] = []
    for (const [slidePath, slideData] of slideEntries) {
      const slideNumber = /slide(\d+)\.xml$/u.exec(slidePath)?.[1] ?? ''
      const slideText = pptxText(decodeTextBytes(slideData))
      let notesPath: string | undefined
      const relsData = wanted.get(`ppt/slides/_rels/slide${slideNumber}.xml.rels`)
      if (relsData !== undefined) {
        notesPath = findPptxNotesTarget(decodeTextBytes(relsData), wanted)
      }
      if (notesPath === undefined) {
        const numericNotes = `ppt/notesslides/notesslide${slideNumber}.xml`
        if (wanted.has(numericNotes)) notesPath = numericNotes
      }
      let notesText = ''
      if (notesPath !== undefined) {
        const notesData = wanted.get(notesPath)
        if (notesData !== undefined) notesText = pptxText(decodeTextBytes(notesData))
      }
      const parts: string[] = []
      if (slideText !== '') parts.push(slideText)
      if (notesText !== '') parts.push(`### 备注\n${notesText}`)
      if (parts.length > 0) slides.push(parts.join('\n\n'))
    }
    content = slides.join('\n\n')
  } else if (ext === 'xmind') {
    const jsonBytes = wanted.get('content.json')
    if (jsonBytes !== undefined) {
      const parsed: unknown = JSON.parse(decodeTextBytes(jsonBytes))
      const out: string[] = []
      collectXmindStrings(parsed, out, 0)
      content = out.join('\n')
    } else {
      const xmlBytes = wanted.get('content.xml')
      if (xmlBytes !== undefined) content = extractXmlTags(decodeTextBytes(xmlBytes), ['title', 'plain', 'content'])
    }
  }

  return finishTextDocument(content, mime, ext)
}
