import { describe, expect, test } from 'bun:test'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import { LABELLED_QUERIES, MEMORY_CORPUS } from '../corpus.js'
import {
  buildBaseline,
  compareWithBaseline,
  comparisonFailed,
  formatComparison,
  type Baseline,
} from '../gate.js'
import { runMemoryBench } from '../run.js'
import { toMetricValues, type BenchReport } from '../measure.js'
import { jaccard, precisionAt, recallAt, reciprocalRank, type MetricValue } from '../metrics.js'
import committedBaseline from '../memoryBench.baseline.json'

const baseline = committedBaseline as Baseline

function gatedValues(report: BenchReport): Record<string, number | null> {
  return Object.fromEntries(report.metrics.filter(m => m.gated).map(m => [m.id, m.value]))
}

describe('memory benchmark fixtures', () => {
  test('every relevance label points at a corpus memory', () => {
    const paths = new Set(MEMORY_CORPUS.map(file => file.path))
    for (const query of LABELLED_QUERIES) {
      for (const path of query.relevant) expect(paths.has(path)).toBe(true)
      expect(query.relevant.length === 0).toBe(query.group === 'negative')
    }
  })

  test('name-only deciding terms appear only in the relevant memory name', () => {
    for (const query of LABELLED_QUERIES.filter(q => q.group === 'name-only')) {
      const target = MEMORY_CORPUS.find(file => file.path === query.relevant[0])!
      for (const term of query.decidingTerms ?? []) {
        expect(target.name?.toLowerCase()).toContain(term)
        for (const file of MEMORY_CORPUS) {
          const outsideName = file === target
            ? file.text.replace(`name: ${file.name}\n`, '')
            : file.text
          expect(`${file.path}\n${outsideName}`.toLowerCase()).not.toContain(term)
        }
      }
    }
  })
})

describe('memory benchmark metrics and gate', () => {
  test('ranking metrics', () => {
    const relevant = new Set(['a', 'b'])
    expect(recallAt(['x', 'a', 'y', 'b'], relevant, 3)).toBe(0.5)
    expect(reciprocalRank(['x', 'y', 'b'], relevant)).toBeCloseTo(1 / 3)
    expect(precisionAt(['a', 'x'], relevant, 8)).toBe(0.5)
    expect(precisionAt([], relevant, 8)).toBe(0)
    expect(jaccard(new Set(['a', 'b']), new Set(['b', 'c']))).toBeCloseTo(1 / 3)
  })

  test('direction decides regression versus improvement', () => {
    const metric = (id: string, direction: 'higher' | 'lower', value: number): MetricValue => ({
      id, group: 'A', title: id, direction, gated: true, unit: 'ratio', value,
    })
    const report: BenchReport = {
      metrics: [
        metric('up.worse', 'higher', 0.4),
        metric('up.better', 'higher', 0.6),
        metric('down.worse', 'lower', 3),
        metric('down.better', 'lower', 1),
        metric('same', 'higher', 0.5),
        { ...metric('report.only', 'lower', 99), gated: false },
      ],
      details: {},
      notMeasured: [],
    }
    const comparison = compareWithBaseline(report, {
      description: '',
      metrics: { 'up.worse': 0.5, 'up.better': 0.5, 'down.worse': 2, 'down.better': 2, same: 0.5, 'gone.metric': 1 },
    })
    expect(comparison.regressions.map(d => d.id)).toEqual(['up.worse', 'down.worse'])
    expect(comparison.improvements.map(d => d.id)).toEqual(['up.better', 'down.better'])
    expect(comparison.missingFromRun).toEqual(['gone.metric'])
    expect(comparisonFailed(comparison)).toBe(true)
    expect(formatComparison(comparison)).toContain('up.worse: baseline 0.5 -> current 0.4 (higher is better)')
  })

  test('an improvement that is not recorded in the baseline fails until --update', () => {
    const better: MetricValue = {
      id: 'recall', group: 'A', title: 'recall', direction: 'higher', gated: true, unit: 'ratio', value: 0.9,
    }
    const report: BenchReport = { metrics: [better], details: {}, notMeasured: [] }
    const unrecorded = compareWithBaseline(report, { description: '', metrics: { recall: 0.8 } })
    expect(unrecorded.regressions).toEqual([])
    expect(unrecorded.improvements.map(d => d.id)).toEqual(['recall'])
    expect(comparisonFailed(unrecorded)).toBe(true)
    expect(formatComparison(unrecorded)).toContain('run bun run bench:memory -- --update and commit the baseline')

    const recorded = compareWithBaseline(report, buildBaseline(report))
    expect(comparisonFailed(recorded)).toBe(false)
    expect(formatComparison(recorded)).toBe('memory-bench: all gated metrics match the baseline.')
  })

  test('a metric declared unavailable is listed, not compared; a silent null still fails', () => {
    const metric = (id: string, note?: string): MetricValue => ({
      id, group: 'C', title: id, direction: 'higher', gated: true, unit: 'ratio', value: null, note,
    })
    const baseline = { description: '', metrics: { 'no.links': 1, 'silent.null': 1 } }
    const unavailableOnly = compareWithBaseline(
      { metrics: [metric('no.links', 'symlinks could not be created'), { ...metric('silent.null'), value: 1 }], details: {}, notMeasured: [] },
      baseline,
    )
    expect(unavailableOnly.unavailable).toEqual([{ id: 'no.links', reason: 'symlinks could not be created' }])
    expect(unavailableOnly.missingFromRun).toEqual([])
    expect(comparisonFailed(unavailableOnly)).toBe(false)
    expect(formatComparison(unavailableOnly)).toContain('no.links: symlinks could not be created')

    const newMetric = compareWithBaseline(
      { metrics: [metric('new.walker', 'no symlinks')], details: {}, notMeasured: [] },
      { description: '', metrics: {} },
    )
    expect(newMetric.unavailable).toEqual([{ id: 'new.walker', reason: 'no symlinks' }])
    expect(comparisonFailed(newMetric)).toBe(false)

    const silent = compareWithBaseline(
      { metrics: [metric('no.links', 'symlinks could not be created'), metric('silent.null')], details: {}, notMeasured: [] },
      baseline,
    )
    expect(silent.missingFromRun).toEqual(['silent.null'])
    expect(comparisonFailed(silent)).toBe(true)
  })

  test('a baseline cannot be written from a run with an unavailable metric', () => {
    const report: BenchReport = {
      metrics: [{ id: 'no.links', group: 'C', title: 'no.links', direction: 'higher', gated: true, unit: 'ratio', value: null, note: 'no symlinks' }],
      details: {},
      notMeasured: [],
    }
    expect(() => buildBaseline(report)).toThrow('gated metric no.links was not measured')
  })
})

describe('memory benchmark report assembly', () => {
  const def = (id: string, gated: boolean) => ({
    id, group: 'A' as const, title: id, direction: 'higher' as const, gated, unit: 'ratio' as const,
  })

  test('a gated metric that was not collected fails loudly', () => {
    expect(() => toMetricValues(new Map(), [def('gated.metric', true)])).toThrow(
      'gated metric gated.metric was not collected',
    )
  })

  test('a report-only metric that was not collected is left out', () => {
    const collected = new Map([['gated.metric', { value: 0.5 }]])
    expect(
      toMetricValues(collected, [def('gated.metric', true), def('perf.metric', false)]).map(m => m.id),
    ).toEqual(['gated.metric'])
  })
})

describe('memory benchmark baseline gate', () => {
  // Allow two 55s child deadlines plus assertion and cleanup time.
  test('gated metrics are deterministic and match the committed baseline across environments', () => {
    const first = runMemoryBench()
    // Agreement alone cannot detect a shared traversal mistake.
    expect(first.details.walkers).toMatchObject({
      scanOnly: [],
      indexOnly: [],
      both: [
        '.facts/fact-concept-walker-1a2b3c.md',
        'team/shared-conventions.md',
        'top-level.md',
        'topics/a/two-levels.md',
        'topics/one-level.md',
      ],
    })

    const restoreEnv = snapshotEnv(['DB_PASSWORD', 'OPENAI_API_KEY'])
    try {
      process.env.DB_PASSWORD = 'password'
      process.env.OPENAI_API_KEY = 'Harbor'
      const second = runMemoryBench()
      expect(gatedValues(second)).toEqual(gatedValues(first))
      expect(second.details.block).toEqual(first.details.block)
      expect(process.env.DB_PASSWORD).toBe('password')
      expect(process.env.OPENAI_API_KEY).toBe('Harbor')
    } finally {
      restoreEnv()
    }

    const comparison = compareWithBaseline(first, baseline)
    // On failure this prints each changed metric with both values. An
    // improvement fails too until it is recorded with --update.
    expect(comparisonFailed(comparison) ? formatComparison(comparison) : '').toBe('')
  }, 120_000)
})
