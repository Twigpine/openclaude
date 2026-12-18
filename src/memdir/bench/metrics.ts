/**
 * Metric definitions and the small amount of math the memory benchmark needs.
 * Every metric states its direction and whether the baseline gate checks it.
 */

export type Direction = 'higher' | 'lower'
export type MetricUnit = 'ratio' | 'count' | 'bytes' | 'tokens' | 'ms' | 'files'
export type MetricGroup = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G'

export type MetricDef = {
  id: string
  group: MetricGroup
  title: string
  direction: Direction
  gated: boolean
  unit: MetricUnit
}

export type MetricValue = MetricDef & {
  /** null when the metric could not be measured in this run. */
  value: number | null
  note?: string
}

export const RETRIEVAL_GROUPS = ['exact', 'name-only', 'natural', 'code', 'positive'] as const
export type RetrievalGroup = (typeof RETRIEVAL_GROUPS)[number]

function retrievalDefs(group: RetrievalGroup): MetricDef[] {
  const label = group === 'positive' ? 'all positive queries' : `${group} queries`
  return [
    { id: `retrieval.${group}.recall@3`, group: 'A', title: `Recall@3, ${label}`, direction: 'higher', gated: true, unit: 'ratio' },
    { id: `retrieval.${group}.recall@8`, group: 'A', title: `Recall@8, ${label}`, direction: 'higher', gated: true, unit: 'ratio' },
    { id: `retrieval.${group}.mrr`, group: 'A', title: `MRR, ${label}`, direction: 'higher', gated: true, unit: 'ratio' },
    { id: `retrieval.${group}.precision@8`, group: 'A', title: `Precision@8 (relevant / returned), ${label}`, direction: 'higher', gated: true, unit: 'ratio' },
  ]
}

export const PERF_SIZES = [50, 200, 1000] as const

function perfDefs(size: number): MetricDef[] {
  return [
    { id: `perf.${size}.buildMs`, group: 'G', title: `Cold index build + first search, ${size} files`, direction: 'lower', gated: false, unit: 'ms' },
    { id: `perf.${size}.searchMs`, group: 'G', title: `Warm search, ${size} files`, direction: 'lower', gated: false, unit: 'ms' },
    { id: `perf.${size}.filesReadPerSearch`, group: 'G', title: `Files read or hashed per warm search, ${size} files`, direction: 'lower', gated: false, unit: 'files' },
    { id: `perf.${size}.restartSearchMs`, group: 'G', title: `First search after an in-process restart, ${size} files`, direction: 'lower', gated: false, unit: 'ms' },
    { id: `perf.${size}.filesReadOnRestart`, group: 'G', title: `Files read on the first search after a restart, ${size} files`, direction: 'lower', gated: false, unit: 'files' },
    { id: `perf.${size}.scanMs`, group: 'G', title: `scanMemoryFiles, ${size} files`, direction: 'lower', gated: false, unit: 'ms' },
  ]
}

export const METRIC_DEFS: readonly MetricDef[] = [
  ...RETRIEVAL_GROUPS.flatMap(retrievalDefs),
  { id: 'retrieval.negative.meanResults', group: 'A', title: 'Mean results returned for negative queries', direction: 'lower', gated: true, unit: 'count' },
  { id: 'retrieval.negative.zeroResultShare', group: 'A', title: 'Share of negative queries with zero results', direction: 'higher', gated: true, unit: 'ratio' },

  { id: 'block.bytesPerRequest.mean', group: 'B', title: 'Per-request memory block, mean bytes', direction: 'lower', gated: false, unit: 'bytes' },
  { id: 'block.bytesPerRequest.max', group: 'B', title: 'Per-request memory block, max bytes', direction: 'lower', gated: false, unit: 'bytes' },
  { id: 'block.tokensPerRequest.mean', group: 'B', title: 'Per-request memory block, mean approx tokens (bytes/4)', direction: 'lower', gated: false, unit: 'tokens' },
  { id: 'block.relevantHitShare', group: 'B', title: 'Share of injected hits that are relevant', direction: 'higher', gated: true, unit: 'ratio' },
  { id: 'block.negativeInjectionShare', group: 'B', title: 'Share of negative requests that inject a block', direction: 'lower', gated: true, unit: 'ratio' },
  { id: 'block.relevantRecall', group: 'B', title: 'Share of relevant memories (non-negative queries) that reach the block', direction: 'higher', gated: true, unit: 'ratio' },

  { id: 'walkers.jaccard', group: 'C', title: 'scanMemoryFiles vs index file-set agreement (Jaccard)', direction: 'higher', gated: true, unit: 'ratio' },
  { id: 'walkers.outsideRootFilesRead', group: 'C', title: 'Files outside the memory root read by either walker', direction: 'lower', gated: true, unit: 'count' },

  { id: 'index.newest10Survival.mean', group: 'D', title: 'MEMORY.md: share of the newest 10 entries loaded (mean over cases)', direction: 'higher', gated: true, unit: 'ratio' },
  { id: 'index.lossSignalledShare', group: 'D', title: 'MEMORY.md: share of lossy loads that tell the model', direction: 'higher', gated: true, unit: 'ratio' },

  { id: 'redaction.catchRate', group: 'E', title: 'Secret shapes fully redacted', direction: 'higher', gated: true, unit: 'ratio' },
  { id: 'redaction.falseRedactionRate', group: 'E', title: 'Benign texts changed by redaction', direction: 'lower', gated: true, unit: 'ratio' },

  { id: 'cache.crossTurnIdenticalShare', group: 'F', title: 'Memory block byte-identical across consecutive turns', direction: 'higher', gated: true, unit: 'ratio' },
  { id: 'cache.withinTurnIdenticalShare', group: 'F', title: 'Memory block byte-identical across requests in one turn', direction: 'higher', gated: true, unit: 'ratio' },

  ...PERF_SIZES.flatMap(perfDefs),
]

/** Gated values are compared after rounding, so float noise cannot fail a run. */
export function roundMetric(value: number, unit: MetricUnit): number {
  const places = unit === 'ms' ? 2 : 4
  const factor = 10 ** places
  return Math.round(value * factor) / factor
}

export function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, v) => sum + v, 0) / values.length
}

export function recallAt(ranked: readonly string[], relevant: ReadonlySet<string>, k: number): number {
  if (relevant.size === 0) return 0
  return ranked.slice(0, k).filter(path => relevant.has(path)).length / relevant.size
}

export function reciprocalRank(ranked: readonly string[], relevant: ReadonlySet<string>): number {
  const index = ranked.findIndex(path => relevant.has(path))
  return index === -1 ? 0 : 1 / (index + 1)
}

/** Relevant hits in the top k divided by hits returned in the top k (0 when none). */
export function precisionAt(ranked: readonly string[], relevant: ReadonlySet<string>, k: number): number {
  const top = ranked.slice(0, k)
  return top.length === 0 ? 0 : top.filter(path => relevant.has(path)).length / top.length
}

export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  const union = new Set([...a, ...b])
  if (union.size === 0) return 1
  let shared = 0
  for (const item of a) if (b.has(item)) shared++
  return shared / union.size
}
