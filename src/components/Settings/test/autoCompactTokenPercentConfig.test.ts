import { PassThrough } from 'node:stream'
import { stripVTControlCharacters as stripAnsi } from 'node:util'

import { afterAll, describe, expect, test } from 'bun:test'
import React from 'react'
import type { LocalJSXCommandContext } from '../../../commands.js'
import { createRoot } from '../../../ink.js'
import { KeybindingSetup } from '../../../keybindings/KeybindingProviderSetup.js'
import { AppStateProvider } from '../../../state/AppState.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import {
  normalizeAutoCompactTokenPercent,
  resolveAutoCompactTokenPercent,
} from '../../../utils/autoCompactTokenPercent.js'
import {
  DEFAULT_GLOBAL_CONFIG,
  GLOBAL_CONFIG_KEYS,
  getGlobalConfig,
  isGlobalConfigKey,
  saveGlobalConfig,
  type GlobalConfig,
} from '../../../utils/config.js'
import { ThemeProvider } from '../../design-system/ThemeProvider.js'
import { createAutoCompactTokenPercentSetting } from '.././autoCompactTokenPercentSetting.js'
import { Config } from '.././Config.js'

await acquireSharedMutationLock(
  'components/Settings/autoCompactTokenPercentConfig.test.ts',
)

const SYNC_START = '\x1B[?2026h'
const SYNC_END = '\x1B[?2026l'

function extractLastFrame(output: string): string {
  let lastFrame: string | null = null
  let cursor = 0
  while (cursor < output.length) {
    const start = output.indexOf(SYNC_START, cursor)
    if (start === -1) break
    const contentStart = start + SYNC_START.length
    const end = output.indexOf(SYNC_END, contentStart)
    if (end === -1) break
    const frame = output.slice(contentStart, end)
    if (frame.trim()) lastFrame = frame
    cursor = end + SYNC_END.length
  }
  return stripAnsi(lastFrame ?? output)
}

async function waitForFrame(
  getOutput: () => string,
  predicate: (frame: string) => boolean,
): Promise<string> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < 3_000) {
    const frame = extractLastFrame(getOutput())
    if (predicate(frame)) return frame
    await Bun.sleep(10)
  }
  throw new Error('Timed out waiting for token-percent compaction config frame')
}

function createHarness(initial: Partial<GlobalConfig> = {}) {
  const state = {
    persisted: { ...DEFAULT_GLOBAL_CONFIG, ...initial } as GlobalConfig,
    displayed: undefined as GlobalConfig | undefined,
    logged: [] as Array<number | undefined>,
  }
  state.displayed = state.persisted
  const dependencies = {
    saveGlobalConfig(updater: (current: GlobalConfig) => GlobalConfig) {
      state.persisted = updater(state.persisted)
    },
    getGlobalConfig: () => state.persisted,
    setGlobalConfig(config: GlobalConfig) {
      state.displayed = config
    },
    logChange(percent: number | undefined) {
      state.logged.push(percent)
    },
  }
  return { state, dependencies }
}

afterAll(() => {
  releaseSharedMutationLock()
})

describe('token-percent compaction normalization', () => {
  test('accepts only integers from 1 through 99', () => {
    expect(normalizeAutoCompactTokenPercent(1)).toBe(1)
    expect(normalizeAutoCompactTokenPercent(99)).toBe(99)
    expect(normalizeAutoCompactTokenPercent('75%')).toBe(75)
    expect(normalizeAutoCompactTokenPercent(' 33 ')).toBe(33)
    for (const invalid of [0, 100, 150, -5, 7.5, '7.5%', 'abc', '', null, true, [75]]) {
      expect(normalizeAutoCompactTokenPercent(invalid)).toBeUndefined()
    }
  })

  test('a saved percentage takes precedence over the environment override', () => {
    expect(resolveAutoCompactTokenPercent(75, '50')).toBe(75)
    expect(resolveAutoCompactTokenPercent(undefined, '50')).toBe(50)
    // Invalid saved values defer to the environment, then to no override.
    expect(resolveAutoCompactTokenPercent(150, '50')).toBe(50)
    expect(resolveAutoCompactTokenPercent(undefined, undefined)).toBeUndefined()
    // The existing environment parsing rule is unchanged.
    expect(resolveAutoCompactTokenPercent(undefined, '100')).toBe(100)
    expect(resolveAutoCompactTokenPercent(undefined, '0')).toBeUndefined()
  })
})

describe('/config token-percent compaction', () => {
  test('registers the persisted global preference, unset by default', () => {
    expect(GLOBAL_CONFIG_KEYS).toContain('autoCompactTokenPercent')
    expect(isGlobalConfigKey('autoCompactTokenPercent')).toBe(true)
    expect(DEFAULT_GLOBAL_CONFIG.autoCompactTokenPercent).toBeUndefined()
  })

  test('default option uses the environment instead of reading as off', () => {
    const { dependencies } = createHarness()
    const withoutEnv = createAutoCompactTokenPercentSetting(
      DEFAULT_GLOBAL_CONFIG,
      undefined,
      dependencies,
    )
    expect(withoutEnv.label).toBe('Token-percent compaction')
    expect(withoutEnv.value).toBe('Default / use environment')
    expect(withoutEnv.options).toEqual([
      'Default / use environment',
      '50%',
      '55%',
      '60%',
      '65%',
      '70%',
      '75%',
      '80%',
      '85%',
      '90%',
    ])

    const withEnv = createAutoCompactTokenPercentSetting(
      DEFAULT_GLOBAL_CONFIG,
      '60',
      dependencies,
    )
    expect(withEnv.value).toBe('Default / use environment (60%)')
    expect(withEnv.options[0]).toBe('Default / use environment (60%)')
  })

  test('selects, persists, and restores the default without touching auto-compact', () => {
    const { state, dependencies } = createHarness({ autoCompactEnabled: false })

    createAutoCompactTokenPercentSetting(
      state.displayed!,
      '60',
      dependencies,
    ).onChange('75%')
    expect(state.persisted.autoCompactTokenPercent).toBe(75)
    expect(state.displayed!.autoCompactTokenPercent).toBe(75)
    const selected = createAutoCompactTokenPercentSetting(
      state.displayed!,
      '60',
      dependencies,
    )
    expect(selected.value).toBe('75%')

    selected.onChange('Default / use environment (60%)')
    expect(state.persisted.autoCompactTokenPercent).toBeUndefined()
    expect(state.displayed!.autoCompactTokenPercent).toBeUndefined()
    expect(state.persisted.autoCompactEnabled).toBe(false)
    expect(state.logged).toEqual([75, undefined])
  })

  test('preserves a valid non-preset value when opening and saving the picker', () => {
    const { state, dependencies } = createHarness({ autoCompactTokenPercent: 33 })
    const setting = createAutoCompactTokenPercentSetting(
      state.displayed!,
      undefined,
      dependencies,
    )
    expect(setting.value).toBe('33%')
    expect(setting.options).toContain('33%')

    setting.onChange(setting.value)
    expect(state.persisted.autoCompactTokenPercent).toBe(33)
  })

  test('rejects invalid selections without overwriting a valid setting', () => {
    const { state, dependencies } = createHarness({ autoCompactTokenPercent: 70 })
    const setting = createAutoCompactTokenPercentSetting(
      state.displayed!,
      undefined,
      dependencies,
    )
    for (const invalid of ['0%', '100%', '150%', '7.5%', 'off', '']) {
      setting.onChange(invalid)
    }
    expect(state.persisted.autoCompactTokenPercent).toBe(70)
    expect(state.logged).toEqual([])
  })

  test('shows an ignored hand-edited invalid value as the default', () => {
    const { dependencies } = createHarness()
    const setting = createAutoCompactTokenPercentSetting(
      { ...DEFAULT_GLOBAL_CONFIG, autoCompactTokenPercent: 150 },
      undefined,
      dependencies,
    )
    expect(setting.value).toBe('Default / use environment')
  })

  test('renders and changes the setting through the real Config controls', async () => {
    const originalPercent = getGlobalConfig().autoCompactTokenPercent
    const originalEnv = process.env.OPENCLAUDE_AUTOCOMPACT_PCT_OVERRIDE
    delete process.env.OPENCLAUDE_AUTOCOMPACT_PCT_OVERRIDE
    saveGlobalConfig(current => ({
      ...current,
      autoCompactTokenPercent: undefined,
    }))

    let output = ''
    const stdout = new PassThrough()
    const stdin = new PassThrough() as PassThrough & {
      isTTY: boolean
      setRawMode(mode: boolean): void
      ref(): void
      unref(): void
    }
    stdin.isTTY = true
    stdin.setRawMode = () => {}
    stdin.ref = () => {}
    stdin.unref = () => {}
    ;(stdout as unknown as { columns: number }).columns = 120
    stdout.on('data', chunk => {
      output += chunk.toString()
    })
    const root = await createRoot({
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    })

    root.render(
      React.createElement(
        AppStateProvider,
        null,
        React.createElement(
          KeybindingSetup,
          null,
          React.createElement(
            ThemeProvider,
            {
              initialState: 'dark',
              children: React.createElement(Config, {
                onClose: () => {},
                context: {
                  messages: [],
                  options: { mcpClients: [] },
                } as unknown as LocalJSXCommandContext,
                setTabsHidden: () => {},
                contentHeight: 20,
              }),
            },
          ),
        ),
      ),
    )

    try {
      await waitForFrame(
        () => output,
        frame => frame.includes('Search settings'),
      )
      stdin.write('token-percent')
      const filteredFrame = await waitForFrame(
        () => output,
        frame =>
          frame.includes('Token-percent compaction') &&
          frame.includes('Default / use environment'),
      )
      expect(filteredFrame).toContain('Token-percent compaction')

      stdin.write('\x1b[B')
      await waitForFrame(
        () => output,
        frame => frame.includes('change') && frame.includes('save'),
      )
      stdin.write('\x1b[C')

      const changedFrame = await waitForFrame(
        () => output,
        frame =>
          frame.includes('Token-percent compaction') && frame.includes('50%'),
      )
      expect(changedFrame).toContain('50%')
      expect(getGlobalConfig().autoCompactTokenPercent).toBe(50)
    } finally {
      root.unmount()
      stdin.end()
      stdout.end()
      saveGlobalConfig(current => ({
        ...current,
        autoCompactTokenPercent: originalPercent,
      }))
      if (originalEnv === undefined) {
        delete process.env.OPENCLAUDE_AUTOCOMPACT_PCT_OVERRIDE
      } else {
        process.env.OPENCLAUDE_AUTOCOMPACT_PCT_OVERRIDE = originalEnv
      }
      await Bun.sleep(0)
    }
  })
})
