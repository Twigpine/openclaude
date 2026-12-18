/**
 * Baseline gate for the memory benchmark. The committed baseline holds the
 * gated metrics only, and the check passes only when every gated metric
 * equals its baseline value (zero tolerance on the rounded value). A worse
 * value fails as a regression. A better value fails too, until it is
 * recorded with `bun run bench:memory -- --update`: otherwise the baseline
 * would keep the old value and a later change could lose the gain without
 * failing. Recording it makes every change show up as a baseline diff.
 * A gated metric missing from the run fails too, unless the run reported it
 * as unavailable with a reason (for example no symlinks on this platform):
 * that is listed, not compared, and cannot be written into a baseline.
 */

import { fileURLToPath } from 'url'
import type { BenchReport } from './measure.js'
import type { MetricValue } from './metrics.js'

export const BASELINE_PATH = fileURLToPath(new URL('./memoryBench.baseline.json', import.meta.url))
export const UPDATE_COMMAND = 'bun run bench:memory -- --update'

export type Baseline = {
  description: string
  metrics: Record<string, number>
}

export type Delta = {
  id: string
  direction: MetricValue['direction']
  baseline: number
  current: number
}

export type Comparison = {
  regressions: Delta[]
  improvements: Delta[]
  /** Gated metrics in this run that the baseline does not have. */
  missingFromBaseline: string[]
  /** Baseline metrics that this run did not produce, or produced as null without a reason. */
  missingFromRun: string[]
  /**
   * Gated metrics this run declared unavailable (null with a note, e.g. no
   * symlinks on this platform). Listed but not failed; --update refuses them.
   */
  unavailable: Array<{ id: string; reason: string }>
}

export function buildBaseline(report: BenchReport): Baseline {
  const metrics: Record<string, number> = {}
  for (const metric of report.metrics) {
    if (!metric.gated) continue
    if (metric.value === null) {
      throw new Error(`memory-bench: gated metric ${metric.id} was not measured; refusing to write a baseline`)
    }
    metrics[metric.id] = metric.value
  }
  return {
    description: `Gated memory benchmark baseline (src/memdir/bench). Regenerate with: ${UPDATE_COMMAND}`,
    metrics,
  }
}

export function serializeBaseline(baseline: Baseline): string {
  return `${JSON.stringify(baseline, null, 2)}\n`
}

export function compareWithBaseline(report: BenchReport, baseline: Baseline): Comparison {
  const comparison: Comparison = { regressions: [], improvements: [], missingFromBaseline: [], missingFromRun: [], unavailable: [] }
  const seen = new Set<string>()
  for (const metric of report.metrics) {
    if (!metric.gated) continue
    seen.add(metric.id)
    if (metric.value === null) {
      if (metric.note) comparison.unavailable.push({ id: metric.id, reason: metric.note })
      else comparison.missingFromRun.push(metric.id)
      continue
    }
    const expected = baseline.metrics[metric.id]
    if (expected === undefined) {
      comparison.missingFromBaseline.push(metric.id)
      continue
    }
    const delta = { id: metric.id, direction: metric.direction, baseline: expected, current: metric.value }
    const better = metric.direction === 'higher' ? metric.value > expected : metric.value < expected
    const worse = metric.direction === 'higher' ? metric.value < expected : metric.value > expected
    if (worse) comparison.regressions.push(delta)
    else if (better) comparison.improvements.push(delta)
  }
  for (const id of Object.keys(baseline.metrics)) {
    if (!seen.has(id)) comparison.missingFromRun.push(id)
  }
  return comparison
}

export function comparisonFailed(comparison: Comparison): boolean {
  return (
    comparison.regressions.length > 0 ||
    comparison.improvements.length > 0 ||
    comparison.missingFromBaseline.length > 0 ||
    comparison.missingFromRun.length > 0
  )
}

function formatDelta(delta: Delta): string {
  return `  ${delta.id}: baseline ${delta.baseline} -> current ${delta.current} (${delta.direction} is better)`
}

export function formatComparison(comparison: Comparison): string {
  const lines: string[] = []
  if (comparison.regressions.length > 0) {
    lines.push(`memory-bench: ${comparison.regressions.length} gated metric(s) regressed:`)
    lines.push(...comparison.regressions.map(formatDelta))
  }
  if (comparison.missingFromRun.length > 0) {
    lines.push('memory-bench: baseline metrics missing or unmeasured in this run:')
    lines.push(...comparison.missingFromRun.map(id => `  ${id}`))
  }
  if (comparison.unavailable.length > 0) {
    lines.push('memory-bench: gated metrics unavailable in this environment (not compared):')
    lines.push(...comparison.unavailable.map(({ id, reason }) => `  ${id}: ${reason}`))
  }
  if (comparison.missingFromBaseline.length > 0) {
    lines.push(`memory-bench: gated metrics missing from the baseline (run ${UPDATE_COMMAND}):`)
    lines.push(...comparison.missingFromBaseline.map(id => `  ${id}`))
  }
  if (comparison.improvements.length > 0) {
    lines.push(`memory-bench: ${comparison.improvements.length} gated metric(s) improved but are not recorded; run ${UPDATE_COMMAND} and commit the baseline:`)
    lines.push(...comparison.improvements.map(formatDelta))
  }
  if (lines.length === 0) lines.push('memory-bench: all gated metrics match the baseline.')
  return lines.join('\n')
}

function formatValue(metric: MetricValue): string {
  if (metric.value === null) return 'n/a'
  if (metric.unit === 'ms') return metric.value.toFixed(2)
  if (metric.unit === 'ratio') return metric.value.toFixed(4)
  return String(metric.value)
}

function rows(report: BenchReport, baseline?: Baseline): string[][] {
  return report.metrics.map(metric => [
    metric.group,
    metric.id,
    formatValue(metric),
    baseline && metric.gated && baseline.metrics[metric.id] !== undefined ? String(baseline.metrics[metric.id]) : '',
    metric.direction === 'higher' ? 'higher' : 'lower',
    metric.gated ? 'yes' : 'no',
    metric.note ?? '',
  ])
}

const HEADER = ['Group', 'Metric', 'Value', 'Baseline', 'Better', 'Gated', 'Note']

export function renderTable(report: BenchReport, baseline?: Baseline): string {
  const body = rows(report, baseline)
  const widths = HEADER.map((title, column) =>
    Math.max(title.length, ...body.map(row => row[column]!.length)),
  )
  const line = (cells: string[]) => cells.map((cell, i) => cell.padEnd(widths[i]!)).join('  ').trimEnd()
  return [line(HEADER), line(widths.map(width => '-'.repeat(width))), ...body.map(line)].join('\n')
}

export function renderMarkdown(report: BenchReport, comparison?: Comparison, baseline?: Baseline): string {
  const lines = ['# Memory benchmark', '']
  lines.push('| ' + HEADER.join(' | ') + ' |', '|' + HEADER.map(() => '---').join('|') + '|')
  for (const row of rows(report, baseline)) lines.push('| ' + row.join(' | ') + ' |')
  if (report.notMeasured.length > 0) {
    lines.push('', '## Not measured', '', ...report.notMeasured.map(item => `- ${item}`))
  }
  if (comparison) {
    lines.push('', '## Baseline comparison', '', '```', formatComparison(comparison), '```')
  }
  lines.push('', '## Details', '', '```json', JSON.stringify(report.details, null, 2), '```', '')
  return lines.join('\n')
}
