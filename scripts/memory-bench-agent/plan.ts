import { createHash } from 'node:crypto'
import { createRng, shuffle } from './stats.js'
import { conditionsFor } from './tasks/index.js'
import type { BenchTask, Condition, RunSpec } from './types.js'

export type PlanOptions = {
  tasks: readonly BenchTask[]
  /** Restrict to these conditions (the baseline is always kept). */
  conditions?: readonly Condition[]
  /** Number of repetitions per task and condition. */
  seeds: number
  /** Salt for run order and opaque directory names. */
  orderSeed: number
}

/**
 * Upper bound on planned runs. Far above any affordable benchmark; it stops a
 * typo such as `--seeds 100000000` before the plan is allocated.
 */
export const MAX_PLANNED_RUNS = 10_000

export function runKey(taskId: string, condition: Condition, seed: number): string {
  return `${taskId}|${condition}|${seed}`
}

/**
 * Directory names must not reveal the task or condition to the agent, which
 * sees its working directory and memory path. A salted hash keeps them
 * deterministic for a given --seed without being guessable from the path.
 */
export function opaqueId(orderSeed: number, key: string): string {
  return `r${createHash('sha256').update(`${orderSeed}|${key}`).digest('hex').slice(0, 12)}`
}

/**
 * Order runs in blocks: every condition of one task and seed runs back to back
 * (in shuffled order), tasks are shuffled per seed, and seeds go in sequence.
 * A benchmark stopped early by the cost cap or Ctrl-C therefore leaves mostly
 * complete pairs, and slow drift (provider load, caching) is spread across
 * conditions instead of hitting one of them.
 */
export function buildPlan(options: PlanOptions): RunSpec[] {
  if (!Number.isSafeInteger(options.seeds) || options.seeds < 1) {
    throw new Error('seeds must be a positive integer')
  }
  // One run per key: a repeated task would share its run key and sandbox
  // directory with its twin, and the report would count only one of them.
  const seen = new Set<string>()
  for (const task of options.tasks) {
    if (seen.has(task.id)) throw new Error(`Task "${task.id}" is listed more than once`)
    seen.add(task.id)
  }
  const allowed = options.conditions ? new Set<Condition>([...options.conditions, 'off']) : undefined
  const runsPerSeed = options.tasks.reduce(
    (sum, task) => sum + conditionsFor(task).filter(c => !allowed || allowed.has(c)).length,
    0,
  )
  if (runsPerSeed * options.seeds > MAX_PLANNED_RUNS) {
    throw new Error(
      `The plan would have ${runsPerSeed * options.seeds} runs; the limit is ${MAX_PLANNED_RUNS}. Lower --seeds or select fewer tasks.`,
    )
  }
  const rng = createRng(options.orderSeed)
  const specs: RunSpec[] = []
  for (let seed = 1; seed <= options.seeds; seed++) {
    for (const task of shuffle(options.tasks, rng)) {
      const conditions = conditionsFor(task).filter(c => !allowed || allowed.has(c))
      for (const condition of shuffle(conditions, rng)) {
        const key = runKey(task.id, condition, seed)
        specs.push({
          key,
          taskId: task.id,
          condition,
          seed,
          opaqueId: opaqueId(options.orderSeed, key),
        })
      }
    }
  }
  return specs
}

/**
 * The total cap, checked before each run: runs go one at a time, and a run
 * starts only if the cost charged so far plus its full budget fits under the
 * cap. The CLI checks a run's budget after each model response, so a run can
 * end about one API call over its budget, and the total can pass the cap by
 * that much.
 */
export function capAllowsNextRun(chargedUsd: number, perRunUsd: number, maxTotalUsd: number): boolean {
  return chargedUsd + perRunUsd <= maxTotalUsd + 1e-9
}

/**
 * Planned budget printed before a run: runs times the per-run budget. It is
 * not a hard ceiling, because the CLI checks a run's budget after each model
 * response and a run can end about one API call over it.
 */
export function plannedBudget(runs: number, perRunUsd: number): number {
  return runs * perRunUsd
}
