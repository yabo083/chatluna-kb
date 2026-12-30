/**
 * Typed host logger resolution for Cordis 4 (`std:logger` factory), with a bare
 * `ctx.logger` fallback for unit-test mocks and a frozen no-op sink otherwise.
 *
 * Layer: `infra/` — zero runtime imports so unit tests can load it bare.
 */

export interface HostLogger {
  error(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
  info(message: string, ...args: unknown[]): void
  debug(message: string, ...args: unknown[]): void
}

type LogMethod = (message: string, ...args: unknown[]) => void

const NOOP: LogMethod = () => {}

const NOOP_LOGGER: HostLogger = Object.freeze({
  error: NOOP,
  warn: NOOP,
  info: NOOP,
  debug: NOOP
})

function bindMethod(target: object, name: string): LogMethod {
  let fn: unknown
  try {
    fn = Reflect.get(target, name)
  } catch {
    return NOOP
  }
  if (typeof fn !== 'function') return NOOP
  return (message, ...args) => {
    Reflect.apply(fn, target, [message, ...args])
  }
}

/**
 * Wrap a sink-like object. Returns undefined when the value is not an object
 * exposing at least one logger method, so callers can continue the fallback chain.
 */
function wrapSink(sink: unknown): HostLogger | undefined {
  if (typeof sink !== 'object' || sink === null) return undefined
  const error = bindMethod(sink, 'error')
  const warn = bindMethod(sink, 'warn')
  const info = bindMethod(sink, 'info')
  const debug = bindMethod(sink, 'debug')
  if (error === NOOP && warn === NOOP && info === NOOP && debug === NOOP) return undefined
  return { error, warn, info, debug }
}

export function resolveLogger(
  ctx: { get?(name: string): unknown; logger?: unknown } | undefined,
  scope = 'chatluna-kb-v3'
): HostLogger {
  if (ctx === undefined || ctx === null) return NOOP_LOGGER

  const get = ctx.get
  if (typeof get === 'function') {
    let service: unknown
    try {
      service = Reflect.apply(get, ctx, ['std:logger'])
    } catch {
      service = undefined
    }
    if (typeof service === 'function') {
      let sink: unknown
      try {
        sink = Reflect.apply(service, undefined, [scope])
      } catch {
        sink = undefined
      }
      const wrapped = wrapSink(sink)
      if (wrapped !== undefined) return wrapped
    } else {
      const wrapped = wrapSink(service)
      if (wrapped !== undefined) return wrapped
    }
  }

  let legacy: unknown
  try {
    legacy = Reflect.get(ctx, 'logger')
  } catch {
    legacy = undefined
  }
  return wrapSink(legacy) ?? NOOP_LOGGER
}
