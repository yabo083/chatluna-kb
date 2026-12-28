import test from 'node:test'
import assert from 'node:assert/strict'
import { KeyedCoalescingQueue } from '../src/runtime/queue.ts'

test('KeyedCoalescingQueue supports dynamic concurrency, serial per-key execution, and onDrained', async () => {
  let limit = 2
  const started = []
  const gates = new Map()
  let drainedCalls = 0
  const queue = new KeyedCoalescingQueue({
    keyOf: (job) => job.id,
    groupOf: (job) => job.group,
    concurrency: () => limit,
    pendingLimit: 10,
    execute: (job) => {
      started.push(job.id)
      const deferred = Promise.withResolvers()
      gates.set(job.id, deferred.resolve)
      return deferred.promise
    },
    onDrained: () => {
      drainedCalls += 1
    }
  })

  assert.equal(queue.schedule({ id: 'a', group: 'g1' }), true)
  assert.equal(queue.schedule({ id: 'b', group: 'g1' }), true)
  assert.equal(queue.schedule({ id: 'c', group: 'g1' }), true)
  assert.equal(queue.activeCount, 2)
  assert.equal(queue.pendingCount, 1)
  assert.deepEqual(started, ['a', 'b'])

  limit = 1
  gates.get('a')()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(queue.activeCount, 1)
  assert.equal(queue.pendingCount, 1)

  gates.get('b')()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(queue.activeCount, 1)
  assert.equal(queue.pendingCount, 0)
  assert.deepEqual(started, ['a', 'b', 'c'])

  gates.get('c')()
  await queue.waitForIdle()
  assert.equal(queue.completedCount, 3)
  assert.equal(drainedCalls, 1)
  queue.dispose()
})

test('KeyedCoalescingQueue coalesces pending payloads, supports drop, and handles abort-and-enqueue on active duplicates', async () => {
  const executed = []
  const aborted = []
  const gates = []
  const queue = new KeyedCoalescingQueue({
    keyOf: (job) => job.id,
    groupOf: (job) => job.group,
    concurrency: 1,
    pendingLimit: 10,
    coalescePending: (existing, incoming) => {
      if (incoming.drop) return 'drop'
      return { ...incoming, tags: [...existing.tags, ...incoming.tags] }
    },
    onActiveDuplicate: (active, incoming) =>
      active.version === incoming.version ? 'ignore' : 'abort-and-enqueue',
    execute: (job, execution) => {
      const deferred = Promise.withResolvers()
      execution.signal.addEventListener('abort', () => {
        aborted.push(job.version)
        deferred.resolve()
      })
      executed.push({ id: job.id, version: job.version, tags: job.tags })
      gates.push(deferred.resolve)
      return deferred.promise
    }
  })

  // Start v1 on key d1
  assert.equal(queue.schedule({ id: 'd1', group: 'kb1', version: 1, tags: ['t1'] }), true)
  // Same version while active -> ignored
  assert.equal(queue.schedule({ id: 'd1', group: 'kb1', version: 1, tags: ['dup'] }), false)
  // Newer version while active -> aborts v1 and enqueues v2
  assert.equal(queue.schedule({ id: 'd1', group: 'kb1', version: 2, tags: ['t2'] }), true)
  assert.deepEqual(aborted, [1])
  await Promise.resolve()
  await Promise.resolve()
  gates[1]()
  await queue.waitForIdle('d1')
  assert.equal(executed.length, 2)
  assert.equal(executed[1].version, 2)

  // Block slot with d2, then coalesce and drop pending on d3
  assert.equal(queue.schedule({ id: 'd2', group: 'kb1', version: 1, tags: [] }), true)
  assert.equal(queue.schedule({ id: 'd3', group: 'kb1', version: 1, tags: ['a'] }), true)
  assert.equal(queue.schedule({ id: 'd3', group: 'kb1', version: 2, tags: ['b'] }), true)
  assert.equal(queue.pendingCount, 1)
  assert.equal(queue.schedule({ id: 'd3', group: 'kb1', version: 3, tags: [], drop: true }), true)
  assert.equal(queue.pendingCount, 0)
  gates[gates.length - 1]()
  await queue.waitForIdle()
  queue.dispose()
})

test('KeyedCoalescingQueue supports modifyPending, backpressure waitForPendingBelow, and AbortSignal', async () => {
  const ran = []
  const gates = []
  const queue = new KeyedCoalescingQueue({
    keyOf: (job) => job.id,
    groupOf: (job) => job.group,
    concurrency: 1,
    pendingLimit: 3,
    execute: (job) => {
      ran.push(job)
      const deferred = Promise.withResolvers()
      gates.push(deferred.resolve)
      return deferred.promise
    }
  })

  queue.schedule({ id: 'k1', group: 'g1', keep: true })
  queue.schedule({ id: 'k2', group: 'g1', keep: true })
  queue.schedule({ id: 'k3', group: 'g1', keep: false })
  assert.equal(queue.pendingCount, 2)

  // Abortable waitForPendingBelow resolves immediately when signal aborts
  const abortController = new AbortController()
  const abortedWait = queue.waitForPendingBelow(2, abortController.signal)
  abortController.abort()
  await abortedWait

  // Wait for pending < 2, then modifyPending drops k3
  let unblocked = false
  const waitPromise = queue.waitForPendingBelow(2).then(() => {
    unblocked = true
  })
  queue.modifyPending('k3', (pending) => (pending.keep ? pending : undefined), { group: 'g1' })
  await waitPromise
  assert.equal(unblocked, true)
  assert.equal(queue.pendingCount, 1)

  // modifyPending transforms k2 in place without dropping it
  queue.modifyPending('k2', (pending) => ({ ...pending, transformed: true }), { group: 'g1' })
  gates[0]()
  await Promise.resolve()
  await Promise.resolve()
  gates[1]()
  await queue.waitForIdle()
  assert.equal(ran.length, 2)
  assert.equal(ran[1].transformed, true)
  queue.dispose()
})

test('KeyedCoalescingQueue enforces pendingLimitIncludesActive and triggers onOverflow', async () => {
  const overflowed = []
  let canStart = false
  const queue = new KeyedCoalescingQueue({
    keyOf: (job) => job.id,
    concurrency: 2,
    pendingLimit: 2,
    pendingLimitIncludesActive: true,
    canStart: () => canStart,
    execute: async () => undefined,
    onOverflow: (job) => overflowed.push(job.id)
  })

  assert.equal(queue.schedule({ id: 'a' }), true)
  assert.equal(queue.schedule({ id: 'b' }), true)
  assert.equal(queue.schedule({ id: 'c' }), false)
  assert.deepEqual(overflowed, ['c'])
  assert.equal(queue.droppedCount, 1)
  assert.equal(queue.activeCount, 0)
  assert.equal(queue.pendingCount, 2)

  canStart = true
  queue.pump()
  await queue.waitForIdle()
  assert.equal(queue.completedCount, 2)
  queue.dispose()
})

test('KeyedCoalescingQueue isolates liveKeys(group), tracks hasPending/activeSnapshot, protects full-queue active, and isolates callback errors', async () => {
  const warnings = []
  const gates = new Map()
  const aborted = []
  let activeCurrentAfterModify = true
  const queue = new KeyedCoalescingQueue({
    keyOf: (job) => job.id,
    groupOf: (job) => job.group,
    concurrency: 1,
    pendingLimit: 1,
    onActiveDuplicate: () => 'abort-and-enqueue',
    execute: (job, execution) => {
      const deferred = Promise.withResolvers()
      execution.signal.addEventListener('abort', () => aborted.push(job.id))
      gates.set(job.id, {
        resolve: () => {
          activeCurrentAfterModify = execution.isCurrent()
          deferred.resolve()
        },
        reject: deferred.reject
      })
      return deferred.promise
    },
    onError: () => {
      throw new Error('broken error callback')
    },
    warn: (msg) => warnings.push(msg)
  })

  // Start a1 (kb1) and fill pendingLimit=1 with b1 (kb2)
  assert.equal(queue.schedule({ id: 'a1', group: 'kb1' }), true)
  assert.equal(queue.schedule({ id: 'b1', group: 'kb2' }), true)
  assert.deepEqual(queue.liveKeys('kb1'), ['a1'])
  assert.deepEqual(queue.liveKeys('kb2'), ['b1'])
  assert.equal(queue.hasPending('a1'), false)
  assert.equal(queue.hasPending('b1'), true)

  // Queue full -> abort-and-enqueue on active a1 must NOT abort a1
  assert.equal(queue.schedule({ id: 'a1', group: 'kb1' }), false)
  assert.deepEqual(aborted, [])

  // modifyPending on active-only key flips execution.isCurrent() to false
  queue.modifyPending('a1', (pending) => pending, { group: 'kb1' })
  const activeBeforeDispose = queue.activeSnapshot()
  assert.equal(activeBeforeDispose.length, 1)

  // Failing job whose onError throws must not leak activeCount
  gates.get('a1').reject(new Error('boom'))
  await activeBeforeDispose[0]
  assert.ok(warnings.some((w) => w.includes('onError')))

  // b1 is now active; check modifyPending + resolve cleanly
  queue.modifyPending('b1', (pending) => pending, { group: 'kb2' })
  gates.get('b1').resolve()
  await queue.waitForIdle()
  assert.equal(activeCurrentAfterModify, false)
  assert.equal(queue.activeCount, 0)
  queue.dispose()
})

