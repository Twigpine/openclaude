#!/usr/bin/env bun
/**
 * Agent-level memory A/B benchmark (v1).
 *
 *   bun run bench:memory:agent -- --dry-run
 *   bun run bench:memory:agent -- --max-total-usd 20 --permission-mode bypassPermissions \
 *     --provider-env-file ~/.config/oc-bench.env
 *
 * See scripts/memory-bench-agent/README.md. Never runs in CI.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import {
  ancestorInstructionFiles,
  assertSupportedPlatform,
  displayCommand,
  displayPath,
  dryRunTask,
  isFile,
  REPO_ROOT,
  runBenchmark,
} from './harness.js'
import {
  benchSettings,
  buildAgentArgs,
  buildAgentEnv,
  type InvocationOptions,
  providerVariableNames,
  resolveAgentCommand,
  runPaths,
  splitCommand,
} from './invocation.js'
import { buildPlan, plannedBudget } from './plan.js'
import { collectSecretValues, createSanitizer, type Sanitizer, secretValuesFromEnvFile } from './sanitize.js'
import { conditionsFor, getTask, TASKS } from './tasks/index.js'
import { CONDITIONS, type Condition } from './types.js'

const DEFAULT_OUT = join(REPO_ROOT, 'reports', 'memory-bench', 'agent')
const PERMISSION_MODES = ['acceptEdits', 'bypassPermissions', 'default', 'dontAsk', 'plan', 'auto']
/**
 * fullAccess also skips the CLI's safety-check prompts, which include the
 * memory-write approval every memory condition relies on (runs only read the
 * seeded memory), so the benchmark refuses it.
 */
const FULL_ACCESS_REFUSED =
  '--permission-mode fullAccess is not supported: it also lifts the memory-write approval that keeps every memory condition read-only, so memory runs would no longer be comparable. Use bypassPermissions.'
/** Shown in dry-run command lines when no mode was chosen. */
const UNSET_PERMISSION_MODE = '<permission-mode>'

const BYPASS_PERMISSIONS_MEANS =
  'bypassPermissions lets the model run shell commands as your user, with your network access, without asking'
const OTHER_MODES_MEAN =
  'other modes deny the tool calls they would ask about, because a headless run cannot ask'

const PERMISSION_MODE_REQUIRED = `--permission-mode is required for a real run. There is no default, because the mode decides what the model may do on this machine: ${BYPASS_PERMISSIONS_MEANS}; ${OTHER_MODES_MEAN}. Choose one of ${PERMISSION_MODES.join(', ')} (see "Permission mode" in scripts/memory-bench-agent/README.md).`

const HELP = `Agent-level memory A/B benchmark for OpenClaude (v1).

Usage:
  bun run bench:memory:agent -- --dry-run [selection options]
  bun run bench:memory:agent -- --max-total-usd <usd> --permission-mode <mode> [options]

Runs go one at a time, on macOS or Linux (not Windows). A stopped benchmark
is not resumed: run it again. README.md lists what v1 leaves out and why.

Modes:
  --dry-run                 No model calls. Check every checker fails on the untouched
                            fixture and passes on the reference solution, validate the
                            memory seeds, and print the command line and environment.
  --list-tasks              Print the task ids.

Spending (required for real runs):
  --max-total-usd <usd>     Spending cap for the whole benchmark. Required. Before each
                            run the harness stops if the cost charged so far plus the
                            run's budget would pass the cap. The CLI checks a run's
                            budget after each model response, so a run can end about
                            one API call over it.
  --per-run-usd <usd>       Per-run budget passed as --max-budget-usd (default 1).
  --yes                     Do not ask for confirmation.

Agent:
  --permission-mode <m>     Required for real runs; there is no default.
                            ${BYPASS_PERMISSIONS_MEANS};
                            ${OTHER_MODES_MEAN}.
                            One of ${PERMISSION_MODES.join(', ')}.
  --model <id>              Passed as --model to every run (default: provider default).
  --provider-env-file <p>   Passed as --provider-env-file. Holds provider settings and keys.
  --model-pricing <p>       JSON map of exact model id -> USD per million tokens
                            {inputTokens, outputTokens, promptCacheReadTokens,
                            promptCacheWriteTokens}; forwarded via --settings.
  --max-turns <n>           Turn cap per run (default 20).
  --agent-cmd <cmd>         Replace the agent command (default: node <repo>/bin/openclaude).
                            A relative executable path and the script after it
                            resolve from the current directory; other arguments
                            are passed as given.

Selection:
  --tasks <a,b>             Task ids (default: all).
  --conditions <c,d>        Subset of off,relevant,stale,distractor (off is always kept).
  --seeds <n>               Repetitions per task and condition (default 3).
  --seed <n>                Order and directory-name seed (default 1).

Execution and output:
  --run-timeout-sec <n>     Stop a run after this long (default 900).
  --out <dir>               Report directory (default reports/memory-bench/agent).
  --bootstrap-iterations <n> Bootstrap replicates (default 10000).
`

type ParsedCli = ReturnType<typeof parseCli>

function parseCli(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      help: { type: 'boolean', short: 'h' },
      'dry-run': { type: 'boolean' },
      'list-tasks': { type: 'boolean' },
      'max-total-usd': { type: 'string' },
      'per-run-usd': { type: 'string' },
      'max-turns': { type: 'string' },
      seeds: { type: 'string' },
      seed: { type: 'string' },
      tasks: { type: 'string' },
      conditions: { type: 'string' },
      model: { type: 'string' },
      'provider-env-file': { type: 'string' },
      'model-pricing': { type: 'string' },
      'permission-mode': { type: 'string' },
      'agent-cmd': { type: 'string' },
      'run-timeout-sec': { type: 'string' },
      out: { type: 'string' },
      'bootstrap-iterations': { type: 'string' },
      yes: { type: 'boolean', short: 'y' },
    },
  })
  // A flag given with an empty value is an error, not a request for the
  // default: an empty --agent-cmd would otherwise select the real, paid CLI.
  for (const [name, value] of Object.entries(values)) {
    if (typeof value === 'string' && value.trim() === '') {
      throw new Error(`--${name} needs a non-empty value`)
    }
  }
  return values
}

function positiveNumber(name: string, raw: string | undefined, fallback?: number): number {
  if (raw === undefined) {
    if (fallback === undefined) throw new Error(`${name} is required`)
    return fallback
  }
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`)
  return value
}

function positiveInteger(name: string, raw: string | undefined, fallback: number, max?: number): number {
  const value = positiveNumber(name, raw, fallback)
  if (!Number.isSafeInteger(value)) throw new Error(`${name} must be an integer`)
  if (max !== undefined && value > max) throw new Error(`${name} must be at most ${max}`)
  return value
}

function absolute(path: string): string {
  return isAbsolute(path) ? path : resolve(process.cwd(), path)
}

function loadModelPricing(path: string): Record<string, unknown> {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('--model-pricing must be a JSON object keyed by model id')
  }
  for (const [model, entry] of Object.entries(parsed)) {
    for (const field of ['inputTokens', 'outputTokens', 'promptCacheReadTokens', 'promptCacheWriteTokens']) {
      const value = (entry as Record<string, unknown>)?.[field]
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new Error(`--model-pricing: ${model}.${field} must be a non-negative number (USD per million tokens)`)
      }
    }
  }
  return parsed as Record<string, unknown>
}

function selectTasks(raw: string | undefined) {
  if (raw === undefined) return [...TASKS]
  const tasks = raw.split(',').map(id => id.trim()).filter(Boolean).map(getTask)
  if (tasks.length === 0) throw new Error('--tasks lists no task id')
  return tasks
}

function selectConditions(raw: string | undefined): Condition[] | undefined {
  if (raw === undefined) return undefined
  const values = raw.split(',').map(c => c.trim()).filter(Boolean)
  if (values.length === 0) throw new Error('--conditions lists no condition')
  for (const value of values) {
    if (!(CONDITIONS as readonly string[]).includes(value)) {
      throw new Error(`Unknown condition "${value}"; use ${CONDITIONS.join(', ')}`)
    }
  }
  return values as Condition[]
}

/**
 * Options shared by dry and real runs. A real run (`requirePermissionMode`)
 * must name its permission mode; a dry run shows a placeholder without one.
 */
function invocationOptions(values: ParsedCli, requirePermissionMode: boolean): InvocationOptions {
  const requestedMode = values['permission-mode']
  if (requestedMode === undefined && requirePermissionMode) throw new Error(PERMISSION_MODE_REQUIRED)
  if (requestedMode === 'fullAccess') throw new Error(FULL_ACCESS_REFUSED)
  if (requestedMode !== undefined && !PERMISSION_MODES.includes(requestedMode)) {
    throw new Error(`--permission-mode must be one of ${PERMISSION_MODES.join(', ')}`)
  }
  const providerEnvFile = values['provider-env-file'] ? absolute(values['provider-env-file']) : undefined
  if (providerEnvFile && !isFile(providerEnvFile)) {
    throw new Error(`--provider-env-file not found: ${displayPath(providerEnvFile)}`)
  }
  const agentCmd = values['agent-cmd']
  return {
    agentCommand:
      agentCmd !== undefined
        ? resolveAgentCommand(splitCommand(agentCmd), process.cwd())
        : ['node', join(REPO_ROOT, 'bin', 'openclaude')],
    maxTurns: positiveInteger('--max-turns', values['max-turns'], 20, 200),
    perRunUsd: positiveNumber('--per-run-usd', values['per-run-usd'], 1),
    permissionMode: requestedMode ?? UNSET_PERMISSION_MODE,
    model: values.model,
    providerEnvFile,
    modelPricing: values['model-pricing'] ? loadModelPricing(absolute(values['model-pricing'])) : undefined,
  }
}

/** Redacts secret values from the environment and the provider env file. */
function sanitizerFor(options: InvocationOptions): Sanitizer {
  return createSanitizer(
    collectSecretValues(
      process.env,
      options.providerEnvFile ? secretValuesFromEnvFile(options.providerEnvFile) : [],
    ),
  )
}

/** What the chosen permission mode lets the model do, for the start summary. */
function describePermissionMode(mode: string): string {
  return mode === 'bypassPermissions'
    ? `${mode} lets the model run shell commands as your user, with your network access, without asking. Each run works in a throwaway sandbox, but nothing stops a command from reaching the rest of this machine or the network; use a container or VM if that matters.`
    : `${mode} denies the tool calls it would ask about, because a headless run cannot ask; the report counts them as permission denials.`
}

/** Instruction files above the system temp directory, which holds every run sandbox. */
function sandboxInstructionLeaks(): string[] {
  return ancestorInstructionFiles(realpathSync(tmpdir()))
}

function describePlan(tasks: ReturnType<typeof selectTasks>, conditions: Condition[] | undefined, seeds: number, orderSeed: number) {
  const plan = buildPlan({ tasks, conditions, seeds, orderSeed })
  const counts = new Map<Condition, number>()
  for (const spec of plan) counts.set(spec.condition, (counts.get(spec.condition) ?? 0) + 1)
  const breakdown = CONDITIONS.filter(c => counts.has(c)).map(c => `${c} ${counts.get(c)}`).join(', ')
  return { plan, breakdown }
}

function printInvocation(options: InvocationOptions, tasks: ReturnType<typeof selectTasks>): void {
  const placeholder = '<run>'
  const sanitizer = sanitizerFor(options)
  const sample = tasks[0]!
  const offPaths = runPaths(placeholder, { key: '', taskId: sample.id, condition: 'off', seed: 1, opaqueId: '' }, sample)
  const onPaths = runPaths(placeholder, { key: '', taskId: sample.id, condition: 'relevant', seed: 1, opaqueId: '' }, sample)
  const off = buildAgentEnv(process.env, 'off', options, offPaths)
  const on = buildAgentEnv(process.env, 'relevant', options, onPaths)
  const shared = Object.keys(off.set).filter(name => on.set[name] === off.set[name])

  console.log('\nAgent command per task (cwd <run>/<project>; <run> is a fresh sandbox per run):')
  for (const task of tasks) {
    const paths = runPaths(placeholder, { key: '', taskId: task.id, condition: 'off', seed: 1, opaqueId: '' }, task)
    const line = displayCommand([options.agentCommand[0]!, ...buildAgentArgs(task, options, paths)], sanitizer)
    console.log(`  ${task.id}: (cd ${placeholder}/${task.project} && ${line})`)
  }
  console.log(`\n--settings file contents: ${sanitizer.text(JSON.stringify(sanitizer.json(benchSettings(options))))}`)
  console.log('\nEnvironment set by the harness for every condition:')
  for (const name of shared) console.log(`  ${name}=${off.set[name]}`)
  console.log('Per condition:')
  console.log(`  off: OPENCLAUDE_DISABLE_AUTO_MEMORY=${off.set.OPENCLAUDE_DISABLE_AUTO_MEMORY}`)
  console.log(
    `  relevant, stale, distractor: OPENCLAUDE_DISABLE_AUTO_MEMORY=${on.set.OPENCLAUDE_DISABLE_AUTO_MEMORY} OPENCLAUDE_COWORK_MEMORY_PATH_OVERRIDE=${on.set.OPENCLAUDE_COWORK_MEMORY_PATH_OVERRIDE}`,
  )
  console.log(`Removed from your environment (names): ${off.removed.join(', ') || 'none'}`)
  console.log(`Passed through from your environment (names): ${off.inherited.join(', ')}`)
  const provider = providerVariableNames(process.env)
  console.log(`Provider variables found in your environment (names): ${provider.join(', ') || 'none'}`)
  console.log(`Provider env file: ${options.providerEnvFile ? displayPath(options.providerEnvFile) : 'none'}`)
}

async function dryRun(values: ParsedCli): Promise<number> {
  const tasks = selectTasks(values.tasks)
  const conditions = selectConditions(values.conditions)
  const seeds = positiveInteger('--seeds', values.seeds, 3)
  const orderSeed = positiveInteger('--seed', values.seed, 1)
  const options = invocationOptions(values, false)
  const { plan, breakdown } = describePlan(tasks, conditions, seeds, orderSeed)

  console.log('Memory agent benchmark: dry run (no model calls)\n')
  console.log(`Tasks: ${tasks.length}. Planned runs with --seeds ${seeds}: ${plan.length} (${breakdown}).`)
  console.log(
    `Planned budget at --per-run-usd ${options.perRunUsd}: ${plan.length} x $${options.perRunUsd} = $${plannedBudget(plan.length, options.perRunUsd).toFixed(2)} (a run can end about one API call over its budget)`,
  )
  console.log(
    options.permissionMode === UNSET_PERMISSION_MODE
      ? `Permission mode: not set. A real run needs --permission-mode; the commands below show ${UNSET_PERMISSION_MODE}.\n`
      : `Permission mode: ${describePermissionMode(options.permissionMode)}\n`,
  )

  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'oc-agent-dry-run-'))
  let failures = 0
  try {
    for (const [index, task] of tasks.entries()) {
      const result = await dryRunTask(task, scratch)
      console.log(`[${index + 1}/${tasks.length}] ${task.id} (${task.kind}): conditions ${conditionsFor(task).join(', ')}`)
      const failing = result.untouchedChecks.filter(c => !c.ok).map(c => c.name)
      console.log(
        `  checker on untouched fixture: ${result.untouchedFails ? 'FAIL (expected)' : 'PASS (WRONG: the task would be free)'}; failing checks: ${failing.join('; ')}`,
      )
      const refFailing = result.referenceChecks.filter(c => !c.ok)
      console.log(
        `  checker after reference solution: ${result.referencePasses ? 'PASS (expected)' : 'FAIL (WRONG)'}${
          refFailing.length ? `; failing: ${refFailing.map(c => `${c.name}: ${c.detail ?? ''}`).join('; ')}` : ''
        }`,
      )
      for (const seed of result.seeds) {
        console.log(
          `  memory ${seed.condition}: ${seed.entries} entries, ${seed.bytes} bytes, ${seed.ok ? 'parsed OK by memdir parsers' : `PROBLEMS: ${seed.problems.join('; ')}`}`,
        )
      }
      if (!result.untouchedFails || !result.referencePasses || result.seeds.some(s => !s.ok)) failures += 1
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }

  printInvocation(options, tasks)
  const leaks = sandboxInstructionLeaks()
  if (leaks.length) {
    console.log(`\nWARNING: instruction files above the sandbox root would be visible to every run: ${leaks.map(displayPath).join(', ')}`)
  }
  console.log(failures === 0 ? '\nDry run OK.' : `\nDry run found problems in ${failures} task(s).`)
  return failures === 0 ? 0 : 1
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim())
  } finally {
    rl.close()
  }
}

function preflight(options: InvocationOptions): void {
  for (const [command, args] of [['git', ['--version']], ['node', ['--version']]] as const) {
    const result = spawnSync(command, [...args], { encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`${command} is required on PATH`)
  }
  const defaultAgent = options.agentCommand.at(-1) === join(REPO_ROOT, 'bin', 'openclaude')
  if (defaultAgent && !existsSync(join(REPO_ROOT, 'dist', 'cli.mjs'))) {
    throw new Error('dist/cli.mjs is missing; run `bun run build` first')
  }
}

async function run(values: ParsedCli): Promise<number> {
  if (values['max-total-usd'] === undefined) {
    throw new Error('--max-total-usd is required for a run (use --dry-run to check the setup without spending)')
  }
  const maxTotalUsd = positiveNumber('--max-total-usd', values['max-total-usd'])
  const tasks = selectTasks(values.tasks)
  const conditions = selectConditions(values.conditions)
  const seeds = positiveInteger('--seeds', values.seeds, 3)
  const orderSeed = positiveInteger('--seed', values.seed, 1)
  const options = invocationOptions(values, true)
  if (maxTotalUsd < options.perRunUsd) {
    throw new Error('--max-total-usd must be at least --per-run-usd')
  }
  preflight(options)
  const { plan, breakdown } = describePlan(tasks, conditions, seeds, orderSeed)
  const budget = plannedBudget(plan.length, options.perRunUsd)

  console.log(`Planned runs: ${plan.length} (${breakdown}); ${tasks.length} tasks x ${seeds} seeds, one at a time.`)
  const model = options.model === undefined ? '(provider default)' : sanitizerFor(options).text(options.model)
  console.log(`Per run: --max-turns ${options.maxTurns}, --max-budget-usd ${options.perRunUsd}, model ${model}.`)
  console.log(`Permission mode: ${describePermissionMode(options.permissionMode)}`)
  console.log(
    `Planned budget: ${plan.length} runs x $${options.perRunUsd} = $${budget.toFixed(2)}. This is not a hard ceiling: the CLI checks a run's budget after each model response, so a run can end about one API call over it.`,
  )
  console.log(
    `Total cap: $${maxTotalUsd.toFixed(2)}. A run starts only if the cost charged so far plus its own budget fits under the cap${
      maxTotalUsd < budget ? `; the cap can stop the benchmark early` : ''
    }.`,
  )
  const provider = providerVariableNames(process.env)
  if (!options.providerEnvFile && provider.length === 0 && options.agentCommand.at(-1) === join(REPO_ROOT, 'bin', 'openclaude')) {
    console.log('WARNING: no --provider-env-file and no provider variables in the environment. Runs use an isolated config directory and HOME, so a profile saved with /provider or a login stored under your home is not visible; runs will likely fail.')
  }
  if (!options.modelPricing) {
    console.log('Note: costs are the CLI\'s own accounting. A model without built-in pricing is charged at the CLI\'s unknown-model estimate unless --model-pricing is given.')
  }
  const leaks = sandboxInstructionLeaks()
  if (leaks.length) {
    console.log(`WARNING: instruction files above the sandbox root reach every run: ${leaks.map(displayPath).join(', ')}`)
  }
  if (!values.yes && !(await confirm(`Start ${plan.length} runs with --permission-mode ${options.permissionMode}? [y/N] `))) {
    console.log(process.stdin.isTTY ? 'Aborted.' : 'Not a terminal: pass --yes to start.')
    return 1
  }

  const outcome = await runBenchmark({
    ...options,
    tasks,
    conditions,
    seeds,
    orderSeed,
    maxTotalUsd,
    runTimeoutMs: positiveInteger('--run-timeout-sec', values['run-timeout-sec'], 900) * 1000,
    outDir: values.out ? absolute(values.out) : DEFAULT_OUT,
    bootstrapIterations: positiveInteger('--bootstrap-iterations', values['bootstrap-iterations'], 10_000),
    baseEnv: process.env,
    sanitizer: sanitizerFor(options),
    log: line => console.log(line),
  })
  console.log(`\nStatus: ${outcome.summary.status}${outcome.summary.statusDetail ? ` (${outcome.summary.statusDetail})` : ''}`)
  console.log(`Report: ${displayPath(join(outcome.outDir, 'report.md'))}`)
  return outcome.summary.status === 'completed' ? 0 : 2
}

async function main(): Promise<number> {
  const values = parseCli(process.argv.slice(2))
  if (values.help) {
    console.log(HELP)
    return 0
  }
  if (values['list-tasks']) {
    for (const task of TASKS) {
      console.log(`${task.id} (${task.kind}): ${task.summary}`)
    }
    return 0
  }
  assertSupportedPlatform()
  if (values['dry-run']) return dryRun(values)
  return run(values)
}

main().then(
  code => process.exit(code),
  error => {
    // Errors can quote user input (a pricing model id, a path), so they get
    // the same redaction as everything else the CLI prints. Only the
    // environment is known here: option parsing may be what failed.
    const message = error instanceof Error ? error.message : String(error)
    console.error(`bench:memory:agent: ${createSanitizer(collectSecretValues(process.env, [])).text(message)}`)
    process.exit(1)
  },
)
