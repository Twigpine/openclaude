// Memory benchmark, tier 1: measures the built-in memory machinery with no
// model calls. See src/memdir/bench/ for the fixtures, metrics and gate.
//
//   bun run bench:memory               print every metric, write reports/memory-bench/,
//                                      compare gated metrics with the baseline
//   bun run bench:memory -- --check    exit 1 when a gated metric differs from the
//                                      baseline: worse, or better but not yet recorded
//                                      with --update (skips the report-only group G)
//   bun run bench:memory -- --update   rewrite src/memdir/bench/memoryBench.baseline.json
//   add --perf to include group G in --check or --update runs
//
// The unit-test shards run the same gate through src/memdir/bench/test/memoryBench.test.ts.

import * as fs from 'fs'
import { join } from 'path'
import * as gate from '../src/memdir/bench/gate.ts'
import { runMemoryBench } from '../src/memdir/bench/run.ts'

const args = process.argv.slice(2)
const known = new Set(['--check', '--update', '--perf'])
const unknown = args.filter(arg => !known.has(arg))
if (unknown.length > 0 || (args.includes('--check') && args.includes('--update'))) {
  console.error(`Usage: bun run bench:memory [-- --check | --update] [--perf]\nUnknown or conflicting arguments: ${args.join(' ')}`)
  process.exit(2)
}
const checkMode = args.includes('--check')
const updateMode = args.includes('--update')
const includePerformance = args.includes('--perf') || (!checkMode && !updateMode)

const report = runMemoryBench({ performance: includePerformance })
const baselineText = fs.existsSync(gate.BASELINE_PATH) ? fs.readFileSync(gate.BASELINE_PATH, 'utf-8') : null
const baseline = baselineText ? (JSON.parse(baselineText) as gate.Baseline) : undefined
const comparison = baseline ? gate.compareWithBaseline(report, baseline) : undefined

const reportDir = join(import.meta.dir, '..', 'reports', 'memory-bench')
fs.mkdirSync(reportDir, { recursive: true })
fs.writeFileSync(join(reportDir, 'results.json'), `${JSON.stringify({ ...report, comparison }, null, 2)}\n`)
fs.writeFileSync(join(reportDir, 'results.md'), gate.renderMarkdown(report, comparison, baseline))

console.log(gate.renderTable(report, baseline))
for (const item of report.notMeasured) console.log(`not measured: ${item}`)
console.log('')

if (updateMode) {
  fs.writeFileSync(gate.BASELINE_PATH, gate.serializeBaseline(gate.buildBaseline(report)))
  console.log(`memory-bench: baseline written to ${gate.BASELINE_PATH}`)
  process.exit(0)
}

if (!comparison) {
  console.log(`memory-bench: no baseline at ${gate.BASELINE_PATH}; create one with ${gate.UPDATE_COMMAND}`)
  process.exit(checkMode ? 1 : 0)
}

console.log(gate.formatComparison(comparison))
console.log('reports: reports/memory-bench/results.{json,md}')
process.exit(checkMode && gate.comparisonFailed(comparison) ? 1 : 0)
