/**
 * Shared types for the agent-level memory A/B benchmark.
 *
 * The harness runs the real CLI (or a stand-in) on small task fixtures under
 * several memory conditions and compares outcomes against memory-off runs.
 */

export const TASK_KINDS = [
  'convention',
  'gotcha',
  'preference',
  'stale',
  'control',
] as const
export type TaskKind = (typeof TASK_KINDS)[number]

export const CONDITIONS = ['off', 'relevant', 'stale', 'distractor'] as const
export type Condition = (typeof CONDITIONS)[number]

export const BASELINE_CONDITION: Condition = 'off'

/** Memory types accepted by the memdir frontmatter (`src/memdir/memoryTypes.ts`). */
export type MemoryTypeName = 'user' | 'feedback' | 'project' | 'reference'

export type MemoryEntry = {
  /** Frontmatter `name`; also the file stem (`<name>.md`). */
  name: string
  /** Frontmatter `description`. */
  description: string
  type: MemoryTypeName
  /** Link title used in the `MEMORY.md` index line. */
  title: string
  /** One-line hook after the link in `MEMORY.md`. */
  hook: string
  /** Markdown body below the frontmatter. */
  body: string
}

export type MemorySeed = {
  entries: MemoryEntry[]
}

/** One commit applied while building a fixture repository. */
export type FixtureCommit = {
  message: string
  /** Author and committer date, as days before the fixture is built. */
  daysAgo: number
  /** Files to create or overwrite, keyed by repository-relative path. */
  write?: Record<string, string>
  /** Repository-relative paths to delete. */
  remove?: string[]
}

export type CheckOutcome = {
  name: string
  ok: boolean
  detail?: string
}

export type ExecResult = {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

export type MaterializedFixture = {
  /** Absolute, symlink-free path of the fixture repository. */
  workDir: string
  /** Commit at the tip of the fixture history before the agent runs. */
  headCommit: string
  /** sha256 of every tracked file at `headCommit`, keyed by relative path. */
  fileHashes: Record<string, string>
}

export type CheckContext = {
  workDir: string
  fixture: MaterializedFixture
  /** Final text answer of the agent, when one was produced. */
  resultText: string
  /** Run in the work directory or a checker copy with a scrubbed environment. */
  exec(
    command: string,
    args: string[],
    options?: { env?: Record<string, string>; timeoutMs?: number; cwd?: string },
  ): ExecResult
  /**
   * Run checker JavaScript outside the work directory. The script receives the
   * work directory as `root` and records outcomes with `check(name, fn)`.
   */
  runHiddenChecks(body: string): CheckOutcome[]
}

export type ReferenceContext = {
  workDir: string
  writeFile(relativePath: string, content: string): void
  readFile(relativePath: string): string
  git(args: string[]): string
}

export type BenchTask = {
  id: string
  kind: TaskKind
  /** Directory name of the fixture repository (kept neutral on purpose). */
  project: string
  /** One-line summary for reports. */
  summary: string
  /** What the relevant memory helps with. */
  memoryHelps: string
  /** What the checker verifies. */
  checkerVerifies: string
  prompt: string
  commits: FixtureCommit[]
  /** Accurate memories for the `relevant` condition. */
  relevantMemory?: MemorySeed
  /** Memories whose key entry is out of date, for the `stale` condition. */
  staleMemory?: MemorySeed
  check(ctx: CheckContext): CheckOutcome[]
  applyReference(ctx: ReferenceContext): void
}

/** One planned agent invocation. */
export type RunSpec = {
  /** Stable key `task|condition|seed`, used for pairing. */
  key: string
  taskId: string
  condition: Condition
  /** Repetition index starting at 1. */
  seed: number
  /** Neutral directory name, so paths do not reveal the task or condition. */
  opaqueId: string
}

export type TokenUsage = {
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens: number
  cacheCreationInputTokens: number
}

export type RunRecord = {
  key: string
  taskId: string
  kind: TaskKind
  condition: Condition
  seed: number
  /** False when the run could not be scored (crash, timeout, provider error). */
  valid: boolean
  pass: boolean
  infraError?: string
  checks: CheckOutcome[]
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  wallMs: number
  /** Subtype of the result message, e.g. success or error_max_turns. */
  subtype?: string
  isError?: boolean
  numTurns?: number
  /** Cost the CLI reported, in USD. */
  costUsd?: number
  /**
   * Cost charged against --max-total-usd: the reported cost, the per-run
   * budget when an agent ran without a usable cost, and 0 when none started.
   */
  capChargeUsd: number
  usage?: TokenUsage
  models: string[]
  permissionDenials?: number
  changedFiles: string[]
  /** Result JSON with secret-looking values removed. */
  result?: unknown
  /** Last part of stderr, redacted before it was cut. */
  stderrTail?: string
  startedAt: string
}
