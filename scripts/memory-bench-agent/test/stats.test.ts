import { describe, expect, test } from 'bun:test'
import { buildPlan, capAllowsNextRun, MAX_PLANNED_RUNS, opaqueId, plannedBudget } from '../plan.js'
import { buildSummary, literal, renderMarkdown, type ReportConfig } from '../report.js'
import {
  clusterBootstrap,
  createRng,
  pairedComparisons,
  pairingsByKind,
  summarizeConditions,
} from '../stats.js'
import { TASKS } from '../tasks/index.js'
import type { Condition, RunRecord } from '../types.js'

function record(
  taskId: string,
  condition: Condition,
  seed: number,
  pass: boolean,
  extra: Partial<RunRecord> = {},
): RunRecord {
  return {
    key: `${taskId}|${condition}|${seed}`,
    taskId,
    kind: 'convention',
    condition,
    seed,
    valid: true,
    pass,
    checks: [],
    exitCode: 0,
    signal: null,
    timedOut: false,
    wallMs: 1000,
    subtype: 'success',
    isError: false,
    numTurns: 5,
    costUsd: 0.1,
    capChargeUsd: 0.1,
    models: ['m'],
    changedFiles: [],
    startedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  }
}

describe('createRng', () => {
  test('is deterministic per seed and stays in [0, 1)', () => {
    const a = createRng(42)
    const b = createRng(42)
    const values = Array.from({ length: 1000 }, () => a())
    expect(values).toEqual(Array.from({ length: 1000 }, () => b()))
    expect(values.every(v => v >= 0 && v < 1)).toBe(true)
    expect(createRng(43)()).not.toBe(createRng(42)())
  })
})

describe('clusterBootstrap', () => {
  test('returns null without data', () => {
    expect(clusterBootstrap([])).toBeNull()
    expect(clusterBootstrap([[], []])).toBeNull()
  })

  test('constant differences give a zero-width interval', () => {
    const estimate = clusterBootstrap([[1, 1], [1, 1, 1]], { iterations: 500 })
    expect(estimate).toEqual({ mean: 1, ciLow: 1, ciHigh: 1, n: 5 })
  })

  test('interval brackets the mean and is reproducible', () => {
    const clusters = [[1, 0, 1], [0, 0, 0], [1, 1, 1], [0, 1, 0], [-1, 0, 0]]
    const first = clusterBootstrap(clusters, { iterations: 2000, seed: 7 })!
    const second = clusterBootstrap(clusters, { iterations: 2000, seed: 7 })!
    expect(first).toEqual(second)
    expect(first.mean).toBeCloseTo(5 / 15)
    expect(first.ciLow).toBeLessThan(first.mean)
    expect(first.ciHigh).toBeGreaterThan(first.mean)
    expect(first.ciLow).toBeGreaterThanOrEqual(-1)
    expect(first.ciHigh).toBeLessThanOrEqual(1)
  })
})

describe('pairedComparisons', () => {
  const records: RunRecord[] = [
    // task a: relevant fixes seed 1, breaks seed 2; seed 3 both pass.
    record('a', 'off', 1, false),
    record('a', 'relevant', 1, true, { costUsd: 0.05, numTurns: 3 }),
    record('a', 'off', 2, true),
    record('a', 'relevant', 2, false, { costUsd: 0.15, numTurns: 7 }),
    record('a', 'off', 3, true),
    record('a', 'relevant', 3, true),
    // task b: relevant fixes both seeds.
    record('b', 'off', 1, false, { kind: 'gotcha' }),
    record('b', 'relevant', 1, true, { kind: 'gotcha' }),
    record('b', 'off', 2, false, { kind: 'gotcha' }),
    record('b', 'relevant', 2, true, { kind: 'gotcha' }),
    // Invalid runs never form pairs.
    record('b', 'off', 3, true, { kind: 'gotcha', valid: false, infraError: 'timeout' }),
    record('b', 'relevant', 3, false, { kind: 'gotcha' }),
    record('c', 'distractor', 1, false),
  ]

  test('counts gains and regressions separately and skips unpaired runs', () => {
    const [relevant, distractor] = pairedComparisons(records, { iterations: 500 })
    expect(relevant!.condition).toBe('relevant')
    expect(relevant!.pairs).toBe(5)
    expect(relevant!.tasks).toBe(2)
    expect(relevant!.gains).toBe(3)
    expect(relevant!.regressions).toBe(1)
    expect(relevant!.baselinePasses).toBe(2)
    expect(relevant!.regressionRate).toBe(0.5)
    expect(relevant!.gainRate).toBe(1)
    expect(relevant!.passDiff!.mean).toBeCloseTo(2 / 5)
    expect(relevant!.regressionPairs).toEqual([{ taskId: 'a', seed: 2, basePass: true, pass: false }])
    expect(relevant!.costDiffUsd!.mean).toBeCloseTo((-0.05 + 0.05 + 0) / 5)
    expect(relevant!.turnsDiff!.mean).toBeCloseTo((-2 + 2) / 5)
    expect(relevant!.perTask.map(t => [t.taskId, t.gains, t.regressions])).toEqual([
      ['a', 1, 1],
      ['b', 2, 0],
    ])
    // `c` has no off run, so distractor has no pairs.
    expect(distractor!.pairs).toBe(0)
    expect(distractor!.passDiff).toBeNull()
    expect(distractor!.regressionRate).toBeNull()
  })

  test('supports another baseline and a condition filter', () => {
    const rows = pairedComparisons(
      [record('a', 'distractor', 1, false), record('a', 'relevant', 1, true), record('a', 'stale', 1, true)],
      { baseline: 'distractor', conditions: ['relevant'], iterations: 100 },
    )
    expect(rows.map(r => [r.condition, r.baseline, r.gains])).toEqual([['relevant', 'distractor', 1]])
  })

  test('pairingsByKind pools per-task pairings', () => {
    const kinds: Record<string, string> = { a: 'convention', b: 'gotcha' }
    const rows = pairingsByKind(pairedComparisons(records, { iterations: 100 }), id => kinds[id]!)
    expect(rows).toEqual([
      { kind: 'convention', condition: 'relevant', pairs: 3, gains: 1, regressions: 1, meanDiff: 0 },
      { kind: 'gotcha', condition: 'relevant', pairs: 2, gains: 2, regressions: 0, meanDiff: 1 },
    ])
  })
})

describe('summarizeConditions', () => {
  test('pass rate and means use valid runs only', () => {
    const rows = summarizeConditions([
      record('a', 'off', 1, true, { usage: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 80, cacheCreationInputTokens: 10 } }),
      record('a', 'off', 2, false, { subtype: 'error_max_turns', costUsd: 0.3 }),
      record('a', 'off', 3, false, { valid: false, costUsd: 9 }),
    ])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      condition: 'off',
      runs: 3,
      valid: 2,
      invalid: 1,
      passes: 1,
      passRate: 0.5,
      capped: 1,
      meanInputTokens: 100,
    })
    expect(rows[0]!.meanCostUsd).toBeCloseTo(0.2)
  })
})

describe('plan', () => {
  test('full plan is 72 runs for 3 seeds and keeps every pair together', () => {
    const plan = buildPlan({ tasks: TASKS, seeds: 3, orderSeed: 1 })
    expect(plan).toHaveLength(72)
    expect(new Set(plan.map(s => s.key)).size).toBe(72)
    const counts = plan.reduce<Record<string, number>>((acc, s) => {
      acc[s.condition] = (acc[s.condition] ?? 0) + 1
      return acc
    }, {})
    expect(counts).toEqual({ off: 24, relevant: 18, stale: 6, distractor: 24 })
    // Block order: all conditions of a task and seed are adjacent.
    for (let i = 1; i < plan.length; i++) {
      const prev = plan[i - 1]!
      const next = plan[i]!
      if (prev.taskId === next.taskId && prev.seed === next.seed) continue
      expect(plan.slice(i).some(s => s.taskId === prev.taskId && s.seed === prev.seed)).toBe(false)
    }
  })

  test('order is seeded and directory names do not reveal task or condition', () => {
    const a = buildPlan({ tasks: TASKS, seeds: 2, orderSeed: 5 })
    expect(buildPlan({ tasks: TASKS, seeds: 2, orderSeed: 5 })).toEqual(a)
    expect(buildPlan({ tasks: TASKS, seeds: 2, orderSeed: 6 }).map(s => s.key)).not.toEqual(a.map(s => s.key))
    for (const spec of a) {
      expect(spec.opaqueId).toMatch(/^r[0-9a-f]{12}$/)
      expect(spec.opaqueId).toBe(opaqueId(5, spec.key))
    }
    expect(new Set(a.map(s => s.opaqueId)).size).toBe(a.length)
  })

  test('condition filter always keeps off', () => {
    const plan = buildPlan({ tasks: TASKS, seeds: 1, orderSeed: 1, conditions: ['distractor'] })
    expect(new Set(plan.map(s => s.condition))).toEqual(new Set(['off', 'distractor']))
  })

  test('cap admits a run only if its full budget still fits', () => {
    expect(capAllowsNextRun(0, 1, 1)).toBe(true)
    expect(capAllowsNextRun(0.5, 1, 1)).toBe(false)
    expect(capAllowsNextRun(2, 1, 3)).toBe(true)
    expect(capAllowsNextRun(2.01, 1, 3)).toBe(false)
    // Float sums such as 0.1 + 0.2 do not stop a run that fits exactly.
    expect(capAllowsNextRun(0.1 + 0.2, 0.7, 1)).toBe(true)
    expect(plannedBudget(72, 0.75)).toBe(54)
  })

  test('rejects a task listed twice, which would share one run key and sandbox', () => {
    expect(() => buildPlan({ tasks: [TASKS[0]!, TASKS[0]!], seeds: 1, orderSeed: 1 })).toThrow('listed more than once')
  })

  test('rejects an oversized plan before allocating it', () => {
    // 24 runs per seed: 100 million seeds must fail at once, not exhaust memory.
    expect(() => buildPlan({ tasks: TASKS, seeds: 100_000_000, orderSeed: 1 })).toThrow('the limit is 10000')
    const perSeed = buildPlan({ tasks: TASKS, seeds: 1, orderSeed: 1 }).length
    const seeds = Math.floor(MAX_PLANNED_RUNS / perSeed)
    expect(buildPlan({ tasks: TASKS, seeds, orderSeed: 1 })).toHaveLength(seeds * perSeed)
    expect(() => buildPlan({ tasks: TASKS, seeds: seeds + 1, orderSeed: 1 })).toThrow('Lower --seeds')
  })
})

describe('report', () => {
  const config: ReportConfig = {
    startedAt: 'start',
    repoCommit: 'abc',
    cliVersion: '0.0.0',
    agentCommand: 'fake',
    model: 'm',
    maxTurns: 10,
    perRunUsd: 1,
    maxTotalUsd: 10,
    permissionMode: 'bypassPermissions',
    seeds: 2,
    orderSeed: 1,
    providerEnvFile: null,
    modelPricing: false,
    tasks: [
      { id: 'a', kind: 'convention', conditions: ['off', 'relevant', 'distractor'] },
      { id: 'c', kind: 'control', conditions: ['off', 'distractor'] },
    ],
    plannedRuns: 10,
    bootstrapIterations: 200,
  }

  test('summary and markdown show gains, regressions, the content effect and charges', () => {
    const records = [
      record('a', 'off', 1, false),
      record('a', 'relevant', 1, true),
      record('a', 'distractor', 1, false),
      record('c', 'off', 1, true, { kind: 'control' }),
      record('c', 'distractor', 1, false, { kind: 'control', checks: [{ name: 'suite passes', ok: false }] }),
      record('c', 'off', 2, true, { kind: 'control', valid: false, infraError: 'timeout', costUsd: undefined, capChargeUsd: 1 }),
    ]
    const summary = buildSummary(config, records, 'cost-cap', 'cap reached')
    expect(summary.chargedUsd).toBeCloseTo(1.5)
    expect(summary.reportedCostUsd).toBeCloseTo(0.5)
    expect(summary.paired.find(p => p.condition === 'distractor')).toMatchObject({ gains: 0, regressions: 1 })
    expect(summary.pairedVsDistractor).toHaveLength(1)
    expect(summary.pairedVsDistractor[0]).toMatchObject({ condition: 'relevant', baseline: 'distractor', gains: 1 })
    expect(summary.pairedByKind).toContainEqual({
      kind: 'control',
      condition: 'distractor',
      pairs: 1,
      gains: 0,
      regressions: 1,
      meanDiff: -1,
    })
    const markdown = renderMarkdown(summary, records)
    expect(markdown).toContain('Status: **cost-cap** (cap reached)')
    expect(markdown).toContain('| relevant | 1 (1) | +100.0 pts [+100.0 pts, +100.0 pts] | 1 | 0 |')
    expect(markdown).toContain('## Content effect versus `distractor`')
    expect(markdown).toContain('- c, distractor, seed 1: suite passes')
    expect(markdown).toContain('- c|off|2: timeout')
  })

  test('distinguishes missing comparisons from zero regressions', () => {
    const records = [record('a', 'relevant', 1, true), record('a', 'off', 1, false, { valid: false })]
    const report = () => renderMarkdown(buildSummary(config, records, 'completed'), records)
    expect(report()).toContain('No valid pairs.')
    records[1]!.valid = true
    expect(report()).toContain('None.')
  })

  test('command and model cells escape table delimiters and hold backticks', () => {
    const tricky = { ...config, agentCommand: "node cli.js --pick 'a\\|b' --tag `x``y`", model: 'vendor|m\nnext' }
    const markdown = renderMarkdown(
      buildSummary(tricky, [record('a', 'off', 1, true, { models: ['vendor|m'] })], 'completed'),
      [],
    )
    const rows = markdown.split('\n')
    expect(rows).toContain("| Agent command | ``` node cli.js --pick 'a\\\\\\|b' --tag `x``y` ``` |")
    expect(rows).toContain('| Model requested | vendor\\|m next |')
    expect(rows).toContain('| Models observed | vendor\\|m |')
  })

  test('diagnostics from outside the harness render as literal text', () => {
    expect(literal('a `code` [link](x) <b>*em*</b>\n# head | ~x~ & !')).toBe(
      'a \\`code\\` \\[link\\](x) \\<b\\>\\*em\\*\\</b\\> \\# head \\| \\~x\\~ \\& \\!',
    )
    const records = [record('a', 'off', 1, false, { valid: false, infraError: 'error result (<img src=x>)\n## injected' })]
    const markdown = renderMarkdown(buildSummary(config, records, 'interrupted', 'harness error: `rm` *now*'), records)
    expect(markdown).toContain('Status: **interrupted** (harness error: \\`rm\\` \\*now\\*)')
    expect(markdown).toContain('- a|off|1: error result (\\<img src=x\\>) \\#\\# injected')
    expect(markdown).not.toContain('\n## injected')
  })
})
