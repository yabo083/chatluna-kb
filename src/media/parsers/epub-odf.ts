/**
 * EPUB, ODF (ODT / ODS / ODP), FreeMind (.mm) and OPML parsers backed by `saxes` and `htmlparser2`.
 */
import { decodeTextBytes, SecurityError } from '../../infra/security.ts'
import { htmlToText } from './html.ts'
import { dirnameOf, openZip, resolveZipPath, safeDecodeUriComponent } from './shared.ts'
import type { ZipReader } from './shared.ts'
import { findNode, findNodes, nodeAttr, parseXml } from './xml.ts'
import type { XmlNode } from './xml.ts'

// ---------------------------------------------------------------------------
// EPUB
// ---------------------------------------------------------------------------

const FONT_OBFUSCATION_ALGORITHMS: Readonly<Record<string, true>> = {
  'http://www.idpf.org/2008/embedding': true,
  'http://ns.adobe.com/pdf/enc#rc': true
}

const FONT_MEDIA_TYPES: Readonly<Record<string, true>> = {
  'application/font-woff': true,
  'application/font-woff2': true,
  'application/font-sfnt': true,
  'application/x-font-ttf': true,
  'application/x-font-opentype': true,
  'application/x-font-woff': true,
  'application/vnd.ms-opentype': true
}

function isFontMediaType(mediaType: string): boolean {
  return mediaType.startsWith('font/') || FONT_MEDIA_TYPES[mediaType] === true
}

function hasFontExtension(path: string): boolean {
  return path.endsWith('.otf') || path.endsWith('.ttf') || path.endsWith('.woff') || path.endsWith('.woff2')
}

function encryptionTargetPaths(rawUri: string): string[] {
  const withoutFragment = (rawUri.split('#')[0] ?? '').split('?')[0] ?? ''
  if (withoutFragment === '') return []
  const decoded = safeDecodeUriComponent(withoutFragment).replace(/\\/gu, '/')
  const candidates: string[] = []
  for (const base of ['', 'META-INF']) {
    const resolved = resolveZipPath(base, decoded)
    if (resolved === undefined) continue
    const lower = resolved.toLowerCase()
    if (!candidates.includes(lower)) candidates.push(lower)
  }
  return candidates
}

function assertNoEpubEncryption(zip: ZipReader, fontPaths: ReadonlySet<string>): void {
  const encrypted = zip.read('META-INF/encryption.xml')
  if (encrypted === undefined) return
  const root = parseXml(decodeTextBytes(encrypted), { strict: true })
  if (root === undefined) {
    if (encrypted.byteLength > 0) {
      throw new SecurityError('EPUB_ENCRYPTED', 'EPUB encryption.xml is malformed and cannot be verified')
    }
    return
  }
  for (const data of findNodes(root, 'encrypteddata')) {
    const method = findNode(data, 'encryptionmethod')
    const algorithm = (method === undefined ? '' : nodeAttr(method, 'algorithm')).trim().toLowerCase()
    const cipherRef = findNode(data, 'cipherreference')
    const rawUri = cipherRef === undefined ? '' : nodeAttr(cipherRef, 'uri').trim()
    const targets = encryptionTargetPaths(rawUri)
    const allowedAlgorithm = algorithm !== '' && Object.hasOwn(FONT_OBFUSCATION_ALGORITHMS, algorithm)
    const fontResource = targets.some((path) => fontPaths.has(path) || hasFontExtension(path))
    if (allowedAlgorithm && fontResource) continue
    throw new SecurityError('EPUB_ENCRYPTED', 'EPUB is encrypted (DRM) and cannot be parsed')
  }
}

export function parseEpub(bytes: Uint8Array): string {
  const zip = openZip(bytes)
  let opfPath: string | undefined
  const containerBytes = zip.read('META-INF/container.xml')
  if (containerBytes !== undefined) {
    const container = parseXml(decodeTextBytes(containerBytes))
    if (container !== undefined) {
      const rootfile = findNode(container, 'rootfile')
      const fullPath = rootfile === undefined ? '' : nodeAttr(rootfile, 'full-path').trim()
      if (fullPath !== '') opfPath = resolveZipPath('', fullPath)
    }
  }
  let spinePaths: string[] = []
  const fontPaths = new Set<string>()
  if (opfPath !== undefined) {
    const opfBytes = zip.read(opfPath)
    if (opfBytes !== undefined) {
      const opf = parseXml(decodeTextBytes(opfBytes))
      if (opf !== undefined) {
        const baseDir = dirnameOf(opfPath)
        const manifest = new Map<string, string>()
        for (const item of findNodes(opf, 'item')) {
          const id = nodeAttr(item, 'id').trim()
          const href = nodeAttr(item, 'href').trim()
          if (href === '') continue
          const resolved = resolveZipPath(baseDir, href)
          if (resolved === undefined) continue
          if (id !== '') manifest.set(id, resolved)
          const mediaType = nodeAttr(item, 'media-type').trim().toLowerCase()
          if (isFontMediaType(mediaType)) fontPaths.add(resolved.toLowerCase())
        }
        for (const itemref of findNodes(opf, 'itemref')) {
          const idref = nodeAttr(itemref, 'idref').trim()
          const path = idref === '' ? undefined : manifest.get(idref)
          if (path !== undefined) spinePaths.push(path)
        }
      }
    }
  }
  assertNoEpubEncryption(zip, fontPaths)
  if (spinePaths.length === 0) {
    spinePaths = zip.names().filter((name) => name.endsWith('.xhtml') || name.endsWith('.html')).sort()
  }
  const sections: string[] = []
  for (const path of spinePaths) {
    const data = zip.read(path)
    if (data === undefined) continue
    const text = htmlToText(decodeTextBytes(data), { preserveHeader: true })
    if (text !== '') sections.push(text)
  }
  if (sections.length === 0) {
    for (const name of zip.names().filter((entry) => entry.endsWith('.xhtml') || entry.endsWith('.html')).sort()) {
      if (spinePaths.includes(name)) continue
      const data = zip.read(name)
      if (data === undefined) continue
      const text = htmlToText(decodeTextBytes(data), { preserveHeader: true })
      if (text !== '') sections.push(text)
    }
  }
  return sections.join('\n\n')
}

// ---------------------------------------------------------------------------
// ODF: ODT / ODS / ODP
// ---------------------------------------------------------------------------

function assertNoOdfEncryption(zip: ZipReader): void {
  const manifest = zip.read('META-INF/manifest.xml')
  if (manifest === undefined) return
  const text = decodeTextBytes(manifest)
  if (/encryption-data/iu.test(text)) {
    throw new SecurityError('OFFICE_ENCRYPTED', 'encrypted Office document is not supported')
  }
}

function cleanOdfBlock(text: string): string {
  return text
    .replace(/\r\n?/gu, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/gu, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

function odfInline(node: XmlNode): string {
  let out = ''
  for (const child of node.children) {
    if (typeof child === 'string') {
      out += child
      continue
    }
    switch (child.name) {
      case 's': {
        const count = Number.parseInt(nodeAttr(child, 'c'), 10)
        out += ' '.repeat(Number.isFinite(count) && count > 0 ? Math.min(count, 20) : 1)
        break
      }
      case 'tab':
        out += '\t'
        break
      case 'line-break':
        out += '\n'
        break
      case 'note':
      case 'annotation':
        break
      default:
        out += odfInline(child)
    }
  }
  return out
}

function pushOdfHeading(node: XmlNode, out: string[]): void {
  const text = cleanOdfBlock(odfInline(node)).replace(/\n+/gu, ' ')
  if (text === '') return
  const rawLevel = Number.parseInt(nodeAttr(node, 'outline-level'), 10)
  const level = Number.isFinite(rawLevel) ? Math.min(6, Math.max(1, rawLevel)) : 1
  out.push(`${'#'.repeat(level)} ${text}`)
}

function renderOdfList(node: XmlNode, out: string[], depth: number): void {
  const indent = '  '.repeat(Math.min(depth, 12))
  for (const child of node.children) {
    if (typeof child === 'string') continue
    if (child.name === 'list') {
      renderOdfList(child, out, depth + 1)
      continue
    }
    if (child.name !== 'list-item') {
      const lines: string[] = []
      renderOdtNode(child, lines, depth + 1)
      out.push(...lines)
      continue
    }
    const itemLines: string[] = []
    const flushItem = (): void => {
      const lines = itemLines.splice(0)
      for (let idx = 0; idx < lines.length; idx += 1) {
        out.push(idx === 0 ? `${indent}- ${lines[idx]}` : `${indent}  ${lines[idx]}`)
      }
    }
    for (const itemChild of child.children) {
      if (typeof itemChild === 'string') continue
      if (itemChild.name === 'list') {
        flushItem()
        renderOdfList(itemChild, out, depth + 1)
        continue
      }
      renderOdtNode(itemChild, itemLines, depth + 1)
    }
    flushItem()
  }
}

function collectOdfRows(node: XmlNode, out: XmlNode[]): void {
  for (const child of node.children) {
    if (typeof child === 'string') continue
    if (child.name === 'table-row') {
      out.push(child)
      continue
    }
    if (child.name === 'table' || child.name === 'table-cell' || child.name === 'covered-table-cell') continue
    collectOdfRows(child, out)
  }
}

function collectRowCells(row: XmlNode): XmlNode[] {
  const cells: XmlNode[] = []
  for (const child of row.children) {
    if (typeof child === 'string') continue
    if (child.name === 'table-cell' || child.name === 'covered-table-cell') cells.push(child)
  }
  return cells
}

function renderOdtNode(node: XmlNode, out: string[], listDepth: number): void {
  switch (node.name) {
    case 'h':
      pushOdfHeading(node, out)
      return
    case 'p': {
      const text = cleanOdfBlock(odfInline(node))
      if (text === '') return
      for (const line of text.split('\n')) {
        if (line !== '') out.push(line)
      }
      return
    }
    case 'list':
      renderOdfList(node, out, listDepth)
      return
    case 'table':
      renderOdfTable(node, out, ' | ')
      return
    case 'note':
    case 'annotation':
      return
    default:
      for (const child of node.children) {
        if (typeof child !== 'string') renderOdtNode(child, out, listDepth)
      }
  }
}

function odfCellText(cell: XmlNode): string {
  const lines: string[] = []
  renderOdtNode(cell, lines, 0)
  const joined = lines.map((line) => line.trim()).filter((line) => line !== '').join(' ')
  if (joined !== '') return joined
  for (const key of ['string-value', 'value', 'date-value', 'boolean-value', 'time-value']) {
    const value = nodeAttr(cell, key).trim()
    if (value !== '') return value
  }
  return ''
}

function renderOdfTable(table: XmlNode, out: string[], separator: string): void {
  const rows: XmlNode[] = []
  collectOdfRows(table, rows)
  for (const row of rows) {
    const cells = collectRowCells(row).map((cell) => odfCellText(cell))
    while (cells.length > 0 && (cells[cells.length - 1] ?? '') === '') cells.pop()
    if (cells.length === 0) continue
    out.push(cells.join(separator))
  }
}

function renderOdsContent(root: XmlNode): string {
  const section = findNode(root, 'spreadsheet') ?? root
  const out: string[] = []
  let sheetIndex = 0
  for (const child of section.children) {
    if (typeof child === 'string' || child.name !== 'table') continue
    sheetIndex += 1
    const rows: string[] = []
    const tableRows: XmlNode[] = []
    collectOdfRows(child, tableRows)
    for (const row of tableRows) {
      const cells = collectRowCells(row).map((cell) => odfCellText(cell))
      while (cells.length > 0 && (cells[cells.length - 1] ?? '') === '') cells.pop()
      if (cells.length === 0) continue
      rows.push(cells.join('\t'))
    }
    if (rows.length === 0) continue
    const name = nodeAttr(child, 'name').trim() || `Sheet ${sheetIndex}`
    if (out.length > 0) out.push('')
    out.push(`## ${name}`)
    out.push(...rows)
  }
  return out.join('\n')
}

function collectOdpNotes(node: XmlNode, out: string[]): void {
  for (const child of node.children) {
    if (typeof child === 'string') continue
    if (child.name === 'notes') continue
    if (child.name === 'h' || child.name === 'p' || child.name === 'list' || child.name === 'table') {
      renderOdtNode(child, out, 0)
      continue
    }
    collectOdpNotes(child, out)
  }
}

function renderOdpContent(root: XmlNode): string {
  const section = findNode(root, 'presentation') ?? root
  let pages: XmlNode[] = []
  for (const child of section.children) {
    if (typeof child !== 'string' && child.name === 'page') pages.push(child)
  }
  if (pages.length === 0) pages = findNodes(section, 'page')
  const out: string[] = []
  pages.forEach((page, index) => {
    const contentLines: string[] = []
    const notesLines: string[] = []
    const visit = (node: XmlNode): void => {
      for (const child of node.children) {
        if (typeof child === 'string') continue
        if (child.name === 'notes') {
          collectOdpNotes(child, notesLines)
          continue
        }
        if (child.name === 'h' || child.name === 'p' || child.name === 'list' || child.name === 'table') {
          renderOdtNode(child, contentLines, 0)
          continue
        }
        visit(child)
      }
    }
    visit(page)
    if (contentLines.length === 0 && notesLines.length === 0) return
    const pageName = nodeAttr(page, 'name').trim() || `Slide ${index + 1}`
    if (out.length > 0) out.push('')
    out.push(`## ${pageName}`)
    out.push(...contentLines)
    if (notesLines.length > 0) {
      out.push('### Notes')
      out.push(...notesLines)
    }
  })
  return out.join('\n')
}

export function parseOdf(bytes: Uint8Array, ext: string): string {
  const zip = openZip(bytes)
  assertNoOdfEncryption(zip)
  const contentBytes = zip.read('content.xml')
  if (contentBytes === undefined) return ''
  const root = parseXml(decodeTextBytes(contentBytes))
  if (root === undefined) return ''
  if (ext === 'ods') return renderOdsContent(root)
  if (ext === 'odp') return renderOdpContent(root)
  const section = findNode(root, 'text') ?? root
  const lines: string[] = []
  renderOdtNode(section, lines, 0)
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// FreeMind (.mm) and OPML outlines
// ---------------------------------------------------------------------------

function outlineLabel(node: XmlNode, allowTitle: boolean): string {
  const text = nodeAttr(node, 'text').replace(/\s+/gu, ' ').trim()
  if (text !== '') return text
  if (!allowTitle) return ''
  return (nodeAttr(node, 'title') || nodeAttr(node, '_title')).replace(/\s+/gu, ' ').trim()
}

function renderOutline(node: XmlNode, depth: number, out: string[], tag: string, allowTitle: boolean): void {
  const label = outlineLabel(node, allowTitle)
  if (label !== '') out.push(`${'  '.repeat(Math.min(depth, 32))}- ${label}`)
  for (const child of node.children) {
    if (typeof child !== 'string' && child.name === tag) {
      renderOutline(child, depth + 1, out, tag, allowTitle)
    }
  }
}

export function parseOutlineBytes(bytes: Uint8Array, kind: 'mm' | 'opml'): string {
  const root = parseXml(decodeTextBytes(bytes))
  if (root === undefined) return ''
  const out: string[] = []
  if (kind === 'mm') {
    const container = findNode(root, 'map') ?? root
    for (const child of container.children) {
      if (typeof child !== 'string' && child.name === 'node') {
        renderOutline(child, 0, out, 'node', false)
      }
    }
    return out.join('\n')
  }
  const body = findNode(root, 'body') ?? root
  const top: XmlNode[] = []
  for (const child of body.children) {
    if (typeof child !== 'string' && child.name === 'outline') top.push(child)
  }
  if (top.length === 0) {
    const first = findNode(root, 'outline')
    if (first !== undefined) top.push(first)
  }
  for (const outline of top) renderOutline(outline, 0, out, 'outline', true)
  return out.join('\n')
}
