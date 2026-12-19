import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CLI = join(import.meta.dir, '..', 'cli.ts')
// Every case names the fake agent, so a check that failed to stop the run
// could still never reach a model.
const FAKE_AGENT_CMD = `"${process.execPath}" "${join(import.meta.dir, '..', 'fake-agent.ts')}"`

// v1 refuses Windows before it checks a run's options, so tests that expect
// a later check's message are POSIX-only.
const ON_WINDOWS = process.platform === 'win32'

function cli(args: string[], extraEnv: Record<string, string> = {}): { code: number | null; output: string } {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', ...extraEnv },
    timeout: 60_000,
  })
  return { code: result.status, output: `${result.stdout}${result.stderr}` }
}

describe('cli argument checks (no run starts)', () => {
  test.skipIf(ON_WINDOWS)('a real run needs an explicit --permission-mode and says what bypassPermissions allows', () => {
    const { code, output } = cli(['--max-total-usd', '1', '--agent-cmd', FAKE_AGENT_CMD])
    expect(code).toBe(1)
    expect(output).toContain('--permission-mode is required for a real run')
    expect(output).toContain('run shell commands as your user, with your network access')
  }, 60_000)

  test.skipIf(ON_WINDOWS)('fullAccess is refused, because it lifts the memory-write approval', () => {
    const { code, output } = cli(['--max-total-usd', '1', '--agent-cmd', FAKE_AGENT_CMD, '--permission-mode', 'fullAccess'])
    expect(code).toBe(1)
    expect(output).toContain('--permission-mode fullAccess is not supported')
    expect(output).toContain('memory-write approval')
  }, 60_000)

  test.skipIf(ON_WINDOWS)('rejects oversized bootstrap samples before confirming a run', () => {
    const { code, output } = cli([
      '--agent-cmd', FAKE_AGENT_CMD, '--permission-mode', 'bypassPermissions',
      '--max-total-usd', '5', '--bootstrap-iterations', '4294967296',
    ])
    expect(code).toBe(1)
    expect(output).toContain('--bootstrap-iterations must be at most 100000')
    expect(output).not.toContain('Planned runs:')
  }, 65_000)

  test('an empty operand is an error, not a fallback to the default agent or mode', () => {
    for (const args of [
      ['--agent-cmd=', '--max-total-usd', '1', '--permission-mode', 'bypassPermissions'],
      ['--dry-run', '--tasks='],
    ]) {
      const { code, output } = cli(args)
      expect({ args, code }).toEqual({ args, code: 1 })
      expect(output).toContain('needs a non-empty value')
    }
  }, 60_000)

  test.skipIf(ON_WINDOWS)('a task listed twice is rejected', () => {
    const { code, output } = cli(['--dry-run', '--agent-cmd', FAKE_AGENT_CMD, '--tasks', 'control-truncate,control-truncate'])
    expect(code).toBe(1)
    expect(output).toContain('listed more than once')
  }, 60_000)

  test('options of features left out of v1 are rejected, not ignored', () => {
    for (const flag of ['--resume', '--report', '--concurrency', '--work-root']) {
      const { code, output } = cli([flag, 'x', '--dry-run'])
      expect({ flag, code }).toEqual({ flag, code: 1 })
      expect(output).toContain('Unknown option')
    }
  }, 60_000)
})

describe('start summary', () => {
  test.skipIf(ON_WINDOWS)(
    'names what the mode allows and redacts a secret passed as the model',
    () => {
      const out = mkdtempSync(join(realpathSync(tmpdir()), 'oc-agent-bench-cli-'))
      // Assembled at runtime so no credential-shaped literal is committed.
      const secret = ['bench', 'model', 'secret', 'value', '0123456789'].join('-')
      try {
        const lines: Record<string, string[]> = {}
        for (const mode of ['bypassPermissions', 'acceptEdits']) {
          const { code, output } = cli(
            [
              '--agent-cmd', FAKE_AGENT_CMD,
              '--permission-mode', mode,
              '--model', secret,
              '--tasks', 'control-truncate', '--conditions', 'off', '--seeds', '1',
              '--max-total-usd', '1', '--per-run-usd', '0.5', '--yes',
              '--out', join(out, mode),
            ],
            { BENCH_TEST_API_KEY: secret },
          )
          expect({ mode, code }).toEqual({ mode, code: 0 })
          expect(output).not.toContain(secret)
          lines[mode] = output.split('\n').filter(line => line.startsWith('Permission mode:') || line.startsWith('Per run:'))
        }
        expect(lines.bypassPermissions!.join('\n')).toContain('bypassPermissions lets the model run shell commands as your user')
        expect(lines.bypassPermissions!.join('\n')).toContain('use a container or VM')
        expect(lines.bypassPermissions!.join('\n')).toContain('model [REDACTED].')
        expect(lines.acceptEdits!.join('\n')).toContain('acceptEdits denies the tool calls it would ask about')
      } finally {
        rmSync(out, { recursive: true, force: true })
      }
    },
    120_000,
  )
})

describe('console output is redacted', () => {
  test.skipIf(ON_WINDOWS)(
    'a secret used as a pricing model id stays out of the dry-run settings and of errors',
    () => {
      const dir = mkdtempSync(join(realpathSync(tmpdir()), 'oc-agent-bench-cli-'))
      // Assembled at runtime so no credential-shaped literal is committed.
      const secret = ['bench', 'pricing', 'secret', 'value', '0123456789'].join('-')
      const env = { BENCH_TEST_API_KEY: secret }
      const price = { inputTokens: 1, outputTokens: 2, promptCacheReadTokens: 0.1, promptCacheWriteTokens: 1.25 }
      try {
        const valid = join(dir, 'valid.json')
        writeFileSync(valid, JSON.stringify({ [secret]: price }))
        const dry = cli(['--dry-run', '--agent-cmd', FAKE_AGENT_CMD, '--tasks', 'control-truncate', '--model-pricing', valid], env)
        expect(dry.code).toBe(0)
        expect(dry.output).toContain('--settings file contents:')
        expect(dry.output).not.toContain(secret)

        const invalid = join(dir, 'invalid.json')
        writeFileSync(invalid, JSON.stringify({ [secret]: { ...price, outputTokens: -1 } }))
        const failed = cli(['--dry-run', '--agent-cmd', FAKE_AGENT_CMD, '--model-pricing', invalid], env)
        expect(failed.code).toBe(1)
        expect(failed.output).toContain('must be a non-negative number')
        expect(failed.output).not.toContain(secret)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
    120_000,
  )
})
