export type ColorwayId = 'default' | 'indigo' | 'teal' | 'violet' | 'amber' | 'rose'

export interface ColorwayPreset {
  readonly id: ColorwayId
  readonly labelKey: string
}

export const COLORWAYS: readonly ColorwayPreset[] = [
  { id: 'default', labelKey: 'colorway.default' },
  { id: 'indigo', labelKey: 'colorway.indigo' },
  { id: 'teal', labelKey: 'colorway.teal' },
  { id: 'violet', labelKey: 'colorway.violet' },
  { id: 'amber', labelKey: 'colorway.amber' },
  { id: 'rose', labelKey: 'colorway.rose' }
]

export const COLORWAY_IDS: readonly ColorwayId[] = COLORWAYS.map((preset) => preset.id)

export const DEFAULT_COLORWAY: ColorwayId = 'default'

export function parseColorway(value: unknown): ColorwayId {
  return COLORWAY_IDS.find((id) => id === value) ?? DEFAULT_COLORWAY
}
