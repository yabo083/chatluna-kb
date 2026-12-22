/**
 * External plugin fixture. Uses only the public KbServiceFacade surface and
 * attaches disposers through a Cordis-style `ctx.effect` cleanup collector.
 */
export const name = 'external-kb-plugin'

export function apply(scope, options = {}) {
  const facade = scope.kb_service
  if (facade === undefined) throw new Error('kb_service service is required')

  const disposers = []
  const ctx = {
    kb_service: facade,
    effect(execute) {
      const dispose = execute()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    }
  }

  const extractorId = options.extractorId ?? 'external-foo'
  const extension = options.extension ?? 'foo'
  const enricherId = options.enricherId ?? 'external-enricher'

  if (options.extractor !== false) {
    ctx.effect(() =>
      ctx.kb_service.registerExtractor({
        id: extractorId,
        ext: [extension],
        ...(options.extractorPriority === undefined ? {} : { priority: options.extractorPriority }),
        ...(options.extractorTimeoutMs === undefined ? {} : { timeoutMs: options.extractorTimeoutMs }),
        ...(options.extractorMime === undefined ? {} : { mime: [options.extractorMime] }),
        extract: options.extract ?? ((job) => {
          const body = new TextDecoder().decode(job.bytes)
          return {
            status: 'completed',
            kind: 'text',
            mime: 'text/markdown',
            content: `# ${job.fileName}\n\n${body}`
          }
        })
      })
    )
  }

  if (options.enricher !== false) {
    ctx.effect(() =>
      ctx.kb_service.registerEnricher({
        id: enricherId,
        ...(options.enricherPriority === undefined ? {} : { priority: options.enricherPriority }),
        ...(options.enricherKinds === undefined ? {} : { kinds: options.enricherKinds }),
        ...(options.enricherTimeoutMs === undefined ? {} : { timeoutMs: options.enricherTimeoutMs }),
        enrich: options.enrich ?? ((input, enrichCtx) => ({
          tags: ['external'],
          summary: `Summary for ${input.title}`,
          meta: {
            source: 'external',
            chars: input.content.length,
            signalAborted: enrichCtx.signal.aborted
          }
        }))
      })
    )
  }

  return {
    extractorId,
    enricherId,
    unload() {
      while (disposers.length > 0) {
        const dispose = disposers.pop()
        if (typeof dispose === 'function') dispose()
      }
    }
  }
}
