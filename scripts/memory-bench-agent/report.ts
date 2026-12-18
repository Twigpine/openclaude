import {
  type ConditionSummary,
  type Estimate,
  type KindPairing,
  type PairedComparison,
  pairedComparisons,
  pairingsByKind,
  perTaskMatrix,
  summarizeConditions,
} from './stats.js'
import { CONDITIONS, type Condition, type RunRecord, type TaskKind } from './types.js'

export type ReportConfig = {
  startedAt: string
  finishedAt?: string
  repoCommit: string
  cliVersion: string
  agentCommand: string
  model: string
  maxTurns: number
  perRunUsd: number
  maxTotalUsd: number
  permissionMode: string
  seeds: number
  orderSeed: number
  providerEnvFile: string | null
  modelPricing: boolean
  tasks: Array<{ id: string; kind: TaskKind; conditions: Condition[] }>
  plannedRuns: number
  bootstrapIterations: number
}

export type BenchSummary = {
  config: ReportConfig
  status: 'completed' | 'cost-cap' | 'infra-errors' | 'interrupted'
  statusDetail?: string
  runsCompleted: number
  reportedCostUsd: number
  chargedUsd: number
  observedModels: string[]
  conditions: ConditionSummary[]
  /** Every condition versus `off`. */
  paired: PairedComparison[]
  /**
   * `relevant` and `stale` versus `distractor`. All three carry the CLI's
   * memory instructions, so this isolates the effect of memory content.
   */
  pairedVsDistractor: PairedComparison[]
  /** `paired` pooled by task kind. */
  pairedByKind: KindPairing[]
}

export function buildSummary(
  config: ReportConfig,
  records: readonly RunRecord[],
  status: BenchSummary['status'],
  statusDetail?: string,
): BenchSummary {
  const observedModels = [...new Set(records.flatMap(r => r.models))].sort()
  const bootstrap = { iterations: config.bootstrapIterations, seed: config.orderSeed }
  const paired = pairedComparisons(records, bootstrap)
  const kinds = new Map(config.tasks.map(task => [task.id, task.kind]))
  return {
    config,
    status,
    statusDetail,
    runsCompleted: records.length,
    reportedCostUsd: records.reduce((sum, r) => sum + (r.costUsd ?? 0), 0),
    chargedUsd: records.reduce((sum, r) => sum + r.capChargeUsd, 0),
    observedModels,
    conditions: summarizeConditions(records),
    paired,
    pairedVsDistractor: pairedComparisons(records, {
      ...bootstrap,
      baseline: 'distractor',
      conditions: ['relevant', 'stale'],
    }),
    pairedByKind: pairingsByKind(paired, id => kinds.get(id) ?? 'unknown'),
  }
}

function pct(value: number | null | undefined): string {
  return value === null || value === undefined || Number.isNaN(value)
    ? 'n/a'
    : `${(value * 100).toFixed(1)}%`
}

function num(value: number | null | undefined, digits = 1): string {
  return value === null || value === undefined || Number.isNaN(value) ? 'n/a' : value.toFixed(digits)
}

function usd(value: number | null | undefined): string {
  return value === null || value === undefined || Number.isNaN(value) ? 'n/a' : `$${value.toFixed(4)}`
}

function signed(value: number, render: (v: number) => string): string {
  return value > 0 ? `+${render(value)}` : render(value)
}

function estimate(
  value: Estimate | null,
  render: (v: number) => string,
): string {
  if (!value) return 'n/a'
  return `${signed(value.mean, render)} [${signed(value.ciLow, render)}, ${signed(value.ciHigh, render)}]`
}

const points = (v: number) => `${(v * 100).toFixed(1)} pts`
const dollars = (v: number) => `$${v.toFixed(4)}`
const turns = (v: number) => v.toFixed(2)

function pairedTable(lines: string[], rows: readonly PairedComparison[], baseline: Condition): void {
  lines.push(`| Condition | Pairs (tasks) | Δ pass rate | Gains | Regressions | Regression rate (of ${baseline} passes) | Δ cost per run | Δ turns per run |`)
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const row of rows) {
    lines.push(
      `| ${row.condition} | ${row.pairs} (${row.tasks}) | ${estimate(row.passDiff, points)} | ${row.gains} | ${row.regressions} | ${pct(row.regressionRate)} (${row.regressions}/${row.baselinePasses}) | ${estimate(row.costDiffUsd, dollars)} | ${estimate(row.turnsDiff, turns)} |`,
    )
  }
  lines.push('')
}

/**
 * Text from outside the harness (provider errors, model names) as literal
 * Markdown on one line: line breaks flattened and every character that could
 * start a code span, link, emphasis, HTML, heading or table cell escaped.
 * runs.jsonl keeps the original text.
 */
export function literal(value: string): string {
  return value.replace(/\r\n|[\r\n]/g, ' ').replace(/[\\`*_[\]<>#|~!&]/g, '\\$&')
}

/** A code span for one table cell, fenced so it can hold any backticks in `value`. */
function cellCode(value: string): string {
  const longestRun = Math.max(0, ...(value.match(/`+/g) ?? []).map(run => run.length))
  const fence = '`'.repeat(longestRun + 1)
  const pad = value.startsWith('`') || value.endsWith('`') ? ' ' : ''
  const text = value.replace(/\r\n|[\r\n]/g, ' ').replace(/[\\|]/g, '\\$&')
  return `${fence}${pad}${text}${pad}${fence}`
}

export function renderMarkdown(summary: BenchSummary, records: readonly RunRecord[]): string {
  const { config } = summary
  const lines: string[] = []
  lines.push('# Agent memory A/B benchmark')
  lines.push('')
  lines.push(`Status: **${summary.status}**${summary.statusDetail ? ` (${literal(summary.statusDetail)})` : ''}`)
  lines.push('')
  lines.push('| Setting | Value |')
  lines.push('| --- | --- |')
  lines.push(`| Started | ${config.startedAt} |`)
  if (config.finishedAt) lines.push(`| Finished | ${config.finishedAt} |`)
  lines.push(`| Repository commit | ${config.repoCommit} |`)
  lines.push(`| CLI version | ${config.cliVersion} |`)
  lines.push(`| Agent command | ${cellCode(config.agentCommand)} |`)
  lines.push(`| Model requested | ${literal(config.model)} |`)
  lines.push(`| Models observed | ${literal(summary.observedModels.join(', ')) || 'n/a'} |`)
  lines.push(`| Max turns / per-run budget | ${config.maxTurns} / $${config.perRunUsd} |`)
  lines.push(`| Total cap | $${config.maxTotalUsd} |`)
  lines.push(`| Permission mode | ${config.permissionMode} |`)
  lines.push(`| Seeds (repetitions) | ${config.seeds} (order seed ${config.orderSeed}) |`)
  lines.push(`| Runs completed / planned | ${summary.runsCompleted} / ${config.plannedRuns} |`)
  lines.push(`| Reported cost / charged against cap | ${usd(summary.reportedCostUsd)} / ${usd(summary.chargedUsd)} |`)
  lines.push(`| Model pricing override | ${config.modelPricing ? 'yes' : 'no (CLI built-in or unknown-model estimate)'} |`)
  lines.push('')

  lines.push('## Pass rate per condition')
  lines.push('')
  lines.push('| Condition | Valid / runs | Pass rate | Mean cost | Mean turns | Mean input tokens | Mean output tokens | Mean wall s | Hit turn/budget cap | Permission denials |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const row of summary.conditions) {
    lines.push(
      `| ${row.condition} | ${row.valid} / ${row.runs} | ${pct(row.passRate)} (${row.passes}) | ${usd(row.meanCostUsd)} | ${num(row.meanTurns)} | ${num(row.meanInputTokens, 0)} | ${num(row.meanOutputTokens, 0)} | ${num(row.meanWallSec)} | ${row.capped} | ${row.permissionDenials} |`,
    )
  }
  lines.push('')

  lines.push('## Paired difference versus `off`')
  lines.push('')
  lines.push(
    'Pairs are runs of the same task and seed. Missing or invalid partners are excluded. Differences are condition minus `off`; brackets are 95% cluster-bootstrap intervals (tasks, then seeds within a task). Gains and regressions are counted separately.',
  )
  lines.push('')
  pairedTable(lines, summary.paired, 'off')

  lines.push('### By task kind (versus `off`)')
  lines.push('')
  lines.push('Pooled per kind without intervals: each kind has only one to four tasks.')
  lines.push('')
  lines.push('| Kind | Condition | Pairs | Δ pass rate | Gains | Regressions |')
  lines.push('| --- | --- | --- | --- | --- | --- |')
  for (const row of summary.pairedByKind ?? []) {
    lines.push(
      `| ${row.kind} | ${row.condition} | ${row.pairs} | ${signed(row.meanDiff, points)} | ${row.gains} | ${row.regressions} |`,
    )
  }
  lines.push('')

  if ((summary.pairedVsDistractor ?? []).length) {
    lines.push('## Content effect versus `distractor`')
    lines.push('')
    lines.push(
      'Every memory condition also adds the CLI\'s memory instructions to the system prompt. `distractor` carries the same instructions with irrelevant memories, so this comparison isolates what the memory content itself changes.',
    )
    lines.push('')
    pairedTable(lines, summary.pairedVsDistractor, 'distractor')
  }

  lines.push('## Per task (passes / valid runs)')
  lines.push('')
  const present = CONDITIONS.filter(c => records.some(r => r.condition === c))
  lines.push(`| Task | Kind | ${present.join(' | ')} |`)
  lines.push(`| --- | --- | ${present.map(() => '---').join(' | ')} |`)
  const matrix = perTaskMatrix(records)
  for (const task of config.tasks) {
    const row = matrix.get(task.id)
    if (!row) continue
    const cells = present.map(condition => {
      const cell = row.get(condition)
      if (!cell) return task.conditions.includes(condition) ? '0 / 0' : '-'
      const invalid = cell.runs - cell.valid
      return `${cell.passes} / ${cell.valid}${invalid ? ` (+${invalid} invalid)` : ''}`
    })
    lines.push(`| ${task.id} | ${task.kind} | ${cells.join(' | ')} |`)
  }
  lines.push('')

  const compared = summary.paired.map(row => row.condition)
  if (compared.length) {
    lines.push('### Per task change versus `off` (gains / regressions over paired seeds)')
    lines.push('')
    lines.push(`| Task | ${compared.join(' | ')} |`)
    lines.push(`| --- | ${compared.map(() => '---').join(' | ')} |`)
    for (const task of config.tasks) {
      const cells = summary.paired.map(row => {
        const pairing = row.perTask.find(t => t.taskId === task.id)
        return pairing ? `+${pairing.gains} / -${pairing.regressions}` : '-'
      })
      lines.push(`| ${task.id} | ${cells.join(' | ')} |`)
    }
    lines.push('')
  }

  const regressions = summary.paired.flatMap(row =>
    row.regressionPairs.map(pair => ({ condition: row.condition, ...pair })),
  )
  lines.push('## Regressions (off passed, condition failed)')
  lines.push('')
  if (regressions.length === 0) {
    lines.push(summary.paired.some(row => row.pairs > 0) ? 'None.' : 'No valid pairs.')
  } else {
    for (const item of regressions) {
      const record = records.find(
        r => r.taskId === item.taskId && r.condition === item.condition && r.seed === item.seed,
      )
      const failed = record?.checks.filter(c => !c.ok).map(c => c.name).join('; ') ?? ''
      lines.push(`- ${item.taskId}, ${item.condition}, seed ${item.seed}: ${failed || 'no failing check recorded'}`)
    }
  }
  lines.push('')

  const invalid = records.filter(r => !r.valid)
  if (invalid.length) {
    lines.push('## Invalid runs (excluded from statistics)')
    lines.push('')
    for (const record of invalid) {
      lines.push(`- ${record.key}: ${literal(record.infraError ?? 'unknown')}`)
    }
    lines.push('')
  }

  lines.push('## Notes')
  lines.push('')
  lines.push('- Costs, turns and tokens are the values the CLI reported in its `--output-format json` result. Models without built-in or configured pricing are charged at the CLI\'s unknown-model estimate.')
  lines.push('- Samples are small. Treat intervals that cross zero as no detectable effect, and read the gains and regressions columns, not only the mean.')
  lines.push('- `stale` runs seed a memory that names a file or function that has since moved; failures there measure over-trust in recalled material.')
  lines.push('- Memory conditions differ from `off` in two ways: the memory content and the CLI\'s memory instructions in the system prompt. The `distractor` comparison separates the two.')
  lines.push('- Each run gets fresh memory. Runs with changed seeds are excluded from comparisons.')
  lines.push('')
  return lines.join('\n')
}
