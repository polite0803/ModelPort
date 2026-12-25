import { test } from 'node:test'
import assert from 'node:assert/strict'

import { bootstrapStore, loadModule } from '../routes/harness.mjs'

const harness = await bootstrapStore({})
const { scheduler } = await loadModule('main/scheduler/Scheduler.ts')
const schedulerModule = await loadModule('main/scheduler/amdDailyActivation.ts')
const {
  configureAmdDailyActivation,
  runAmdDailyActivation,
} = schedulerModule

const TASK_NAME = 'amd-tokenfactory-daily-activation'

function taskStatus() {
  return scheduler.status().find((task: { name: string }) => task.name === TASK_NAME)
}

test('configure registers only when enabled, is idempotent, and unregisters on disable', async () => {
  try {
    configureAmdDailyActivation({ enabled: false, attemptedDayByAccount: {} })
    assert.equal(taskStatus(), undefined)
    assert.equal(scheduler.status().length, 0)

    configureAmdDailyActivation({ enabled: true, attemptedDayByAccount: {} })
    const first = taskStatus()
    assert.ok(first)
    assert.equal(first.intervalMs, 30 * 60_000)
    assert.equal(scheduler.status().length, 1)

    configureAmdDailyActivation({ enabled: true, attemptedDayByAccount: {} })
    assert.equal(scheduler.status().length, 1, 're-enabling does not duplicate the task')

    configureAmdDailyActivation({ enabled: false, attemptedDayByAccount: {} })
    assert.equal(taskStatus(), undefined)
    assert.equal(scheduler.status().length, 0)
  } finally {
    configureAmdDailyActivation({ enabled: false, attemptedDayByAccount: {} })
    scheduler.stop()
  }
})

test('start runs the task once via runOnStart', async () => {
  let calls = 0
  const logs: string[] = []
  const deps = {
    run: async () => { calls += 1 },
    log: (message: string) => { logs.push(message) },
  }
  try {
    configureAmdDailyActivation({ enabled: true, attemptedDayByAccount: {} }, deps)
    assert.equal(calls, 0, 'nothing runs before scheduler.start()')
    scheduler.start()
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(calls, 1, 'runOnStart fires one round on start')
    assert.deepEqual(logs, [])
  } finally {
    configureAmdDailyActivation({ enabled: false, attemptedDayByAccount: {} })
    scheduler.stop()
  }
})

test('a throwing run is absorbed into the log instead of rejecting', async () => {
  const logs: string[] = []
  await runAmdDailyActivation({
    run: async () => { throw new Error('upstream exploded') },
    log: (message: string) => { logs.push(message) },
  })
  assert.equal(logs.length, 1)
  assert.ok(logs[0].includes('upstream exploded'))
})

test('triggerNow is a no-op for an unregistered task', async () => {
  await schedulerModule.triggerAmdDailyActivationNow()
  assert.equal(taskStatus(), undefined)
})

test.after(() => {
  scheduler.stop()
  harness.dispose()
})
