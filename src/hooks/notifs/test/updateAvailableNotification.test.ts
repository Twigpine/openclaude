import { describe, expect, test } from 'bun:test'
import {
  getGlobalConfig,
  saveGlobalConfig,
  type UpdateCheckResult,
} from 'src/utils/config.js'
import {
  getUpdateAvailableNotification,
  UPDATE_CHECK_INTERVAL_MS,
} from '../updateAvailableNotification.js'

const NOW = 1_800_000_000_000

type Overrides = NonNullable<
  Parameters<typeof getUpdateAvailableNotification>[0]
>

function setup(overrides: Overrides = {}, lastCheck?: UpdateCheckResult) {
  const fetches: string[] = []
  const saved: UpdateCheckResult[] = []
  const deps: Overrides = {
    isOptedOut: () => false,
    getCurrentVersion: () => '0.39.1',
    getChannel: () => 'latest',
    getInstallationType: async () => 'npm-global',
    readLastCheck: () => lastCheck,
    saveLastCheck: (_channel, check) => {
      saved.push(check)
    },
    shouldSkipVersion: () => false,
    now: () => NOW,
    ...overrides,
    fetchLatestVersion: async channel => {
      fetches.push(channel)
      return overrides.fetchLatestVersion
        ? overrides.fetchLatestVersion(channel)
        : '0.40.0'
    },
  }
  return { fetches, saved, run: () => getUpdateAvailableNotification(deps) }
}

const check = (
  latestVersion: string | null,
  age = 1000,
): UpdateCheckResult => ({ checkedAt: NOW - age, latestVersion })

describe('getUpdateAvailableNotification', () => {
  test('shows current and latest versions and records the check', async () => {
    const { run, saved } = setup()
    expect(await run()).toMatchObject({
      key: 'update-available',
      text: 'Update available: 0.39.1 → 0.40.0 · Run /update',
    })
    expect(saved).toEqual([
      { checkedAt: NOW, latestVersion: '0.40.0' },
    ])
  })

  test.each(['0.39.1', '0.38.0'])(
    'stays quiet when the registry reports %s',
    async version => {
      const { run } = setup({ fetchLatestVersion: async () => version })
      expect(await run()).toBeNull()
    },
  )

  test('makes no request when the user opted out', async () => {
    const { run, fetches } = setup({ isOptedOut: () => true })
    expect(await run()).toBeNull()
    expect(fetches).toEqual([])
  })

  test('makes no request from a source checkout', async () => {
    const { run, fetches } = setup({
      getInstallationType: async () => 'development',
    })
    expect(await run()).toBeNull()
    expect(fetches).toEqual([])
  })

  test('uses a fresh cached result without a request', async () => {
    const { run, fetches, saved } = setup({}, check('0.40.0'))
    expect(await run()).not.toBeNull()
    expect(fetches).toEqual([])
    expect(saved).toEqual([])
  })

  test('goes quiet after updating, without a request', async () => {
    const { run, fetches } = setup(
      { getCurrentVersion: () => '0.40.0' },
      check('0.40.0'),
    )
    expect(await run()).toBeNull()
    expect(fetches).toEqual([])
  })

  test.each([
    ['older than a day', check(null, UPDATE_CHECK_INTERVAL_MS)],
    ['dated in the future', check(null, -1000)],
  ])('checks again when the cached result is %s', async (_name, lastCheck) => {
    const { run, fetches } = setup({}, lastCheck)
    expect(await run()).not.toBeNull()
    expect(fetches).toEqual(['latest'])
  })

  test('keeps the last known version when the registry is unreachable', async () => {
    const { run, saved } = setup(
      { fetchLatestVersion: async () => null },
      check('0.40.0', UPDATE_CHECK_INTERVAL_MS),
    )
    expect(await run()).not.toBeNull()
    expect(saved).toEqual([
      { checkedAt: NOW, latestVersion: '0.40.0' },
    ])
  })

  test('remembers each channel separately in the saved config', async () => {
    const previous = getGlobalConfig().lastUpdateChecks
    saveGlobalConfig(c => ({ ...c, lastUpdateChecks: undefined }))
    const fetches: string[] = []
    const start = (channel: 'latest' | 'stable') =>
      getUpdateAvailableNotification({
        isOptedOut: () => false,
        getCurrentVersion: () => '0.39.1',
        getChannel: () => channel,
        getInstallationType: async () => 'npm-global',
        shouldSkipVersion: () => false,
        now: () => NOW,
        fetchLatestVersion: async requested => {
          fetches.push(requested)
          return requested === 'latest' ? '0.40.0' : '0.39.1'
        },
      })
    try {
      expect(await start('latest')).not.toBeNull()
      expect(await start('stable')).toBeNull()
      expect(await start('latest')).not.toBeNull()
      expect(fetches).toEqual(['latest', 'stable'])
    } finally {
      saveGlobalConfig(c => ({ ...c, lastUpdateChecks: previous }))
    }
  })

  test('ignores a registry answer that is not a version', async () => {
    const { run, saved } = setup({ fetchLatestVersion: async () => 'oops' })
    expect(await run()).toBeNull()
    expect(saved[0]?.latestVersion).toBeNull()
  })

  test('respects the minimumVersion setting', async () => {
    const { run } = setup({ shouldSkipVersion: () => true })
    expect(await run()).toBeNull()
  })
})
