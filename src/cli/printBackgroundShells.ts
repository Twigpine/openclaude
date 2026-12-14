// Print mode (-p) waits for running background tasks before it exits so their
// completion notifications can still be handled. A background shell that
// never ends on its own (a dev server, a file watcher) would keep that loop
// polling forever after the final result was printed. Once input is closed
// and only shells remain, wait a bounded grace period and then stop them.

import type { TaskState } from '../tasks/types.js'

/** Default grace for shell-only waits (OPENCLAUDE_PRINT_BACKGROUND_SHELL_WAIT_MS). */
export const DEFAULT_PRINT_BACKGROUND_SHELL_WAIT_MS = 60_000

/**
 * Grace in ms; undefined means wait indefinitely (a negative value restores
 * the old unbounded wait). Unparsable values fall back to the default.
 */
export function getPrintBackgroundShellWaitMs(
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  const raw = env.OPENCLAUDE_PRINT_BACKGROUND_SHELL_WAIT_MS
  if (raw === undefined || raw.trim() === '') return DEFAULT_PRINT_BACKGROUND_SHELL_WAIT_MS
  const n = Number(raw.trim())
  if (!Number.isFinite(n)) return DEFAULT_PRINT_BACKGROUND_SHELL_WAIT_MS
  return n < 0 ? undefined : Math.floor(n)
}

/** True when there is at least one task and every one is a shell task. */
export function onlyShellTasks(tasks: readonly TaskState[]): boolean {
  return tasks.length > 0 && tasks.every(t => t.type === 'local_bash')
}

/**
 * Tracks how long print mode has been waiting on nothing but background
 * shells. `shouldStopShells` returns true once that state has lasted
 * `graceMs`; any other state (a running agent or workflow, queued input,
 * input still open) resets the clock.
 */
export class ShellOnlyWaitTracker {
  private since: number | undefined

  constructor(
    private readonly graceMs: number | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  reset(): void {
    this.since = undefined
  }

  shouldStopShells(shellOnlyIdle: boolean): boolean {
    if (!shellOnlyIdle || this.graceMs === undefined) {
      this.reset()
      return false
    }
    this.since ??= this.now()
    return this.now() - this.since >= this.graceMs
  }
}
