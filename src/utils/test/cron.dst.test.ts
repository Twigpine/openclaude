import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'

const newYork = 'America/New_York'
const lordHowe = 'Australia/Lord_Howe'

// Use separate processes so a local timezone change cannot affect other tests.
// All instants are UTC. In New York, 05:xx and 06:xx both display as 01:xx
// on November 1, but only the first occurrence should fire.
test.each([
  [newYork, '30 1 * * *', '2026-11-01T05:20:34Z', '2026-11-01T05:30:00Z'],
  [newYork, '30 1 * * *', '2026-11-01T06:20:34Z', '2026-11-02T06:30:00Z'],
  [newYork, '* * * * *', '2026-11-01T06:20:34Z', '2026-11-01T07:00:00Z'],
  [newYork, '* * * * *', '2026-11-01T05:59:00Z', '2026-11-01T07:00:00Z'],
  [newYork, '30 2 * * *', '2026-03-08T06:50:00Z', '2026-03-09T06:30:00Z'],
  // Lord Howe repeats only 01:30–01:59, rather than a full hour.
  [lordHowe, '45 1 * * *', '2026-04-04T15:05:00Z', '2026-04-05T15:15:00Z'],
  [lordHowe, '* * * * *', '2026-04-04T15:05:00Z', '2026-04-04T15:30:00Z'],
] as const)(
  'next cron run in %s for %s after %s is %s',
  async (zone, cron, from, expected) => {
    const child = Bun.spawn([
      process.execPath,
      fileURLToPath(new URL('./cron.dst.fixture.ts', import.meta.url)),
      cron,
      from,
    ], {
      env: { ...process.env, TZ: zone },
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
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' })
    expect(stdout).toBe(new Date(expected).toISOString())
  },
  15_000,
)
