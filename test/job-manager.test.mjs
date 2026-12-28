import test from 'node:test'
import assert from 'node:assert/strict'
import { KbJobManager } from '../src/runtime/job-manager.ts'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

test('create returns queued snapshot and runs FIFO with bounded concurrency', async () => {
  const started = []
  const gates = []
  const manager = new KbJobManager({ maxConcurrent: 2 })
  const view = manager.create({
    kind: 'rebuild_index',
    kbId: 'kb1',
    title: 'first',
    run: async () => {
      started.push('a')
      const gate = deferred()
      gates.push(gate)
      await gate.promise
      return { indexed: 1 }
    }
  })
  assert.equal(view.status, 'queued')
  assert.equal(view.canCancel, true)
  assert.equal(view.kbId, 'kb1')
  assert.equal(view.startedAt, null)
  assert.equal(view.finishedAt, null)
  assert.deepEqual(view.progress, { current: 0, total: null, percent: null, message: null })
  assert.deepEqual(started, [])

  const specs = ['b', 'c', 'd'].map((label) =>
    manager.create({
      kind: 'rebuild_vectors',
      title: label,
      run: async () => {
        started.push(label)
        const gate = deferred()
        gates.push(gate)
        await gate.promise
        return { label }
      }
    })
  )
  assert.equal(specs[0].kbId, null)

  await flush()
  assert.deepEqual(started, ['a', 'b'])
  assert.equal(manager.get(view.id).status, 'running')

  gates.shift().resolve()
  await flush()
  assert.deepEqual(started, ['a', 'b', 'c'])
  assert.equal(manager.get(view.id).status, 'completed')
  assert.deepEqual(manager.get(view.id).result, { indexed: 1 })

  gates.shift().resolve()
  await flush()
  assert.deepEqual(started, ['a', 'b', 'c', 'd'])
  gates.shift().resolve()
  gates.shift().resolve()
  await flush()
  assert.deepEqual(
    manager.list().map((job) => job.status),
    ['completed', 'completed', 'completed', 'completed']
  )
  assert.deepEqual(
    manager.list().map((job) => job.title),
    ['d', 'c', 'b', 'first']
  )
  await manager.dispose()
})

test('progress clamps values, stays monotonic, clips messages and ignores late updates', async () => {
  let capturedCtx
  const manager = new KbJobManager()
  const job = manager.create({
    kind: 'transcribe',
    title: 'progress',
    run: async (ctx) => {
      capturedCtx = ctx
      ctx.progress({ current: 3, total: 10, message: 'working' })
      ctx.progress({ current: 1, total: 10 })
      ctx.progress({ current: 15, total: 10 })
      ctx.progress({ current: 4, total: 10 })
      ctx.progress({ total: 0 })
      ctx.progress({ current: 1, total: 3, message: 'm'.repeat(500) })
      return undefined
    }
  })
  await manager.wait(job.id)
  assert.equal(capturedCtx.isCancelled(), false)

  // Updates after completion are ignored, so the final recorded progress is
  // from the last update during the run.
  const final = manager.get(job.id)
  assert.equal(final.progress.total, 3)
  assert.equal(final.progress.current, 1)
  assert.equal(final.progress.percent, 33.3)
  assert.equal(final.progress.message.length, 300)
  capturedCtx.progress({ current: 50, total: 100, message: 'late' })
  assert.deepEqual(manager.get(job.id).progress, final.progress)

  const steps = []
  let ctx2
  const manager2 = new KbJobManager()
  const job2 = manager2.create({
    kind: 'rebuild_index',
    title: 'steps',
    run: async (ctx) => {
      ctx2 = ctx
      ctx.progress({ current: 3, total: 10, message: 'a' })
      steps.push(manager2.get(job2.id).progress)
      ctx.progress({ current: 1, total: 10 })
      steps.push(manager2.get(job2.id).progress)
      ctx.progress({ current: 15, total: 10 })
      steps.push(manager2.get(job2.id).progress)
      ctx.progress({ total: null })
      steps.push(manager2.get(job2.id).progress)
      ctx.progress({ current: -9, total: -5 })
      steps.push(manager2.get(job2.id).progress)
    }
  })
  await manager2.wait(job2.id)
  assert.deepEqual(steps[0], { current: 3, total: 10, percent: 30, message: 'a' })
  assert.deepEqual(steps[1], { current: 3, total: 10, percent: 30, message: 'a' })
  assert.deepEqual(steps[2], { current: 10, total: 10, percent: 100, message: 'a' })
  assert.deepEqual(steps[3], { current: 10, total: null, percent: null, message: 'a' })
  assert.deepEqual(steps[4], { current: 0, total: 0, percent: null, message: 'a' })
  ctx2.progress({ current: 1, total: 2 })
  assert.deepEqual(manager2.get(job2.id).progress, steps[4])
  await manager.dispose()
  await manager2.dispose()
})

test('cancel queued job removes it without consuming a slot', async () => {
  const started = []
  const gates = []
  const manager = new KbJobManager({ maxConcurrent: 1 })
  const run = (label) => async () => {
    started.push(label)
    const gate = deferred()
    gates.push(gate)
    await gate.promise
  }
  const one = manager.create({ kind: 'rebuild_index', title: '1', run: run('one') })
  const two = manager.create({ kind: 'rebuild_index', title: '2', run: run('two') })
  const three = manager.create({ kind: 'rebuild_index', title: '3', run: run('three') })

  await flush()
  assert.deepEqual(started, ['one'])
  assert.equal(manager.cancel(two.id), true)
  assert.equal(manager.cancel(two.id), false)
  assert.equal(manager.cancel('missing'), false)
  const cancelled = manager.get(two.id)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.canCancel, false)
  assert.equal(typeof cancelled.finishedAt, 'number')
  assert.equal((await manager.wait(two.id)).status, 'cancelled')

  gates.shift().resolve()
  await flush()
  assert.deepEqual(started, ['one', 'three'])
  assert.equal(manager.get(one.id).status, 'completed')
  assert.equal(manager.get(three.id).status, 'running')
  gates.shift().resolve()
  await manager.wait(three.id)
  await manager.dispose()
})

test('cancel running job aborts immediately, holds slot until settle, ignores late result', async () => {
  const started = []
  const gates = []
  const contexts = []
  const manager = new KbJobManager({ maxConcurrent: 1 })
  const one = manager.create({
    kind: 'transcribe',
    title: 'slow',
    run: async (ctx) => {
      started.push('one')
      contexts.push(ctx)
      const gate = deferred()
      gates.push(gate)
      await gate.promise
      return { late: true }
    }
  })
  const two = manager.create({
    kind: 'transcribe',
    title: 'next',
    run: async () => {
      started.push('two')
      return { ok: true }
    }
  })

  await flush()
  assert.deepEqual(started, ['one'])
  assert.equal(manager.cancel(one.id), true)
  const cancelled = manager.get(one.id)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.canCancel, false)
  assert.equal(cancelled.result, null)
  assert.equal(contexts[0].signal.aborted, true)
  assert.equal(contexts[0].isCancelled(), true)

  await flush()
  assert.deepEqual(started, ['one'])
  assert.equal(manager.get(two.id).status, 'queued')
  assert.equal(manager.cancel(one.id), false)

  gates.shift().resolve({ late: true })
  await flush()
  assert.deepEqual(started, ['one', 'two'])
  assert.equal(manager.get(one.id).status, 'cancelled')
  assert.equal(manager.get(one.id).result, null)
  assert.equal((await manager.wait(two.id)).status, 'completed')
  await manager.dispose()
})

test('cancel running job ignores late rejection without unhandled rejection', async () => {
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    const manager = new KbJobManager()
    const gate = deferred()
    const job = manager.create({
      kind: 'rebuild_vectors',
      title: 'reject after cancel',
      run: async (ctx) => {
        ctx.progress({ current: 1, total: 5 })
        await gate.promise
        throw new Error('late boom')
      }
    })
    await flush()
    assert.equal(manager.cancel(job.id), true)
    gate.reject(new Error('late boom'))
    await flush()
    await flush()
    const view = await manager.wait(job.id)
    assert.equal(view.status, 'cancelled')
    assert.equal(view.error, null)
    assert.equal(view.progress.current, 1)
    assert.deepEqual(unhandled, [])
    await manager.dispose()
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('run failure records clipped error and sync throws fail cleanly', async () => {
  const manager = new KbJobManager()
  const long = 'x'.repeat(400)
  const failing = manager.create({
    kind: 'rebuild_index',
    title: 'fails',
    run: async () => {
      throw new Error(long)
    }
  })
  const syncFail = manager.create({
    kind: 'rebuild_index',
    title: 'sync fails',
    run: () => {
      throw new Error('sync boom')
    }
  })
  const view = await manager.wait(failing.id)
  assert.equal(view.status, 'failed')
  assert.equal(view.error.length, 300)
  assert.equal(view.error, long.slice(0, 300))
  assert.equal(view.canCancel, false)
  assert.equal(typeof view.finishedAt, 'number')
  const syncView = await manager.wait(syncFail.id)
  assert.equal(syncView.status, 'failed')
  assert.equal(syncView.error, 'sync boom')
  assert.equal((await manager.wait(failing.id)).status, 'failed')
  await assert.rejects(() => manager.wait('nope'), /job not found/)
  await manager.dispose()
})

test('retains bounded jobs, prunes expired terminals and never prunes active ones', async () => {
  let now = 0
  const warnings = []
  const manager = new KbJobManager({
    maxJobs: 3,
    maxConcurrent: 2,
    retentionMs: 1000,
    now: () => now,
    warn: (message) => warnings.push(message)
  })
  const makeDone = (title) =>
    manager.create({
      kind: 'rebuild_index',
      title,
      run: async () => ({ title })
    })
  const first = makeDone('a')
  const second = makeDone('b')
  await manager.wait(first.id)
  await manager.wait(second.id)
  assert.equal(manager.list().length, 2)

  now = 1000
  const third = makeDone('c')
  await manager.wait(third.id)
  assert.equal(manager.list().length, 3)

  now = 1001
  assert.equal(manager.list().length, 1)
  assert.equal(manager.get(first.id), undefined)
  assert.equal(manager.get(second.id), undefined)
  assert.equal(manager.get(third.id).status, 'completed')

  const fourth = makeDone('d')
  const fifth = makeDone('e')
  await manager.wait(fourth.id)
  await manager.wait(fifth.id)
  assert.equal(manager.list().length, 3)

  const sixth = makeDone('f')
  await manager.wait(sixth.id)
  const retained = manager.list().map((job) => job.title).sort()
  assert.deepEqual(retained, ['d', 'e', 'f'])

  const gate = deferred()
  const busy = manager.create({
    kind: 'transcribe',
    title: 'busy',
    run: async () => {
      await gate.promise
    }
  })
  const full = new KbJobManager({ maxJobs: 2, maxConcurrent: 1, warn: (m) => warnings.push(m) })
  const activeGate = deferred()
  const activeA = full.create({
    kind: 'rebuild_index',
    title: 'active-a',
    run: async () => {
      await activeGate.promise
    }
  })
  const activeB = full.create({
    kind: 'rebuild_index',
    title: 'active-b',
    run: async () => {
      await activeGate.promise
    }
  })
  await flush()
  assert.throws(
    () => full.create({ kind: 'rebuild_index', title: 'overflow', run: async () => {} }),
    /job limit reached/
  )
  assert.equal(full.list().length, 2)
  assert.equal(full.get(activeA.id).status, 'running')
  assert.equal(full.get(activeB.id).status, 'queued')
  assert.ok(warnings.some((message) => message.includes('capacity')))

  // Active job still exists even past retention after new create triggers prune.
  now = 100_000
  assert.equal(manager.get(busy.id).status, 'running')
  assert.equal(manager.get(sixth.id), undefined)

  activeGate.resolve()
  gate.resolve()
  await full.dispose()
  await manager.dispose()
})

test('dispose cancels everything, awaits in-flight settle, is idempotent and blocks create', async () => {
  const manager = new KbJobManager({ maxConcurrent: 2 })
  const gate = deferred()
  let settled = false
  let aborted = false
  const running = manager.create({
    kind: 'rebuild_index',
    title: 'running',
    run: async (ctx) => {
      ctx.signal.addEventListener('abort', () => {
        aborted = true
      })
      await gate.promise
      settled = true
      return { done: true }
    }
  })
  const rejecting = manager.create({
    kind: 'rebuild_index',
    title: 'rejecting',
    run: async () => {
      await gate.promise
      settled = true
      throw new Error('after dispose')
    }
  })
  const queued = manager.create({
    kind: 'transcribe',
    title: 'queued',
    run: async () => ({ never: true })
  })

  await flush()
  assert.equal(manager.get(running.id).status, 'running')
  assert.equal(manager.get(rejecting.id).status, 'running')
  assert.equal(manager.get(queued.id).status, 'queued')

  const disposePromise = manager.dispose()
  assert.equal(manager.dispose(), disposePromise)
  assert.equal(aborted, true)
  assert.equal(manager.get(running.id).status, 'cancelled')
  assert.equal(manager.get(rejecting.id).status, 'cancelled')
  assert.equal(manager.get(queued.id).status, 'cancelled')
  assert.equal(settled, false)
  assert.throws(
    () => manager.create({ kind: 'rebuild_index', title: 'new', run: async () => {} }),
    /job manager disposed/
  )
  assert.equal((await manager.wait(queued.id)).status, 'cancelled')
  assert.equal((await manager.wait(running.id)).status, 'cancelled')

  let disposed = false
  disposePromise.then(() => {
    disposed = true
  })
  await flush()
  assert.equal(disposed, false)
  gate.resolve()
  await disposePromise
  assert.equal(disposed, true)
  assert.equal(settled, true)
  const view = manager.get(running.id)
  assert.equal(view.status, 'cancelled')
  assert.equal(view.result, null)
  assert.equal(manager.get(rejecting.id).error, null)
  await manager.dispose()
})

test('snapshots are isolated clones', async () => {
  const manager = new KbJobManager()
  const gate = deferred()
  const created = manager.create({
    kind: 'rebuild_index',
    title: 't'.repeat(400),
    run: async (ctx) => {
      ctx.progress({ current: 1, total: 2, message: 'half' })
      await gate.promise
      return { items: [1, 2], nested: { ok: true } }
    }
  })
  assert.equal(created.title.length, 300)
  created.title = 'tampered'
  created.status = 'completed'
  created.progress.current = 99
  created.canCancel = false
  const afterCreate = manager.get(created.id)
  assert.equal(afterCreate.title, 't'.repeat(300))
  assert.equal(afterCreate.status, 'queued')
  assert.equal(afterCreate.canCancel, true)
  assert.equal(afterCreate.progress.current, 0)

  await flush()
  gate.resolve()
  const done = await manager.wait(created.id)
  assert.equal(done.status, 'completed')
  done.title = 'changed'
  done.result.items.push(3)
  done.result.extra = true
  done.progress.percent = 1
  const internal = manager.get(created.id)
  assert.equal(internal.title, 't'.repeat(300))
  assert.deepEqual(internal.result, { items: [1, 2], nested: { ok: true } })
  assert.equal(internal.progress.percent, 50)
  const listed = manager.list()
  listed[0].status = 'failed'
  assert.equal(manager.get(created.id).status, 'completed')
  await manager.dispose()
})

test('no unhandled rejections across many failing jobs and rapid creation stays bounded', async () => {
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    const manager = new KbJobManager({ maxJobs: 25, maxConcurrent: 4, warn: () => {} })
    let rejected = 0
    const accepted = []
    for (let i = 0; i < 200; i++) {
      try {
        accepted.push(
          manager.create({
            kind: 'rebuild_vectors',
            title: `job-${i}`,
            run: async (ctx) => {
              ctx.progress({ current: i, total: 200, message: `step ${i}` })
              if (i % 3 === 0) throw new Error(`fail ${i}`)
              if (i % 5 === 0) return {}
            }
          })
        )
      } catch (error) {
        assert.match(error.message, /job limit reached/)
        rejected += 1
      }
    }
    assert.equal(accepted.length, 25)
    assert.equal(rejected, 175)
    assert.ok(manager.list().length <= 25)

    const settled = await Promise.all(accepted.map((job) => manager.wait(job.id)))
    assert.equal(settled.length, 25)
    for (const view of settled) {
      assert.ok(view.status === 'completed' || view.status === 'failed')
      assert.equal(view.canCancel, false)
    }

    // Terminal jobs can now be evicted; the manager stays bounded.
    for (let i = 0; i < 100; i++) {
      const view = manager.create({
        kind: 'rebuild_index',
        title: `more-${i}`,
        run: async () => ({ i })
      })
      await manager.wait(view.id)
      assert.ok(manager.list().length <= 25)
    }
    await flush()
    await flush()
    assert.deepEqual(unhandled, [])
    await manager.dispose()
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('large results are normalized to bounded JSON-safe output', async () => {
  const manager = new KbJobManager()
  const giant = manager.create({
    kind: 'rebuild_index',
    title: 'giant',
    run: async () => ({ blob: 'x'.repeat(200_000), ok: true })
  })
  const giantView = await manager.wait(giant.id)
  assert.equal(giantView.status, 'completed')
  assert.equal(giantView.result.truncated, true)
  assert.equal(typeof giantView.result.originalBytes, 'number')
  assert.ok(giantView.result.originalBytes >= 200_000)
  assert.ok(Buffer.byteLength(JSON.stringify(giantView.result)) <= 32 * 1024)

  const wide = {}
  for (let i = 0; i < 1000; i++) wide[`key-${i}`] = 'v'.repeat(100)
  const wideJob = manager.create({
    kind: 'rebuild_index',
    title: 'wide',
    run: async () => wide
  })
  const wideView = await manager.wait(wideJob.id)
  assert.equal(wideView.status, 'completed')
  assert.ok(Buffer.byteLength(JSON.stringify(wideView.result)) <= 32 * 1024)

  const clipped = manager.create({
    kind: 'rebuild_index',
    title: 'long string',
    run: async () => ({ text: 'y'.repeat(5000), key: 'ok' })
  })
  const clippedView = await manager.wait(clipped.id)
  assert.equal(clippedView.status, 'completed')
  assert.ok(Buffer.byteLength(JSON.stringify(clippedView.result)) <= 32 * 1024)
  assert.equal(clippedView.result.key, 'ok')
  await manager.dispose()
})

test('hostile results sanitize safely, clone deeply and never throw or hang', async () => {
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    const manager = new KbJobManager()
    const hostile = {}
    Object.defineProperty(hostile, 'boom', {
      enumerable: true,
      get() {
        throw new Error('getter exploded')
      }
    })
    hostile.ok = 'yes'
    hostile.fn = () => 'nope'
    hostile.sym = Symbol('nope')
    hostile.big = 123456789012345678901234567890n
    hostile.nan = Number.NaN
    hostile.inf = Infinity
    hostile.self = hostile
    const throwingArray = [1, 2, 3]
    Object.defineProperty(throwingArray, 1, {
      enumerable: true,
      get() {
        throw new Error('array getter exploded')
      }
    })
    hostile.nested = { arr: throwingArray, deep: { flag: true } }

    const job = manager.create({
      kind: 'rebuild_index',
      title: 'hostile',
      run: async () => hostile
    })
    const view = await manager.wait(job.id)
    assert.equal(view.status, 'completed')
    assert.equal(view.result.ok, 'yes')
    assert.equal('boom' in view.result, false)
    assert.equal('fn' in view.result, false)
    assert.equal('sym' in view.result, false)
    assert.equal(view.result.big, '123456789012345678901234567890')
    assert.equal(view.result.nan, null)
    assert.equal(view.result.inf, null)
    assert.equal(view.result.self, '[Circular]')
    assert.deepEqual(view.result.nested.arr, [1, null, 3])
    assert.equal(view.result.nested.deep.flag, true)
    assert.doesNotThrow(() => JSON.stringify(view.result))

    const second = await manager.wait(job.id)
    assert.notEqual(second, view)
    assert.notEqual(second.result, view.result)
    assert.notEqual(second.result.nested, view.result.nested)
    view.result.nested.deep.flag = false
    assert.equal(second.result.nested.deep.flag, true)
    assert.equal(manager.get(job.id).result.nested.deep.flag, true)

    const proxyJob = manager.create({
      kind: 'rebuild_index',
      title: 'proxy',
      run: async () => ({
        nested: new Proxy(
          {},
          {
            ownKeys() {
              throw new Error('ownKeys exploded')
            },
            get() {
              throw new Error('get exploded')
            }
          }
        ),
        keep: true
      })
    })
    const proxyView = await manager.wait(proxyJob.id)
    assert.equal(proxyView.status, 'completed')
    assert.equal(proxyView.result.keep, true)
    assert.deepEqual(proxyView.result.nested, {})
    assert.doesNotThrow(() => JSON.stringify(proxyView.result))

    const hostileError = new Error('ignored')
    const errorJob = manager.create({
      kind: 'rebuild_index',
      title: 'hostile error',
      run: async () => {
        throw {
          get message() {
            throw new Error('message getter exploded')
          },
          toString() {
            throw new Error('toString exploded')
          }
        }
      }
    })
    const errorView = await manager.wait(errorJob.id)
    assert.equal(errorView.status, 'failed')
    assert.equal(errorView.error, 'job failed')

    await manager.dispose()
    await flush()
    assert.deepEqual(unhandled, [])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('concurrent wait callers receive independent snapshots and terminal waits clone too', async () => {
  const manager = new KbJobManager()
  const gate = deferred()
  const job = manager.create({
    kind: 'rebuild_vectors',
    title: 'waits',
    run: async () => {
      await gate.promise
      return { items: [1, { x: 2 }], label: 'done' }
    }
  })
  const waitA = manager.wait(job.id)
  const waitB = manager.wait(job.id)
  await flush()
  gate.resolve()
  const [a, b] = await Promise.all([waitA, waitB])
  assert.equal(a.status, 'completed')
  assert.equal(b.status, 'completed')
  assert.notEqual(a, b)
  assert.notEqual(a.progress, b.progress)
  assert.notEqual(a.result, b.result)
  assert.notEqual(a.result.items, b.result.items)
  assert.notEqual(a.result.items[1], b.result.items[1])
  a.result.items[1].x = 99
  a.result.items.push(3)
  a.progress.current = 42
  assert.equal(b.result.items[1].x, 2)
  assert.equal(b.result.items.length, 2)
  assert.equal(b.progress.current, 0)
  const internal = manager.get(job.id)
  assert.equal(internal.result.items[1].x, 2)
  assert.equal(internal.progress.current, 0)

  const terminalA = await manager.wait(job.id)
  const terminalB = await manager.wait(job.id)
  assert.notEqual(terminalA, terminalB)
  assert.notEqual(terminalA.result, terminalB.result)
  await manager.dispose()
})

test('cancel in the scheduling microtask window skips run and releases the slot', async () => {
  const calls = []
  const manager = new KbJobManager({ maxConcurrent: 1 })
  const job = manager.create({
    kind: 'transcribe',
    title: 'window',
    run: async () => {
      calls.push('cancelled-job')
      return { ran: true }
    }
  })
  const next = manager.create({
    kind: 'transcribe',
    title: 'next',
    run: async () => {
      calls.push('next-job')
      return { ok: true }
    }
  })
  await Promise.resolve()
  assert.equal(manager.get(job.id).status, 'running')
  assert.equal(manager.cancel(job.id), true)
  const view = await manager.wait(job.id)
  assert.equal(view.status, 'cancelled')
  assert.equal(view.result, null)
  const nextView = await manager.wait(next.id)
  assert.equal(nextView.status, 'completed')
  assert.deepEqual(calls, ['next-job'])
  await manager.dispose()
  assert.equal(await manager.dispose(), undefined)
})

test('malicious proxy array lengths and control-character strings respect byte bound', async () => {
  const manager = new KbJobManager()
  const makeProxyArray = (lengthValue, throws) =>
    new Proxy([], {
      get(target, prop, receiver) {
        if (prop === 'length') {
          if (throws) throw new Error('length exploded')
          return lengthValue
        }
        return Reflect.get(target, prop, receiver)
      }
    })
  const makePayload = (arr) => {
    const payload = {
      arr,
      nested: { a: 'x'.repeat(1000), n: Number.NaN },
      extra: { b: 'b'.repeat(1000) }
    }
    for (let i = 0; i < 80; i++) payload[`field-${i}`] = 'v'.repeat(200)
    return payload
  }
  const variants = [
    makeProxyArray(Number.NaN, false),
    makeProxyArray(-5, false),
    makeProxyArray(Number.POSITIVE_INFINITY, false),
    makeProxyArray(0, true)
  ]
  for (const arr of variants) {
    const job = manager.create({
      kind: 'rebuild_index',
      title: 'bad array length',
      run: async () => makePayload(arr)
    })
    const view = await manager.wait(job.id)
    assert.equal(view.status, 'completed')
    assert.equal(view.result.truncated, true)
    assert.ok(Buffer.byteLength(JSON.stringify(view.result)) <= 32 * 1024)
  }

  const nulJob = manager.create({
    kind: 'rebuild_index',
    title: 'control chars',
    run: async () => ({ text: '\u0000'.repeat(8000), extra: '\u0001'.repeat(1000) })
  })
  const nulView = await manager.wait(nulJob.id)
  assert.equal(nulView.status, 'completed')
  assert.equal(nulView.result.truncated, true)
  assert.ok(Buffer.byteLength(JSON.stringify(nulView.result)) <= 32 * 1024)

  const keyPayload = {}
  for (let i = 0; i < 80; i++) {
    keyPayload[`\u0000${String(i).padStart(4, '0')}`] = '\u0001'.repeat(100)
  }
  const keyJob = manager.create({
    kind: 'rebuild_index',
    title: 'escaped keys',
    run: async () => keyPayload
  })
  const keyView = await manager.wait(keyJob.id)
  assert.equal(keyView.status, 'completed')
  if (keyView.result.truncated !== true) {
    assert.ok(Buffer.byteLength(JSON.stringify(keyView.result)) <= 32 * 1024)
  } else {
    assert.ok(Buffer.byteLength(JSON.stringify(keyView.result)) <= 32 * 1024)
  }

  const ready = manager.create({
    kind: 'rebuild_index',
    title: 'still runs',
    run: async () => ({ ok: true, emoji: '😀😀' })
  })
  const readyView = await manager.wait(ready.id)
  assert.equal(readyView.status, 'completed')
  assert.deepEqual(readyView.result, { ok: true, emoji: '😀😀' })
  await manager.dispose()
})

test('user code re-entering manager during result normalization cannot override cancel', async () => {
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    const manager = new KbJobManager()
    let targetId = ''
    const job = manager.create({
      kind: 'rebuild_index',
      title: 'reentrant result',
      run: async () => ({
        get trigger() {
          manager.cancel(targetId)
          return 'late'
        },
        after: 'ignored'
      })
    })
    targetId = job.id
    const view = await manager.wait(targetId)
    assert.equal(view.status, 'cancelled')
    assert.equal(view.result, null)
    assert.equal(view.canCancel, false)
    assert.equal(view.error, null)

    let errorId = ''
    const errorJob = manager.create({
      kind: 'rebuild_index',
      title: 'reentrant error',
      run: async () => {
        throw {
          toString() {
            manager.cancel(errorId)
            return 'late error'
          }
        }
      }
    })
    errorId = errorJob.id
    const errorView = await manager.wait(errorId)
    assert.equal(errorView.status, 'cancelled')
    assert.equal(errorView.error, null)
    assert.equal(errorView.result, null)

    await manager.dispose()
    await flush()
    assert.deepEqual(unhandled, [])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('spec.run getter re-entering cancel keeps cancelled, frees slot and allows prune', async () => {
  let now = 0
  const manager = new KbJobManager({
    maxConcurrent: 1,
    maxJobs: 2,
    retentionMs: 100,
    now: () => now
  })
  let targetId = ''
  let ran = false
  const spec = {
    kind: 'rebuild_index',
    title: 'run getter cancel',
    get run() {
      manager.cancel(targetId)
      return async () => {
        ran = true
        return { ran: true }
      }
    }
  }
  const job = manager.create(spec)
  targetId = job.id
  const view = await manager.wait(targetId)
  assert.equal(view.status, 'cancelled')
  assert.equal(view.result, null)
  assert.equal(ran, false)

  let throwId = ''
  const throwingSpec = {
    kind: 'rebuild_index',
    title: 'run getter cancel then throw',
    get run() {
      manager.cancel(throwId)
      throw new Error('getter failed after cancel')
    }
  }
  const throwingJob = manager.create(throwingSpec)
  throwId = throwingJob.id
  const throwingView = await manager.wait(throwId)
  assert.equal(throwingView.status, 'cancelled')
  assert.equal(throwingView.error, null)
  assert.equal(throwingView.result, null)

  now = 500
  const next = manager.create({
    kind: 'rebuild_index',
    title: 'after reentrant',
    run: async () => ({ ok: true })
  })
  assert.equal(manager.get(targetId), undefined)
  assert.equal(manager.get(throwId), undefined)
  const nextView = await manager.wait(next.id)
  assert.equal(nextView.status, 'completed')
  assert.deepEqual(nextView.result, { ok: true })
  await manager.dispose()
})

test('wait resolves immediately for terminal jobs and rejects unknown ids', async () => {
  const manager = new KbJobManager()
  const job = manager.create({
    kind: 'transcribe',
    title: 'quick',
    run: async () => ({ ok: true })
  })
  const view = await manager.wait(job.id)
  assert.equal(view.status, 'completed')
  assert.deepEqual(view.result, { ok: true })
  assert.equal((await manager.wait(job.id)).status, 'completed')
  await assert.rejects(() => manager.wait('does-not-exist'), (error) => {
    assert.equal(error.message, 'job not found')
    return true
  })
  await manager.dispose()
})
