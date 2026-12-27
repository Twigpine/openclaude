import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'

test.each(['passive', 'owner', 'filtered', 'takeover', 'stopped-takeover', 'overlapping-takeover', 'failed-takeover', 'stopped-retry', 'failed-startup', 'stale-passive-read', 'restart-pending-read', 'due-during-takeover', 'failed-removal', 'edited-after-failed-removal'] as const)(
  'cron missed-task handling respects scheduler ownership: %s',
  async mode => {
    // Keep fake timers, module spies and watcher state out of the shared runner.
    // The test deadline leaves five seconds to collect child diagnostics.
    const child = Bun.spawn([
      process.execPath,
      fileURLToPath(new URL('./cronScheduler.ownership.fixture.ts', import.meta.url)),
      mode,
    ], {
      cwd: fileURLToPath(new URL('../../..', import.meta.url)),
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 10_000,
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect({ exitCode, stdout, stderr }).toEqual({ exitCode: 0, stdout: 'ok\n', stderr: '' })
  },
  15_000,
)
