/**
 * Zero-dependency, bounds-safe image pixel dimension parser.
 * Supports PNG, JPEG (SOF markers), GIF, WebP (VP8/VP8L/VP8X) and BMP.
 * Malformed or truncated inputs always return `undefined` and never throw.
 */

export interface ImageDimensions {
  width: number
  height: number
}

function validDimensions(width: number, height: number): ImageDimensions | undefined {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return undefined
  if (!Number.isInteger(width) || !Number.isInteger(height)) return undefined
  if (width <= 0 || height <= 0) return undefined
  return { width, height }
}

function asciiAt(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset < 0 || offset + text.length > bytes.length) return false
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false
  }
  return true
}

function u16be(bytes: Uint8Array, offset: number): number | undefined {
  if (offset < 0 || offset + 2 > bytes.length) return undefined
  const high = bytes[offset]
  const low = bytes[offset + 1]
  if (high === undefined || low === undefined) return undefined
  return (high << 8) | low
}

function u16le(bytes: Uint8Array, offset: number): number | undefined {
  if (offset < 0 || offset + 2 > bytes.length) return undefined
  const low = bytes[offset]
  const high = bytes[offset + 1]
  if (high === undefined || low === undefined) return undefined
  return (high << 8) | low
}

function u32be(bytes: Uint8Array, offset: number): number | undefined {
  if (offset < 0 || offset + 4 > bytes.length) return undefined
  const b0 = bytes[offset]
  const b1 = bytes[offset + 1]
  const b2 = bytes[offset + 2]
  const b3 = bytes[offset + 3]
  if (b0 === undefined || b1 === undefined || b2 === undefined || b3 === undefined) return undefined
  return ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0
}

function u32le(bytes: Uint8Array, offset: number): number | undefined {
  if (offset < 0 || offset + 4 > bytes.length) return undefined
  const b0 = bytes[offset]
  const b1 = bytes[offset + 1]
  const b2 = bytes[offset + 2]
  const b3 = bytes[offset + 3]
  if (b0 === undefined || b1 === undefined || b2 === undefined || b3 === undefined) return undefined
  return ((b3 << 24) | (b2 << 16) | (b1 << 8) | b0) >>> 0
}

function i32le(bytes: Uint8Array, offset: number): number | undefined {
  const unsigned = u32le(bytes, offset)
  return unsigned === undefined ? undefined : unsigned | 0
}

function u24le(bytes: Uint8Array, offset: number): number | undefined {
  if (offset < 0 || offset + 3 > bytes.length) return undefined
  const b0 = bytes[offset]
  const b1 = bytes[offset + 1]
  const b2 = bytes[offset + 2]
  if (b0 === undefined || b1 === undefined || b2 === undefined) return undefined
  return b0 | (b1 << 8) | (b2 << 16)
}

const PNG_SIGNATURE: readonly number[] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function parsePng(bytes: Uint8Array): ImageDimensions | undefined {
  if (bytes.length < 24) return undefined
  for (let index = 0; index < PNG_SIGNATURE.length; index += 1) {
    if (bytes[index] !== PNG_SIGNATURE[index]) return undefined
  }
  if (!asciiAt(bytes, 12, 'IHDR')) return undefined
  const ihdrLength = u32be(bytes, 8)
  if (ihdrLength === undefined || ihdrLength < 13) return undefined
  const width = u32be(bytes, 16)
  const height = u32be(bytes, 20)
  if (width === undefined || height === undefined) return undefined
  return validDimensions(width, height)
}

function isSofMarker(marker: number): boolean {
  switch (marker) {
    case 0xc0:
    case 0xc1:
    case 0xc2:
    case 0xc3:
    case 0xc5:
    case 0xc6:
    case 0xc7:
    case 0xc9:
    case 0xca:
    case 0xcb:
    case 0xcd:
    case 0xce:
    case 0xcf:
      return true
    default:
      return false
  }
}

function parseJpeg(bytes: Uint8Array): ImageDimensions | undefined {
  if (bytes.length < 4) return undefined
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined
  let offset = 2
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return undefined
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1
    if (offset >= bytes.length) return undefined
    const marker = bytes[offset]
    if (marker === undefined) return undefined
    offset += 1
    if (marker === 0xd9 || marker === 0xda || marker === 0x00 || marker === 0xd8) return undefined
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    const segmentLength = u16be(bytes, offset)
    if (segmentLength === undefined || segmentLength < 2) return undefined
    const segmentEnd = offset + segmentLength
    if (segmentEnd > bytes.length) return undefined
    if (isSofMarker(marker)) {
      if (segmentLength < 7) return undefined
      const height = u16be(bytes, offset + 3)
      const width = u16be(bytes, offset + 5)
      if (width === undefined || height === undefined) return undefined
      return validDimensions(width, height)
    }
    offset = segmentEnd
  }
  return undefined
}

function parseGif(bytes: Uint8Array): ImageDimensions | undefined {
  if (bytes.length < 10) return undefined
  if (!asciiAt(bytes, 0, 'GIF87a') && !asciiAt(bytes, 0, 'GIF89a')) return undefined
  const width = u16le(bytes, 6)
  const height = u16le(bytes, 8)
  if (width === undefined || height === undefined) return undefined
  return validDimensions(width, height)
}

function parseWebp(bytes: Uint8Array): ImageDimensions | undefined {
  if (bytes.length < 20) return undefined
  if (!asciiAt(bytes, 0, 'RIFF') || !asciiAt(bytes, 8, 'WEBP')) return undefined
  const chunkSize = u32le(bytes, 16)
  if (chunkSize === undefined) return undefined
  const chunkDataStart = 20
  if (chunkDataStart + chunkSize > bytes.length) return undefined
  if (asciiAt(bytes, 12, 'VP8 ')) {
    if (chunkSize < 10 || bytes.length < chunkDataStart + 10) return undefined
    if (bytes[chunkDataStart + 3] !== 0x9d || bytes[chunkDataStart + 4] !== 0x01 || bytes[chunkDataStart + 5] !== 0x2a) {
      return undefined
    }
    const rawWidth = u16le(bytes, chunkDataStart + 6)
    const rawHeight = u16le(bytes, chunkDataStart + 8)
    if (rawWidth === undefined || rawHeight === undefined) return undefined
    return validDimensions(rawWidth & 0x3fff, rawHeight & 0x3fff)
  }
  if (asciiAt(bytes, 12, 'VP8L')) {
    if (chunkSize < 5 || bytes.length < chunkDataStart + 5) return undefined
    if (bytes[chunkDataStart] !== 0x2f) return undefined
    const bits = u32le(bytes, chunkDataStart + 1)
    if (bits === undefined) return undefined
    const width = (bits & 0x3fff) + 1
    const height = ((bits >>> 14) & 0x3fff) + 1
    return validDimensions(width, height)
  }
  if (asciiAt(bytes, 12, 'VP8X')) {
    if (chunkSize < 10 || bytes.length < chunkDataStart + 10) return undefined
    const rawWidth = u24le(bytes, chunkDataStart + 4)
    const rawHeight = u24le(bytes, chunkDataStart + 7)
    if (rawWidth === undefined || rawHeight === undefined) return undefined
    return validDimensions(rawWidth + 1, rawHeight + 1)
  }
  return undefined
}

function parseBmp(bytes: Uint8Array): ImageDimensions | undefined {
  if (bytes.length < 18) return undefined
  if (!asciiAt(bytes, 0, 'BM')) return undefined
  const headerSize = u32le(bytes, 14)
  if (headerSize === undefined) return undefined
  if (headerSize === 12) {
    if (bytes.length < 26) return undefined
    const width = u16le(bytes, 18)
    const height = u16le(bytes, 20)
    if (width === undefined || height === undefined) return undefined
    return validDimensions(width, height)
  }
  if (headerSize >= 40) {
    if (bytes.length < 30 || 14 + headerSize > bytes.length) return undefined
    const width = i32le(bytes, 18)
    const height = i32le(bytes, 22)
    if (width === undefined || height === undefined) return undefined
    return validDimensions(width, Math.abs(height))
  }
  return undefined
}

export function imageDimensionsOf(bytes: Uint8Array): ImageDimensions | undefined {
  if (!(bytes instanceof Uint8Array) || bytes.length < 2) return undefined
  try {
    if (bytes[0] === 0x89 && bytes[1] === 0x50) return parsePng(bytes)
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return parseJpeg(bytes)
    if (bytes[0] === 0x47 && bytes[1] === 0x49) return parseGif(bytes)
    if (bytes[0] === 0x52 && bytes[1] === 0x49) return parseWebp(bytes)
    if (bytes[0] === 0x42 && bytes[1] === 0x4d) return parseBmp(bytes)
    return undefined
  } catch {
    return undefined
  }
}
