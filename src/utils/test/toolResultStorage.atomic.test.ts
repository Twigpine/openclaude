import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'

test.each([
  'partial-failure', 'concurrent', 'concurrent-fallback', 'replay', 'json',
  'unsupported-link-mcp', 'io-error-mcp', 'unsupported-EPERM', 'unsupported-EACCES',
  'unsupported-ENOSYS', 'unsupported-EOPNOTSUPP', 'unsupported-ENOTSUP',
  'no-direct-final-write', 'no-direct-fallback-write',
] as const)(
  'publishes complete tool results: %s',
  async mode => {
    // Isolate filesystem fault injection and bootstrap state from other suites.
    // Leave five seconds beyond the child deadline to collect its diagnostics.
    const child = Bun.spawn([
      process.execPath,
      fileURLToPath(new URL('./toolResultStorage.atomic.fixture.ts', import.meta.url)),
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
