/**
 * Bounded RIFF/WAVE PCM parser and 30s/2s-overlap slicer used by EG2 direct
 * audio multimodal indexing. Pure byte helpers: no I/O, no persistent state.
 */

export const WAV_DEFAULT_SLICE_SEC = 30
export const WAV_DEFAULT_OVERLAP_SEC = 2
export const WAV_MAX_SLICES = 120

const MIN_SAMPLE_RATE = 1000
const MAX_SAMPLE_RATE = 384_000
const MAX_CHANNELS = 8
const MAX_DURATION_SEC = 24 * 60 * 60

export interface WavInfo {
  audioFormat: 1 | 3
  channels: number
  sampleRate: number
  bitsPerSample: number
  blockAlign: number
  dataOffset: number
  dataLength: number
  frameCount: number
  durationSec: number
}

export interface WavSlicePlan {
  chunkIndex: number
  startFrame: number
  endFrame: number
  startSec: number
  endSec: number
  sectionTitle: string
}

export interface WavSliceOptions {
  segmentSec?: number | undefined
  overlapSec?: number | undefined
  maxSlices?: number | undefined
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  if (offset < 0 || offset + length > bytes.byteLength) return ''
  let out = ''
  for (let index = 0; index < length; index += 1) {
    out += String.fromCharCode(bytes[offset + index] ?? 0)
  }
  return out
}

function readU16(bytes: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 2 > bytes.byteLength) return -1
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8)
}

function readU32(bytes: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 4 > bytes.byteLength) return -1
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>>
    0
  )
}

function writeU16(out: Uint8Array, offset: number, value: number): void {
  out[offset] = value & 0xff
  out[offset + 1] = (value >>> 8) & 0xff
}

function writeU32(out: Uint8Array, offset: number, value: number): void {
  out[offset] = value & 0xff
  out[offset + 1] = (value >>> 8) & 0xff
  out[offset + 2] = (value >>> 16) & 0xff
  out[offset + 3] = (value >>> 24) & 0xff
}

function writeAscii(out: Uint8Array, offset: number, text: string): void {
  for (let index = 0; index < text.length; index += 1) {
    out[offset + index] = text.charCodeAt(index) & 0xff
  }
}

/** Parse RIFF/WAVE PCM/float metadata; returns undefined for malformed or unsupported input. */
export function parseWavInfo(bytes: Uint8Array): WavInfo | undefined {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 44) return undefined
  if (readAscii(bytes, 0, 4) !== 'RIFF' || readAscii(bytes, 8, 4) !== 'WAVE') return undefined
  let audioFormat = 0
  let channels = 0
  let sampleRate = 0
  let blockAlign = 0
  let bitsPerSample = 0
  let dataOffset = -1
  let dataLength = 0
  let sawFormat = false
  let offset = 12
  while (offset + 8 <= bytes.byteLength) {
    const chunkId = readAscii(bytes, offset, 4)
    const declared = readU32(bytes, offset + 4)
    if (declared < 0) return undefined
    const bodyStart = offset + 8
    if (chunkId === 'fmt ') {
      if (declared < 16 || bodyStart + 16 > bytes.byteLength) return undefined
      let format = readU16(bytes, bodyStart)
      if (format < 0) return undefined
      if (format === 0xfffe) {
        if (declared < 40 || bodyStart + 26 > bytes.byteLength) return undefined
        format = readU16(bytes, bodyStart + 24)
      }
      audioFormat = format
      channels = readU16(bytes, bodyStart + 2)
      sampleRate = readU32(bytes, bodyStart + 4)
      blockAlign = readU16(bytes, bodyStart + 12)
      bitsPerSample = readU16(bytes, bodyStart + 14)
      sawFormat = true
    } else if (chunkId === 'data') {
      if (bodyStart >= bytes.byteLength) return undefined
      const available = bytes.byteLength - bodyStart
      const length = Math.min(declared, available)
      if (dataOffset === -1 || length > dataLength) {
        dataOffset = bodyStart
        dataLength = length
      }
    }
    const advance = declared + (declared % 2)
    if (advance <= 0 || bodyStart + advance > bytes.byteLength) {
      if (chunkId === 'data') break
      if (bodyStart + declared > bytes.byteLength) break
    }
    offset = bodyStart + advance
    if (offset <= bodyStart - 8) break
  }
  if (!sawFormat || dataOffset === -1) return undefined
  if (audioFormat !== 1 && audioFormat !== 3) return undefined
  const normalizedFormat: 1 | 3 = audioFormat === 1 ? 1 : 3
  if (channels < 1 || channels > MAX_CHANNELS) return undefined
  if (sampleRate < MIN_SAMPLE_RATE || sampleRate > MAX_SAMPLE_RATE) return undefined
  if (bitsPerSample !== 8 && bitsPerSample !== 16 && bitsPerSample !== 24 && bitsPerSample !== 32) return undefined
  if (normalizedFormat === 3 && bitsPerSample !== 32) return undefined
  const expectedAlign = channels * (bitsPerSample / 8)
  if (blockAlign !== expectedAlign) return undefined
  const frameCount = Math.floor(dataLength / blockAlign)
  if (frameCount < 1) return undefined
  const durationSec = frameCount / sampleRate
  if (!Number.isFinite(durationSec) || durationSec > MAX_DURATION_SEC) return undefined
  return {
    audioFormat: normalizedFormat,
    channels,
    sampleRate,
    bitsPerSample,
    blockAlign,
    dataOffset,
    dataLength: frameCount * blockAlign,
    frameCount,
    durationSec
  }
}

export function formatWavClock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds + 1e-6))
  const minutes = Math.floor(whole / 60)
  const secs = whole % 60
  return `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

export function formatAudioSliceTitle(startSec: number, endSec: number): string {
  return `[${formatWavClock(startSec)}–${formatWavClock(endSec)}]`
}

/** Plan fixed-window slices with overlap; undefined when options are invalid or slice count exceeds the bound. */
export function planWavSlices(info: WavInfo, options: WavSliceOptions = {}): WavSlicePlan[] | undefined {
  const segmentSec = options.segmentSec ?? WAV_DEFAULT_SLICE_SEC
  const overlapSec = options.overlapSec ?? WAV_DEFAULT_OVERLAP_SEC
  const maxSlices = Math.max(1, Math.trunc(options.maxSlices ?? WAV_MAX_SLICES))
  if (!Number.isFinite(segmentSec) || !Number.isFinite(overlapSec)) return undefined
  if (segmentSec <= 0 || overlapSec < 0 || overlapSec >= segmentSec) return undefined
  const segFrames = Math.max(1, Math.round(segmentSec * info.sampleRate))
  const overlapFrames = Math.max(0, Math.round(overlapSec * info.sampleRate))
  const stepFrames = Math.max(1, segFrames - overlapFrames)
  const plans: WavSlicePlan[] = []
  let startFrame = 0
  while (startFrame < info.frameCount) {
    const endFrame = Math.min(info.frameCount, startFrame + segFrames)
    const startSec = startFrame / info.sampleRate
    const endSec = endFrame / info.sampleRate
    plans.push({
      chunkIndex: plans.length,
      startFrame,
      endFrame,
      startSec,
      endSec,
      sectionTitle: formatAudioSliceTitle(startSec, endSec)
    })
    if (plans.length > maxSlices) return undefined
    if (endFrame >= info.frameCount) break
    startFrame += stepFrames
  }
  return plans.length > 0 && plans.length <= maxSlices ? plans : undefined
}

/** Build a self-contained WAV byte slice (fresh RIFF header + PCM frames). */
export function extractWavSlice(bytes: Uint8Array, info: WavInfo, plan: Pick<WavSlicePlan, 'startFrame' | 'endFrame'>): Uint8Array {
  const startFrame = Math.max(0, Math.min(info.frameCount, plan.startFrame))
  const endFrame = Math.max(startFrame, Math.min(info.frameCount, plan.endFrame))
  const frames = endFrame - startFrame
  const dataBytes = frames * info.blockAlign
  const out = new Uint8Array(44 + dataBytes)
  writeAscii(out, 0, 'RIFF')
  writeU32(out, 4, 36 + dataBytes)
  writeAscii(out, 8, 'WAVE')
  writeAscii(out, 12, 'fmt ')
  writeU32(out, 16, 16)
  writeU16(out, 20, info.audioFormat)
  writeU16(out, 22, info.channels)
  writeU32(out, 24, info.sampleRate)
  writeU32(out, 28, info.sampleRate * info.blockAlign)
  writeU16(out, 32, info.blockAlign)
  writeU16(out, 34, info.bitsPerSample)
  writeAscii(out, 36, 'data')
  writeU32(out, 40, dataBytes)
  if (dataBytes > 0) {
    const sourceStart = info.dataOffset + startFrame * info.blockAlign
    out.set(bytes.subarray(sourceStart, sourceStart + dataBytes), 44)
  }
  return out
}

