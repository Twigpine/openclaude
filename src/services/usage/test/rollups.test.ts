import type { BetaUsage as Usage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { appendFile, mkdir, writeFile } from 'fs/promises'
import * as fsPromises from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  getAllowedSettingSources,
  getFlagSettingsInline,
  setAllowedSettingSources,
  setFlagSettingsInline,
  setSessionPersistenceDisabled,
} from '../../../bootstrap/state.js'
import { resetSettingsCache } from '../../../utils/settings/settingsCache.js'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import * as settingsModule from '../../../utils/settings/settings.js'
import * as lockfile from '../../../utils/lockfile.js'
import * as ledger from '.././ledger.js'
import {
  getUsageEventsDir,
  getUsageEventsFile,
  getUsageRollupFile,
  getUsageRollupsDir,
  listDateKeys,
  shiftDateKey,
  startOfLocalDay,
  toLocalDateKey,
} from '.././paths.js'
import { calculateKnownUSDCost } from '../../../utils/modelCost.js'
import { estimateUsageRowCostUSD } from '.././pricing.js'
import {
  aggregateUsageEvents,
  appendToPrunedUsageDay,
  getUsageDayRollups,
  readUsageRollupFile,
  rollUpAndPruneUsageEvents,
} from '.././rollups.js'
import type { UsageEvent } from '.././types.js'

let usageDir: string
let seq = 0

function makeUsageEvent(overrides: Partial<UsageEvent> = {}): UsageEvent {
  seq++
  return {
    v: 1,
    id: `e${String(seq).padStart(11, '0')}`,
    ts: Date.now(),
    session: 's1',
    project: '/work/app',
    model: 'qwen/qwen3.8-max',
    route: 'gitlawb-opengateway',
    source: 'repl_main_thread',
    input: 100,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    webSearch: 0,
    ...overrides,
  }
}

const savedRow = {
  model: 'qwen/qwen3.8-max',
  route: 'gitlawb-opengateway',
  source: 'repl_main_thread',
  project: '/work/app',
  requests: 1,
  unreported: 0,
  noCacheRequests: 0,
  noCacheInputTokens: 0,
  input: 100,
  output: 10,
  cacheRead: 0,
  cacheWrite: 0,
  webSearch: 0,
}

/** Rollup file text whose only day, 2026-11-01, has `overrides` applied. */
function rollupWithDay(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    version: 1,
    days: {
      '2026-11-01': { rows: [savedRow], sessions: ['s1'], sourceBytes: 10, ...overrides },
    },
  })
}

async function writeDay(dateKey: string, events: UsageEvent[]): Promise<void> {
  await mkdir(getUsageEventsDir(usageDir), { recursive: true })
  await appendFile(
    getUsageEventsFile(dateKey, usageDir),
    events.map(event => JSON.stringify(event) + '\n').join(''),
  )
}

function at(dateKey: string, hour = 12): number {
  const date = startOfLocalDay(dateKey)
  date.setHours(hour)
  return date.getTime()
}

let restorePersistenceEnv: (() => void) | undefined

beforeEach(() => {
  restorePersistenceEnv = snapshotEnv(['TEST_ENABLE_SESSION_PERSISTENCE'])
  usageDir = mkdtempSync(join(tmpdir(), 'usage-rollups-'))
  // Rollups are only saved while session persistence is allowed.
  process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
})

afterEach(() => {
  restorePersistenceEnv?.()
  restorePersistenceEnv = undefined
  rmSync(usageDir, { recursive: true, force: true })
})

describe('aggregateUsageEvents', () => {
  test('groups by model, route, source, project and fast mode', () => {
    const { rows, sessions } = aggregateUsageEvents([
      makeUsageEvent({ session: 'b' }),
      makeUsageEvent({ session: 'a', input: 50 }),
      makeUsageEvent({ source: 'compact' }),
      makeUsageEvent({ fast: true }),
      makeUsageEvent({
        unreported: true,
        input: 0,
        output: 0,
      }),
    ])
    expect(sessions).toEqual(['a', 'b', 's1'])
    expect(rows).toHaveLength(3)
    const main = rows.find(row => row.source === 'repl_main_thread' && !row.fast)
    expect(main).toMatchObject({ requests: 3, unreported: 1, input: 150, output: 20 })
    expect(rows.find(row => row.fast)?.requests).toBe(1)
  })

  test('tracks input of providers that do not report cache use', () => {
    const { rows } = aggregateUsageEvents([
      makeUsageEvent({ noCache: true, input: 70, cacheRead: 0, cacheWrite: 0 }),
      makeUsageEvent({ input: 30, cacheRead: 60 }),
    ])
    expect(rows[0]).toMatchObject({ noCacheRequests: 1, noCacheInputTokens: 70 })
  })

  test('splits Haiku 5.5 requests by prompt-size tier so each tier prices accurately', () => {
    const { rows } = aggregateUsageEvents([
      makeUsageEvent({
        model: 'claude-haiku-5-5',
        input: 60_000,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      }),
      makeUsageEvent({
        model: 'claude-haiku-5-5',
        input: 60_000,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      }),
    ])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      requests: 2,
      input: 120_000,
      promptTier: 'standard',
    })
    expect(estimateUsageRowCostUSD(rows[0]!)).toBeCloseTo(0.012)

    const long = aggregateUsageEvents([
      makeUsageEvent({
        model: 'claude-haiku-5-5',
        input: 200_000,
        output: 1_000,
        cacheRead: 0,
        cacheWrite: 0,
      }),
      makeUsageEvent({
        model: 'claude-haiku-5-5',
        input: 200_000,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      }),
    ])
    expect(long.rows).toHaveLength(1)
    expect(long.rows[0]).toMatchObject({
      requests: 2,
      input: 400_000,
      output: 1_000,
      promptTier: 'long',
    })
    expect(estimateUsageRowCostUSD(long.rows[0]!)).toBeCloseTo(0.2025)

    const mixed = aggregateUsageEvents([
      makeUsageEvent({
        model: 'claude-haiku-5-5',
        input: 60_000,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      }),
      makeUsageEvent({
        model: 'claude-haiku-5-5',
        input: 200_000,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      }),
    ])
    expect(mixed.rows).toHaveLength(2)
    const totalMixedCost = mixed.rows.reduce(
      (sum, row) => sum + (estimateUsageRowCostUSD(row) ?? 0),
      0,
    )
    expect(totalMixedCost).toBeCloseTo(0.106)
  })

  test('returns null for legacy multi-request Haiku 5.5 rows whose tiers cannot be recovered', () => {
    const legacyBase = {
      model: 'claude-haiku-5-5',
      route: 'anthropic',
      source: 'repl_main_thread',
      project: '/work/app',
      unreported: 0,
      noCacheRequests: 0,
      noCacheInputTokens: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      webSearch: 0,
    }
    // Two 200K requests without promptTier cannot be recovered as standard vs long.
    expect(
      estimateUsageRowCostUSD({ ...legacyBase, requests: 2, input: 400_000 }),
    ).toBeNull()
    // Summed tokens <= 100K guarantees every request was in the standard tier.
    expect(
      estimateUsageRowCostUSD({ ...legacyBase, requests: 2, input: 80_000 }),
    ).toBeCloseTo(0.008)
    // A single request's exact size is known even without promptTier.
    expect(
      estimateUsageRowCostUSD({ ...legacyBase, requests: 1, input: 200_000 }),
    ).toBeCloseTo(0.1)
  })

  test('prices a recorded fast request when this session cannot use fast mode', () => {
    const previous = process.env.OPENCLAUDE_DISABLE_FAST_MODE
    process.env.OPENCLAUDE_DISABLE_FAST_MODE = '1'
    try {
      const live = calculateKnownUSDCost('claude-opus-5-5', {
        input_tokens: 1_000_000,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        speed: 'fast',
      } as Usage)
      expect(live).toBeCloseTo(4)
      const { rows } = aggregateUsageEvents([
        makeUsageEvent({
          model: 'claude-opus-5-5',
          fast: true,
          input: 1_000_000,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        }),
      ])
      expect(estimateUsageRowCostUSD(rows[0]!)).toBeCloseTo(8)
      expect(estimateUsageRowCostUSD({
        model: 'claude-fable-5-2',
        route: 'anthropic',
        source: 'repl_main_thread',
        project: '/work/app',
        requests: 1,
        unreported: 0,
        noCacheRequests: 0,
        noCacheInputTokens: 0,
        input: 100_000,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        webSearch: 0,
        fast: true,
      })).toBeCloseTo(1.6)
    } finally {
      if (previous === undefined) delete process.env.OPENCLAUDE_DISABLE_FAST_MODE
      else process.env.OPENCLAUDE_DISABLE_FAST_MODE = previous
    }
  })

  test('modelPricing overrides apply at display time without poisoning persisted rollups', async () => {
    await acquireSharedMutationLock('services/usage/rollups.test.ts')
    const previousSources = getAllowedSettingSources()
    const previousInline = getFlagSettingsInline()
    const yesterday = '2026-11-08'
    const today = '2026-11-09'
    const zeroPrice = {
      inputTokens: 0,
      outputTokens: 0,
      promptCacheReadTokens: 0,
      promptCacheWriteTokens: 0,
      webSearchRequests: 0,
    }
    setAllowedSettingSources(['flagSettings'])
    setFlagSettingsInline({
      modelPricing: {
        'claude-opus-5-5': zeroPrice,
        'claude-haiku-5-5': zeroPrice,
      },
    })
    resetSettingsCache()
    try {
      await writeDay(yesterday, [
        makeUsageEvent({
          ts: at(yesterday),
          model: 'claude-opus-5-5',
          input: 1_000_000,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        }),
        makeUsageEvent({
          ts: at(yesterday),
          model: 'claude-haiku-5-5',
          input: 60_000,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        }),
        makeUsageEvent({
          ts: at(yesterday),
          model: 'claude-haiku-5-5',
          input: 60_000,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        }),
        makeUsageEvent({
          ts: at(yesterday),
          model: 'claude-haiku-5-5',
          input: 200_000,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        }),
      ])
      const whileOverridden = await getUsageDayRollups([yesterday], {
        today,
        usageDir,
      })
      const overriddenRows = whileOverridden.get(yesterday)!.rows
      for (const row of overriddenRows) {
        expect(estimateUsageRowCostUSD(row)).toBe(0)
      }

      // Remove the event file and clear the override; the persisted rollup
      // must recover built-in prices and Haiku tier boundaries on read.
      rmSync(getUsageEventsFile(yesterday, usageDir))
      setFlagSettingsInline(null)
      resetSettingsCache()

      const afterRemoval = await getUsageDayRollups([yesterday], {
        today,
        usageDir,
      })
      const rows = afterRemoval.get(yesterday)!.rows
      const opusRow = rows.find(row => row.model === 'claude-opus-5-5')
      const haikuStd = rows.find(
        row => row.model === 'claude-haiku-5-5' && row.promptTier === 'standard',
      )
      const haikuLong = rows.find(
        row => row.model === 'claude-haiku-5-5' && row.promptTier === 'long',
      )
      expect(estimateUsageRowCostUSD(opusRow!)).toBeCloseTo(4)
      expect(estimateUsageRowCostUSD(haikuStd!)).toBeCloseTo(0.012)
      expect(estimateUsageRowCostUSD(haikuLong!)).toBeCloseTo(0.1)
    } finally {
      setAllowedSettingSources(previousSources)
      setFlagSettingsInline(previousInline)
      resetSettingsCache()
      releaseSharedMutationLock()
    }
  })
})

describe('getUsageDayRollups', () => {
  const today = '2026-11-09'
  const yesterday = '2026-11-08'

  test('rolls up finished days, persists them and never rolls up today', async () => {
    await writeDay(yesterday, [makeUsageEvent({ ts: at(yesterday) })])
    await writeDay(today, [makeUsageEvent({ ts: at(today) })])

    const rollups = await getUsageDayRollups([yesterday, today], {
      today,
      usageDir,
    })
    expect([...rollups.keys()]).toEqual([yesterday])
    expect(rollups.get(yesterday)?.rows[0]?.requests).toBe(1)

    const persisted = await readUsageRollupFile('2026-11', usageDir)
    expect(Object.keys(persisted.days)).toEqual([yesterday])
  })

  test('rebuilds a day whose event file grew after it was rolled up', async () => {
    await writeDay(yesterday, [makeUsageEvent({ ts: at(yesterday) })])
    await getUsageDayRollups([yesterday], { today, usageDir })

    await writeDay(yesterday, [makeUsageEvent({ ts: at(yesterday, 23) })])
    const rollups = await getUsageDayRollups([yesterday], { today, usageDir })
    expect(rollups.get(yesterday)?.rows[0]?.requests).toBe(2)
  })

  test('keeps a rollup after its event file is gone', async () => {
    await writeDay(yesterday, [makeUsageEvent({ ts: at(yesterday) })])
    await getUsageDayRollups([yesterday], { today, usageDir })
    rmSync(getUsageEventsFile(yesterday, usageDir))

    const rollups = await getUsageDayRollups([yesterday], { today, usageDir })
    expect(rollups.get(yesterday)?.rows[0]?.requests).toBe(1)
  })

  test('treats a corrupt rollup file as empty and rebuilds from events', async () => {
    await writeDay(yesterday, [makeUsageEvent({ ts: at(yesterday) })])
    await mkdir(getUsageRollupsDir(usageDir), { recursive: true })
    await writeFile(getUsageRollupFile('2026-11', usageDir), '{not json')

    const rollups = await getUsageDayRollups([yesterday], { today, usageDir })
    expect(rollups.get(yesterday)?.rows[0]?.requests).toBe(1)
  })

  test.each([
    ['corrupt JSON', '{not json'],
    ['a newer version', JSON.stringify({ version: 999, days: {} })],
  ])(
    'reports an unreadable rollup (%s) only when a requested day has no event file',
    async (_label, contents) => {
      const old = '2026-11-01'
      const unreadable: string[] = []
      const read = (keys: string[]) =>
        getUsageDayRollups(keys, {
          today,
          usageDir,
          persist: false,
          onUnreadableMonth: month => unreadable.push(month),
        })

      // A month with no rollup file has nothing to lose.
      await read([old])
      expect(unreadable).toEqual([])

      await writeDay(yesterday, [makeUsageEvent({ ts: at(yesterday) })])
      await mkdir(getUsageRollupsDir(usageDir), { recursive: true })
      await writeFile(getUsageRollupFile('2026-11', usageDir), contents)
      // Every requested day can be rebuilt from its event file.
      await read([yesterday])
      expect(unreadable).toEqual([])
      // Only the rollup could hold the usage for `old`.
      const rollups = await read([old, yesterday])
      expect(unreadable).toEqual(['2026-11'])
      expect(rollups.get(yesterday)?.rows[0]?.requests).toBe(1)
    },
  )

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports a rollup file it has no permission to read',
    async () => {
      const old = '2026-11-01'
      await writeDay(old, [makeUsageEvent({ ts: at(old) })])
      await getUsageDayRollups([old], { today, usageDir })
      rmSync(getUsageEventsFile(old, usageDir))

      const unreadable: string[] = []
      const file = getUsageRollupFile('2026-11', usageDir)
      chmodSync(file, 0o000)
      try {
        const rollups = await getUsageDayRollups([old], {
          today,
          usageDir,
          onUnreadableMonth: month => unreadable.push(month),
        })
        expect(rollups.has(old)).toBe(false)
      } finally {
        chmodSync(file, 0o600)
      }
      expect(unreadable).toEqual(['2026-11'])
    },
  )

  test('keeps the saved day when cleanup deletes the file between stat and read', async () => {
    await writeDay(yesterday, [makeUsageEvent({ ts: at(yesterday) })])
    await getUsageDayRollups([yesterday], { today, usageDir })
    // The file grows, so the next read has to rebuild the day.
    await writeDay(yesterday, [makeUsageEvent({ ts: at(yesterday, 23) })])

    const realRead = ledger.readUsageEventsForDay
    const readSpy = spyOn(ledger, 'readUsageEventsForDay')
    readSpy.mockImplementationOnce(async (dateKey, dir) => {
      readSpy.mockRestore()
      // Another process's cleanup rolls the whole file up and deletes it.
      const { removed } = await rollUpAndPruneUsageEvents(
        startOfLocalDay(today),
        { now: startOfLocalDay(today), usageDir },
      )
      expect(removed).toBe(1)
      return realRead(dateKey, dir)
    })
    try {
      const rollups = await getUsageDayRollups([yesterday], { today, usageDir })
      expect(rollups.get(yesterday)?.rows[0]?.requests).toBe(2)
    } finally {
      readSpy.mockRestore()
    }
    const persisted = await readUsageRollupFile('2026-11', usageDir)
    expect(persisted.days[yesterday]?.rows[0]?.requests).toBe(2)
  })

  test('never replaces a saved day with one built from fewer bytes', async () => {
    await writeDay(yesterday, [makeUsageEvent({ ts: at(yesterday) })])

    const realRead = ledger.readUsageEventsForDay
    const readSpy = spyOn(ledger, 'readUsageEventsForDay')
    readSpy.mockImplementationOnce(async (dateKey, dir) => {
      readSpy.mockRestore()
      const stale = await realRead(dateKey, dir)
      // Before this read is saved, more events land and another process
      // saves a rollup of the longer file.
      await writeDay(yesterday, [makeUsageEvent({ ts: at(yesterday, 23) })])
      await getUsageDayRollups([yesterday], { today, usageDir })
      return stale
    })
    try {
      await getUsageDayRollups([yesterday], { today, usageDir })
    } finally {
      readSpy.mockRestore()
    }
    const persisted = await readUsageRollupFile('2026-11', usageDir)
    expect(persisted.days[yesterday]?.rows[0]?.requests).toBe(2)
  })

  test('rolls up an empty event file and rebuilds it once it grows', async () => {
    await mkdir(getUsageEventsDir(usageDir), { recursive: true })
    await writeFile(getUsageEventsFile(yesterday, usageDir), '')

    const empty = await getUsageDayRollups([yesterday], { today, usageDir })
    expect(empty.get(yesterday)).toEqual({ rows: [], sessions: [], sourceBytes: 0 })

    await writeDay(yesterday, [makeUsageEvent({ ts: at(yesterday) })])
    const grown = await getUsageDayRollups([yesterday], { today, usageDir })
    expect(grown.get(yesterday)?.rows[0]?.requests).toBe(1)
  })

  test.each([
    ['written by another version', JSON.stringify({ version: 99, days: { '2026-11-01': {} } })],
    ['holding corrupt JSON', '{"version":1,"days":{"2026-11-01":'],
    ['holding JSON that is not an object', '42'],
    ['without a days object', JSON.stringify({ version: 1 })],
    ['holding a day key that is not a date', JSON.stringify({
      version: 1,
      days: { latest: { rows: [], sessions: [], sourceBytes: 0 } },
    })],
    ['holding a row that is not an object', rollupWithDay({ rows: [null] })],
    ['holding a non-numeric counter', rollupWithDay({ rows: [{ ...savedRow, input: '100' }] })],
    ['holding a negative counter', rollupWithDay({ rows: [{ ...savedRow, output: -1 }] })],
    ['holding an invalid promptTier', rollupWithDay({ rows: [{ ...savedRow, promptTier: 'unknown' }] })],
    ['holding duplicate rows', rollupWithDay({ rows: [savedRow, savedRow] })],
    ['holding a session that is not a string', rollupWithDay({ sessions: [42] })],
    ['holding an invalid sourceBytes', rollupWithDay({ sourceBytes: -1 })],
  ])('never overwrites or prunes against a rollup file %s', async (_label, contents) => {
    await writeDay(yesterday, [makeUsageEvent({ ts: at(yesterday) })])
    await mkdir(getUsageRollupsDir(usageDir), { recursive: true })
    await writeFile(getUsageRollupFile('2026-11', usageDir), contents)

    const rollups = await getUsageDayRollups([yesterday], { today, usageDir })
    expect(rollups.get(yesterday)?.rows[0]?.requests).toBe(1)
    // With no saved totals for the day, its event file must survive cleanup.
    const { removed } = await rollUpAndPruneUsageEvents(
      startOfLocalDay(today),
      { now: startOfLocalDay(today), usageDir },
    )
    expect(removed).toBe(0)
    expect(existsSync(getUsageEventsFile(yesterday, usageDir))).toBe(true)
    expect(readFileSync(getUsageRollupFile('2026-11', usageDir), 'utf8')).toBe(
      contents,
    )
  })

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'never rewrites a month whose rollup file cannot be read',
    async () => {
      const old = '2026-11-01'
      await writeDay(old, [makeUsageEvent({ ts: at(old) })])
      await getUsageDayRollups([old], { today, usageDir })
      rmSync(getUsageEventsFile(old, usageDir))
      await writeDay(yesterday, [makeUsageEvent({ ts: at(yesterday) })])

      const file = getUsageRollupFile('2026-11', usageDir)
      chmodSync(file, 0o000)
      try {
        await getUsageDayRollups([yesterday], { today, usageDir })
      } finally {
        chmodSync(file, 0o600)
      }
      const persisted = await readUsageRollupFile('2026-11', usageDir)
      expect(persisted.days[old]?.rows[0]?.requests).toBe(1)
    },
  )

  test('reads back every row shape it saves', async () => {
    await writeDay(yesterday, [
      makeUsageEvent({ ts: at(yesterday), local: true }),
      makeUsageEvent({ ts: at(yesterday), fast: true }),
      makeUsageEvent({ ts: at(yesterday), noCache: true }),
      makeUsageEvent({ ts: at(yesterday), unreported: true, input: 0, output: 0 }),
      makeUsageEvent({ ts: at(yesterday), model: 'claude-haiku-5-5', input: 60_000 }),
      makeUsageEvent({ ts: at(yesterday), model: 'claude-haiku-5-5', input: 200_000 }),
    ])
    const built = await getUsageDayRollups([yesterday], { today, usageDir })
    rmSync(getUsageEventsFile(yesterday, usageDir))
    const saved = await getUsageDayRollups([yesterday], { today, usageDir })
    expect(saved.get(yesterday)).toEqual(built.get(yesterday)!)
  })

  test('builds the same rollup every time', async () => {
    await writeDay(yesterday, [
      makeUsageEvent({ ts: at(yesterday) }),
      makeUsageEvent({ ts: at(yesterday), model: 'other' }),
    ])
    const first = await getUsageDayRollups([yesterday], { today, usageDir })
    rmSync(getUsageRollupFile('2026-11', usageDir))
    const second = await getUsageDayRollups([yesterday], { today, usageDir })
    expect(second.get(yesterday)).toEqual(first.get(yesterday)!)
  })
})

describe('rollUpAndPruneUsageEvents', () => {
  test('skips a locked day and prunes later days, then retries it next sweep', async () => {
    const now = startOfLocalDay('2026-11-09')
    const busy = '2026-10-01'
    const later = '2026-10-02'
    await writeDay(busy, [makeUsageEvent({ ts: at(busy) })])
    await writeDay(later, [makeUsageEvent({ ts: at(later) })])
    const file = getUsageEventsFile(busy, usageDir)
    const realLock = lockfile.lock
    const releaseWriter = await realLock(file)
    // Exercise proper-lockfile's real contention error without its backoff.
    const lockSpy = spyOn(lockfile, 'lock').mockImplementation((target, options) =>
      realLock(target, target === file ? { ...options, retries: 0 } : options),
    )
    try {
      expect(await rollUpAndPruneUsageEvents(now, { now, usageDir })).toEqual({ removed: 1 })
      expect(existsSync(file)).toBe(true)
      expect(existsSync(getUsageEventsFile(later, usageDir))).toBe(false)
      expect((await readUsageRollupFile('2026-10', usageDir)).days[later]?.rows[0]?.requests).toBe(1)
    } finally {
      lockSpy.mockRestore()
      await releaseWriter()
    }
    expect(await rollUpAndPruneUsageEvents(now, { now, usageDir })).toEqual({ removed: 1 })
  })

  test('propagates unexpected event-lock failures', async () => {
    const now = startOfLocalDay('2026-11-09')
    const old = '2026-10-01'
    await writeDay(old, [makeUsageEvent({ ts: at(old) })])
    const file = getUsageEventsFile(old, usageDir)
    const realLock = lockfile.lock
    const failure = Object.assign(new Error('permission denied'), { code: 'EACCES' })
    const lockSpy = spyOn(lockfile, 'lock').mockImplementation((target, options) =>
      target === file ? Promise.reject(failure) : realLock(target, options),
    )
    try {
      await expect(rollUpAndPruneUsageEvents(now, { now, usageDir })).rejects.toBe(failure)
      expect(existsSync(file)).toBe(true)
    } finally {
      lockSpy.mockRestore()
    }
  })

  test('keeps a writer append that arrives before pruning can acquire the event lock', async () => {
    const old = '2026-10-01'
    const now = startOfLocalDay('2026-11-09')
    await writeDay(old, [makeUsageEvent({ ts: at(old) })])
    await getUsageDayRollups([old], { today: '2026-11-09', usageDir })
    const file = getUsageEventsFile(old, usageDir)
    const realLock = lockfile.lock
    const realUnlink = fsPromises.unlink
    const releaseWriter = await realLock(file)
    const reachedPrune = Promise.withResolvers<void>()
    const writerDone = Promise.withResolvers<void>()
    const lockSpy = spyOn(lockfile, 'lock').mockImplementation((target, options) => {
      if (target === file) reachedPrune.resolve()
      return realLock(target, options)
    })
    // The old implementation skips the event lock and reaches unlink instead.
    // Pause either path until the writer finishes, without racing real timers.
    const unlinkSpy = spyOn(fsPromises, 'unlink').mockImplementation(async target => {
      if (target === file) {
        reachedPrune.resolve()
        await writerDone.promise
      }
      return realUnlink(target)
    })
    const pruning = rollUpAndPruneUsageEvents(now, { now, usageDir })
    try {
      try {
        await Promise.race([
          reachedPrune.promise,
          pruning.then(() => { throw new Error('Pruning completed before the writer barrier') }),
        ])
        await writeDay(old, [makeUsageEvent({ ts: at(old, 23) })])
      } finally {
        await releaseWriter()
        writerDone.resolve()
      }
      expect(await pruning).toEqual({ removed: 0 })
      expect((await ledger.readUsageEventsForDay(old, usageDir)).events).toHaveLength(2)
    } finally {
      await pruning.catch(() => {})
      lockSpy.mockRestore()
      unlinkSpy.mockRestore()
    }
    // The next pass saves both requests before deleting their raw event file.
    expect(await rollUpAndPruneUsageEvents(now, { now, usageDir })).toEqual({ removed: 1 })
    expect((await readUsageRollupFile('2026-10', usageDir)).days[old]?.rows[0]?.requests).toBe(2)
  })

  test('deletes expired event files only after their totals are saved', async () => {
    const now = startOfLocalDay('2026-11-09')
    now.setHours(10)
    const old = '2026-10-01'
    const recent = '2026-11-05'
    await writeDay(old, [makeUsageEvent({ ts: at(old) })])
    await writeDay(recent, [makeUsageEvent({ ts: at(recent) })])
    await writeDay('2026-11-09', [makeUsageEvent({ ts: now.getTime() })])

    const cutoff = startOfLocalDay('2026-10-10')
    const { removed } = await rollUpAndPruneUsageEvents(cutoff, {
      now,
      usageDir,
    })
    expect(removed).toBe(1)
    expect(existsSync(getUsageEventsFile(old, usageDir))).toBe(false)
    expect(existsSync(getUsageEventsFile(recent, usageDir))).toBe(true)
    expect(existsSync(getUsageEventsFile('2026-11-09', usageDir))).toBe(true)

    const october = await readUsageRollupFile('2026-10', usageDir)
    expect(october.days[old]?.rows[0]?.requests).toBe(1)
  })

  test('without keepTotals deletes expired files and writes no rollup', async () => {
    const now = startOfLocalDay('2026-11-09')
    now.setHours(10)
    const old = '2026-11-01'
    await writeDay(old, [makeUsageEvent({ ts: at(old) })])
    await writeDay('2026-11-09', [makeUsageEvent({ ts: now.getTime() })])

    const { removed } = await rollUpAndPruneUsageEvents(now, {
      now,
      usageDir,
      keepTotals: false,
    })
    expect(removed).toBe(1)
    expect(existsSync(getUsageEventsFile(old, usageDir))).toBe(false)
    expect(existsSync(getUsageEventsFile('2026-11-09', usageDir))).toBe(true)
    expect(existsSync(getUsageRollupsDir(usageDir))).toBe(false)
  })

  test('without keepTotals skips a day an appender holds locked, then deletes it next sweep', async () => {
    const now = startOfLocalDay('2026-11-09')
    const old = '2026-11-01'
    await writeDay(old, [makeUsageEvent({ ts: at(old) })])
    const file = getUsageEventsFile(old, usageDir)
    const realLock = lockfile.lock
    const releaseWriter = await realLock(file)
    // Exercise proper-lockfile's real contention error without its backoff.
    const lockSpy = spyOn(lockfile, 'lock').mockImplementation((target, options) =>
      realLock(target, target === file ? { ...options, retries: 0 } : options),
    )
    try {
      expect(
        await rollUpAndPruneUsageEvents(now, { now, usageDir, keepTotals: false }),
      ).toEqual({ removed: 0 })
      expect(existsSync(file)).toBe(true)
    } finally {
      lockSpy.mockRestore()
      await releaseWriter()
    }
    expect(
      await rollUpAndPruneUsageEvents(now, { now, usageDir, keepTotals: false }),
    ).toEqual({ removed: 1 })
    expect(existsSync(file)).toBe(false)
  })

  test('never deletes today even with a cutoff in the future', async () => {
    const now = new Date()
    const today = toLocalDateKey(now)
    await writeDay(today, [makeUsageEvent()])
    const { removed } = await rollUpAndPruneUsageEvents(
      new Date(now.getTime() + 86_400_000),
      { now, usageDir },
    )
    expect(removed).toBe(0)
    expect(existsSync(getUsageEventsFile(today, usageDir))).toBe(true)
  })
})

describe('appendToPrunedUsageDay', () => {
  test('never merges into a saved day with an invalid row', async () => {
    const old = '2026-11-01'
    const contents = rollupWithDay({ rows: [{ ...savedRow, input: '100' }] })
    await mkdir(getUsageRollupsDir(usageDir), { recursive: true })
    await writeFile(getUsageRollupFile('2026-11', usageDir), contents)

    await expect(
      appendToPrunedUsageDay(old, [makeUsageEvent({ ts: at(old) })], usageDir),
    ).rejects.toThrow()
    expect(readFileSync(getUsageRollupFile('2026-11', usageDir), 'utf8')).toBe(
      contents,
    )
  })

  test('keeps Haiku 5.5 prompt tiers separate when delayed usage joins a pruned day', async () => {
    const old = '2026-11-01'
    const standardRow = {
      ...savedRow,
      model: 'claude-haiku-5-5',
      input: 60_000,
      output: 0,
      promptTier: 'standard' as const,
    }
    await mkdir(getUsageRollupsDir(usageDir), { recursive: true })
    await writeFile(
      getUsageRollupFile('2026-11', usageDir),
      rollupWithDay({ rows: [standardRow] }),
    )

    expect(
      await appendToPrunedUsageDay(old, [
        makeUsageEvent({
          ts: at(old),
          model: 'claude-haiku-5-5',
          input: 60_000,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        }),
        makeUsageEvent({
          ts: at(old),
          model: 'claude-haiku-5-5',
          input: 200_000,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        }),
      ], usageDir),
    ).toBe(true)

    const saved = JSON.parse(readFileSync(getUsageRollupFile('2026-11', usageDir), 'utf8'))
    const rows = saved.days[old].rows
    expect(rows).toHaveLength(2)
    const std = rows.find((r: { promptTier?: string }) => r.promptTier === 'standard')
    const long = rows.find((r: { promptTier?: string }) => r.promptTier === 'long')
    expect(std).toMatchObject({ requests: 2, input: 120_000, promptTier: 'standard' })
    expect(long).toMatchObject({ requests: 1, input: 200_000, promptTier: 'long' })
    expect(estimateUsageRowCostUSD(std)).toBeCloseTo(0.012)
    expect(estimateUsageRowCostUSD(long)).toBeCloseTo(0.1)
  })

  test('does not merge a tiered delayed event into a legacy untiered Haiku 5.5 row', async () => {
    const old = '2026-11-01'
    const legacy = {
      ...savedRow,
      model: 'claude-haiku-5-5',
      requests: 2,
      input: 400_000,
      output: 0,
    }
    await mkdir(getUsageRollupsDir(usageDir), { recursive: true })
    await writeFile(
      getUsageRollupFile('2026-11', usageDir),
      rollupWithDay({ rows: [legacy] }),
    )

    expect(
      await appendToPrunedUsageDay(old, [
        makeUsageEvent({
          ts: at(old),
          model: 'claude-haiku-5-5',
          input: 60_000,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        }),
      ], usageDir),
    ).toBe(true)

    const saved = JSON.parse(readFileSync(getUsageRollupFile('2026-11', usageDir), 'utf8'))
    const rows = saved.days[old].rows
    expect(rows).toHaveLength(2)
    const legacyRow = rows.find((r: { promptTier?: string }) => r.promptTier === undefined)
    const stdRow = rows.find((r: { promptTier?: string }) => r.promptTier === 'standard')
    expect(estimateUsageRowCostUSD(legacyRow)).toBeNull()
    expect(estimateUsageRowCostUSD(stdRow)).toBeCloseTo(0.006)
  })
})

describe('session persistence opt-outs', () => {
  const today = '2026-11-09'
  const yesterday = '2026-11-08'
  type SettingsSpy = { mockReturnValue(value: never): unknown }
  const optOuts: Array<[string, (settings: SettingsSpy) => () => void]> = [
    ['cleanupPeriodDays is 0', settings => {
      settings.mockReturnValue({ cleanupPeriodDays: 0 } as never)
      return () => {}
    }],
    ['--no-session-persistence', () => {
      setSessionPersistenceDisabled(true)
      return () => setSessionPersistenceDisabled(false)
    }],
    ['OPENCLAUDE_SKIP_PROMPT_HISTORY', () => {
      const restore = snapshotEnv(['OPENCLAUDE_SKIP_PROMPT_HISTORY'])
      process.env.OPENCLAUDE_SKIP_PROMPT_HISTORY = '1'
      return restore
    }],
  ]

  for (const [name, apply] of optOuts) {
    test(`${name}: rollups are computed but nothing is written or deleted`, async () => {
      await writeDay(yesterday, [makeUsageEvent({ ts: at(yesterday) })])
      const restoreEnv = snapshotEnv(['NODE_ENV', 'TEST_ENABLE_SESSION_PERSISTENCE'])
      delete process.env.TEST_ENABLE_SESSION_PERSISTENCE
      // Outside the test environment, so only the opt-out under test applies.
      process.env.NODE_ENV = 'production'
      const settingsSpy = spyOn(settingsModule, 'getSettings_DEPRECATED')
      settingsSpy.mockReturnValue({} as never)
      const undo = apply(settingsSpy)
      try {
        const rollups = await getUsageDayRollups([yesterday], { today, usageDir })
        expect(rollups.get(yesterday)?.rows[0]?.requests).toBe(1)
        const { removed } = await rollUpAndPruneUsageEvents(
          startOfLocalDay(today),
          { now: startOfLocalDay(today), usageDir },
        )
        expect(removed).toBe(0)
      } finally {
        undo()
        settingsSpy.mockRestore()
        restoreEnv()
      }
      expect(existsSync(getUsageRollupsDir(usageDir))).toBe(false)
      expect(existsSync(getUsageEventsFile(yesterday, usageDir))).toBe(true)
    })
  }
})

describe('local date keys', () => {
  test('count calendar days across daylight-saving changes', () => {
    expect(listDateKeys('2026-03-07', '2026-03-10')).toHaveLength(4)
    expect(listDateKeys('2026-10-31', '2026-11-03')).toHaveLength(4)
    expect(shiftDateKey('2026-03-08', 1)).toBe('2026-03-09')
    expect(shiftDateKey('2026-01-01', -1)).toBe('2025-12-31')
  })
})
