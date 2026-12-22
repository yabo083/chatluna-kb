/** Narrowing helpers for untrusted values. No casts: property reads go through Reflect. */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function readField(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined
  return Reflect.get(value, key)
}

export function stringField(value: unknown, key: string): string {
  const field = readField(value, key)
  return typeof field === 'string' ? field.trim() : ''
}

export function numberField(value: unknown, key: string): number | undefined {
  const field = readField(value, key)
  const number = typeof field === 'number' ? field : Number(field)
  return Number.isFinite(number) ? number : undefined
}

export function booleanField(value: unknown, key: string): boolean | undefined {
  const field = readField(value, key)
  return typeof field === 'boolean' ? field : undefined
}

export function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}
