import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { snapshotEnv } from '../../../src/test/envSnapshot.js'
import { buildPlan } from '../plan.js'
import {
  assertSupportedPlatform,
  changedFiles,
  classifyRun,
  createOutDir,
  displayCommand,
  executeRun,
  gitCommit,
  type RunHandle,
  type HarnessOptions,
  parseAgentResult,
  redactedStderrTail,
  removeBestEffort,
  runBenchmark,
} from '../harness.js'
import { isolatedGitEnv, sandboxGitConfig, scrubbedEnv } from '../fixture.js'
import type { BenchSummary } from '../report.js'
import { collectSecretValues, createSanitizer } from '../sanitize.js'
import { getTask } from '../tasks/index.js'
import type { BenchTask, RunRecord } from '../types.js'

const FAKE_AGENT = join(import.meta.dir, '..', 'fake-agent.ts')
let scratch = ''

beforeAll(() => {
  scratch = mkdtempSync(join(realpathSync(tmpdir()), 'oc-agent-bench-harness-'))
})

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

/**
 * The only inherited variables: what a local subprocess needs to start. Fake
 * agent controls (FAKE_AGENT_*), provider settings or parent-session
 * variables exported in the developer's shell cannot change a test.
 */
function launchEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of ['PATH', 'LANG', 'LC_ALL']) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  return env
}

function options(name: string, overrides: Partial<HarnessOptions> & { fakeEnv?: Record<string, string> }): HarnessOptions {
  const { fakeEnv = {}, ...rest } = overrides
  const baseEnv = { ...launchEnv(), ...fakeEnv }
  return {
    // process.execPath is bun under `bun test`, which runs the TypeScript fake agent directly.
    agentCommand: [process.execPath, FAKE_AGENT],
    maxTurns: 10,
    perRunUsd: 0.5,
    permissionMode: 'bypassPermissions',
    tasks: [getTask('control-roman-numerals')],
    seeds: 1,
    orderSeed: 1,
    maxTotalUsd: 100,
    runTimeoutMs: 60_000,
    outDir: join(scratch, name),
    bootstrapIterations: 500,
    baseEnv,
    sanitizer: createSanitizer(collectSecretValues(baseEnv)),
    log: () => {},
    ...rest,
  }
}

function readRuns(outDir: string): RunRecord[] {
  return readFileSync(join(outDir, 'runs.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as RunRecord)
}

function readSummary(outDir: string): BenchSummary {
  return JSON.parse(readFileSync(join(outDir, 'summary.json'), 'utf8')) as BenchSummary
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      return stat[stat.lastIndexOf(')') + 2] !== 'Z'
    }
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH' || code === 'ENOENT') return false
    throw error
  }
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return true
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return condition()
}

/** The listener a pending runBenchmark added for `signal`, called directly: a real signal would reach the test runner. */
async function harnessSignal(
  before: Set<NodeJS.SignalsListener>,
  signal: NodeJS.Signals = 'SIGINT',
): Promise<() => void> {
  let listener: NodeJS.SignalsListener | undefined
  await waitFor(() => {
    listener = process.listeners(signal).find(l => !before.has(l))
    return listener !== undefined
  }, 10_000)
  return () => listener!(signal)
}

describe('parseAgentResult and classifyRun', () => {
  const result = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 3,
    total_cost_usd: 0.12,
    result: 'done',
    usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 5, cache_creation_input_tokens: 1 },
    modelUsage: { 'b-model': {}, 'a-model': {} },
    permission_denials: [{ tool_name: 'Bash' }],
  }

  test('finds the result object after other output', () => {
    const parsed = parseAgentResult(`warning: something\n{"type":"other"}\n${JSON.stringify(result)}\n`)!
    expect(parsed).toMatchObject({
      subtype: 'success',
      isError: false,
      numTurns: 3,
      costUsd: 0.12,
      models: ['a-model', 'b-model'],
      permissionDenials: 1,
      resultText: 'done',
      usage: { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 5, cacheCreationInputTokens: 1 },
    })
    expect(parseAgentResult('not json\n')).toBeUndefined()
  })

  test('reads the message array that verbose JSON output prints', () => {
    const messages = [
      { type: 'system', subtype: 'init' },
      { type: 'result', subtype: 'error_during_execution' },
      { type: 'assistant', message: {} },
      result,
    ]
    const parsed = parseAgentResult(`${JSON.stringify(messages)}\n`)!
    expect(parsed).toMatchObject({ subtype: 'success', costUsd: 0.12, resultText: 'done' })
    expect(parsed.json).toEqual(result)
    expect(parseAgentResult(JSON.stringify([{ type: 'assistant' }]))).toBeUndefined()
  })

  test('a negative cost is unknown, so the run is charged its full budget; zero stays zero', () => {
    expect(parseAgentResult(JSON.stringify({ ...result, total_cost_usd: -0.25 }))!.costUsd).toBeUndefined()
    expect(parseAgentResult(JSON.stringify({ ...result, total_cost_usd: 0 }))!.costUsd).toBe(0)
  })

  test('caps are scored; missing results, API errors and other error results are not', () => {
    const exit = { code: 0, timedOut: false, interrupted: false }
    const parse = (extra: object) => parseAgentResult(JSON.stringify({ ...result, ...extra }))
    expect(classifyRun(parse({}), exit)).toBeUndefined()
    expect(classifyRun(parse({ subtype: 'error_max_turns', is_error: true }), exit)).toBeUndefined()
    expect(classifyRun(parse({ subtype: 'error_max_budget_usd', is_error: true }), exit)).toBeUndefined()
    expect(classifyRun(parse({ is_error: true }), exit)).toBe('API error result')
    expect(classifyRun(parse({ subtype: 'error_during_execution', is_error: true }), exit)).toBe(
      'error result (error_during_execution)',
    )
    expect(classifyRun(undefined, { ...exit, code: 1 })).toBe('no result JSON (exit 1)')
    expect(classifyRun(parse({}), { ...exit, timedOut: true })).toBe('timeout')
    expect(classifyRun(parse({}), { ...exit, interrupted: true })).toBe('interrupted')
  })

  test('a success result from a process that exited nonzero is not scored', () => {
    const parsed = parseAgentResult(JSON.stringify(result))
    expect(classifyRun(parsed, { code: 1, timedOut: false, interrupted: false })).toBe(
      'success result, but the process exited with 1',
    )
    expect(classifyRun(parsed, { code: null, timedOut: false, interrupted: false })).toBe(
      'success result, but the process exited with a signal',
    )
  })
})

describe('redactedStderrTail', () => {
  const secret = 'sk-fake-0123456789abcdef'
  const sanitizer = createSanitizer([secret])

  test('redacts before cutting, so the tail cannot keep part of a secret', () => {
    // The tail boundary falls inside the secret.
    const stderr = `start\nkey ${secret}${'x'.repeat(3_990)}`
    const tail = redactedStderrTail(stderr, false, sanitizer)!
    expect(tail).toHaveLength(4_000)
    expect(tail).not.toContain(secret.slice(-6))
    expect(tail).toContain('[REDACTED]')
  })

  test('drops the partial first line of a cut capture window', () => {
    // The window lost the start of the secret, so exact matching cannot see it.
    expect(redactedStderrTail(`${secret.slice(4)} rest\nnext line`, true, sanitizer)).toBe('next line')
    expect(redactedStderrTail(secret.slice(4), true, sanitizer)).toBeUndefined()
    expect(redactedStderrTail('', false, sanitizer)).toBeUndefined()
  })

  test('drops the rest of a PEM block whose BEGIN line the cut window lost', () => {
    // Assembled at runtime so no key-shaped literal is committed.
    const body = Array.from({ length: 4 }, (_, i) => `${'QUJD'.repeat(15)}${i}`).join('\n')
    const label = ['PRIVATE', 'KEY'].join(' ')
    const block = `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----`
    const window = `${block.slice(block.indexOf('\n') + 10)}\nafter the key\n`
    expect(redactedStderrTail(window, true, sanitizer)).toBe('after the key\n')
    expect(redactedStderrTail(`partial\n${body}\nQUJD\nprovider failed\n`, 'private-key', sanitizer)).toBe('provider failed\n')
    // A complete block later in the window is redacted as a whole.
    expect(redactedStderrTail(`partial\nline\n${block}\nend\n`, true, sanitizer)).toBe('line\n[REDACTED]\nend\n')
  })
})

describe('removeBestEffort', () => {
  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'logs a failed removal instead of throwing, so the report is still written',
    () => {
      const locked = join(scratch, 'locked-sandbox')
      mkdirSync(join(locked, 'inner'), { recursive: true })
      writeFileSync(join(locked, 'inner', 'file'), 'x')
      chmodSync(locked, 0o555)
      const lines: string[] = []
      try {
        const removed = removeBestEffort(locked, 'the run sandboxes', line => lines.push(line), createSanitizer([]))
        expect(removed).toBe(false)
        expect(lines).toHaveLength(1)
        expect(lines[0]).toStartWith('warning: could not remove the run sandboxes:')
      } finally {
        chmodSync(locked, 0o755)
      }
      expect(removeBestEffort(locked, 'the run sandboxes', line => lines.push(line), createSanitizer([]))).toBe(true)
      expect(existsSync(locked)).toBe(false)
    },
  )
})

describe('changedFiles', () => {
  test('tells a git failure apart from an empty change list', () => {
    const runDir = join(scratch, 'changed-files')
    const workDir = join(runDir, 'project')
    const gitConfig = join(runDir, 'home', '.gitconfig')
    mkdirSync(join(runDir, 'home'), { recursive: true })
    mkdirSync(workDir)
    writeFileSync(gitConfig, sandboxGitConfig())
    // Not a repository: git exits nonzero.
    expect(() => changedFiles(workDir, 'HEAD', runDir)).toThrow('git status failed')
    // The same isolated git setup as the harness: no developer config, hooks or GIT_* variables.
    const env = scrubbedEnv(isolatedGitEnv(runDir, gitConfig))
    const git = (...args: string[]) => {
      const result = spawnSync('git', args, { cwd: workDir, env, encoding: 'utf8' })
      expect(result.status).toBe(0)
      return result.stdout
    }
    git('init', '-q')
    git('commit', '-q', '--allow-empty', '-m', 'init')
    const head = git('rev-parse', 'HEAD').trim()
    expect(changedFiles(workDir, head, runDir)).toEqual([])
    writeFileSync(join(workDir, 'new.txt'), 'x')
    expect(changedFiles(workDir, head, runDir)).toEqual(['new.txt'])
    expect(gitCommit()).toMatch(/^[0-9a-f]{40}$/)
  })

  test.skipIf(process.platform === 'win32')('both git probes handle a stalled executable', () => {
    const bin = mkdtempSync(join(scratch, 'stalled-git-'))
    writeFileSync(join(bin, 'git'), '#!/bin/sh\nexec sleep 10\n', { mode: 0o755 })
    const restore = snapshotEnv(['PATH'])
    try {
      process.env.PATH = `${bin}:${process.env.PATH}`
      expect(gitCommit(100)).toBe('unknown')
      expect(() => changedFiles(bin, 'HEAD', bin, 100)).toThrow('git status timed out after 100 ms')
    } finally {
      restore()
    }
  }, 25_000)
})

describe('createOutDir and display helpers', () => {
  test('claims a new directory every time, also within the same second', () => {
    const base = join(scratch, 'out-dirs')
    const first = createOutDir(base)
    const second = createOutDir(base)
    expect(second).not.toBe(first)
    expect(readdirSync(base).sort()).toEqual([first, second].map(dir => dir.slice(base.length + 1)).sort())
  })

  test('displayCommand redacts each part before quoting it', () => {
    // Quoting would split this value at its apostrophe, hiding it from exact matching.
    const secret = "opaque'secret-value"
    const line = displayCommand(['node', 'agent.js', `--key=${secret}`, "it's"], createSanitizer([secret]))
    expect(line).toBe(`node agent.js '--key=[REDACTED]' 'it'\\''s'`)
  })

  test('refuses Windows with a clear message', () => {
    expect(() => assertSupportedPlatform('win32')).toThrow('does not run on Windows')
    expect(() => assertSupportedPlatform('linux')).not.toThrow()
  })
})

// runBenchmark refuses Windows first (v1 is POSIX-only), so these are skipped there.
describe.skipIf(process.platform === 'win32')('runBenchmark with the fake agent', () => {
  test(
    'scores runs and reports gains and regressions against off',
    async () => {
      const policy = {
        rules: [
          { task: 'convention-result-type', condition: 'relevant', outcome: 'pass' },
          { task: 'convention-result-type', outcome: 'fail' },
          { task: 'control-truncate', condition: 'off', outcome: 'pass' },
          { task: 'control-truncate', condition: 'distractor', outcome: 'fail' },
        ],
      }
      const rootFile = join(scratch, 'scored-roots')
      const opts = options('scored', {
        tasks: [getTask('convention-result-type'), getTask('control-truncate')],
        seeds: 2,
        fakeEnv: {
          FAKE_AGENT_POLICY: JSON.stringify(policy),
          FAKE_AGENT_COST_USD: '0.01',
          FAKE_AGENT_ROOT_FILE: rootFile,
          FAKE_API_KEY: 'capChargeUsd',
          FAKE_SECRET: 'distractor',
          FAKE_TOKEN: 'control-truncate',
        },
      })
      const { outDir, summary, records } = await runBenchmark(opts)
      expect(summary.status).toBe('completed')
      expect(records).toHaveLength(10)
      expect(records.every(r => r.valid)).toBe(true)
      expect(readRuns(outDir)).toEqual(records)
      expect(readSummary(outDir).status).toBe('completed')
      expect(readdirSync(outDir).sort()).toEqual(['report.md', 'runs.jsonl', 'summary.json'])

      const relevant = summary.paired.find(p => p.condition === 'relevant')!
      expect(relevant).toMatchObject({ pairs: 2, gains: 2, regressions: 0 })
      expect(relevant.passDiff!.mean).toBe(1)
      const distractor = summary.paired.find(p => p.condition === 'distractor')!
      expect(distractor).toMatchObject({ pairs: 4, gains: 0, regressions: 2, baselinePasses: 2, regressionRate: 1 })
      expect(distractor.passDiff!.mean).toBe(-0.5)
      expect(summary.chargedUsd).toBeCloseTo(0.1)

      // A passing fake run applied the reference solution in the sandbox.
      const pass = records.find(r => r.taskId === 'convention-result-type' && r.condition === 'relevant')!
      expect(pass.pass).toBe(true)
      expect(pass.changedFiles).toEqual(['src/invoices.js', 'test/invoices.test.js'])
      // The benchmark's sandbox directory is gone.
      const roots = new Set(readFileSync(rootFile, 'utf8').trim().split('\n'))
      expect(roots.size).toBe(1)
      for (const root of roots) expect(existsSync(root)).toBe(false)
    },
    120_000,
  )

  test('excludes modified seeds from pairs but retains their cost', async () => {
    const { records, summary } = await runBenchmark(options('changed-seed', {
      fakeEnv: { FAKE_AGENT_POLICY: '{"default":"pass"}', FAKE_AGENT_CHANGE_MEMORY: '1', FAKE_AGENT_COST_USD: '0.1' },
    }))
    expect(records.find(r => r.condition === 'off')?.pass).toBe(true)
    expect(records.find(r => r.condition === 'distractor')).toMatchObject({
      valid: false, pass: false, infraError: 'seeded memory changed during the run', capChargeUsd: 0.1,
    })
    expect(summary.paired.every(row => row.pairs === 0)).toBe(true)
    expect(summary.chargedUsd).toBeCloseTo(0.2)
  }, 130_000)

  test('changed seeds neither advance nor reset the infrastructure stop count', async () => {
    const { records, summary } = await runBenchmark(options('mixed-invalid', {
      seeds: 4,
      fakeEnv: {
        FAKE_AGENT_CHANGE_MEMORY: '1',
        FAKE_AGENT_POLICY: '{"rules":[{"condition":"off","outcome":"crash"}],"default":"fail"}',
        FAKE_AGENT_COST_USD: '0.1',
        FAKE_SECRET: 'seeded memory',
      },
    }))
    expect(summary.status).toBe('infra-errors')
    expect(records.filter(r => r.condition === 'off')).toHaveLength(3)
    expect(records.at(-1)?.condition).toBe('off')
    expect(records.some(r => r.condition === 'distractor')).toBe(true)
    expect(records.every(r => !r.valid)).toBe(true)
    expect(summary.chargedUsd).toBeCloseTo(1.5 + (records.length - 3) * 0.1)
  }, 120_000)

  test('bounds each stdout frame independently and preserves a late result', async () => {
    const run = (output: string) => runBenchmark(options(output, {
      conditions: ['off'],
      fakeEnv: { FAKE_AGENT_POLICY: '{"default":"fail"}', FAKE_AGENT_LARGE_OUTPUT: output, FAKE_AGENT_COST_USD: '0.1' },
    }))
    expect((await run('diagnostics')).records[0]).toMatchObject({
      valid: true, capChargeUsd: 0.1, stderrTail: 'provider warning\n',
    })
    const oversized = (await run('result')).records[0]!
    expect(oversized.valid).toBe(false)
    expect(oversized.infraError).toContain('result JSON exceeds')
  }, 130_000)

  test(
    'scores turn-cap and budget-cap endings as failures even when the edits pass the checker',
    async () => {
      const { records } = await runBenchmark(
        options('caps', {
          tasks: [getTask('control-truncate')],
          // Both outcomes apply the reference solution before the cap.
          fakeEnv: {
            FAKE_AGENT_POLICY: JSON.stringify({ rules: [{ condition: 'off', outcome: 'max-turns' }], default: 'pass' }),
            FAKE_AGENT_COST_USD: '0.5',
          },
        }),
      )
      expect(records.map(r => r.subtype).sort()).toEqual(['error_max_budget_usd', 'error_max_turns'])
      for (const record of records) {
        expect(record).toMatchObject({ valid: true, pass: false })
        expect(record.checks.filter(c => !c.ok).map(c => c.name)).toEqual([
          'run ended without hitting the turn or budget cap',
        ])
      }
    },
    120_000,
  )

  test(
    'stops before a run whose budget would pass the total cap',
    async () => {
      const { outDir, summary, records } = await runBenchmark(
        options('cap', {
          seeds: 3,
          perRunUsd: 0.5,
          maxTotalUsd: 1,
          fakeEnv: { FAKE_AGENT_POLICY: '{"default":"pass"}', FAKE_AGENT_COST_USD: '0.4' },
        }),
      )
      // 0 + 0.5 <= 1 runs, 0.4 + 0.5 <= 1 runs, 0.8 + 0.5 > 1 stops.
      expect(records).toHaveLength(2)
      expect(summary.status).toBe('cost-cap')
      expect(summary.chargedUsd).toBeCloseTo(0.8)
      expect(readRuns(outDir)).toHaveLength(2)
      expect(readSummary(outDir).status).toBe('cost-cap')
      expect(readFileSync(join(outDir, 'report.md'), 'utf8')).toContain('Status: **cost-cap**')
    },
    120_000,
  )

  test(
    'stops after repeated infrastructure failures and charges them the full budget',
    async () => {
      const { records, summary } = await runBenchmark(
        options('infra', {
          tasks: [getTask('control-roman-numerals'), getTask('control-truncate')],
          seeds: 2,
          fakeEnv: { FAKE_AGENT_POLICY: '{"default":"crash"}' },
        }),
      )
      expect(summary.status).toBe('infra-errors')
      expect(records).toHaveLength(3)
      expect(records.every(r => !r.valid && r.infraError === 'no result JSON (exit 3)')).toBe(true)
      expect(records.every(r => r.capChargeUsd === 0.5)).toBe(true)
      expect(records[0]!.stderrTail).toContain('simulated crash')
      expect(summary.conditions.every(c => c.valid === 0 && c.passRate === null)).toBe(true)
    },
    120_000,
  )

  test(
    'does not score a success result when the agent exits nonzero',
    async () => {
      const { records } = await runBenchmark(
        options('nonzero', {
          tasks: [getTask('control-truncate')],
          conditions: ['off'],
          fakeEnv: { FAKE_AGENT_POLICY: '{"default":"pass"}', FAKE_AGENT_COST_USD: '0.1', FAKE_AGENT_EXIT_CODE: '2' },
        }),
      )
      expect(records[0]).toMatchObject({
        valid: false,
        pass: false,
        subtype: 'success',
        infraError: 'success result, but the process exited with 2',
        capChargeUsd: 0.1,
      })
    },
    60_000,
  )

  test(
    'charges nothing when the sandbox cannot be set up',
    async () => {
      const base = getTask('control-truncate')
      const broken: BenchTask = {
        ...base,
        commits: [{ message: 'escape', daysAgo: 1, write: { '../outside.txt': 'x' } }],
      }
      const { records, summary } = await runBenchmark(
        options('setup-failure', {
          tasks: [broken],
          conditions: ['off'],
          seeds: 3,
          fakeEnv: { FAKE_AGENT_POLICY: '{"default":"pass"}' },
        }),
      )
      expect(summary.status).toBe('infra-errors')
      expect(records).toHaveLength(3)
      for (const record of records) {
        expect(record.valid).toBe(false)
        expect(record.infraError).toMatch(/^sandbox setup failed: Fixture path escapes the repository/)
        expect(record.capChargeUsd).toBe(0)
      }
      expect(summary.chargedUsd).toBe(0)
    },
    60_000,
  )

  test(
    'times out a hung run and stops its whole process tree',
    async () => {
      const pidFile = join(scratch, 'timeout-grandchild.pid')
      const started = performance.now()
      const { records } = await runBenchmark(
        options('timeout', {
          tasks: [getTask('control-truncate')],
          conditions: ['off'],
          runTimeoutMs: 3_000,
          fakeEnv: {
            FAKE_AGENT_POLICY: '{"default":"hang"}',
            FAKE_AGENT_PID_FILE: pidFile,
            FAKE_AGENT_IGNORES_SIGTERM: '1',
            // Survives SIGTERM, so only the SIGKILL escalation can stop it.
            FAKE_AGENT_GRANDCHILD_IGNORES_SIGTERM: '1',
          },
        }),
      )
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({ valid: false, infraError: 'timeout', timedOut: true, capChargeUsd: 0.5 })
      const grandchild = Number(readFileSync(pidFile, 'utf8'))
      expect(await waitFor(() => !isAlive(grandchild), 5_000)).toBe(true)
      expect(performance.now() - started).toBeLessThan(25_000)
    },
    60_000,
  )

  test(
    'keeps the reported cost when the harness git calls fail after the run',
    async () => {
      const { records, summary } = await runBenchmark(
        options('post-run-git', {
          tasks: [getTask('control-truncate')],
          conditions: ['off'],
          fakeEnv: { FAKE_AGENT_POLICY: '{"default":"break-git"}', FAKE_AGENT_COST_USD: '0.3' },
        }),
      )
      expect(records).toHaveLength(1)
      expect(records[0]!.valid).toBe(false)
      expect(records[0]!.infraError).toMatch(/^harness error after the run: git status failed/)
      // $0.30 reported on a $0.50 budget is charged as reported.
      expect(records[0]!.capChargeUsd).toBeCloseTo(0.3)
      expect(summary.chargedUsd).toBeCloseTo(0.3)
    },
    60_000,
  )

  test(
    'agent exit clears cancellation and deadline while detached output pipes drain',
    async () => {
      const pidFile = join(scratch, 'outside-grandchild.pid')
      const opts = options('after-exit', {
        conditions: ['off'],
        runTimeoutMs: 2_000,
        fakeEnv: {
          FAKE_AGENT_POLICY: '{"default":"leave-child"}',
          FAKE_AGENT_PID_FILE: pidFile,
          FAKE_AGENT_GRANDCHILD_DETACHED: '1',
        },
      })
      try {
        let active: RunHandle | undefined
        let exited = false
        const pending = executeRun(buildPlan(opts)[0]!, opts.tasks[0]!, {
          options: opts,
          runRoot: scratch,
          setActive(handle) {
            active = handle
            if (!handle) exited = true
          },
        })
        // The harness clears the cancellation handle on exit, before draining pipes.
        expect(await waitFor(() => exited, 10_000)).toBe(true)
        expect(isAlive(Number(readFileSync(pidFile, 'utf8')))).toBe(true)
        expect(active).toBeUndefined()
        const record = await pending
        expect(record).toMatchObject({ valid: true, pass: false, timedOut: false, subtype: 'success', exitCode: 0 })
        expect(record.infraError).toBeUndefined()
      } finally {
        if (existsSync(pidFile)) {
          try {
            process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL')
          } catch {
            // already gone
          }
        }
      }
    },
    60_000,
  )

  test(
    'stops what an agent leaves behind when it exits, without waiting for the timeout',
    async () => {
      const pidFile = join(scratch, 'leftover-grandchild.pid')
      const started = performance.now()
      const { records } = await runBenchmark(
        options('leftover', {
          tasks: [getTask('control-truncate')],
          conditions: ['off'],
          runTimeoutMs: 60_000,
          fakeEnv: { FAKE_AGENT_POLICY: '{"default":"leave-child"}', FAKE_AGENT_PID_FILE: pidFile },
        }),
      )
      // The agent printed a normal result, so the run is scored.
      expect(records[0]).toMatchObject({ valid: true, pass: false, timedOut: false, subtype: 'success' })
      const grandchild = Number(readFileSync(pidFile, 'utf8'))
      expect(await waitFor(() => !isAlive(grandchild), 5_000)).toBe(true)
      expect(performance.now() - started).toBeLessThan(20_000)
    },
    90_000,
  )

  test(
    'the first Ctrl-C lets the current run finish, then writes the report of completed runs',
    async () => {
      const before = new Set(process.listeners('SIGINT'))
      const pending = runBenchmark(
        options('sigint-once', {
          tasks: [getTask('control-truncate')],
          seeds: 2,
          fakeEnv: { FAKE_AGENT_POLICY: '{"default":"pass"}', FAKE_AGENT_COST_USD: '0.01', FAKE_AGENT_DELAY_MS: '1500' },
        }),
      )
      const sigint = await harnessSignal(before)
      sigint()
      const { outDir, summary, records } = await pending
      expect(summary.status).toBe('interrupted')
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({ valid: true, pass: true })
      expect(readRuns(outDir)).toEqual(records)
      expect(readSummary(outDir).status).toBe('interrupted')
      expect(process.listeners('SIGINT').length).toBe(before.size)
    },
    60_000,
  )

  test(
    'a second Ctrl-C kills the current run and its whole process group',
    async () => {
      const pidFile = join(scratch, 'sigint-grandchild.pid')
      const before = new Set(process.listeners('SIGINT'))
      const started = performance.now()
      const pending = runBenchmark(
        options('sigint-twice', {
          tasks: [getTask('control-truncate')],
          conditions: ['off'],
          runTimeoutMs: 60_000,
          fakeEnv: {
            FAKE_AGENT_POLICY: '{"default":"hang"}',
            FAKE_AGENT_PID_FILE: pidFile,
            FAKE_AGENT_GRANDCHILD_DETACHED: '1',
            FAKE_AGENT_GRANDCHILD_IGNORES_SIGTERM: '1',
          },
        }),
      )
      expect(await waitFor(() => existsSync(pidFile), 10_000)).toBe(true)
      const sigint = await harnessSignal(before)
      sigint()
      sigint()
      const { outDir, summary, records } = await pending
      expect(summary.status).toBe('interrupted')
      expect(readSummary(outDir).status).toBe('interrupted')
      expect(records[0]).toMatchObject({ valid: false, infraError: 'interrupted' })
      const grandchild = Number(readFileSync(pidFile, 'utf8'))
      expect(await waitFor(() => !isAlive(grandchild), 5_000)).toBe(true)
      expect(performance.now() - started).toBeLessThan(20_000)
    },
    90_000,
  )

  for (const signal of ['SIGTERM', 'SIGHUP'] as const) {
    test(
      `${signal} stops the current run and its process group at once, and still writes the report`,
      async () => {
        const pidFile = join(scratch, `${signal.toLowerCase()}-grandchild.pid`)
        const before = new Set(process.listeners(signal))
        const pending = runBenchmark(
          options(signal.toLowerCase(), {
            tasks: [getTask('control-truncate')],
            seeds: 2,
            runTimeoutMs: 60_000,
            fakeEnv: {
              FAKE_AGENT_POLICY: '{"default":"hang"}',
              FAKE_AGENT_PID_FILE: pidFile,
              FAKE_AGENT_GRANDCHILD_DETACHED: '1',
            },
          }),
        )
        expect(await waitFor(() => existsSync(pidFile), 10_000)).toBe(true)
        const send = await harnessSignal(before, signal)
        send()
        const { outDir, summary, records } = await pending
        expect(summary.status).toBe('interrupted')
        expect(summary.statusDetail).toBe(signal)
        expect(readSummary(outDir).status).toBe('interrupted')
        // Stopped at once: the second planned run never starts.
        expect(records).toHaveLength(1)
        expect(records[0]).toMatchObject({ valid: false, infraError: 'interrupted' })
        const grandchild = Number(readFileSync(pidFile, 'utf8'))
        expect(await waitFor(() => !isAlive(grandchild), 5_000)).toBe(true)
        expect(process.listeners(signal).length).toBe(before.size)
      },
      90_000,
    )
  }

  test(
    'excludes API errors from scoring and keeps secrets out of everything written',
    async () => {
      const secret = 'sk-fake-0123456789abcdef'
      const opts = options('secrets', {
        tasks: [getTask('control-truncate')],
        // The fake agent echoes the model back as a model name.
        model: secret,
        fakeEnv: {
          FAKE_AGENT_POLICY: '{"default":"api-error"}',
          FAKE_PROVIDER_API_KEY: secret,
          // At the budget, an explicit API error must still be reported as one.
          FAKE_AGENT_COST_USD: '0.5',
        },
      })
      const { outDir, records, summary } = await runBenchmark(opts)
      expect(summary.status).toBe('completed')
      expect(records.map(r => r.infraError)).toEqual(['API error result', 'API error result'])
      for (const file of ['runs.jsonl', 'summary.json', 'report.md']) {
        expect(readFileSync(join(outDir, file), 'utf8')).not.toContain(secret)
      }
      expect(records[0]!.models).toEqual(['[REDACTED]'])
      expect(JSON.stringify(records[0]!.result)).toContain('[REDACTED]')
    },
    120_000,
  )
})
