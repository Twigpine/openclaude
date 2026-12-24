import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  aggregateClaudeCodeStats,
  aggregateClaudeCodeStatsForRange,
} from '../stats.js'
import {
  getClaudeConfigHomeDirOverrideForTesting,
  setClaudeConfigHomeDirForTesting,
} from '../envUtils.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
import {
  getYesterdayDateString,
  SPECULATION_TIME_CACHE_VERSION,
  toDateString,
  STATS_CACHE_VERSION,
  type PersistedStatsCache,
} from '../statsCache.js'

let configDir: string | undefined
const originalConfigDir = getClaudeConfigHomeDirOverrideForTesting()

beforeEach(async () => {
  await acquireSharedMutationLock('utils/stats.speculationRange.test.ts')
  configDir = await mkdtemp(join(tmpdir(), 'openclaude-stats-range-'))
  setClaudeConfigHomeDirForTesting(configDir)
})

afterEach(async () => {
  try {
    setClaudeConfigHomeDirForTesting(originalConfigDir)
    if (configDir) {
      await rm(configDir, { recursive: true, force: true })
      configDir = undefined
    }
  } finally {
    releaseSharedMutationLock()
  }
})

async function writeSession(
  filename: string,
  entries: unknown[],
): Promise<void> {
  if (!configDir) throw new Error('Test config directory is not initialized')
  const projectDir = join(configDir, 'projects', 'range-test')
  await mkdir(projectDir, { recursive: true })
  await writeFile(
    join(projectDir, filename),
    `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`,
  )
}

function dateDaysAgo(days: number): Date {
  const now = new Date()
  now.setDate(now.getDate() - days)
  return now
}

test('date-range stats include only valid speculation accepts inside the range', async () => {
  const now = new Date()
  const today = now.toISOString()
  const outsideRange = dateDaysAgo(60)

  const entries = [
    {
      type: 'user',
      timestamp: today,
      message: { content: 'current session' },
      uuid: 'range-test-user',
      parentUuid: null,
      isSidechain: false,
    },
    {
      type: 'speculation-accept',
      timestamp: outsideRange.toISOString(),
      timeSavedMs: 60_000,
    },
    {
      type: 'speculation-accept',
      timestamp: { toString: null },
      timeSavedMs: 10_000,
    },
    {
      type: 'speculation-accept',
      timestamp: today,
      timeSavedMs: 2_500,
    },
  ]
  await writeSession('session.jsonl', entries)

  const stats = await aggregateClaudeCodeStatsForRange('30d')

  expect(stats.totalSpeculationTimeSavedMs).toBe(2_500)
})

test('large resumed sessions retain speculation accepts within the date range', async () => {
  const oldTimestamp = dateDaysAgo(60).toISOString()
  const today = new Date().toISOString()

  await writeSession('large-session.jsonl', [
    {
      type: 'user',
      timestamp: oldTimestamp,
      message: { content: 'old session start' },
      uuid: 'large-session-start',
      parentUuid: null,
      isSidechain: false,
    },
    {
      type: 'assistant',
      timestamp: oldTimestamp,
      message: { content: 'x'.repeat(70_000) },
      uuid: 'large-session-body',
      parentUuid: 'large-session-start',
      isSidechain: false,
    },
    {
      type: 'speculation-accept',
      timestamp: today,
      timeSavedMs: 4_000,
    },
  ])

  const stats = await aggregateClaudeCodeStatsForRange('30d')

  expect(stats.totalSpeculationTimeSavedMs).toBe(4_000)
})

test('cache catch-up persists speculation-only historical totals', async () => {
  const yesterday = getYesterdayDateString()
  const lastComputed = toDateString(dateDaysAgo(2))
  const oldTimestamp = dateDaysAgo(3).toISOString()
  const yesterdayTimestamp = dateDaysAgo(1).toISOString()
  if (!configDir) throw new Error('Test config directory is not initialized')

  await writeFile(
    join(configDir, 'stats-cache.json'),
    JSON.stringify({
      version: STATS_CACHE_VERSION,
      lastComputedDate: lastComputed,
      dailyActivity: [],
      dailyModelTokens: [],
      modelUsage: {},
      totalSessions: 0,
      totalMessages: 0,
      longestSession: null,
      firstSessionDate: null,
      hourCounts: {},
      totalSpeculationTimeSavedMs: 1_000,
      speculationTimeCacheVersion: SPECULATION_TIME_CACHE_VERSION,
    }),
  )
  await writeSession('old-session.jsonl', [
    {
      type: 'user',
      timestamp: oldTimestamp,
      message: { content: 'old session' },
      uuid: 'old-session-user',
      parentUuid: null,
      isSidechain: false,
    },
    {
      type: 'speculation-accept',
      timestamp: yesterdayTimestamp,
      timeSavedMs: 2_500,
    },
  ])

  const stats = await aggregateClaudeCodeStats()

  expect(stats.totalSpeculationTimeSavedMs).toBe(3_500)
  expect(toDateString(new Date(yesterdayTimestamp))).toBe(yesterday)

  const persistedCache = JSON.parse(
    await readFile(join(configDir, 'stats-cache.json'), 'utf-8'),
  ) as PersistedStatsCache
  expect(persistedCache.totalSpeculationTimeSavedMs).toBe(3_500)
  expect(persistedCache.lastComputedDate).toBe(yesterday)
})

test('legacy caches rebuild speculation totals without duplicating catch-up events', async () => {
  const yesterday = getYesterdayDateString()
  const lastComputed = toDateString(dateDaysAgo(2))
  const oldTimestamp = dateDaysAgo(3).toISOString()
  const yesterdayTimestamp = dateDaysAgo(1).toISOString()
  if (!configDir) throw new Error('Test config directory is not initialized')

  await writeFile(
    join(configDir, 'stats-cache.json'),
    JSON.stringify({
      version: STATS_CACHE_VERSION - 1,
      lastComputedDate: lastComputed,
      dailyActivity: [],
      dailyModelTokens: [],
      modelUsage: {},
      totalSessions: 4,
      totalMessages: 17,
      longestSession: null,
      firstSessionDate: oldTimestamp,
      hourCounts: {},
      totalSpeculationTimeSavedMs: 6_000,
    }),
  )
  await writeSession('legacy-session.jsonl', [
    {
      type: 'user',
      timestamp: oldTimestamp,
      message: { content: 'old session' },
      uuid: 'legacy-session-user',
      parentUuid: null,
      isSidechain: false,
    },
    {
      type: 'speculation-accept',
      timestamp: yesterdayTimestamp,
      timeSavedMs: 2_500,
    },
  ])

  const stats = await aggregateClaudeCodeStats()

  expect(stats.totalSpeculationTimeSavedMs).toBe(2_500)
  expect(stats.totalSessions).toBe(4)
  expect(stats.totalMessages).toBe(17)

  const persistedCache = JSON.parse(
    await readFile(join(configDir, 'stats-cache.json'), 'utf-8'),
  ) as PersistedStatsCache
  expect(persistedCache.totalSpeculationTimeSavedMs).toBe(2_500)
  expect(persistedCache.lastComputedDate).toBe(yesterday)
  expect(persistedCache.speculationTimeCacheVersion).toBe(
    SPECULATION_TIME_CACHE_VERSION,
  )
  expect(persistedCache.totalSessions).toBe(4)
  expect(persistedCache.totalMessages).toBe(17)
})
