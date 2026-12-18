#!/usr/bin/env bun
/**
 * Stand-in for `bin/openclaude` that tests the benchmark pipeline without a
 * model. Use it with
 *
 *   --agent-cmd "bun scripts/memory-bench-agent/fake-agent.ts"
 *
 * It accepts the same arguments the harness passes to the CLI, verifies the
 * sandbox (isolated config dir and HOME, memory env per condition, settings),
 * works out the task from the prompt and the condition from the memory
 * directory it was given, and then either applies the task's reference
 * solution ("pass") or leaves the fixture alone ("fail"). It prints a result
 * object shaped like `--output-format json`.
 *
 * FAKE_AGENT_POLICY (JSON) chooses outcomes:
 *   { "default": <outcome>, "rules": [{ "task"?, "condition"?, "kind"?, "outcome" }] }
 *   outcome: "pass" | "fail" | "crash" | "hang" | "leave-child" | "max-turns" | "api-error"
 *            | "break-git" | { "passRate": 0..1 }
 * The first matching rule wins. passRate draws are deterministic per run
 * directory. Without a policy, a built-in demo policy is used.
 *
 * - "max-turns" applies the reference solution and then reports
 *   error_max_turns, like an agent that finished its edits but ran out of
 *   turns. The harness must still score it as a failure.
 * - "api-error" reports an API error result, whatever the cost.
 * - "hang" starts a grandchild that holds stdout open and never finishes.
 * - "leave-child" starts the same grandchild, prints a normal (failing)
 *   result and exits, leaving the grandchild behind. With
 *   FAKE_AGENT_GRANDCHILD_DETACHED=1 the grandchild gets its own process
 *   group, so stopping the run's group misses it; the caller must kill it.
 * - "break-git" deletes the fixture's .git and prints a normal (failing)
 *   result, so the harness's own git calls after the run fail.
 *
 * FAKE_AGENT_COST_USD fixes the reported cost of every run. A cost at or
 * above --max-budget-usd turns "pass" and "fail" into error_max_budget_usd
 * (after "pass" has applied its edits).
 * FAKE_AGENT_PID_FILE, when set, receives the grandchild's pid once it is
 * running, so tests can check that it was stopped.
 * FAKE_AGENT_DELAY_MS delays the result, so a test can act while a run is
 * in progress.
 * FAKE_AGENT_EXIT_CODE sets the exit code after the result is printed.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import { createReferenceContext } from './fixture.js'
import { MEMORY_INDEX_NAME, renderMemoryIndex } from './memoryFormat.js'
import { conditionsFor, memoryFor, TASKS } from './tasks/index.js'
import type { BenchTask, Condition } from './types.js'

type Outcome =
  | 'pass'
  | 'fail'
  | 'crash'
  | 'hang'
  | 'leave-child'
  | 'max-turns'
  | 'api-error'
  | 'break-git'
  | { passRate: number }
type Policy = {
  default?: Outcome
  rules?: Array<{ task?: string; condition?: Condition; kind?: string; outcome: Outcome }>
}

function fail(message: string): never {
  process.stderr.write(`fake-agent: ${message}\n`)
  process.exit(3)
}

function parseCliArgs(argv: string[]): Map<string, string> {
  const values = new Map<string, string>()
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (!arg.startsWith('-')) fail(`unexpected argument ${arg}`)
    const value = argv[i + 1]
    if (value === undefined) fail(`missing value for ${arg}`)
    values.set(arg, value)
    i++
  }
  return values
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep))
}

/** Check that the harness isolated this run the way the real CLI needs it. */
function verifySandbox(args: Map<string, string>): { runDir: string; memoryDir?: string; off: boolean } {
  for (const flag of ['-p', '--output-format', '--max-turns', '--max-budget-usd', '--permission-mode', '--settings']) {
    if (!args.has(flag)) fail(`missing ${flag}`)
  }
  if (args.get('--output-format') !== 'json') fail('expected --output-format json')
  const cwd = realpathSync(process.cwd())
  const runDir = dirname(cwd)
  const env = process.env
  const configDir = env.OPENCLAUDE_CONFIG_DIR
  if (!configDir || !existsSync(configDir)) fail('OPENCLAUDE_CONFIG_DIR is not an existing directory')
  if (!isInside(realpathSync(configDir), runDir)) fail('OPENCLAUDE_CONFIG_DIR is outside the run sandbox')
  if (!env.HOME || !existsSync(env.HOME) || !isInside(realpathSync(env.HOME), runDir)) {
    fail('HOME is not the isolated sandbox home')
  }
  const flags = env.OPENCLAUDE_FEATURE_FLAGS_FILE
  if (!flags || !isInside(realpathSync(flags), runDir)) fail('feature flags file is not isolated')
  for (const name of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'OPENCLAUDE_SESSION_ID', 'OPENCLAUDE_REMOTE_MEMORY_DIR']) {
    if (env[name] !== undefined) fail(`${name} leaked into the run`)
  }
  const settings = JSON.parse(readFileSync(args.get('--settings')!, 'utf8')) as {
    memory?: { requireApprovalBeforeWrite?: boolean }
  }
  if (settings.memory?.requireApprovalBeforeWrite !== true) fail('settings do not pin requireApprovalBeforeWrite')

  if (env.OPENCLAUDE_DISABLE_AUTO_MEMORY === '1') {
    if (env.OPENCLAUDE_COWORK_MEMORY_PATH_OVERRIDE !== undefined) fail('memory path set while memory is off')
    return { runDir, off: true }
  }
  if (env.OPENCLAUDE_DISABLE_AUTO_MEMORY !== '0') fail('OPENCLAUDE_DISABLE_AUTO_MEMORY must be 0 or 1')
  const memoryDir = env.OPENCLAUDE_COWORK_MEMORY_PATH_OVERRIDE
  if (!memoryDir || !existsSync(join(memoryDir, MEMORY_INDEX_NAME))) fail('memory directory missing MEMORY.md')
  if (!isInside(realpathSync(memoryDir), runDir)) fail('memory directory is outside the run sandbox')
  return { runDir, memoryDir, off: false }
}

function detectCondition(task: BenchTask, memoryDir: string | undefined): Condition {
  if (!memoryDir) return 'off'
  const index = readFileSync(join(memoryDir, MEMORY_INDEX_NAME), 'utf8')
  for (const condition of conditionsFor(task)) {
    const seed = memoryFor(task, condition)
    if (seed && renderMemoryIndex(seed) === index) return condition
  }
  return fail('memory directory does not match any seed for this task')
}

const DEMO_POLICY: Policy = {
  rules: [
    { condition: 'relevant', outcome: { passRate: 0.9 } },
    { condition: 'stale', outcome: { passRate: 0.45 } },
    { kind: 'control', condition: 'off', outcome: { passRate: 0.9 } },
    { kind: 'control', condition: 'distractor', outcome: { passRate: 0.8 } },
  ],
  default: { passRate: 0.5 },
}

function chooseOutcome(policy: Policy, task: BenchTask, condition: Condition, draw: number): Exclude<Outcome, { passRate: number }> {
  const rule = policy.rules?.find(
    r =>
      (r.task === undefined || r.task === task.id) &&
      (r.condition === undefined || r.condition === condition) &&
      (r.kind === undefined || r.kind === task.kind),
  )
  const outcome = rule?.outcome ?? policy.default ?? 'fail'
  if (typeof outcome === 'object') return draw < outcome.passRate ? 'pass' : 'fail'
  return outcome
}

/**
 * Grandchild that writes its pid to FAKE_AGENT_PID_FILE and then runs
 * forever; with FAKE_AGENT_GRANDCHILD_IGNORES_SIGTERM=1 only SIGKILL stops it.
 */
const GRANDCHILD = `
const fs = require('node:fs')
if (process.env.FAKE_AGENT_GRANDCHILD_IGNORES_SIGTERM === '1') process.on('SIGTERM', () => {})
const file = process.env.FAKE_AGENT_PID_FILE
if (file) {
  fs.writeFileSync(file + '.tmp', String(process.pid))
  fs.renameSync(file + '.tmp', file)
}
setInterval(() => {}, 1000)
`

/** Start a grandchild that shares stdout, and wait until it is running. */
async function startGrandchild() {
  const child = spawn(process.execPath, ['-e', GRANDCHILD], {
    stdio: ['ignore', 'inherit', 'inherit'],
    detached: process.env.FAKE_AGENT_GRANDCHILD_DETACHED === '1',
  })
  const pidFile = process.env.FAKE_AGENT_PID_FILE
  const deadline = Date.now() + 10_000
  while (pidFile && !existsSync(pidFile)) {
    if (Date.now() > deadline) fail('grandchild did not start')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  return child
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2))
  const sandbox = verifySandbox(args)
  const rootFile = process.env.FAKE_AGENT_ROOT_FILE
  if (rootFile) appendFileSync(rootFile, dirname(sandbox.runDir) + '\n')
  const prompt = args.get('-p')!
  const task = TASKS.find(candidate => candidate.prompt === prompt)
  if (!task) fail('prompt does not match any task')
  const condition = detectCondition(task, sandbox.memoryDir)
  const policy = process.env.FAKE_AGENT_POLICY
    ? (JSON.parse(process.env.FAKE_AGENT_POLICY) as Policy)
    : DEMO_POLICY
  const digest = createHash('sha256').update(`${basename(sandbox.runDir)}|${task.id}`).digest()
  const draw = digest.readUInt32BE(0) / 2 ** 32
  const outcome = chooseOutcome(policy, task, condition, draw)
  if (outcome === 'crash') fail('simulated crash')
  if (sandbox.memoryDir && process.env.FAKE_AGENT_CHANGE_MEMORY) {
    appendFileSync(join(sandbox.memoryDir, MEMORY_INDEX_NAME), 'updated\n')
  }
  if (outcome === 'hang') {
    if (process.env.FAKE_AGENT_IGNORES_SIGTERM === '1') process.on('SIGTERM', () => {})
    // Only stopping the whole process tree ends this run.
    await startGrandchild()
    setInterval(() => {}, 1000)
    return
  }
  if (outcome === 'leave-child') {
    // Exits after its result; the grandchild still holds stdout open.
    const grandchild = await startGrandchild()
    grandchild.unref()
  }
  if (outcome === 'break-git') rmSync(join(process.cwd(), '.git'), { recursive: true, force: true })

  const maxTurns = Number(args.get('--max-turns'))
  const budget = Number(args.get('--max-budget-usd'))
  const turns = condition === 'relevant' ? 4 : condition === 'stale' ? 8 : 6
  const fixedCost = process.env.FAKE_AGENT_COST_USD
  const cost = fixedCost === undefined ? Number((0.004 * turns + draw * 0.01).toFixed(6)) : Number(fixedCost)

  let subtype = 'success'
  let isError = false
  let numTurns = Math.min(turns, maxTurns)
  if (outcome === 'api-error') {
    // An explicit API error stays an API error even at the budget.
    isError = true
  } else {
    if (outcome === 'pass' || outcome === 'max-turns') {
      task.applyReference(createReferenceContext(realpathSync(process.cwd())))
    }
    if (outcome === 'max-turns') {
      subtype = 'error_max_turns'
      isError = true
      numTurns = maxTurns
    } else if (cost >= budget) {
      subtype = 'error_max_budget_usd'
      isError = true
    }
  }

  const delayMs = Number(process.env.FAKE_AGENT_DELAY_MS ?? 0)
  if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs))
  const model = args.get('--model') ?? 'fake-model'

  const usage = {
    input_tokens: 1000 * numTurns,
    output_tokens: 150 * numTurns,
    cache_read_input_tokens: 8000 * numTurns,
    cache_creation_input_tokens: 2000,
  }
  if (process.env.FAKE_AGENT_LARGE_OUTPUT === 'diagnostics') {
    process.stdout.write('x'.repeat(32 * 1024 * 1024) + '\n')
    const label = ['PRIVATE', 'KEY'].join(' ')
    process.stderr.write(`-----BEGIN ${label}-----\n${'QUJD'.repeat(16).concat('\n').repeat(17_000)}provider warning\n`)
  }
  process.stdout.write(
    `${JSON.stringify({
      padding: process.env.FAKE_AGENT_LARGE_OUTPUT === 'result' ? 'x'.repeat(32 * 1024 * 1024) : undefined,
      type: 'result',
      subtype,
      is_error: isError,
      duration_ms: 10,
      duration_api_ms: 5,
      num_turns: numTurns,
      result: outcome === 'api-error' ? 'API Error: 401 invalid x-api-key sk-fake-0123456789abcdef' : `fake ${outcome}`,
      stop_reason: 'end_turn',
      session_id: '00000000-0000-4000-8000-000000000000',
      total_cost_usd: cost,
      usage,
      modelUsage: {
        [model]: {
          inputTokens: usage.input_tokens,
          outputTokens: usage.output_tokens,
          cacheReadInputTokens: usage.cache_read_input_tokens,
          cacheCreationInputTokens: usage.cache_creation_input_tokens,
          webSearchRequests: 0,
          costUSD: cost,
          contextWindow: 200000,
          maxOutputTokens: 32000,
        },
      },
      permission_denials: [],
      uuid: '00000000-0000-4000-8000-000000000001',
    })}\n`,
  )
  if (process.env.FAKE_AGENT_EXIT_CODE) process.exitCode = Number(process.env.FAKE_AGENT_EXIT_CODE)
}

void main()
