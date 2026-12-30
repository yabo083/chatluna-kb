/**
 * Route-level authentication and ACL helpers (pure, no external runtime deps).
 *
 * - Every HTTP route requires a verified bearer session; missing or invalid
 *   credentials fail closed.
 * - Permissions come from the real `ctx.get('permissions')` service. No
 *   synthetic level-5 provider and no fabricated chat scene are used.
 * - WebUI scope rules only match scene-neutral rules and platform `webui`.
 */

import { createHash } from 'node:crypto'
import { isRecord, stringField } from '../infra/unknown.ts'
import {
  permissionsFromService,
  resolveScope,
  type KbScope,
  type ScopeConfig,
  type ScopePermissions
} from '../infra/policy/scope.ts'

export class UnauthorizedError extends Error {
  readonly code = 'UNAUTHORIZED'

  constructor(message = 'not authenticated') {
    super(message)
    this.name = 'UnauthorizedError'
  }
}

export interface WebuiIdentity {
  readonly user: string
  readonly subject: Readonly<{ platform: 'webui'; user: string }>
}

function headerValue(req: unknown, name: string): string | null {
  if (typeof req !== 'object' || req === null) return null
  const headers = Reflect.get(req, 'headers')
  if (typeof headers !== 'object' || headers === null) return null
  const getter = Reflect.get(headers, 'get')
  if (typeof getter !== 'function') return null
  const value: unknown = Reflect.apply(getter, headers, [name])
  return typeof value === 'string' ? value : null
}

export function getContextService(ctx: unknown, name: string): unknown {
  if (typeof ctx !== 'object' || ctx === null) return undefined
  const get = Reflect.get(ctx, 'get')
  if (typeof get === 'function') {
    try {
      const value: unknown = Reflect.apply(get, ctx, [name])
      if (value !== undefined && value !== null) return value
    } catch {
      // fall through to direct property lookup
    }
  }
  try {
    return Reflect.get(ctx, name)
  } catch {
    return undefined
  }
}

/**
 * Verify the bearer credential through the host `chatluna:server` service and
 * derive the same stable WebUI user id used by `@chatluna/ui-server`.
 */
export async function authenticateWebuiRequest(req: unknown, authServer: unknown): Promise<WebuiIdentity> {
  const authorization = headerValue(req, 'authorization')
  if (authorization === null) throw new UnauthorizedError('not authenticated')
  const match = /^bearer\s+(\S+)\s*$/iu.exec(authorization)
  if (match === null || (match[1] ?? '') === '') throw new UnauthorizedError('not authenticated')
  const authenticate: unknown = typeof authServer === 'object' && authServer !== null
    ? Reflect.get(authServer, 'authenticate')
    : undefined
  if (typeof authenticate !== 'function') throw new UnauthorizedError('not authenticated')
  try {
    const result: unknown = await Reflect.apply(authenticate, authServer, [req])
    if (result === false) throw new UnauthorizedError('not authenticated')
  } catch (error) {
    if (error instanceof UnauthorizedError) throw error
    throw new UnauthorizedError('not authenticated')
  }
  const user = createHash('sha256').update(authorization).digest('hex').slice(0, 12)
  return { user, subject: { platform: 'webui', user } }
}

export function permissionsOfContext(ctx: unknown): ScopePermissions | undefined {
  return permissionsFromService(getContextService(ctx, 'permissions'))
}

export async function resolveWebuiScope(
  ctx: unknown,
  config: ScopeConfig,
  identity: WebuiIdentity
): Promise<KbScope> {
  return resolveScope(
    { permissions: permissionsOfContext(ctx) },
    config,
    {
      location: { platform: 'webui', user: identity.user },
      actor: { user: identity.user }
    }
  )
}

export function kbRefOf(service: unknown, kbId: string): { id: string; name: string } {
  const raw: unknown = typeof service === 'object' && service !== null
    ? Reflect.get(service, 'kbAccessRef')
    : undefined
  if (typeof raw === 'function') {
    const ref: unknown = Reflect.apply(raw, service, [kbId])
    if (isRecord(ref)) {
      const id = stringField(ref, 'id') || kbId
      const name = stringField(ref, 'name')
      return { id, name: name === '' ? id : name }
    }
  }
  return { id: kbId, name: kbId }
}
