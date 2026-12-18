import { spawn, spawnSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, parse } from 'node:path'
import { runTaskChecker } from './checks.js'
import {
  createReferenceContext,
  isolatedGitEnv,
  materializeFixture,
  sandboxGitConfig,
  scrubbedEnv,
} from './fixture.js'
import {
  benchSettings,
  buildAgentArgs,
  buildAgentEnv,
  type InvocationOptions,
  type RunPaths,
  runPaths,
  shellQuote,
} from './invocation.js'
import { memoryMatchesSeed, seedProblems, writeMemoryDir } from './memoryFormat.js'
import { validateMemoryDir } from './memorySeed.js'
import { buildPlan, capAllowsNextRun } from './plan.js'
import { type BenchSummary, buildSummary, renderMarkdown, type ReportConfig } from './report.js'
import type { Sanitizer } from './sanitize.js'
import { conditionsFor, memoryFor } from './tasks/index.js'
import type {
  BenchTask,
  CheckOutcome,
  Condition,
  MaterializedFixture,
  RunRecord,
  RunSpec,
  TokenUsage,
} from './types.js'

export const REPO_ROOT = join(import.meta.dir, '..', '..')
const STDOUT_CAPTURE_CHARS = 32 * 1024 * 1024
const STDERR_CAPTURE_CHARS = 1024 * 1024
const STDERR_TAIL_CHARS = 4_000
const MAX_CONSECUTIVE_INFRA_ERRORS = 3
const MEMORY_CHANGED = 'seeded memory changed during the run'
const KILL_GRACE_MS = 5_000
/** Limit for each git call the harness makes itself, outside any agent deadline. */
const GIT_TIMEOUT_MS = 30_000
/** Result subtypes for runs stopped by --max-turns or --max-budget-usd. */
const CAP_SUBTYPES = new Set(['error_max_turns', 'error_max_budget_usd'])

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * v1 runs only on POSIX systems: a run is stopped through its process group,
 * which Windows does not have.
 */
export function assertSupportedPlatform(platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32') {
    throw new Error(
      'The agent memory benchmark does not run on Windows: it stops each run through a POSIX process group. Use macOS, Linux or WSL.',
    )
  }
}

export type HarnessOptions = InvocationOptions & {
  tasks: readonly BenchTask[]
  conditions?: readonly Condition[]
  seeds: number
  orderSeed: number
  maxTotalUsd: number
  runTimeoutMs: number
  outDir: string
  bootstrapIterations: number
  /** Environment the agent inherits (provider configuration comes from here). */
  baseEnv: Record<string, string | undefined>
  sanitizer: Sanitizer
  log: (line: string) => void
}

// ---------------------------------------------------------------------------
// Result parsing

type ParsedResult = {
  json: Record<string, unknown>
  subtype?: string
  isError?: boolean
  numTurns?: number
  costUsd?: number
  usage?: TokenUsage
  models: string[]
  permissionDenials?: number
  resultText: string
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** A negative cost is not a refund: treat it as unknown, which charges the full budget. */
function costField(value: unknown): number | undefined {
  const cost = numberField(value)
  return cost !== undefined && cost >= 0 ? cost : undefined
}

function isResultObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).type === 'result'
  )
}

/**
 * Find the CLI's JSON result in stdout. By default it is one result object on
 * a line; with verbose on (a flag or the global config), `--output-format
 * json` prints one array of every message instead, and the last result in it
 * counts.
 */
export function parseAgentResult(stdout: string): ParsedResult | undefined {
  const lines = stdout.split('\n').map(line => line.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    let parsed: unknown
    try {
      parsed = JSON.parse(lines[i]!)
    } catch {
      continue
    }
    const json = Array.isArray(parsed) ? [...parsed].reverse().find(isResultObject) : parsed
    if (!isResultObject(json)) continue
    const usage = json.usage as Record<string, unknown> | undefined
    const modelUsage = json.modelUsage as Record<string, unknown> | undefined
    return {
      json,
      subtype: typeof json.subtype === 'string' ? json.subtype : undefined,
      isError: typeof json.is_error === 'boolean' ? json.is_error : undefined,
      numTurns: numberField(json.num_turns),
      costUsd: costField(json.total_cost_usd),
      usage: usage
        ? {
            inputTokens: numberField(usage.input_tokens) ?? 0,
            outputTokens: numberField(usage.output_tokens) ?? 0,
            cacheReadInputTokens: numberField(usage.cache_read_input_tokens) ?? 0,
            cacheCreationInputTokens: numberField(usage.cache_creation_input_tokens) ?? 0,
          }
        : undefined,
      models: modelUsage && typeof modelUsage === 'object' ? Object.keys(modelUsage).sort() : [],
      permissionDenials: Array.isArray(json.permission_denials)
        ? json.permission_denials.length
        : undefined,
      resultText: typeof json.result === 'string' ? json.result : '',
    }
  }
  return undefined
}

/** Whether a result ended on the turn or budget cap. */
export function isCapEnding(subtype: string | undefined): boolean {
  return subtype !== undefined && CAP_SUBTYPES.has(subtype)
}

/**
 * Decide whether a run can be scored. Only a `success` result from a process
 * that exited with code 0, and the turn and budget caps, are scored (caps
 * always as failures). A missing result, a timeout, a stop by Ctrl-C, an API
 * error result, any other error result and a success result from a failed
 * process are invalid.
 */
export function classifyRun(
  parsed: ParsedResult | undefined,
  exit: { code: number | null; timedOut: boolean; interrupted: boolean },
): string | undefined {
  if (exit.interrupted) return 'interrupted'
  if (exit.timedOut) return 'timeout'
  if (!parsed) return `no result JSON (exit ${exit.code})`
  if (parsed.subtype === 'success') {
    if (parsed.isError) return 'API error result'
    return exit.code === 0 ? undefined : `success result, but the process exited with ${exit.code ?? 'a signal'}`
  }
  if (isCapEnding(parsed.subtype)) return undefined
  return `error result (${parsed.subtype ?? 'no subtype'})`
}

/**
 * The stored stderr tail. Secrets are redacted in the whole captured text
 * before the tail is cut, so a cut cannot leave part of a value the redaction
 * would have caught. When the capture window itself lost its start, the
 * partial first line is dropped before redaction for the same reason, and so
 * is the rest of a PEM block whose BEGIN line was cut off: redaction needs
 * both markers to recognise the block.
 */
export function redactedStderrTail(
  captured: string,
  captureCut: boolean | 'private-key',
  sanitizer: Sanitizer,
): string | undefined {
  let text = captured
  if (captureCut) {
    const lineBreak = text.indexOf('\n')
    text = lineBreak === -1 ? '' : text.slice(lineBreak + 1)
    const end = /-----END [^\n]*?-----[^\n]*(\n|$)/.exec(text)
    const begin = text.search(/-----BEGIN /)
    if (end && (begin === -1 || begin > end.index)) {
      text = text.slice(end.index + end[0].length)
    } else if (captureCut === 'private-key') {
      // No END marker. Remove the remaining base64 lines, including a
      // short final line, and retain the diagnostic text that follows.
      text = text.replace(/^(?:[A-Za-z0-9+/]+={0,2}(?:\r?\n|$))+/, '')
    }
  }
  const redacted = sanitizer.text(text)
  return redacted.slice(-STDERR_TAIL_CHARS) || undefined
}

// ---------------------------------------------------------------------------
// Sandbox and agent process

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

export function prepareSandbox(
  paths: RunPaths,
  condition: Condition,
  task: BenchTask,
  options: InvocationOptions,
): MaterializedFixture {
  for (const dir of [paths.runDir, paths.configDir, paths.homeDir, paths.tmpDir]) {
    mkdirSync(dir, { recursive: true })
  }
  const fixture = materializeFixture(task, paths.runDir)
  if (paths.memoryDir) {
    const seed = memoryFor(task, condition)
    if (!seed) throw new Error(`no memory seed for ${task.id}/${condition}`)
    writeMemoryDir(paths.memoryDir, seed)
  }
  writeJson(paths.settingsPath, benchSettings(options))
  // Empty flag file: open-build defaults, not the developer's ~/.openclaude/feature-flags.json.
  writeJson(paths.featureFlagsPath, {})
  writeFileSync(paths.gitConfigPath, sandboxGitConfig())
  return fixture
}

type AgentExit = {
  code: number | null
  signal: string | null
  result?: ParsedResult
  oversizedResult: boolean
  stderr: string
  /** The stderr capture window dropped earlier output. */
  stderrCut: boolean | 'private-key'
  timedOut: boolean
  /** Stopped by a second Ctrl-C. */
  killed: boolean
  /** The process started, so it may have spent model budget. */
  started: boolean
  wallMs: number
}

/** Stops the running agent and everything it started. */
export type RunHandle = { kill(): void }

/** Bash commands can start new process groups. Snapshot ancestry before
 * signaling the agent, while those groups are still attributable to it.
 * Stop detached descendants immediately even on timeout: the agent may
 * exit on SIGTERM and orphan them before escalation.
 */
function stopAgent(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return
  const table = spawnSync('ps', ['-axo', 'pid=,ppid=,pgid='], {
    encoding: 'utf8', timeout: 2_000, killSignal: 'SIGKILL',
  })
  if (table.status === 0) {
    const children = new Map<number, number[]>()
    const detached = new Set<number>()
    for (const row of table.stdout.trim().split('\n')) {
      const [child, parent, group] = row.trim().split(/\s+/).map(Number)
      if (!child || !parent || !group) continue
      const siblings = children.get(parent) ?? []
      siblings.push(child)
      children.set(parent, siblings)
      if (group !== pid) detached.add(child)
    }
    const tree = [pid]
    for (const parent of tree) tree.push(...(children.get(parent) ?? []))
    for (const child of tree.reverse()) {
      if (detached.has(child)) signalProcess(child, 'SIGKILL')
    }
  }
  signalProcess(-pid, signal)
}

function signalProcess(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal)
  } catch (error) {
    // A failed descendant signal must not prevent stopping the agent's group.
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      process.stderr.write(`[harness] could not signal process ${pid} with ${signal}\n`)
    }
  }
}

/** Stop the active tree on cancellation or timeout. After exit only the
 * original group is still identifiable, and the pipe drain is bounded.
 */
function runAgentProcess(
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  setActive: (handle: RunHandle | undefined) => void,
): Promise<AgentExit> {
  const startedAt = performance.now()
  return new Promise(resolve => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    let line = ''
    let skipping = false
    let result: ParsedResult | undefined
    let oversizedResult = false
    // Keep one bounded frame and the last result, independent of the volume
    // of diagnostics before or after it. Verbose JSON is a one-line array.
    const consumeLine = () => {
      if (!skipping && line) {
        const parsed = parseAgentResult(line)
        if (parsed) {
          result = parsed
          oversizedResult = false
        }
      }
      line = ''
      skipping = false
    }
    let stderr = ''
    let stderrCut: AgentExit['stderrCut'] = false
    let timedOut = false
    let killed = false
    let settled = false
    const timers: Array<ReturnType<typeof setTimeout>> = []
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      for (const timer of timers) clearTimeout(timer)
      setActive(undefined)
      consumeLine()
      resolve({
        code,
        signal,
        result,
        oversizedResult,
        stderr,
        stderrCut,
        timedOut,
        killed,
        started: child.pid !== undefined,
        wallMs: performance.now() - startedAt,
      })
    }
    setActive({
      kill() {
        killed = true
        stopAgent(child.pid, 'SIGKILL')
      },
    })
    // Decode as UTF-8 across chunk boundaries.
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      const parts = chunk.split('\n')
      for (const [index, part] of parts.entries()) {
        if (index > 0) consumeLine()
        if (skipping) continue
        line += part
        if (line.length > STDOUT_CAPTURE_CHARS) {
          if (/^\s*(?:\[|\{)/.test(line)) {
            oversizedResult = true
            result = undefined
          }
          line = ''
          skipping = true
        }
      }
    })
    child.stderr?.on('data', chunk => {
      stderr += chunk
      if (stderr.length > STDERR_CAPTURE_CHARS) {
        // Evict complete lines where possible so a marker split across
        // chunks is still recognized. Preserve whether the cut is inside a key.
        const excess = stderr.length - STDERR_CAPTURE_CHARS
        const newline = stderr.indexOf('\n', excess)
        const cut = newline < 0 ? excess : newline
        const dropped = stderr.slice(0, cut)
        if (!stderrCut) stderrCut = true
        for (const match of dropped.matchAll(/-----(BEGIN|END) [A-Z0-9 ]*PRIVATE KEY-----/g)) {
          stderrCut = match[1] === 'BEGIN' ? 'private-key' : true
        }
        stderr = stderr.slice(cut)
      }
    })
    timers.push(
      setTimeout(() => {
        timedOut = true
        stopAgent(child.pid, 'SIGTERM')
        timers.push(setTimeout(() => stopAgent(child.pid, 'SIGKILL'), KILL_GRACE_MS))
      }, timeoutMs),
    )
    child.on('exit', () => {
      for (const timer of timers.splice(0)) clearTimeout(timer)
      setActive(undefined)
      if (child.pid) signalProcess(-child.pid, 'SIGKILL')
      timers.push(
        setTimeout(() => {
          stderr += '\n[harness] stopped waiting for output held open by a process outside the run'
          child.stdout?.destroy()
          child.stderr?.destroy()
          finish(child.exitCode, child.signalCode)
        }, KILL_GRACE_MS),
      )
    })
    child.on('error', error => {
      stderr += `\nspawn error: ${error.message}`
      finish(null, null)
    })
    child.on('close', finish)
  })
}

function isTimeoutError(error: Error | undefined): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT'
}

/**
 * Paths changed by the run. Renames count as a removal plus an addition. A
 * failed or timed-out git command throws, so it is not mistaken for "no
 * changes"; the caller then keeps the run's cost and marks it invalid.
 */
export function changedFiles(
  workDir: string,
  headCommit: string,
  runDir: string,
  timeoutMs = GIT_TIMEOUT_MS,
): string[] {
  const gitConfig = join(runDir, 'home', '.gitconfig')
  const env = scrubbedEnv(isolatedGitEnv(runDir, gitConfig))
  const git = (args: string[]): string => {
    const result = spawnSync('git', args, {
      cwd: workDir,
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    })
    if (isTimeoutError(result.error)) throw new Error(`git ${args[0]} timed out after ${timeoutMs} ms`)
    if (result.error || result.status !== 0) {
      const reason = result.error?.message ?? (result.stderr.trim() || `exit ${result.status}`)
      throw new Error(`git ${args[0]} failed: ${reason}`)
    }
    return result.stdout
  }
  const files = new Set<string>()
  // -z: NUL-separated raw paths, no quoting. --no-renames: one path per entry.
  const status = git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'])
  for (const entry of status.split('\0')) {
    if (entry.length > 3) files.add(entry.slice(3))
  }
  const committed = git(['diff', '--name-only', '-z', '--no-renames', headCommit, 'HEAD'])
  for (const path of committed.split('\0')) {
    if (path) files.add(path)
  }
  return [...files].sort()
}

// ---------------------------------------------------------------------------
// One run

type RunContext = {
  options: HarnessOptions
  runRoot: string
  setActive: (handle: RunHandle | undefined) => void
}

/**
 * Run one spec in its own sandbox directory and score it. The sandbox is
 * removed however the run ends. The record is not redacted yet, apart from
 * the stderr tail; the caller sanitizes it before writing or logging it.
 */
export async function executeRun(spec: RunSpec, task: BenchTask, context: RunContext): Promise<RunRecord> {
  const { options } = context
  const startedAt = new Date().toISOString()
  const paths = runPaths(context.runRoot, spec, task)
  const record = {
    key: spec.key,
    taskId: spec.taskId,
    kind: task.kind,
    condition: spec.condition,
    seed: spec.seed,
    startedAt,
  }
  try {
    let fixture: MaterializedFixture
    let env: Record<string, string>
    try {
      fixture = prepareSandbox(paths, spec.condition, task, options)
      env = buildAgentEnv(options.baseEnv, spec.condition, options, paths).env
    } catch (error) {
      // No agent started, so nothing is charged against the cap.
      return {
        ...record,
        valid: false,
        pass: false,
        infraError: `sandbox setup failed: ${errorMessage(error)}`,
        checks: [],
        exitCode: null,
        signal: null,
        timedOut: false,
        wallMs: 0,
        capChargeUsd: 0,
        models: [],
        changedFiles: [],
      }
    }
    const exit = await runAgentProcess(
      options.agentCommand[0]!,
      buildAgentArgs(task, options, paths),
      paths.workDir,
      env,
      options.runTimeoutMs,
      context.setActive,
    )

    const parsed = exit.result
    let infraError = classifyRun(parsed, { code: exit.code, timedOut: exit.timedOut, interrupted: exit.killed })
    if (exit.oversizedResult && !exit.timedOut && !exit.killed) {
      infraError = `result JSON exceeds the ${STDOUT_CAPTURE_CHARS} character limit`
    }
    let checks: CheckOutcome[] = []
    let pass = false
    let files: string[] = []
    try {
      if (!infraError && paths.memoryDir && !memoryMatchesSeed(paths.memoryDir, memoryFor(task, spec.condition)!)) {
        infraError = MEMORY_CHANGED
      }
      if (!infraError) {
        const scored = runTaskChecker(task, fixture, parsed?.resultText ?? '', { scratchDir: paths.checkDir })
        checks = scored.checks
        pass = scored.pass
        if (isCapEnding(parsed?.subtype)) {
          // A cap ending is a failure even when the edits already pass.
          checks = [
            ...checks,
            { name: 'run ended without hitting the turn or budget cap', ok: false, detail: parsed?.subtype },
          ]
          pass = false
        }
      }
      files = changedFiles(paths.workDir, fixture.headCommit, paths.runDir)
    } catch (error) {
      // The agent has run, so the record keeps the cost it reported.
      infraError = `harness error after the run: ${errorMessage(error)}`
      pass = false
    }
    const costUsd = parsed?.costUsd
    return {
      ...record,
      valid: infraError === undefined,
      pass,
      infraError,
      checks,
      exitCode: exit.code,
      signal: exit.signal,
      timedOut: exit.timedOut,
      wallMs: Math.round(exit.wallMs),
      subtype: parsed?.subtype,
      isError: parsed?.isError,
      numTurns: parsed?.numTurns,
      costUsd,
      // Unknown cost is charged at the full per-run budget so the cap stays
      // conservative; an agent that never started cost nothing.
      capChargeUsd: costUsd ?? (exit.started ? options.perRunUsd : 0),
      usage: parsed?.usage,
      models: parsed?.models ?? [],
      permissionDenials: parsed?.permissionDenials,
      changedFiles: files,
      result: parsed?.json,
      stderrTail: redactedStderrTail(exit.stderr, exit.stderrCut, options.sanitizer),
    }
  } finally {
    removeBestEffort(paths.runDir, 'a run sandbox', options.log, options.sanitizer)
  }
}

/**
 * Remove a sandbox directory, logging instead of throwing: `force` only
 * ignores a missing path, and a failed removal must not cost the results.
 */
export function removeBestEffort(path: string, what: string, log: (line: string) => void, sanitizer: Sanitizer): boolean {
  try {
    rmSync(path, { recursive: true, force: true })
    return true
  } catch (error) {
    log(`warning: could not remove ${what}: ${sanitizer.text(errorMessage(error))}`)
    return false
  }
}

// ---------------------------------------------------------------------------
// Benchmark

/** The repository commit for the report; `unknown` when git fails or stalls. */
export function gitCommit(timeoutMs = GIT_TIMEOUT_MS): string {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: REPO_ROOT,
    // No inherited GIT_DIR or GIT_WORK_TREE: they would name another repository.
    env: scrubbedEnv(),
    encoding: 'utf8',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
  })
  return result.status === 0 ? result.stdout.trim() : 'unknown'
}

function cliVersion(): string {
  try {
    return String(JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version)
  } catch {
    return 'unknown'
  }
}

/** Replace the home directory with ~ so reports do not carry the user name. */
export function displayPath(path: string): string {
  const home = homedir()
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}

/**
 * A command line for display. Each part is redacted before it is quoted, so
 * quoting cannot split a secret that the redaction would match whole.
 */
export function displayCommand(parts: readonly string[], sanitizer: Sanitizer): string {
  return parts.map(part => shellQuote(displayPath(sanitizer.text(part)))).join(' ')
}

export function reportConfig(options: HarnessOptions, plannedRuns: number): ReportConfig {
  return {
    startedAt: new Date().toISOString(),
    repoCommit: gitCommit(),
    cliVersion: cliVersion(),
    agentCommand: displayCommand(options.agentCommand, options.sanitizer),
    model: options.model ? options.sanitizer.text(options.model) : '(provider default)',
    maxTurns: options.maxTurns,
    perRunUsd: options.perRunUsd,
    maxTotalUsd: options.maxTotalUsd,
    permissionMode: options.permissionMode,
    seeds: options.seeds,
    orderSeed: options.orderSeed,
    providerEnvFile: options.providerEnvFile ? options.sanitizer.text(displayPath(options.providerEnvFile)) : null,
    modelPricing: options.modelPricing !== undefined,
    tasks: options.tasks.map(task => ({
      id: task.id,
      kind: task.kind,
      conditions: conditionsFor(task).filter(
        c => !options.conditions || c === 'off' || options.conditions.includes(c),
      ),
    })),
    plannedRuns,
    bootstrapIterations: options.bootstrapIterations,
  }
}

export function writeReport(outDir: string, summary: BenchSummary, records: readonly RunRecord[]): void {
  writeFileSync(join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
  writeFileSync(join(outDir, 'report.md'), renderMarkdown(summary, records))
}

export type BenchOutcome = {
  outDir: string
  summary: BenchSummary
  records: RunRecord[]
}

/** Claim a new timestamped output directory; a concurrent benchmark gets its own. */
export function createOutDir(base: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19)
  mkdirSync(base, { recursive: true })
  for (let suffix = 1; ; suffix++) {
    const candidate = join(base, suffix === 1 ? stamp : `${stamp}-${suffix}`)
    try {
      mkdirSync(candidate)
      return candidate
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
}

/**
 * Run the plan one run at a time. runs.jsonl gets each record as soon as its
 * run ends; summary.json and report.md are written once, at the end, also
 * after a cost-cap, infrastructure-error or Ctrl-C stop.
 */
export async function runBenchmark(options: HarnessOptions): Promise<BenchOutcome> {
  assertSupportedPlatform()
  const { sanitizer } = options
  const plan = buildPlan({
    tasks: options.tasks,
    conditions: options.conditions,
    seeds: options.seeds,
    orderSeed: options.orderSeed,
  })
  const tasks = new Map(options.tasks.map(task => [task.id, task]))
  const config = reportConfig(options, plan.length)
  const outDir = createOutDir(options.outDir)
  const runsPath = join(outDir, 'runs.jsonl')
  // Every benchmark owns a fresh directory for its run sandboxes.
  const runRoot = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'oc-agent-runs-')))

  const records: RunRecord[] = []
  let charged = 0
  let consecutiveInfra = 0
  let status: BenchSummary['status'] = 'completed'
  let statusDetail: string | undefined
  let stopRequested = false
  let stopSignal: NodeJS.Signals | undefined
  let active: RunHandle | undefined
  let fatal: { error: unknown } | undefined

  const onSigint = () => {
    if (stopRequested) {
      active?.kill()
      return
    }
    stopRequested = true
    options.log('Ctrl-C: stopping after the current run. Press Ctrl-C again to stop it now.')
  }
  // The agent runs in its own process group, so SIGTERM or SIGHUP sent to the
  // harness (kill, a closed terminal, a cancelled CI job) never reaches it.
  // Stop the current run now, as a second Ctrl-C would: the sandboxes are
  // removed and the report of completed runs is still written.
  const onTerminate = (signal: NodeJS.Signals) => {
    stopRequested = true
    stopSignal = signal
    options.log(`${signal}: stopping the current run now.`)
    active?.kill()
  }
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', onTerminate)
  process.on('SIGHUP', onTerminate)
  try {
    for (const [index, spec] of plan.entries()) {
      if (stopRequested) break
      if (!capAllowsNextRun(charged, options.perRunUsd, options.maxTotalUsd)) {
        status = 'cost-cap'
        statusDetail = `charged $${charged.toFixed(4)}; another run's $${options.perRunUsd} budget would pass the $${options.maxTotalUsd} cap`
        break
      }
      const raw = await executeRun(spec, tasks.get(spec.taskId)!, {
        options,
        runRoot,
        setActive: handle => {
          active = handle
        },
      })
      // Schema keys and task identities are harness constants. Only agent-controlled
      // data should pass through free-form redaction (including arbitrary JSON keys).
      charged += raw.capChargeUsd
      const record: RunRecord = {
        ...raw,
        infraError: raw.infraError && sanitizer.text(raw.infraError),
        subtype: raw.subtype && sanitizer.text(raw.subtype),
        models: raw.models.map(sanitizer.text),
        changedFiles: raw.changedFiles.map(sanitizer.text),
        checks: sanitizer.json(raw.checks) as CheckOutcome[],
        result: sanitizer.json(raw.result),
      }
      records.push(record)
      appendFileSync(runsPath, `${JSON.stringify(record)}\n`)
      options.log(
        `[${index + 1}/${plan.length}] ${spec.taskId} ${spec.condition} seed ${spec.seed}: ${
          record.valid ? (record.pass ? 'PASS' : 'FAIL') : `INVALID (${record.infraError})`
        } turns=${record.numTurns ?? '-'} cost=${record.costUsd === undefined ? '-' : `$${record.costUsd.toFixed(4)}`} wall=${(record.wallMs / 1000).toFixed(1)}s charged=$${charged.toFixed(4)}`,
      )
      // Decide from the original outcome, before redaction can change the reason.
      if (raw.valid) {
        consecutiveInfra = 0
      } else if (raw.infraError === MEMORY_CHANGED || raw.infraError === 'interrupted') {
        continue
      } else if (++consecutiveInfra >= MAX_CONSECUTIVE_INFRA_ERRORS) {
        status = 'infra-errors'
        statusDetail = `${consecutiveInfra} infrastructure failures without a valid run. Last failure was ${record.infraError}. Check the provider setup (see stderrTail in runs.jsonl).`
        break
      }
    }
    if (stopRequested && status === 'completed') {
      status = 'interrupted'
      statusDetail = stopSignal ?? 'Ctrl-C'
    }
  } catch (error) {
    fatal = { error }
    status = 'interrupted'
    statusDetail = `harness error: ${sanitizer.text(errorMessage(error))}`
  } finally {
    process.off('SIGINT', onSigint)
    process.off('SIGTERM', onTerminate)
    process.off('SIGHUP', onTerminate)
    removeBestEffort(runRoot, `the run sandboxes (${runRoot})`, options.log, sanitizer)
  }

  const summary = buildSummary({ ...config, finishedAt: new Date().toISOString() }, records, status, statusDetail)
  writeReport(outDir, summary, records)
  if (fatal) throw fatal.error
  return { outDir, summary, records }
}

// ---------------------------------------------------------------------------
// Dry run

export type DryRunTaskResult = {
  taskId: string
  kind: string
  untouchedFails: boolean
  untouchedChecks: CheckOutcome[]
  referencePasses: boolean
  referenceChecks: CheckOutcome[]
  seeds: Array<{ condition: Condition; ok: boolean; problems: string[]; entries: number; bytes: number }>
}

/**
 * Validate every task without calling a model: the checker must fail on the
 * untouched fixture and pass after the reference solution, and every memory
 * seed must parse with the CLI's own memdir parsers.
 */
export async function dryRunTask(task: BenchTask, scratch: string): Promise<DryRunTaskResult> {
  const untouchedDir = join(scratch, `${task.id}-untouched`)
  const untouched = materializeFixture(task, untouchedDir)
  const before = runTaskChecker(task, untouched, '', { scratchDir: join(untouchedDir, 'check') })

  const referenceDir = join(scratch, `${task.id}-reference`)
  const reference = materializeFixture(task, referenceDir)
  task.applyReference(createReferenceContext(reference.workDir))
  const after = runTaskChecker(task, reference, '', { scratchDir: join(referenceDir, 'check') })

  const seeds: DryRunTaskResult['seeds'] = []
  for (const condition of conditionsFor(task)) {
    const seed = memoryFor(task, condition)
    if (!seed) continue
    const memoryDir = join(scratch, `${task.id}-memory-${condition}`)
    // An invalid seed (e.g. a name like ../notes) is reported, never written.
    if (seedProblems(seed).length === 0) writeMemoryDir(memoryDir, seed)
    const validation = await validateMemoryDir(memoryDir, seed)
    seeds.push({ condition, ...validation })
  }
  return {
    taskId: task.id,
    kind: task.kind,
    untouchedFails: !before.pass,
    untouchedChecks: before.checks,
    referencePasses: after.pass,
    referenceChecks: after.checks,
    seeds,
  }
}

/** Instruction files above `start` that would reach every run. */
export function ancestorInstructionFiles(start: string): string[] {
  const found: string[] = []
  let dir = start
  const root = parse(dir).root
  while (true) {
    for (const name of ['CLAUDE.md', 'AGENTS.md', 'CLAUDE.local.md', '.openclaude', '.claude']) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) found.push(candidate)
    }
    if (dir === root) break
    dir = dirname(dir)
  }
  return found
}

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}
