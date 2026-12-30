import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { jest, spyOn } from 'bun:test'
import chokidar, { type FSWatcher } from 'chokidar'
import * as cronTasks from '../cronTasks.js'
import * as locks from '../cronTasksLock.js'
import * as analytics from '../../services/analytics/index.js'
import * as debug from '../debug.js'
import { createCronScheduler } from '../cronScheduler.js'

jest.useFakeTimers()
jest.setSystemTime(new Date('2026-01-01T00:00:00Z'))
const mode = process.argv[2]
const editedLater = mode === 'edited-after-failed-removal'
const failedRemoval = mode === 'failed-removal' || editedLater
const dueAfterStart = mode === 'due-during-takeover' || failedRemoval
const overlapping = mode === 'overlapping-takeover'
const failedTakeover = mode === 'failed-takeover' || mode === 'stopped-retry'
const failedStartup = mode === 'failed-startup'
const stalePassive = mode === 'stale-passive-read'
const restartPending = mode === 'restart-pending-read'
const takeover = mode === 'takeover' || mode === 'stopped-takeover' || overlapping || failedTakeover || stalePassive
const now = Date.now()
const overdue: cronTasks.CronTask = {
  id: 'missed-task', cron: '* * * * *', prompt: 'missed prompt', createdAt: now - 120_000,
}
const nearTask = { ...overdue, id: 'near-task', prompt: 'near prompt', createdAt: now }
const jitter = { ...cronTasks.DEFAULT_CRON_JITTER_CONFIG, oneShotMaxMs: 0, oneShotFloorMs: 0 }
// Keep an overdue cached task that disappears from disk before takeover.
// Without the owned-reload guard it would execute while the refresh is pending.
let tasks = dueAfterStart ? [nearTask] : takeover
  ? [{ ...overdue, id: 'stale-task', prompt: 'stale prompt' }]
  : [overdue]
let owned = mode === 'owner' || mode === 'filtered' || failedStartup || restartPending
let readCalls = 0
let lockCalls = 0
const pendingProbes: Array<(owned: boolean) => void> = []
let resolveFirstRead!: () => void
const firstRead = new Promise<void>(resolve => { resolveFirstRead = resolve })
let resolveSecondRead!: () => void
const secondRead = new Promise<void>(resolve => { resolveSecondRead = resolve })
let releaseInitialRead!: () => void
const initialRead = new Promise<void>(resolve => { releaseInitialRead = resolve })
let releaseReload!: () => void
const reload = new Promise<void>(resolve => { releaseReload = resolve })
const removed: string[] = []
const missed: cronTasks.CronTask[][] = []
const fired: string[] = []
const watcher = Object.assign(new EventEmitter(), { close: async () => {} })
const spies = [
  spyOn(chokidar, 'watch').mockReturnValue(watcher as unknown as FSWatcher),
  spyOn(analytics, 'logEvent').mockImplementation(() => {}),
  spyOn(debug, 'logForDebugging').mockImplementation(() => {}),
  spyOn(locks, 'tryAcquireSchedulerLock').mockImplementation(async () => {
    lockCalls++
    if (overlapping && lockCalls > 1) {
      return new Promise<boolean>(resolve => { pendingProbes.push(resolve) })
    }
    return owned
  }),
  spyOn(locks, 'releaseSchedulerLock').mockImplementation(async () => {}),
  spyOn(cronTasks, 'hasCronTasksSync').mockReturnValue(true),
  spyOn(cronTasks, 'readCronTasksResult').mockImplementation(async () => {
    readCalls++
    const currentRead = readCalls
    const snapshot = [...tasks]
    resolveFirstRead()
    if (currentRead === 2) resolveSecondRead()
    if (currentRead === 1 && (stalePassive || restartPending)) await initialRead
    if (restartPending && currentRead === 1) return { ok: false }
    if ((failedTakeover && readCalls === 2) || (failedStartup && readCalls === 1)) return { ok: false }
    if (currentRead > 1 && (takeover || failedStartup || restartPending)) await reload
    return { ok: true, tasks: snapshot }
  }),
  spyOn(cronTasks, 'removeCronTasks').mockImplementation(async ids => {
    removed.push(...ids)
    if (failedRemoval) throw new Error('read-only')
    tasks = tasks.filter(task => !ids.includes(task.id))
    if (dueAfterStart) watcher.emit('change')
  }),
]
const scheduler = createCronScheduler({
  dir: '/unused-cron-fixture',
  lockIdentity: 'test-session',
  isLoading: () => false,
  onFire: prompt => { fired.push(prompt) },
  onMissed: list => { missed.push(list) },
  ...(dueAfterStart ? { getJitterConfig: () => jitter } : {}),
  ...(mode === 'filtered' ? { filter: () => false } : {}),
})

async function flushContinuations() {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

try {
  scheduler.start()
  await firstRead
  await flushContinuations()

  if (mode === 'owner') {
    assert.deepEqual(missed, [[overdue]])
    assert.deepEqual(removed, ['missed-task'])
  } else {
    assert.deepEqual(missed, [], 'a passive or filtered scheduler must not surface missed tasks')
    assert.deepEqual(removed, [], 'a passive or filtered scheduler must not delete tasks')
  }

  if (dueAfterStart) {
    const due = cronTasks.oneShotJitteredNextCronRunMs(nearTask.cron, nearTask.createdAt, nearTask.id, jitter)
    assert(due !== null && due > now + 1000)
    jest.advanceTimersByTime(due - now - 1000)
    await flushContinuations()
    owned = true
    jest.advanceTimersByTime(5000)
    await flushContinuations()
    assert.deepEqual(missed, [], 'a task due during this running session is not a startup miss')
    jest.advanceTimersByTime(1000)
    await flushContinuations()
    assert.deepEqual(fired, ['near prompt'])
    assert.deepEqual(removed, ['near-task'])
  }

  if (editedLater) {
    jest.advanceTimersByTime(2000)
    await flushContinuations()
    assert.deepEqual(fired, ['near prompt'], 'the unchanged task stays blocked')
    tasks = [{ ...nearTask, prompt: 'edited prompt' }]
    watcher.emit('change')
    await flushContinuations()
    jest.advanceTimersByTime(1000)
    await flushContinuations()
  }

  if (takeover) {
    // The previous owner could have changed tasks without a watcher event.
    // A new owner must refresh disk state before checking or notifying.
    tasks = [overdue]
    owned = true
    jest.advanceTimersByTime(5000)
    await flushContinuations()
    if (overlapping) {
      assert.equal(pendingProbes.length, 1)
      jest.advanceTimersByTime(5000)
      await flushContinuations()
      assert.equal(pendingProbes.length, 2)
      pendingProbes[0]!(true)
      await flushContinuations()
      pendingProbes[1]!(true)
      await flushContinuations()
    }
    assert.equal(readCalls, 2, 'takeover must reload tasks under the acquired lease')
    if (mode === 'stopped-retry') scheduler.stop()
    jest.advanceTimersByTime(999)
    await flushContinuations()
    assert.equal(readCalls, 2, 'retry must wait for its interval')
    jest.advanceTimersByTime(1)
    await flushContinuations()
    if (failedTakeover) {
      assert.equal(readCalls, mode === 'stopped-retry' ? 2 : 3, 'retry a failed owned read unless stopped')
    }
    assert.deepEqual(missed, [], 'wait for the owned reload to finish')
    assert.deepEqual(fired, [], 'do not fire stale tasks during the owned reload')
    if (mode === 'stopped-takeover') scheduler.stop()
    releaseReload()
    await flushContinuations()
    const shouldNotify = mode === 'takeover' || overlapping || mode === 'failed-takeover' || stalePassive
    assert.deepEqual(missed, shouldNotify ? [[overdue]] : [])
    assert.deepEqual(removed, shouldNotify ? ['missed-task'] : [])
    if (stalePassive) {
      releaseInitialRead()
      await flushContinuations()
    }
  }

  if (failedStartup) {
    jest.advanceTimersByTime(999)
    await flushContinuations()
    assert.equal(readCalls, 1)
    jest.advanceTimersByTime(1)
    await flushContinuations()
    assert.equal(readCalls, 2, 'startup must retry its failed owned read')
    assert.deepEqual(fired, [])
    assert.deepEqual(missed, [])
    releaseReload()
    await flushContinuations()
    assert.deepEqual(missed, [[overdue]])
    assert.deepEqual(removed, ['missed-task'])
  }

  if (restartPending) {
    scheduler.stop()
    scheduler.start()
    await secondRead
    releaseInitialRead()
    await flushContinuations()
    jest.advanceTimersByTime(1000)
    await flushContinuations()
    assert.equal(readCalls, 2, 'the old lifecycle must not retry over the new owned read')
    assert.deepEqual(missed, [])
    releaseReload()
    await flushContinuations()
    assert.deepEqual(missed, [[overdue]])
    assert.deepEqual(removed, ['missed-task'])
  }

  jest.advanceTimersByTime(2000)
  await flushContinuations()
  const expectedFired = editedLater ? ['near prompt', 'edited prompt'] : dueAfterStart ? ['near prompt'] : []
  assert.deepEqual(fired, expectedFired, 'only tasks due during the session execute as ordinary prompts')
  if (mode === 'passive' || mode === 'filtered') {
    assert.deepEqual(missed, [])
    assert.deepEqual(removed, [])
  }
  console.log('ok')
} finally {
  releaseInitialRead()
  releaseReload()
  scheduler.stop()
  jest.useRealTimers()
  for (const spy of spies.reverse()) spy.mockRestore()
}
