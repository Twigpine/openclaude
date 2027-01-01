import { feature } from 'bun:bundle'
import { expect, mock, test } from 'bun:test'
import type { TerminalQuerier } from '../../ink/terminal-querier.js'
import { getSystemThemeName, setCachedSystemTheme } from '../systemTheme.js'
import { startSystemThemeWatchIfEnabled } from '../systemThemeWatchGate.js'

test('only AUTO_THEME builds query the terminal and apply its background', async () => {
  const previous = getSystemThemeName()
  const send = mock(async () => ({ type: 'osc', code: 11, data: 'rgb:ffff/ffff/ffff' }))
  const terminal = { send, flush: async () => {} } as unknown as TerminalQuerier
  const changes: string[] = []
  setCachedSystemTheme('dark')
  const stop = startSystemThemeWatchIfEnabled(terminal, theme => changes.push(theme))
  try {
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(send).toHaveBeenCalledTimes(feature('AUTO_THEME') ? 1 : 0)
    expect(changes).toEqual(feature('AUTO_THEME') ? ['light'] : [])
    expect(getSystemThemeName()).toBe(feature('AUTO_THEME') ? 'light' : 'dark')
  } finally {
    stop()
    setCachedSystemTheme(previous)
  }
})
