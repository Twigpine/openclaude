import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { jest, spyOn } from 'bun:test'
import chokidar, { type FSWatcher } from 'chokidar'
import * as cronTasks from '../cronTasks.js'
import * as locks from '../cronTasksLock.js'
import * as analytics from '../../services/analytics/index.js'
import * as debug from '../debug.js'
import { createCronScheduler } from '../cronScheduler.js'

const mode = process.argv[2]
const overlapping = mode === 'overlapping-takeover'
const takeover = mode === 'takeover' || mode === 'stopped-takeover' || overlapping
const now = Date.now()
const overdue: cronTasks.CronTask = {
  id: 'missed-task', cron: '* * * * *', prompt: 'missed prompt', createdAt: now - 120_000,
}
// Keep an overdue cached task that disappears from disk before takeover.
// Without the owned-reload guard it would execute while the refresh is pending.
let tasks = takeover
  ? [{ ...overdue, id: 'stale-task', prompt: 'stale prompt' }]
  : [overdue]
let owned = mode === 'owner' || mode === 'filtered'
let readCalls = 0
let lockCalls = 0
const pendingProbes: Array<(owned: boolean) => void> = []
let resolveFirstRead!: () => void
const firstRead = new Promise<void>(resolve => { resolveFirstRead = resolve })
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
  spyOn(cronTasks, 'readCronTasks').mockImplementation(async () => {
    readCalls++
    resolveFirstRead()
    if (readCalls > 1 && takeover) await reload
    return tasks
  }),
  spyOn(cronTasks, 'removeCronTasks').mockImplementation(async ids => {
    removed.push(...ids)
    tasks = tasks.filter(task => !ids.includes(task.id))
  }),
]
const scheduler = createCronScheduler({
  dir: '/unused-cron-fixture',
  lockIdentity: 'test-session',
  isLoading: () => false,
  onFire: prompt => { fired.push(prompt) },
  onMissed: list => { missed.push(list) },
  ...(mode === 'filtered' ? { filter: () => false } : {}),
})

async function flushContinuations() {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

jest.useFakeTimers()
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
    jest.advanceTimersByTime(1000)
    await flushContinuations()
    assert.deepEqual(missed, [], 'wait for the owned reload to finish')
    assert.deepEqual(fired, [], 'do not fire stale tasks during the owned reload')
    if (mode === 'stopped-takeover') scheduler.stop()
    releaseReload()
    await flushContinuations()
    assert.deepEqual(missed, mode === 'takeover' || overlapping ? [[overdue]] : [])
    assert.deepEqual(removed, mode === 'takeover' || overlapping ? ['missed-task'] : [])
  }

  jest.advanceTimersByTime(2000)
  await flushContinuations()
  assert.deepEqual(fired, [], 'missed tasks must never execute as ordinary prompts')
  if (mode === 'passive' || mode === 'filtered') {
    assert.deepEqual(missed, [])
    assert.deepEqual(removed, [])
  }
  console.log('ok')
} finally {
  releaseReload()
  scheduler.stop()
  jest.useRealTimers()
  for (const spy of spies.reverse()) spy.mockRestore()
}
