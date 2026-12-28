import test from 'node:test'
import assert from 'node:assert/strict'
import { TranscribeQueue } from '../src/media/transcribe-queue.ts'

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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('schedule runs FIFO at default concurrency 1 and bounds waiting jobs', async () => {
  const started = []
  const gates = []
  const warnings = []
  const queue = new TranscribeQueue({
    pendingLimit: 3,
    execute: async (job, execution) => {
      started.push(job.docId)
      assert.equal(execution.signal.aborted, false)
      const gate = deferred()
      gates.push(gate)
      await gate.promise
    },
    warn: (message) => warnings.push(message)
  })

  for (const docId of ['a', 'b', 'c', 'd']) {
    assert.equal(queue.schedule({ kbId: 'kb', docId, kind: 'image' }), true)
  }
  assert.equal(queue.schedule({ kbId: 'kb', docId: 'e', kind: 'image' }), false)

  assert.equal(queue.activeCount, 1)
  assert.equal(queue.pendingCount, 3)
  assert.deepEqual(started, ['a'])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /queue full/)

  const order = ['a', 'b', 'c', 'd']
  for (const expected of order) {
    assert.equal(started.at(-1), expected)
    gates.shift().resolve()
    await flush()
  }

  assert.deepEqual(started, order)
  assert.equal(queue.activeCount, 0)
  assert.equal(queue.pendingCount, 0)
  queue.dispose()
})

test('schedule coalesces duplicates and force replaces pending with a newer generation', async () => {
  const started = []
  const appliedForce = []
  const executions = []
  const gates = []
  const warnings = []
  const queue = new TranscribeQueue({
    execute: async (job, execution) => {
      started.push(job.docId)
      appliedForce.push(job.force)
      executions.push(execution)
      const gate = deferred()
      gates.push(gate)
      await gate.promise
    },
    warn: (message) => warnings.push(message)
  })

  assert.equal(queue.schedule({ kbId: 'k', docId: 'd', kind: 'image' }), true)
  assert.equal(queue.schedule({ kbId: 'k', docId: 'd', kind: 'image' }), false)
  assert.equal(executions.length, 1)
  const firstGeneration = executions[0].generation
  assert.equal(queue.isCurrent('k', 'd', firstGeneration), true)

  assert.equal(queue.schedule({ kbId: 'k', docId: 'd', kind: 'image', force: true }), true)
  assert.equal(queue.activeCount, 1)
  assert.equal(queue.pendingCount, 1)

  // Duplicate without force while both running and pending: no bump, no cancel.
  assert.equal(queue.schedule({ kbId: 'k', docId: 'd', kind: 'audio' }), false)
  assert.equal(queue.pendingCount, 1)
  assert.equal(executions[0].isCurrent(), false)

  // Second force replaces the pending job rather than queueing another one.
  assert.equal(queue.schedule({ kbId: 'k', docId: 'd', kind: 'audio', force: true }), true)
  assert.equal(queue.pendingCount, 1)
  assert.equal(queue.activeCount, 1)

  // Generation of the pending job is not externally observable until it starts.
  gates.shift().resolve()
  await flush()
  assert.equal(started.length, 2)
  assert.equal(started[1], 'd')
  assert.equal(appliedForce[0], false)
  assert.equal(appliedForce[1], true)
  assert.equal(queue.pendingCount, 0)
  assert.equal(queue.activeCount, 1)
  const latestGeneration = executions[1].generation
  assert.ok(latestGeneration > firstGeneration)
  assert.equal(queue.isCurrent('k', 'd', firstGeneration), false)
  assert.equal(queue.isCurrent('k', 'd', latestGeneration), true)
  assert.equal(executions[1].isCurrent(), true)

  gates.shift().resolve()
  await flush()
  assert.equal(queue.activeCount, 0)
  assert.equal(queue.pendingCount, 0)
  assert.equal(queue.isCurrent('k', 'd', latestGeneration), false)
  assert.deepEqual(warnings, [])
  queue.dispose()
})

test('cancelDoc bumps generation, drops pending work and aborts the active signal', async () => {
  const started = []
  const executions = []
  const gates = []
  const queue = new TranscribeQueue({
    execute: async (job, execution) => {
      started.push(job.docId)
      executions.push(execution)
      const gate = deferred()
      gates.push(gate)
      await gate.promise
    },
    warn: () => {}
  })

  queue.schedule({ kbId: 'k', docId: 'a', kind: 'audio' })
  queue.schedule({ kbId: 'k', docId: 'a', kind: 'audio', force: true })
  queue.schedule({ kbId: 'k', docId: 'b', kind: 'image' })
  assert.equal(queue.activeCount, 1)
  assert.equal(queue.pendingCount, 2)

  const cancelledGeneration = executions[0].generation
  queue.cancelDoc('k', 'a')
  assert.equal(executions[0].signal.aborted, true)
  assert.equal(executions[0].isCurrent(), false)
  assert.equal(queue.isCurrent('k', 'a', cancelledGeneration), false)
  assert.equal(queue.pendingCount, 1)

  gates.shift().resolve()
  await flush()
  assert.deepEqual(started, ['a', 'b'])
  assert.equal(queue.isCurrent('k', 'a', cancelledGeneration), false)

  // Rescheduling after the cancelled work settled never reuses its generation.
  queue.schedule({ kbId: 'k', docId: 'a', kind: 'audio' })
  const startedBefore = started.length
  gates.shift().resolve()
  await flush()
  assert.equal(started.length, startedBefore + 1)
  assert.equal(started.at(-1), 'a')
  const fresh = executions.at(-1)
  assert.notEqual(fresh.generation, cancelledGeneration)
  assert.equal(fresh.isCurrent(), true)
  assert.equal(queue.isCurrent('k', 'a', cancelledGeneration), false)
  assert.equal(queue.isCurrent('k', 'a', fresh.generation), true)

  gates.shift().resolve()
  await flush()
  assert.equal(queue.activeCount, 0)
  assert.equal(queue.pendingCount, 0)
  queue.dispose()
})

test('cancelKb cancels only documents of the target KB', async () => {
  const executions = new Map()
  const gates = []
  const queue = new TranscribeQueue({
    concurrency: 2,
    execute: async (job, execution) => {
      executions.set(`${job.kbId}/${job.docId}`, execution)
      const gate = deferred()
      gates.push(gate)
      await gate.promise
    },
    warn: () => {}
  })

  queue.schedule({ kbId: 'one', docId: 'a', kind: 'image' })
  queue.schedule({ kbId: 'two', docId: 'b', kind: 'audio' })
  queue.schedule({ kbId: 'one', docId: 'c', kind: 'pdf' })
  assert.equal(queue.activeCount, 2)
  assert.equal(queue.pendingCount, 1)

  queue.cancelKb('one')
  const oneA = executions.get('one/a')
  const twoB = executions.get('two/b')
  assert.equal(oneA.signal.aborted, true)
  assert.equal(oneA.isCurrent(), false)
  assert.equal(twoB.signal.aborted, false)
  assert.equal(twoB.isCurrent(), true)
  assert.equal(queue.isCurrent('one', 'a', oneA.generation), false)
  assert.equal(queue.isCurrent('two', 'b', twoB.generation), true)
  assert.equal(queue.pendingCount, 0)

  for (const gate of gates) gate.resolve()
  await flush()
  assert.equal(queue.activeCount, 0)
  assert.equal(queue.pendingCount, 0)
  queue.dispose()
})

test('timeout aborts the signal, invalidates the execution and warns', async () => {
  const warnings = []
  let capturedSignal
  let capturedExecution
  const queue = new TranscribeQueue({
    timeoutMs: (job) => (job.kind === 'audio' ? 1000 : 15),
    execute: async (_job, execution) => {
      capturedSignal = execution.signal
      capturedExecution = execution
      await new Promise(() => {})
    },
    warn: (message) => warnings.push(message)
  })

  assert.equal(queue.schedule({ kbId: 'k', docId: 'a', kind: 'image' }), true)
  assert.equal(queue.activeCount, 1)
  assert.equal(capturedExecution.isCurrent(), true)

  await sleep(50)
  assert.equal(capturedSignal.aborted, true)
  assert.equal(capturedExecution.isCurrent(), false)
  assert.equal(queue.isCurrent('k', 'a', capturedExecution.generation), false)
  assert.equal(queue.activeCount, 0)
  assert.equal(queue.pendingCount, 0)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /timed out/)
  queue.dispose()
})

test('failed execute warns and the queue continues with the next job', async () => {
  const completed = []
  const warnings = []
  const queue = new TranscribeQueue({
    execute: async (job) => {
      if (job.docId === 'bad') throw new Error('boom')
      completed.push(job.docId)
    },
    warn: (message) => warnings.push(message)
  })

  queue.schedule({ kbId: 'k', docId: 'bad', kind: 'image' })
  queue.schedule({ kbId: 'k', docId: 'good', kind: 'image' })
  await flush()
  await flush()

  assert.deepEqual(completed, ['good'])
  assert.equal(queue.activeCount, 0)
  assert.equal(queue.pendingCount, 0)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /failed/)
  assert.match(warnings[0], /boom/)
  queue.dispose()
})

test('dispose aborts active jobs, clears pending state and rejects later work and timers', async () => {
  const warnings = []
  const gates = []
  let capturedSignal
  let capturedExecution
  const queue = new TranscribeQueue({
    pendingLimit: 10,
    timeoutMs: () => 10,
    execute: async (_job, execution) => {
      capturedSignal = execution.signal
      capturedExecution = execution
      const gate = deferred()
      gates.push(gate)
      await gate.promise
    },
    warn: (message) => warnings.push(message)
  })

  queue.schedule({ kbId: 'k', docId: 'a', kind: 'image' })
  queue.schedule({ kbId: 'k', docId: 'b', kind: 'image' })
  assert.equal(queue.activeCount, 1)
  assert.equal(queue.pendingCount, 1)

  queue.dispose()
  assert.equal(capturedSignal.aborted, true)
  assert.equal(capturedExecution.isCurrent(), false)
  assert.equal(queue.activeCount, 0)
  assert.equal(queue.pendingCount, 0)
  assert.equal(queue.schedule({ kbId: 'k', docId: 'c', kind: 'image' }), false)
  assert.equal(queue.isCurrent('k', 'a', capturedExecution.generation), false)
  assert.equal(queue.cancelDoc('k', 'a'), undefined)
  assert.equal(queue.cancelKb('k'), undefined)

  // Timers were cleared: nothing fires a timeout warning after disposal.
  await sleep(40)
  assert.deepEqual(warnings, [])
  gates[0].resolve()
  await flush()
  assert.equal(queue.activeCount, 0)
  assert.equal(queue.pendingCount, 0)
})

test('late rejections after timeout, cancel and dispose stay handled', async () => {
  const unhandled = []
  const onUnhandled = (reason) => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  try {
    const gates = []
    const queue = new TranscribeQueue({
      timeoutMs: (job) => (job.docId === 'timeout' ? 10 : 500),
      execute: async (_job) => {
        const gate = deferred()
        gates.push(gate)
        await gate.promise
      },
      warn: () => {}
    })

    queue.schedule({ kbId: 'k', docId: 'timeout', kind: 'image' })
    await sleep(30)
    gates[0].reject(new Error('late timeout rejection'))

    queue.schedule({ kbId: 'k', docId: 'cancel', kind: 'image' })
    await flush()
    const cancelGate = gates.at(-1)
    queue.cancelDoc('k', 'cancel')
    cancelGate.reject(new Error('late cancel rejection'))
    await flush()

    queue.schedule({ kbId: 'k', docId: 'dispose', kind: 'audio' })
    await flush()
    const disposeGate = gates.at(-1)
    queue.dispose()
    disposeGate.reject(new Error('late dispose rejection'))
    await sleep(20)

    assert.deepEqual(unhandled, [])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('onSettled reports done, failed, timeout and cancels pending work exactly once', async () => {
  const events = []
  const perJob = []
  const warnings = []
  const gates = new Map()
  const queue = new TranscribeQueue({
    concurrency: 1,
    pendingLimit: 10,
    timeoutMs: (job) => (job.docId === 'timeout' ? 10 : 1000),
    execute: async (job, execution) => {
      execution.signal.addEventListener('abort', () => {
        const gate = gates.get(`${job.kbId}/${job.docId}`)
        if (gate !== undefined) gate.reject(new Error('aborted'))
      })
      if (job.docId === 'timeout') return await new Promise(() => {})
      if (job.docId === 'bad') throw new Error('transcribe exploded')
      const gate = deferred()
      gates.set(`${job.kbId}/${job.docId}`, gate)
      await gate.promise
    },
    onSettled: (job, outcome) => events.push([`${job.kbId}/${job.docId}/${job.kind}`, outcome]),
    warn: (message) => warnings.push(message)
  })

  assert.equal(
    queue.schedule({
      kbId: 'k',
      docId: 'ok',
      kind: 'image',
      onSettled: (outcome) => perJob.push(['ok', outcome])
    }),
    true
  )
  assert.equal(
    queue.schedule({
      kbId: 'k',
      docId: 'bad',
      kind: 'image',
      onSettled: (outcome) => perJob.push(['bad', outcome])
    }),
    true
  )
  assert.equal(
    queue.schedule({
      kbId: 'k',
      docId: 'timeout',
      kind: 'audio',
      onSettled: (outcome) => perJob.push(['timeout', outcome])
    }),
    true
  )
  // Coalesced duplicate: no extra schedule, no extra settlement.
  assert.equal(queue.schedule({ kbId: 'k', docId: 'timeout', kind: 'audio' }), false)

  gates.get('k/ok').resolve()
  await flush()
  await sleep(40)
  await flush()
  await sleep(20)

  assert.deepEqual(events, [
    ['k/ok/image', 'done'],
    ['k/bad/image', 'failed'],
    ['k/timeout/audio', 'timeout']
  ])
  assert.deepEqual(perJob, [
    ['ok', 'done'],
    ['bad', 'failed'],
    ['timeout', 'timeout']
  ])
  assert.equal(warnings.filter((message) => message.includes('timed out')).length, 1)
  assert.equal(warnings.filter((message) => message.includes('failed')).length, 1)
  queue.dispose()
})

test('onSettled reports cancelled for pending cancel, force replacement, active cancel and dispose', async () => {
  const events = []
  const gates = new Map()
  const queue = new TranscribeQueue({
    concurrency: 1,
    pendingLimit: 10,
    execute: async (job) => {
      const gate = deferred()
      gates.set(`${job.kbId}/${job.docId}`, gate)
      await gate.promise
    },
    onSettled: (job, outcome) => events.push([`${job.kbId}/${job.docId}`, outcome]),
    warn: () => {}
  })

  queue.schedule({ kbId: 'k', docId: 'a', kind: 'image' })
  await flush()
  // Force queues a newer pending job behind the active one; forcing again replaces that pending job.
  queue.schedule({ kbId: 'k', docId: 'a', kind: 'image', force: true })
  assert.deepEqual(events, [])
  queue.schedule({ kbId: 'k', docId: 'a', kind: 'image', force: true })
  assert.deepEqual(events, [['k/a', 'cancelled']])

  queue.schedule({ kbId: 'k', docId: 'b', kind: 'image' })
  queue.cancelDoc('k', 'b')
  assert.deepEqual(events.at(-1), ['k/b', 'cancelled'])

  // Cancelling the doc aborts the active execution (settles on its promise) and cancels the pending job now.
  queue.cancelDoc('k', 'a')
  assert.deepEqual(events.at(-1), ['k/a', 'cancelled'])

  queue.schedule({ kbId: 'k', docId: 'c', kind: 'image' })
  queue.dispose()
  assert.deepEqual(events.slice(-2), [
    ['k/a', 'cancelled'],
    ['k/c', 'cancelled']
  ])

  // Resolving the active execution after dispose must not emit a second settlement.
  gates.get('k/a').resolve()
  await flush()
  assert.equal(events.filter(([key]) => key === 'k/a').length, 3)
  assert.equal(events.filter(([key]) => key === 'k/b').length, 1)
  assert.equal(events.filter(([key]) => key === 'k/c').length, 1)
})

test('onSettled callback failures are warned and never break scheduling', async () => {
  const warnings = []
  const events = []
  const queue = new TranscribeQueue({
    execute: async () => {},
    onSettled: (job, outcome) => {
      events.push([job.docId, outcome])
      throw new Error('callback exploded')
    },
    warn: (message) => warnings.push(message)
  })
  queue.schedule({ kbId: 'k', docId: 'a', kind: 'image' })
  await flush()
  await flush()
  assert.deepEqual(events, [['a', 'done']])
  assert.ok(warnings.some((message) => message.includes('onSettled callback failed')))
  queue.dispose()
})
