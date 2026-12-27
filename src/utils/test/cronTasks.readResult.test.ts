import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'

test.each(['missing', 'empty', 'partial', 'shape', 'blank', 'mixed', 'io-error', 'permissions', 'mutations'] as const)(
  'cron task read status preserves the lenient API: %s',
  async mode => {
    // Isolate filesystem fault injection and config state from the shared runner.
    // The test deadline allows five seconds to collect child diagnostics.
    const child = Bun.spawn([
      process.execPath,
      fileURLToPath(new URL('./cronTasks.readResult.fixture.ts', import.meta.url)),
      mode,
    ], {
      cwd: fileURLToPath(new URL('../../..', import.meta.url)),
      stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 10_000,
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ])
    expect({ exitCode, stdout, stderr }).toEqual({ exitCode: 0, stdout: 'ok\n', stderr: '' })
  },
  15_000,
)
