/**
 * Lazy-loading extra-format parser facade:
 * RTF, EPUB, ODF (ODT/ODS/ODP), MM/OPML outlines, subtitles, EML, ICS and IPYNB.
 */
import { decodeTextBytes, SecurityError } from '../../infra/security.ts'
import type { ParsedDocument } from '../../types.ts'
import { parseAss, parseLrc, parseRtfBytes, parseSrt, parseVtt } from './rtf-subtitles.ts'
export { parseRtfBytes }

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  epub: 'application/epub+zip',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  rtf: 'application/rtf',
  mm: 'text/x-freemind',
  opml: 'text/x-opml',
  srt: 'application/x-subrip',
  vtt: 'text/vtt',
  ass: 'text/x-ssa',
  lrc: 'text/plain',
  eml: 'message/rfc822',
  ics: 'text/calendar',
  ipynb: 'application/x-ipynb+json'
}

export interface ExtraFormatInput {
  ext: string
  bytes: Uint8Array
  fileName: string
  mime: string
}

function finishDocument(mime: string, ext: string, rawContent: string, docDate?: string): ParsedDocument {
  const content = rawContent.replace(/\r\n?/gu, '\n').trim()
  if (content === '') {
    return failedDocument(
      mime,
      `无法从 ${ext.toUpperCase()} 文件提取文本：文件为空或格式无法解析 / no extractable text found in ${ext}`
    )
  }
  return {
    status: 'completed',
    kind: 'text',
    mime,
    content,
    ...(docDate === undefined ? {} : { docDate })
  }
}

function failedDocument(mime: string, errorMessage: string): ParsedDocument {
  return { status: 'failed', kind: 'text', mime, content: '', errorMessage }
}

export async function parseExtraFormat(input: ExtraFormatInput): Promise<ParsedDocument | undefined> {
  const ext = input.ext.trim().toLowerCase().replace(/^\./u, '')
  if (!Object.hasOwn(MIME_BY_EXT, ext)) return undefined
  const mime = input.mime.trim() !== '' ? input.mime : (MIME_BY_EXT[ext] ?? 'text/plain')
  try {
    switch (ext) {
      case 'rtf':
        return finishDocument(mime, ext, parseRtfBytes(input.bytes))
      case 'epub': {
        const { parseEpub } = await import('./epub-odf.ts')
        return finishDocument(mime, ext, parseEpub(input.bytes))
      }
      case 'odt':
      case 'ods':
      case 'odp': {
        const { parseOdf } = await import('./epub-odf.ts')
        return finishDocument(mime, ext, parseOdf(input.bytes, ext))
      }
      case 'mm':
      case 'opml': {
        const { parseOutlineBytes } = await import('./epub-odf.ts')
        return finishDocument(mime, ext, parseOutlineBytes(input.bytes, ext))
      }
      case 'srt':
        return finishDocument(mime, ext, parseSrt(decodeTextBytes(input.bytes)))
      case 'vtt':
        return finishDocument(mime, ext, parseVtt(decodeTextBytes(input.bytes)))
      case 'ass':
        return finishDocument(mime, ext, parseAss(decodeTextBytes(input.bytes)))
      case 'lrc':
        return finishDocument(mime, ext, parseLrc(decodeTextBytes(input.bytes)))
      case 'eml': {
        const { parseEml } = await import('./email-cal.ts')
        return finishDocument(mime, ext, await parseEml(input.bytes))
      }
      case 'ics': {
        const { parseIcs } = await import('./email-cal.ts')
        const parsed = parseIcs(decodeTextBytes(input.bytes))
        return finishDocument(mime, ext, parsed.content, parsed.docDate)
      }
      case 'ipynb': {
        const { parseIpynb } = await import('./email-cal.ts')
        return finishDocument(mime, ext, parseIpynb(decodeTextBytes(input.bytes)))
      }
      default:
        return undefined
    }
  } catch (error) {
    if (error instanceof SecurityError) throw error
    const detail = error instanceof Error ? error.message : String(error)
    return failedDocument(
      mime,
      `无法解析 ${ext.toUpperCase()} 文件（格式无效或已损坏）/ failed to parse ${ext} file: ${detail.slice(0, 160)}`
    )
  }
}
