/**
 * Zero-dependency PDF embedded page-image extraction and @vision markdown helpers.
 *
 * Invariants:
 * - Extraction scans stream dictionaries in file order and is bounded at every
 *   step: <= 20 images, <= 16 MiB per image, <= 32 MiB inflated total.
 * - Dictionary/value parsing is bounded by MAX_PDF_DICT_BYTES plus depth and
 *   entry caps; malformed or unsupported streams are skipped, never thrown.
 * - Only `/DCTDecode` (JPEG passthrough) and `/FlateDecode` with 8-bit
 *   DeviceRGB / DeviceGray / DeviceCMYK and Predictor 1/2/10-15 are decoded.
 * - PNG output uses zlib deflate plus a local CRC32 table (no platform deps).
 */

import { deflateSync, inflateSync } from 'node:zlib'
import { PDF_VISION_PROMPT } from '../../infra/multimodal.ts'

export { PDF_VISION_PROMPT }

export const MAX_PDF_EMBEDDED_IMAGES = 20
export const MAX_PDF_IMAGE_BYTES = 16 * 1024 * 1024
export const MAX_PDF_INFLATE_BYTES = 32 * 1024 * 1024
const MAX_PDF_OUTPUT_BYTES = 48 * 1024 * 1024
const MAX_PDF_DICT_BYTES = 64 * 1024
const MAX_PDF_DIMENSION = 32_768
const MAX_PDF_VALUE_DEPTH = 16
const MAX_PDF_DICT_ENTRIES = 256
const MAX_PDF_ARRAY_ITEMS = 128
const MAX_PDF_NAME_CHARS = 64
const MAX_PDF_NUMBER_TOKEN_CHARS = 32

export const PDF_VISION_UNSUPPORTED_MESSAGE =
  '无法将 PDF 送入视觉模型：当前模型不支持 PDF 直传且文档内未找到可提取的扫描页图'

export interface PdfEmbeddedImage {
  bytes: Uint8Array
  mime: 'image/jpeg' | 'image/png'
}

type PdfValue =
  | { kind: 'dict'; entries: Map<string, PdfValue> }
  | { kind: 'array'; items: PdfValue[] }
  | { kind: 'name'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'ref'; objectNumber: number; generation: number }
  | { kind: 'bool'; value: boolean }
  | { kind: 'other' }

function isWhitespaceByte(byte: number | undefined): boolean {
  return byte === 0x00 || byte === 0x09 || byte === 0x0a || byte === 0x0c || byte === 0x0d || byte === 0x20
}

function isDelimiterByte(byte: number): boolean {
  return (
    byte === 0x28 ||
    byte === 0x29 ||
    byte === 0x3c ||
    byte === 0x3e ||
    byte === 0x5b ||
    byte === 0x5d ||
    byte === 0x7b ||
    byte === 0x7d ||
    byte === 0x2f ||
    byte === 0x25
  )
}

function isAlphaByte(byte: number | undefined): boolean {
  if (byte === undefined) return false
  return (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a)
}

function isDigitByte(byte: number | undefined): boolean {
  return byte !== undefined && byte >= 0x30 && byte <= 0x39
}

function hexValue(byte: number | undefined): number {
  if (byte === undefined) return -1
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10
  return -1
}

class PdfValueParser {
  private readonly src: Uint8Array
  private readonly limit: number
  private pos: number
  private depth = 0

  constructor(src: Uint8Array, start: number, end: number) {
    this.src = src
    this.pos = start
    this.limit = end
  }

  parse(): PdfValue | undefined {
    const value = this.parseValue()
    if (value === undefined) return undefined
    this.skipSpace()
    return this.pos === this.limit ? value : undefined
  }

  private byteAt(index: number): number | undefined {
    if (index < 0 || index >= this.limit) return undefined
    return this.src[index]
  }

  private skipSpace(): void {
    for (;;) {
      const byte = this.byteAt(this.pos)
      if (byte === undefined) return
      if (isWhitespaceByte(byte)) {
        this.pos += 1
        continue
      }
      if (byte === 0x25) {
        this.pos += 1
        while (this.pos < this.limit) {
          const next = this.byteAt(this.pos)
          this.pos += 1
          if (next === 0x0a || next === 0x0d) break
        }
        continue
      }
      return
    }
  }

  private parseValue(): PdfValue | undefined {
    this.skipSpace()
    const byte = this.byteAt(this.pos)
    if (byte === undefined) return undefined
    if (byte === 0x3c) {
      const next = this.byteAt(this.pos + 1)
      if (next === 0x3c) return this.parseDict()
      return this.skipHexString()
    }
    if (byte === 0x5b) return this.parseArray()
    if (byte === 0x2f) return this.parseName()
    if (byte === 0x28) return this.skipLiteralString()
    if (byte === 0x29 || byte === 0x5d || byte === 0x3e || byte === 0x7b || byte === 0x7d) return undefined
    if (isDigitByte(byte) || byte === 0x2b || byte === 0x2d || byte === 0x2e) return this.parseNumber()
    if (isAlphaByte(byte)) return this.parseKeyword()
    this.pos += 1
    return { kind: 'other' }
  }

  private parseDict(): PdfValue | undefined {
    if (this.depth >= MAX_PDF_VALUE_DEPTH) return undefined
    this.depth += 1
    this.pos += 2
    const entries = new Map<string, PdfValue>()
    for (;;) {
      this.skipSpace()
      const byte = this.byteAt(this.pos)
      if (byte === undefined) {
        this.depth -= 1
        return undefined
      }
      if (byte === 0x3e) {
        if (this.byteAt(this.pos + 1) !== 0x3e) {
          this.depth -= 1
          return undefined
        }
        this.pos += 2
        this.depth -= 1
        return { kind: 'dict', entries }
      }
      const key = this.parseValue()
      if (key === undefined || key.kind !== 'name') {
        this.depth -= 1
        return undefined
      }
      const value = this.parseValue()
      if (value === undefined || entries.size >= MAX_PDF_DICT_ENTRIES) {
        this.depth -= 1
        return undefined
      }
      entries.set(key.value, value)
    }
  }

  private parseArray(): PdfValue | undefined {
    if (this.depth >= MAX_PDF_VALUE_DEPTH) return undefined
    this.depth += 1
    this.pos += 1
    const items: PdfValue[] = []
    for (;;) {
      this.skipSpace()
      const byte = this.byteAt(this.pos)
      if (byte === undefined) {
        this.depth -= 1
        return undefined
      }
      if (byte === 0x5d) {
        this.pos += 1
        this.depth -= 1
        return { kind: 'array', items }
      }
      const item = this.parseValue()
      if (item === undefined || items.length >= MAX_PDF_ARRAY_ITEMS) {
        this.depth -= 1
        return undefined
      }
      items.push(item)
    }
  }

  private parseName(): PdfValue | undefined {
    this.pos += 1
    let out = ''
    while (this.pos < this.limit) {
      const byte = this.byteAt(this.pos)
      if (byte === undefined || isWhitespaceByte(byte) || isDelimiterByte(byte)) break
      if (out.length >= MAX_PDF_NAME_CHARS) return undefined
      if (byte === 0x23) {
        const hi = hexValue(this.byteAt(this.pos + 1))
        const lo = hexValue(this.byteAt(this.pos + 2))
        if (hi >= 0 && lo >= 0) {
          out += String.fromCharCode(hi * 16 + lo)
          this.pos += 3
          continue
        }
        out += '#'
        this.pos += 1
        continue
      }
      out += String.fromCharCode(byte)
      this.pos += 1
    }
    return { kind: 'name', value: out }
  }

  private readNumericToken(): string | undefined {
    const start = this.pos
    while (this.pos < this.limit) {
      const byte = this.byteAt(this.pos)
      if (byte === undefined) break
      const numeric =
        (byte >= 0x30 && byte <= 0x39) || byte === 0x2b || byte === 0x2d || byte === 0x2e
      if (!numeric) break
      this.pos += 1
    }
    const length = this.pos - start
    if (length === 0) return undefined
    if (length > MAX_PDF_NUMBER_TOKEN_CHARS) return ''
    let raw = ''
    for (let index = start; index < this.pos; index += 1) {
      const byte = this.byteAt(index)
      if (byte === undefined) break
      raw += String.fromCharCode(byte)
    }
    return raw
  }

  private parseNumber(): PdfValue | undefined {
    const raw = this.readNumericToken()
    if (raw === undefined) return undefined
    if (raw === '') return { kind: 'other' }
    const value = Number(raw)
    if (!Number.isFinite(value)) return { kind: 'other' }
    if (!Number.isInteger(value)) return { kind: 'number', value }
    const afterFirst = this.pos
    this.skipSpace()
    const generationRaw = this.readNumericToken()
    if (generationRaw !== undefined && generationRaw !== '' && [...generationRaw].every((char) => char >= '0' && char <= '9')) {
      this.skipSpace()
      if (this.byteAt(this.pos) === 0x52) {
        const following = this.byteAt(this.pos + 1)
        if (following === undefined || isWhitespaceByte(following) || isDelimiterByte(following)) {
          const generation = Number(generationRaw)
          if (Number.isSafeInteger(value) && Number.isSafeInteger(generation)) {
            this.pos += 1
            return { kind: 'ref', objectNumber: value, generation }
          }
        }
      }
    }
    this.pos = afterFirst
    return { kind: 'number', value }
  }

  private parseKeyword(): PdfValue | undefined {
    const start = this.pos
    while (this.pos < this.limit) {
      const byte = this.byteAt(this.pos)
      if (byte === undefined || isWhitespaceByte(byte) || isDelimiterByte(byte)) break
      this.pos += 1
    }
    if (this.pos === start) return undefined
    if (this.pos - start > 8) return { kind: 'other' }
    let token = ''
    for (let index = start; index < this.pos; index += 1) {
      const byte = this.byteAt(index)
      if (byte === undefined) break
      token += String.fromCharCode(byte)
    }
    if (token === 'true') return { kind: 'bool', value: true }
    if (token === 'false') return { kind: 'bool', value: false }
    return { kind: 'other' }
  }

  private skipLiteralString(): PdfValue | undefined {
    this.pos += 1
    let depth = 1
    while (this.pos < this.limit) {
      const byte = this.byteAt(this.pos)
      this.pos += 1
      if (byte === 0x5c) {
        this.pos += 1
        continue
      }
      if (byte === 0x28) {
        depth += 1
        if (depth > MAX_PDF_VALUE_DEPTH) return undefined
        continue
      }
      if (byte === 0x29) {
        depth -= 1
        if (depth === 0) return { kind: 'other' }
      }
    }
    return undefined
  }

  private skipHexString(): PdfValue | undefined {
    this.pos += 1
    while (this.pos < this.limit) {
      const byte = this.byteAt(this.pos)
      this.pos += 1
      if (byte === 0x3e) return { kind: 'other' }
    }
    return undefined
  }
}

function asName(value: PdfValue | undefined): string | undefined {
  return value !== undefined && value.kind === 'name' ? value.value : undefined
}

function asNumber(value: PdfValue | undefined): number | undefined {
  return value !== undefined && value.kind === 'number' && Number.isFinite(value.value)
    ? value.value
    : undefined
}

function asPositiveInteger(value: PdfValue | undefined): number | undefined {
  const number = asNumber(value)
  if (number === undefined || !Number.isInteger(number) || number <= 0) return undefined
  return number
}

function asDictEntries(value: PdfValue | undefined): Map<string, PdfValue> | undefined {
  if (value === undefined) return undefined
  if (value.kind === 'dict') return value.entries
  if (value.kind === 'array') {
    const first = value.items[0]
    return first !== undefined && first.kind === 'dict' ? first.entries : undefined
  }
  return undefined
}

function filterNames(entries: Map<string, PdfValue>): string[] | undefined {
  const raw = entries.get('Filter')
  if (raw === undefined) return []
  if (raw.kind === 'name') return [raw.value]
  if (raw.kind === 'array') {
    const names: string[] = []
    for (const item of raw.items) {
      if (item.kind !== 'name') return undefined
      names.push(item.value)
    }
    return names
  }
  return undefined
}

function colorComponentsOf(colorSpace: string | undefined): number | undefined {
  if (colorSpace === 'DeviceRGB' || colorSpace === 'RGB') return 3
  if (colorSpace === 'DeviceGray' || colorSpace === 'G') return 1
  if (colorSpace === 'DeviceCMYK' || colorSpace === 'CMYK') return 4
  return undefined
}

function startsWithAscii(buf: Buffer, pos: number, text: string): boolean {
  if (pos < 0 || pos + text.length > buf.length) return false
  for (let index = 0; index < text.length; index += 1) {
    const byte = buf[pos + index]
    if (byte !== text.charCodeAt(index)) return false
  }
  return true
}

function findStreamKeyword(buf: Buffer, from: number): number {
  let cursor = from
  for (;;) {
    const index = buf.indexOf('stream', cursor)
    if (index === -1) return -1
    const previous = index > 0 ? buf[index - 1] : undefined
    if (isAlphaByte(previous)) {
      cursor = index + 6
      continue
    }
    const next = buf[index + 6]
    if (next === 0x0d || next === 0x0a) return index
    cursor = index + 6
  }
}

function skipStreamEol(buf: Buffer, pos: number): number {
  if (buf[pos] === 0x0d) {
    if (buf[pos + 1] === 0x0a) return pos + 2
    return pos + 1
  }
  if (buf[pos] === 0x0a) return pos + 1
  return -1
}

function dictWindowBeforeStream(
  bytes: Uint8Array,
  streamPos: number
): { start: number; end: number } | undefined {
  let end = streamPos
  while (end > 0) {
    const byte = bytes[end - 1]
    if (byte === undefined || !isWhitespaceByte(byte)) break
    end -= 1
  }
  if (end < 2) return undefined
  if (bytes[end - 1] !== 0x3e || bytes[end - 2] !== 0x3e) return undefined
  let depth = 0
  let index = end - 1
  const lower = Math.max(0, end - MAX_PDF_DICT_BYTES)
  while (index >= lower) {
    const byte = bytes[index]
    const previous = index > 0 ? bytes[index - 1] : undefined
    if (byte === 0x3e && previous === 0x3e) {
      depth += 1
      index -= 2
      continue
    }
    if (byte === 0x3c && previous === 0x3c) {
      depth -= 1
      if (depth === 0) return { start: index - 1, end }
      if (depth < 0) return undefined
      index -= 2
      continue
    }
    index -= 1
  }
  return undefined
}

function resolveIndirectLength(buf: Buffer, objectNumber: number, generation: number): number | undefined {
  const needle = `${objectNumber} ${generation} obj`
  const index = buf.indexOf(needle)
  if (index === -1) return undefined
  let pos = index + needle.length
  while (pos < buf.length && isWhitespaceByte(buf[pos])) pos += 1
  let digits = ''
  while (pos < buf.length && isDigitByte(buf[pos]) && digits.length < 10) {
    const byte = buf[pos]
    if (byte === undefined) break
    digits += String.fromCharCode(byte)
    pos += 1
  }
  if (digits === '') return undefined
  const value = Number(digits)
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function inflateStream(data: Uint8Array, maxOutputLength: number): Buffer | undefined {
  try {
    return inflateSync(data, { maxOutputLength })
  } catch {
    return undefined
  }
}

function paethPredictor(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft
  const leftDistance = Math.abs(estimate - left)
  const upDistance = Math.abs(estimate - up)
  const upLeftDistance = Math.abs(estimate - upLeft)
  if (leftDistance <= upDistance && leftDistance <= upLeftDistance) return left
  if (upDistance <= upLeftDistance) return up
  return upLeft
}

function unfilterPngRows(
  data: Uint8Array,
  width: number,
  height: number,
  components: number
): Uint8Array | undefined {
  const rowBytes = width * components
  const stride = rowBytes + 1
  if (data.byteLength < stride * height) return undefined
  const out = new Uint8Array(rowBytes * height)
  for (let y = 0; y < height; y += 1) {
    const filter = data[y * stride]
    if (filter === undefined || filter > 4) return undefined
    const srcRow = y * stride + 1
    const dstRow = y * rowBytes
    for (let x = 0; x < rowBytes; x += 1) {
      const raw = data[srcRow + x]
      if (raw === undefined) return undefined
      const left = x >= components ? (out[dstRow + x - components] ?? 0) : 0
      const up = y > 0 ? (out[dstRow - rowBytes + x] ?? 0) : 0
      const upLeft = y > 0 && x >= components ? (out[dstRow - rowBytes + x - components] ?? 0) : 0
      let value: number
      if (filter === 0) value = raw
      else if (filter === 1) value = raw + left
      else if (filter === 2) value = raw + up
      else if (filter === 3) value = raw + ((left + up) >> 1)
      else value = raw + paethPredictor(left, up, upLeft)
      out[dstRow + x] = value & 0xff
    }
  }
  return out
}

function applyTiffPredictor(data: Uint8Array, width: number, height: number, components: number): Uint8Array {
  const rowBytes = width * components
  const out = new Uint8Array(rowBytes * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowBytes
    for (let x = 0; x < rowBytes; x += 1) {
      const raw = data[rowStart + x] ?? 0
      const previous = x >= components ? (out[rowStart + x - components] ?? 0) : 0
      out[rowStart + x] = (raw + previous) & 0xff
    }
  }
  return out
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (let index = 0; index < bytes.byteLength; index += 1) {
    const byte = bytes[index] ?? 0
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function writeChunk(out: Uint8Array, offset: number, type: string, data: Uint8Array): number {
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  view.setUint32(offset, data.byteLength, false)
  for (let index = 0; index < 4; index += 1) {
    out[offset + 4 + index] = type.charCodeAt(index)
  }
  out.set(data, offset + 8)
  const crc = crc32(out.subarray(offset + 4, offset + 8 + data.byteLength))
  view.setUint32(offset + 8 + data.byteLength, crc, false)
  return offset + 12 + data.byteLength
}

function encodePng(width: number, height: number, components: number, pixels: Uint8Array): Uint8Array {
  const isCmyk = components === 4
  const outComponents = isCmyk ? 3 : components
  const rowOut = width * outComponents
  const scanlines = new Uint8Array((rowOut + 1) * height)
  const rowBytes = width * components
  for (let y = 0; y < height; y += 1) {
    const dst = y * (rowOut + 1)
    const src = y * rowBytes
    if (!isCmyk) {
      scanlines.set(pixels.subarray(src, src + rowBytes), dst + 1)
      continue
    }
    for (let x = 0; x < width; x += 1) {
      const base = src + x * 4
      const c = pixels[base] ?? 0
      const m = pixels[base + 1] ?? 0
      const yellow = pixels[base + 2] ?? 0
      const k = pixels[base + 3] ?? 0
      const outBase = dst + 1 + x * 3
      scanlines[outBase] = Math.round(((255 - c) * (255 - k)) / 255)
      scanlines[outBase + 1] = Math.round(((255 - m) * (255 - k)) / 255)
      scanlines[outBase + 2] = Math.round(((255 - yellow) * (255 - k)) / 255)
    }
  }
  const idat = deflateSync(scanlines)
  const ihdr = new Uint8Array(13)
  const ihdrView = new DataView(ihdr.buffer, ihdr.byteOffset, ihdr.byteLength)
  ihdrView.setUint32(0, width, false)
  ihdrView.setUint32(4, height, false)
  ihdr[8] = 8
  ihdr[9] = isCmyk || components === 3 ? 2 : 0
  const total = 8 + 12 + ihdr.byteLength + 12 + idat.byteLength + 12
  const out = new Uint8Array(total)
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  out.set(signature, 0)
  let offset = 8
  offset = writeChunk(out, offset, 'IHDR', ihdr)
  offset = writeChunk(out, offset, 'IDAT', new Uint8Array(idat.buffer, idat.byteOffset, idat.byteLength))
  writeChunk(out, offset, 'IEND', new Uint8Array(0))
  return out
}

interface DecodeState {
  inflateUsed: number
  outputBytes: number
}

function decodeFlateImage(
  entries: Map<string, PdfValue>,
  streamData: Uint8Array,
  width: number,
  height: number,
  components: number,
  state: DecodeState
): Uint8Array | undefined {
  const rawBytes = width * height * components
  if (!Number.isSafeInteger(rawBytes) || rawBytes <= 0 || rawBytes > MAX_PDF_IMAGE_BYTES) return undefined
  const parms = asDictEntries(entries.get('DecodeParms'))
  let predictor = 1
  if (parms !== undefined) {
    const configured = asNumber(parms.get('Predictor'))
    if (configured !== undefined) predictor = configured
    const bits = asNumber(parms.get('BitsPerComponent'))
    if (bits !== undefined && bits !== 8) return undefined
    const colors = asNumber(parms.get('Colors'))
    if (colors !== undefined && colors !== components) return undefined
    const columns = asNumber(parms.get('Columns'))
    if (columns !== undefined && columns !== width) return undefined
  }
  if (!Number.isInteger(predictor) || predictor < 1) return undefined
  if (predictor !== 1 && predictor !== 2 && (predictor < 10 || predictor > 15)) return undefined
  const rowBytes = width * components
  const expected = (predictor === 1 || predictor === 2 ? rowBytes : rowBytes + 1) * height
  if (!Number.isSafeInteger(expected) || expected <= 0) return undefined
  const remaining = MAX_PDF_INFLATE_BYTES - state.inflateUsed
  if (expected > remaining) return undefined
  const maxOutput = Math.min(expected + 4096, remaining)
  const inflated = inflateStream(streamData, maxOutput)
  if (inflated === undefined || inflated.byteLength < expected) return undefined
  state.inflateUsed += inflated.byteLength
  const inflatedData = new Uint8Array(inflated.buffer, inflated.byteOffset, expected)
  let pixels: Uint8Array | undefined
  if (predictor === 1) {
    pixels = new Uint8Array(rowBytes * height)
    pixels.set(inflatedData)
  } else if (predictor === 2) {
    pixels = applyTiffPredictor(inflatedData, width, height, components)
  } else {
    pixels = unfilterPngRows(inflatedData, width, height, components)
  }
  if (pixels === undefined) return undefined
  const png = encodePng(width, height, components, pixels)
  if (png.byteLength > MAX_PDF_IMAGE_BYTES) return undefined
  state.outputBytes += png.byteLength
  if (state.outputBytes > MAX_PDF_OUTPUT_BYTES) return undefined
  return png
}

/**
 * Extract embedded raster page images from raw PDF bytes in file order.
 * Supports `/DCTDecode` (JPEG) and 8-bit `/FlateDecode` (DeviceRGB/Gray/CMYK -> PNG).
 */
export function extractPdfEmbeddedImages(bytes: Uint8Array): PdfEmbeddedImage[] {
  if (bytes.byteLength < 8) return []
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const images: PdfEmbeddedImage[] = []
  const state: DecodeState = { inflateUsed: 0, outputBytes: 0 }
  let cursor = 0
  while (images.length < MAX_PDF_EMBEDDED_IMAGES) {
    const streamPos = findStreamKeyword(buf, cursor)
    if (streamPos === -1) break
    const dataStart = skipStreamEol(buf, streamPos + 6)
    if (dataStart === -1 || dataStart > bytes.byteLength) {
      cursor = streamPos + 6
      continue
    }
    const window = dictWindowBeforeStream(bytes, streamPos)
    if (window === undefined) {
      cursor = dataStart
      continue
    }
    const parsed = new PdfValueParser(bytes, window.start, window.end).parse()
    if (parsed === undefined || parsed.kind !== 'dict') {
      cursor = dataStart
      continue
    }
    const entries = parsed.entries
    let streamEnd: number | undefined
    const lengthValue = entries.get('Length')
    let length: number | undefined
    if (lengthValue !== undefined && lengthValue.kind === 'number' && Number.isInteger(lengthValue.value) && lengthValue.value >= 0) {
      length = lengthValue.value
    } else if (lengthValue !== undefined && lengthValue.kind === 'ref') {
      length = resolveIndirectLength(buf, lengthValue.objectNumber, lengthValue.generation)
    }
    if (length !== undefined && length <= MAX_PDF_IMAGE_BYTES && dataStart + length <= bytes.byteLength) {
      const candidateEnd = dataStart + length
      let check = candidateEnd
      while (check < bytes.byteLength && isWhitespaceByte(bytes[check])) check += 1
      if (startsWithAscii(buf, check, 'endstream')) streamEnd = candidateEnd
    }
    if (streamEnd === undefined) {
      const endIndex = buf.indexOf('endstream', dataStart)
      if (endIndex === -1 || endIndex - dataStart > MAX_PDF_IMAGE_BYTES) {
        cursor = dataStart
        continue
      }
      let trimmed = endIndex
      while (trimmed > dataStart && (bytes[trimmed - 1] === 0x0a || bytes[trimmed - 1] === 0x0d)) trimmed -= 1
      streamEnd = trimmed
    }
    cursor = Math.max(cursor, streamEnd)
    if (asName(entries.get('Subtype')) !== 'Image') continue
    const mask = entries.get('ImageMask')
    if (mask !== undefined && mask.kind === 'bool' && mask.value) continue
    const width = asPositiveInteger(entries.get('Width'))
    const height = asPositiveInteger(entries.get('Height'))
    if (width === undefined || height === undefined) continue
    if (width > MAX_PDF_DIMENSION || height > MAX_PDF_DIMENSION) continue
    const filters = filterNames(entries)
    if (filters === undefined || filters.length === 0) continue
    const filter = filters[0]
    if (filter === 'DCTDecode' && filters.length === 1) {
      const lengthBytes = streamEnd - dataStart
      if (lengthBytes < 4 || lengthBytes > MAX_PDF_IMAGE_BYTES) continue
      if (bytes[dataStart] !== 0xff || bytes[dataStart + 1] !== 0xd8) continue
      if (state.outputBytes + lengthBytes > MAX_PDF_OUTPUT_BYTES) break
      state.outputBytes += lengthBytes
      images.push({ bytes: bytes.subarray(dataStart, streamEnd), mime: 'image/jpeg' })
      continue
    }
    if (filter !== 'FlateDecode' || filters.length !== 1) continue
    if (asNumber(entries.get('BitsPerComponent')) !== 8) continue
    const components = colorComponentsOf(asName(entries.get('ColorSpace')))
    if (components === undefined) continue
    const streamData = bytes.subarray(dataStart, streamEnd)
    const png = decodeFlateImage(entries, streamData, width, height, components, state)
    if (png === undefined) continue
    images.push({ bytes: png, mime: 'image/png' })
  }
  return images
}

function isVisionPageMarkerLine(line: string): boolean {
  const trimmed = line.trim()
  if (trimmed.length < 10 || !trimmed.startsWith('<!--') || !trimmed.endsWith('-->')) return false
  let inner = trimmed.slice(4, -3).trim()
  if (inner.slice(0, 4).toLowerCase() !== 'page') return false
  inner = inner.slice(4).trimStart()
  if (!inner.startsWith(':')) return false
  const digits = inner.slice(1).trim()
  if (digits.length === 0 || digits.length > 6) return false
  for (const char of digits) {
    if (char < '0' || char > '9') return false
  }
  return true
}

/** Normalize model markdown: CRLF -> LF, trim, and unwrap a single markdown code fence. */
export function normalizeVisionMarkdown(raw: string): string {
  let text = raw.replace(/\r\n?/gu, '\n').trim()
  if (text === '') return ''
  const lines = text.split('\n')
  if (lines.length < 3) return text
  const first = lines[0]?.trim() ?? ''
  const last = lines[lines.length - 1]?.trim() ?? ''
  if (last !== '```') return text
  const opener = first.toLowerCase()
  if (opener !== '```' && opener !== '```markdown' && opener !== '```md') return text
  for (let index = 1; index < lines.length - 1; index += 1) {
    const line = lines[index]
    if (line !== undefined && line.trim().startsWith('```')) return text
  }
  text = lines.slice(1, -1).join('\n').trim()
  return text
}

/** Remove standalone `<!-- page: N -->` markers (used before re-numbering per-page output). */
export function stripVisionPageMarkers(text: string): string {
  const lines = text.replace(/\r\n?/gu, '\n').split('\n')
  return lines.filter((line) => !isVisionPageMarkerLine(line)).join('\n').trim()
}

/** Assemble per-page markdown as `<!-- page: N -->` separated blocks (1-based, deterministic). */
export function assemblePdfVisionPages(pages: readonly string[]): string {
  const blocks: string[] = []
  for (let index = 0; index < pages.length; index += 1) {
    const cleaned = stripVisionPageMarkers(pages[index] ?? '')
    if (cleaned === '') continue
    blocks.push(`<!-- page: ${index + 1} -->\n${cleaned}`)
  }
  return blocks.join('\n\n')
}

/** Count `<!-- page: N -->` markers; returns 0 when the model omitted them. */
export function countPdfVisionPages(markdown: string): number {
  let count = 0
  for (const line of markdown.split('\n')) {
    if (isVisionPageMarkerLine(line)) count += 1
  }
  return count
}
