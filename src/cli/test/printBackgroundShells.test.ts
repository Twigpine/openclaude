import { describe, expect, test } from 'bun:test'
import type { TaskState } from '../../tasks/types.js'
import {
  DEFAULT_PRINT_BACKGROUND_SHELL_WAIT_MS,
  getPrintBackgroundShellWaitMs,
  onlyShellTasks,
  ShellOnlyWaitTracker,
} from '.././printBackgroundShells.js'

const task = (type: string) => ({ id: type, type, status: 'running' }) as unknown as TaskState

describe('print-mode background shell wait', () => {
  test('grace period comes from the env; negative restores the unbounded wait', () => {
    expect(getPrintBackgroundShellWaitMs({})).toBe(DEFAULT_PRINT_BACKGROUND_SHELL_WAIT_MS)
    expect(getPrintBackgroundShellWaitMs({ OPENCLAUDE_PRINT_BACKGROUND_SHELL_WAIT_MS: '0' })).toBe(0)
    expect(getPrintBackgroundShellWaitMs({ OPENCLAUDE_PRINT_BACKGROUND_SHELL_WAIT_MS: '2500' })).toBe(2500)
    expect(getPrintBackgroundShellWaitMs({ OPENCLAUDE_PRINT_BACKGROUND_SHELL_WAIT_MS: '-1' })).toBeUndefined()
    expect(getPrintBackgroundShellWaitMs({ OPENCLAUDE_PRINT_BACKGROUND_SHELL_WAIT_MS: 'soon' })).toBe(
      DEFAULT_PRINT_BACKGROUND_SHELL_WAIT_MS,
    )
  })

  test('only shells counts as shell-only; agents and workflows keep print mode waiting', () => {
    expect(onlyShellTasks([])).toBe(false)
    expect(onlyShellTasks([task('local_bash'), task('local_bash')])).toBe(true)
    expect(onlyShellTasks([task('local_bash'), task('local_workflow')])).toBe(false)
    expect(onlyShellTasks([task('local_agent')])).toBe(false)
  })

  test('stops shells after the grace period of uninterrupted shell-only waiting', () => {
    let now = 0
    const tracker = new ShellOnlyWaitTracker(1000, () => now)
    expect(tracker.shouldStopShells(true)).toBe(false)
    now = 900
    expect(tracker.shouldStopShells(true)).toBe(false)
    // A workflow notification or new input resets the clock.
    expect(tracker.shouldStopShells(false)).toBe(false)
    now = 1500
    expect(tracker.shouldStopShells(true)).toBe(false)
    now = 2499
    expect(tracker.shouldStopShells(true)).toBe(false)
    now = 2500
    expect(tracker.shouldStopShells(true)).toBe(true)
  })

  test('an unbounded tracker never stops shells', () => {
    let now = 0
    const tracker = new ShellOnlyWaitTracker(undefined, () => now)
    tracker.shouldStopShells(true)
    now = 1e12
    expect(tracker.shouldStopShells(true)).toBe(false)
  })
})
