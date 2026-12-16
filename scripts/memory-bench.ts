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
// The unit-test shards run the same gate through src/memdir/bench/memoryBench.test.ts.
//
// Group G counts file reads by wrapping fs.readFileSync. Bun binds ESM named
// imports of a builtin when it is first imported, so the wrapper is installed
// before any memory module loads; everything else is imported dynamically.
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const fs = require('fs') as typeof import('fs')
const realReadFileSync = fs.readFileSync
let watchedRoot: string | null = null
let observedReads = 0
fs.readFileSync = function countingReadFileSync(this: unknown, ...args: unknown[]) {
  if (watchedRoot !== null && typeof args[0] === 'string' && args[0].startsWith(watchedRoot)) {
    observedReads++
  }
  return Reflect.apply(realReadFileSync, this, args)
} as typeof fs.readFileSync

const readObserver = {
  start(root: string) {
    watchedRoot = root
    observedReads = 0
  },
  stop() {
    watchedRoot = null
    return observedReads
  },
}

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

const { runMemoryBench } = await import('../src/memdir/bench/measure.ts')
const gate = await import('../src/memdir/bench/gate.ts')
const { dirname, join } = await import('path')

const report = await runMemoryBench({ performance: includePerformance, readObserver })
fs.readFileSync = realReadFileSync

const baselineText = fs.existsSync(gate.BASELINE_PATH) ? fs.readFileSync(gate.BASELINE_PATH, 'utf-8') : null
const baseline = baselineText ? (JSON.parse(baselineText) as import('../src/memdir/bench/gate.ts').Baseline) : undefined
const comparison = baseline ? gate.compareWithBaseline(report, baseline) : undefined

const reportDir = join(dirname(gate.BASELINE_PATH), '..', '..', '..', 'reports', 'memory-bench')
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
