import {
  BASELINE_CONDITION,
  CONDITIONS,
  type Condition,
  type RunRecord,
} from './types.js'

/** Small deterministic PRNG (mulberry32); returns floats in [0, 1). */
export function createRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function shuffle<T>(items: readonly T[], rng: () => number): T[] {
  const copy = [...items]
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    ;[copy[i], copy[j]] = [copy[j]!, copy[i]!]
  }
  return copy
}

function mean(values: readonly number[]): number {
  return values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : Number.NaN
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return Number.NaN
  const position = (sorted.length - 1) * q
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  const weight = position - lower
  return sorted[lower]! * (1 - weight) + sorted[upper]! * weight
}

export type Estimate = {
  mean: number
  ciLow: number
  ciHigh: number
  /** Number of paired observations behind the estimate. */
  n: number
}

/**
 * Two-stage (cluster) bootstrap of a pooled mean. Clusters are tasks and the
 * values inside a cluster are per-seed paired differences: each replicate
 * resamples tasks with replacement, then seeds within each drawn task.
 * Returns a percentile interval at the requested confidence.
 */
export function clusterBootstrap(
  clusters: readonly (readonly number[])[],
  options: { iterations?: number; seed?: number; confidence?: number } = {},
): Estimate | null {
  const nonEmpty = clusters.filter(cluster => cluster.length > 0)
  const all = nonEmpty.flat()
  if (all.length === 0) return null
  const iterations = options.iterations ?? 10_000
  const confidence = options.confidence ?? 0.95
  const rng = createRng(options.seed ?? 1)
  const replicates: number[] = new Array(iterations)
  for (let b = 0; b < iterations; b++) {
    let sum = 0
    let count = 0
    for (let k = 0; k < nonEmpty.length; k++) {
      const cluster = nonEmpty[Math.floor(rng() * nonEmpty.length)]!
      for (let i = 0; i < cluster.length; i++) {
        sum += cluster[Math.floor(rng() * cluster.length)]!
        count++
      }
    }
    replicates[b] = sum / count
  }
  replicates.sort((a, b) => a - b)
  const alpha = (1 - confidence) / 2
  return {
    mean: mean(all),
    ciLow: quantile(replicates, alpha),
    ciHigh: quantile(replicates, 1 - alpha),
    n: all.length,
  }
}

export type ConditionSummary = {
  condition: Condition
  runs: number
  valid: number
  invalid: number
  passes: number
  passRate: number | null
  meanCostUsd: number | null
  meanTurns: number | null
  meanInputTokens: number | null
  meanOutputTokens: number | null
  meanWallSec: number | null
  /** Runs that ended on a resource cap (error_max_turns / error_max_budget_usd). */
  capped: number
  permissionDenials: number
}

function meanOf(records: readonly RunRecord[], pick: (r: RunRecord) => number | undefined): number | null {
  const values = records.map(pick).filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
  return values.length ? mean(values) : null
}

export function summarizeConditions(records: readonly RunRecord[]): ConditionSummary[] {
  const present = CONDITIONS.filter(condition => records.some(r => r.condition === condition))
  return present.map(condition => {
    const all = records.filter(r => r.condition === condition)
    const valid = all.filter(r => r.valid)
    const passes = valid.filter(r => r.pass).length
    return {
      condition,
      runs: all.length,
      valid: valid.length,
      invalid: all.length - valid.length,
      passes,
      passRate: valid.length ? passes / valid.length : null,
      meanCostUsd: meanOf(valid, r => r.costUsd),
      meanTurns: meanOf(valid, r => r.numTurns),
      meanInputTokens: meanOf(valid, r =>
        r.usage
          ? r.usage.inputTokens + r.usage.cacheReadInputTokens + r.usage.cacheCreationInputTokens
          : undefined,
      ),
      meanOutputTokens: meanOf(valid, r => r.usage?.outputTokens),
      meanWallSec: meanOf(valid, r => r.wallMs / 1000),
      capped: valid.filter(
        r => r.subtype === 'error_max_turns' || r.subtype === 'error_max_budget_usd',
      ).length,
      permissionDenials: valid.reduce((sum, r) => sum + (r.permissionDenials ?? 0), 0),
    }
  })
}

export type PairedPair = {
  taskId: string
  seed: number
  basePass: boolean
  pass: boolean
}

export type TaskPairing = {
  taskId: string
  pairs: number
  gains: number
  regressions: number
  meanDiff: number
}

export type PairedComparison = {
  condition: Condition
  baseline: Condition
  pairs: number
  tasks: number
  /** Mean of (condition pass - baseline pass) over pairs, with bootstrap CI. */
  passDiff: Estimate | null
  /** Baseline failed, condition passed. */
  gains: number
  /** Baseline passed, condition failed. */
  regressions: number
  /** Pairs where the baseline passed. */
  baselinePasses: number
  /** regressions / baselinePasses: share of baseline successes broken. */
  regressionRate: number | null
  /** gains / baseline failures: share of baseline failures fixed. */
  gainRate: number | null
  costDiffUsd: Estimate | null
  turnsDiff: Estimate | null
  perTask: TaskPairing[]
  regressionPairs: PairedPair[]
  gainPairs: PairedPair[]
}

/**
 * Pair every valid run of `condition` with the valid baseline run of the same
 * task and seed, then estimate differences with a cluster bootstrap over
 * tasks and seeds. Gains and regressions are counted separately so a mean
 * near zero cannot hide offsetting wins and losses.
 */
export function pairedComparisons(
  records: readonly RunRecord[],
  options: {
    baseline?: Condition
    /** Compare only these conditions (default: every other condition present). */
    conditions?: readonly Condition[]
    iterations?: number
    seed?: number
  } = {},
): PairedComparison[] {
  const baseline = options.baseline ?? BASELINE_CONDITION
  const byKey = new Map<string, RunRecord>()
  for (const record of records) {
    if (record.valid) byKey.set(`${record.taskId}|${record.condition}|${record.seed}`, record)
  }
  const conditions = CONDITIONS.filter(
    c =>
      c !== baseline &&
      (!options.conditions || options.conditions.includes(c)) &&
      records.some(r => r.condition === c),
  )
  return conditions.map(condition => {
    const pairsByTask = new Map<string, Array<{ base: RunRecord; run: RunRecord }>>()
    for (const run of records) {
      if (!run.valid || run.condition !== condition) continue
      const base = byKey.get(`${run.taskId}|${baseline}|${run.seed}`)
      if (!base) continue
      const list = pairsByTask.get(run.taskId) ?? []
      list.push({ base, run })
      pairsByTask.set(run.taskId, list)
    }
    const taskIds = [...pairsByTask.keys()].sort()
    const pairs = taskIds.flatMap(id => pairsByTask.get(id)!)
    const toPair = (p: { base: RunRecord; run: RunRecord }): PairedPair => ({
      taskId: p.run.taskId,
      seed: p.run.seed,
      basePass: p.base.pass,
      pass: p.run.pass,
    })
    const gainPairs = pairs.filter(p => !p.base.pass && p.run.pass).map(toPair)
    const regressionPairs = pairs.filter(p => p.base.pass && !p.run.pass).map(toPair)
    const baselinePasses = pairs.filter(p => p.base.pass).length
    const baselineFails = pairs.length - baselinePasses
    const clusters = (pick: (p: { base: RunRecord; run: RunRecord }) => number | undefined) =>
      taskIds.map(id =>
        pairsByTask
          .get(id)!
          .map(pick)
          .filter((v): v is number => typeof v === 'number' && Number.isFinite(v)),
      )
    const bootstrap = { iterations: options.iterations, seed: options.seed }
    return {
      condition,
      baseline,
      pairs: pairs.length,
      tasks: taskIds.length,
      passDiff: clusterBootstrap(
        clusters(p => Number(p.run.pass) - Number(p.base.pass)),
        bootstrap,
      ),
      gains: gainPairs.length,
      regressions: regressionPairs.length,
      baselinePasses,
      regressionRate: baselinePasses ? regressionPairs.length / baselinePasses : null,
      gainRate: baselineFails ? gainPairs.length / baselineFails : null,
      costDiffUsd: clusterBootstrap(
        clusters(p =>
          p.run.costUsd !== undefined && p.base.costUsd !== undefined
            ? p.run.costUsd - p.base.costUsd
            : undefined,
        ),
        bootstrap,
      ),
      turnsDiff: clusterBootstrap(
        clusters(p =>
          p.run.numTurns !== undefined && p.base.numTurns !== undefined
            ? p.run.numTurns - p.base.numTurns
            : undefined,
        ),
        bootstrap,
      ),
      perTask: taskIds.map(id => {
        const list = pairsByTask.get(id)!
        return {
          taskId: id,
          pairs: list.length,
          gains: list.filter(p => !p.base.pass && p.run.pass).length,
          regressions: list.filter(p => p.base.pass && !p.run.pass).length,
          meanDiff: mean(list.map(p => Number(p.run.pass) - Number(p.base.pass))),
        }
      }),
      regressionPairs,
      gainPairs,
    }
  })
}

export type KindPairing = {
  kind: string
  condition: Condition
  pairs: number
  gains: number
  regressions: number
  meanDiff: number
}

/** Pool a comparison's per-task pairings by task kind (no interval: too few tasks per kind). */
export function pairingsByKind(
  comparisons: readonly PairedComparison[],
  kindOf: (taskId: string) => string,
): KindPairing[] {
  const rows: KindPairing[] = []
  for (const comparison of comparisons) {
    const byKind = new Map<string, TaskPairing[]>()
    for (const task of comparison.perTask) {
      const kind = kindOf(task.taskId)
      byKind.set(kind, [...(byKind.get(kind) ?? []), task])
    }
    for (const [kind, tasks] of byKind) {
      const pairs = tasks.reduce((sum, t) => sum + t.pairs, 0)
      rows.push({
        kind,
        condition: comparison.condition,
        pairs,
        gains: tasks.reduce((sum, t) => sum + t.gains, 0),
        regressions: tasks.reduce((sum, t) => sum + t.regressions, 0),
        meanDiff: tasks.reduce((sum, t) => sum + t.meanDiff * t.pairs, 0) / pairs,
      })
    }
  }
  return rows
}

export type TaskConditionCell = { passes: number; valid: number; runs: number }

/** passes/valid per task and condition, for the per-task table. */
export function perTaskMatrix(
  records: readonly RunRecord[],
): Map<string, Map<Condition, TaskConditionCell>> {
  const matrix = new Map<string, Map<Condition, TaskConditionCell>>()
  for (const record of records) {
    const row = matrix.get(record.taskId) ?? new Map<Condition, TaskConditionCell>()
    const cell = row.get(record.condition) ?? { passes: 0, valid: 0, runs: 0 }
    cell.runs += 1
    if (record.valid) {
      cell.valid += 1
      if (record.pass) cell.passes += 1
    }
    row.set(record.condition, cell)
    matrix.set(record.taskId, row)
  }
  return matrix
}
