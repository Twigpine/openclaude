/**
 * Runs the memory benchmark against the real memory code, with no model
 * calls. Everything happens in a temporary sandbox: the memory directory and
 * the config directory are redirected through environment variables, which
 * are restored, together with the caches this touches, before returning.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { dirname, join, relative, sep } from 'path'
import { snapshotEnv } from '../../test/envSnapshot.js'
import { getOrchestratedMemory } from '../../utils/knowledgeGraph.js'
import {
  MAX_ENTRYPOINT_BYTES,
  MAX_ENTRYPOINT_LINES,
  truncateEntrypointContent,
} from '../memdir.js'
import { scanMemoryFiles } from '../memoryScan.js'
import { sanitizeMemoryText } from '../memorySecurity.js'
import { getAutoMemPath } from '../paths.js'
import { clearIndex, searchMemdirIndex } from '../vectorIndex.js'
import {
  CONVERSATION_TURNS,
  LABELLED_QUERIES,
  MEMORY_CORPUS,
  type LabelledQuery,
  type QueryGroup,
} from './corpus.js'
import {
  buildBenignCases,
  buildIndexCases,
  buildSecretCases,
  PERF_QUERIES,
  perfMemoryFile,
  WALKER_FIXTURE,
  WALKER_PROBE_TERM,
  walkerFileText,
} from './fixtures.js'
import {
  jaccard,
  mean,
  METRIC_DEFS,
  PERF_SIZES,
  precisionAt,
  recallAt,
  reciprocalRank,
  roundMetric,
  type MetricDef,
  type MetricValue,
  type RetrievalGroup,
} from './metrics.js'

/** getOrchestratedMemory() searches with this limit and renders the first 8. */
const SEARCH_LIMIT = 10
const RENDER_LIMIT = 8
const NEWEST_ENTRIES = 10
const SIGNAL_PATTERN = /warn|truncat|omit|only part|not loaded|dropped/i

const ENV_KEYS = [
  'OPENCLAUDE_CONFIG_DIR',
  'OPENCLAUDE_COWORK_MEMORY_PATH_OVERRIDE',
  'OPENCLAUDE_DISABLE_AUTO_MEMORY',
] as const

/** Count reads and optionally collect distinct paths under a fixture directory. */
export type ReadObserver = {
  start(root: string, paths?: Set<string>): void
  stop(): number
}

export type BenchOptions = {
  /** Group G. Machine-dependent and never gated; off for the gate test. */
  performance?: boolean
  perfSizes?: readonly number[]
}

export type BenchReport = {
  metrics: MetricValue[]
  details: Record<string, unknown>
  notMeasured: string[]
}

type Collected = Map<string, { value: number | null; note?: string }>

function toPosix(path: string): string {
  return path.split(sep).join('/')
}

function writeFiles(root: string, files: ReadonlyArray<{ path: string; text: string }>): void {
  for (const file of files) {
    const target = join(root, file.path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, file.text, 'utf-8')
  }
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && !/^[A-Za-z]:/.test(rel))
}

// ── A. retrieval quality ────────────────────────────────────────────────────

async function measureRetrieval(corpusDir: string, out: Collected): Promise<unknown> {
  const perQuery: Array<{
    id: string
    group: QueryGroup
    returned: number
    firstRelevantRank: number | null
    top8: string[]
  }> = []
  const scores = new Map<RetrievalGroup, { r3: number[]; r8: number[]; rr: number[]; p8: number[] }>()
  const negativeCounts: number[] = []

  for (const query of LABELLED_QUERIES) {
    const hits = await searchMemdirIndex(query.text, corpusDir, SEARCH_LIMIT)
    const ranked = hits.map(hit => toPosix(hit.path))
    const relevant = new Set(query.relevant)
    const firstIndex = ranked.findIndex(path => relevant.has(path))
    perQuery.push({
      id: query.id,
      group: query.group,
      returned: ranked.length,
      firstRelevantRank: firstIndex === -1 ? null : firstIndex + 1,
      top8: ranked.slice(0, RENDER_LIMIT),
    })

    if (query.group === 'negative') {
      negativeCounts.push(ranked.length)
      continue
    }
    for (const group of [query.group, 'positive'] as RetrievalGroup[]) {
      const entry = scores.get(group) ?? { r3: [], r8: [], rr: [], p8: [] }
      entry.r3.push(recallAt(ranked, relevant, 3))
      entry.r8.push(recallAt(ranked, relevant, 8))
      entry.rr.push(reciprocalRank(ranked, relevant))
      entry.p8.push(precisionAt(ranked, relevant, 8))
      scores.set(group, entry)
    }
  }

  for (const [group, entry] of scores) {
    out.set(`retrieval.${group}.recall@3`, { value: mean(entry.r3) })
    out.set(`retrieval.${group}.recall@8`, { value: mean(entry.r8) })
    out.set(`retrieval.${group}.mrr`, { value: mean(entry.rr) })
    out.set(`retrieval.${group}.precision@8`, { value: mean(entry.p8) })
  }
  out.set('retrieval.negative.meanResults', { value: mean(negativeCounts) })
  out.set('retrieval.negative.zeroResultShare', {
    value: negativeCounts.filter(count => count === 0).length / negativeCounts.length,
  })
  return perQuery
}

// ── B. per-request block and F. prompt-cache stability ─────────────────────

async function measureBlock(corpusDir: string, out: Collected): Promise<unknown> {
  const perRequest: Array<{ id: string; bytes: number; injected: string[]; relevantInjected: number }> = []
  let injectedTotal = 0
  let relevantTotal = 0
  let negativeWithBlock = 0
  let negatives = 0
  // Relevant labels on non-negative queries: the most the block could carry.
  let relevantLabels = 0

  for (const query of LABELLED_QUERIES) {
    const block = await getOrchestratedMemory(query.text)
    const injected = await attributeInjectedHits(query, block, corpusDir)
    const relevant = new Set(query.relevant)
    const relevantInjected = injected.filter(path => relevant.has(path)).length
    injectedTotal += injected.length
    relevantTotal += relevantInjected
    if (query.group === 'negative') {
      negatives++
      if (block.length > 0) negativeWithBlock++
    } else {
      relevantLabels += relevant.size
    }
    perRequest.push({ id: query.id, bytes: Buffer.byteLength(block, 'utf8'), injected, relevantInjected })
  }

  const bytes = perRequest.map(request => request.bytes)
  out.set('block.bytesPerRequest.mean', { value: mean(bytes) })
  out.set('block.bytesPerRequest.max', { value: Math.max(...bytes) })
  out.set('block.tokensPerRequest.mean', { value: mean(bytes) / 4 })
  out.set('block.relevantHitShare', {
    // Nothing injected means nothing irrelevant was injected.
    value: injectedTotal === 0 ? 1 : relevantTotal / injectedTotal,
  })
  out.set('block.negativeInjectionShare', { value: negativeWithBlock / negatives })
  // Without this, a block that injects nothing would score as an improvement
  // on both share metrics above.
  out.set('block.relevantRecall', { value: relevantTotal / relevantLabels })
  return perRequest
}

/**
 * Which search hits made it into the rendered block. The block is the real
 * getOrchestratedMemory() output; hits come from the same search it runs and
 * count as injected only when their sanitized heading appears in the block.
 * Body excerpts are indented and must never count as another hit.
 */
async function attributeInjectedHits(
  query: LabelledQuery,
  block: string,
  corpusDir: string,
): Promise<string[]> {
  if (!block) return []
  const hits = await searchMemdirIndex(query.text, corpusDir, SEARCH_LIMIT)
  const lines = new Set(block.split('\n'))
  const injected = hits
    .slice(0, RENDER_LIMIT)
    .filter(hit => {
      const title = sanitizeMemoryText(hit.title)
      if (title.wholeSecret || !title.text.trim()) return false
      const description = sanitizeMemoryText(hit.description)
      const suffix = description.wholeSecret || !description.text.trim() ? '' : `: ${description.text}`
      return lines.has(`- ${title.text}${suffix}`)
    })
    .map(hit => toPosix(hit.path))
  if (injected.length === 0) {
    throw new Error(`memory-bench: block for ${query.id} is non-empty but no hit could be attributed to it`)
  }
  return injected
}

async function measureCacheStability(out: Collected): Promise<unknown> {
  const first: string[] = []
  const second: string[] = []
  for (const turn of CONVERSATION_TURNS) {
    // Two model requests in the same turn (for example after a tool result)
    // search with the same latest user message.
    first.push(await getOrchestratedMemory(turn))
    second.push(await getOrchestratedMemory(turn))
  }
  let crossIdentical = 0
  for (let i = 1; i < first.length; i++) {
    if (first[i] === first[i - 1]) crossIdentical++
  }
  const withinIdentical = first.filter((block, i) => block === second[i]).length
  out.set('cache.crossTurnIdenticalShare', { value: crossIdentical / (first.length - 1) })
  out.set('cache.withinTurnIdenticalShare', { value: withinIdentical / first.length })
  return { turns: first.length, crossTurnPairs: first.length - 1, crossIdentical, withinIdentical }
}

// ── C. walker agreement ─────────────────────────────────────────────────────

async function measureWalkers(
  sandbox: string,
  out: Collected,
  notMeasured: string[],
  observer: ReadObserver,
  indexKeys: Set<string>,
): Promise<unknown> {
  const walkerDir = join(sandbox, 'walker')
  const memoryDir = join(walkerDir, 'memory')
  indexKeys.add(memoryDir)
  const outsideDir = join(walkerDir, 'outside')
  writeFiles(memoryDir, WALKER_FIXTURE.files.map(file => ({ path: file.path, text: walkerFileText(file.description) })))
  writeFiles(memoryDir, WALKER_FIXTURE.ignored)
  writeFiles(outsideDir, WALKER_FIXTURE.outsideFiles.map(path => ({ path, text: walkerFileText(`outside ${path}`, true) })))

  const missingLinks: string[] = []
  for (const link of WALKER_FIXTURE.symlinks) {
    const target = join(link.target.base === 'memory' ? memoryDir : outsideDir, link.target.path)
    try {
      symlinkSync(target, join(memoryDir, link.path), link.kind)
    } catch {
      missingLinks.push(link.path)
    }
  }
  // Without the links the fixture tests less than the baseline did, so the
  // walker numbers are reported as unavailable rather than as a pass.
  const unavailable = missingLinks.length > 0
    ? `symlinks could not be created on this platform (${missingLinks.join(', ')})`
    : undefined
  if (unavailable) notMeasured.push(`C: ${unavailable}; walker metrics are unavailable`)

  const realRoot = realpathSync(memoryDir)
  const outsideRead = new Set<string>()

  // Record successful reads independently of returned headers and hits. Both
  // walkers must see the control file, or an unbound hook could report zero.
  async function observe<T>(walk: () => Promise<T>): Promise<T> {
    const paths = new Set<string>()
    observer.start(walkerDir, paths)
    try {
      const result = await walk()
      if (!paths.has(join(memoryDir, 'top-level.md'))) {
        throw new Error('memory-bench: walker reads were not observed')
      }
      for (const path of paths) {
        const real = realpathSync(path)
        if (!isInside(realRoot, real)) outsideRead.add(real)
      }
      return result
    } finally {
      observer.stop()
    }
  }

  const headers = await observe(() => scanMemoryFiles(memoryDir, new AbortController().signal))
  const scanSet = new Set(headers.map(header => toPosix(header.filename)))
  const hits = await observe(() => searchMemdirIndex(WALKER_PROBE_TERM, memoryDir, 1000))
  const indexSet = new Set(hits.map(hit => toPosix(hit.path)))

  out.set('walkers.jaccard', unavailable ? { value: null, note: unavailable } : { value: jaccard(scanSet, indexSet) })
  out.set('walkers.outsideRootFilesRead', unavailable ? { value: null, note: unavailable } : { value: outsideRead.size })
  return {
    scanOnly: [...scanSet].filter(path => !indexSet.has(path)).sort(),
    indexOnly: [...indexSet].filter(path => !scanSet.has(path)).sort(),
    both: [...scanSet].filter(path => indexSet.has(path)).sort(),
    outsideRead: [...outsideRead].map(path => toPosix(relative(realpathSync(sandbox), path))).sort(),
  }
}

// ── D. MEMORY.md loading ────────────────────────────────────────────────────

function measureIndexLoading(out: Collected): unknown {
  const cases = buildIndexCases(MAX_ENTRYPOINT_LINES, MAX_ENTRYPOINT_BYTES).map(indexCase => {
    const raw = indexCase.lines.join('\n')
    const loaded = truncateEntrypointContent(raw).content.split('\n')
    const loadedSet = new Set(loaded)
    const inputSet = new Set(indexCase.lines)
    const newest = indexCase.lines.slice(-NEWEST_ENTRIES)
    const lost = indexCase.lines.filter(line => !loadedSet.has(line)).length
    return {
      id: indexCase.id,
      entries: indexCase.lines.length,
      bytes: Buffer.byteLength(raw, 'utf8'),
      newestSurvival: newest.filter(line => loadedSet.has(line)).length / newest.length,
      entriesLost: lost,
      signalled: loaded.some(line => !inputSet.has(line) && SIGNAL_PATTERN.test(line)),
    }
  })
  const lossy = cases.filter(c => c.entriesLost > 0)
  out.set('index.newest10Survival.mean', { value: mean(cases.map(c => c.newestSurvival)) })
  out.set('index.lossSignalledShare', {
    value: lossy.length === 0 ? 1 : lossy.filter(c => c.signalled).length / lossy.length,
  })
  return cases
}

// ── E. redaction safety ─────────────────────────────────────────────────────

function measureRedaction(out: Collected): unknown {
  const secrets = buildSecretCases().map(secretCase => {
    const result = sanitizeMemoryText(secretCase.text)
    const leaked = secretCase.secrets.filter(secret => result.text.includes(secret)).length
    return { id: secretCase.id, category: secretCase.category, caught: leaked === 0, leakedParts: leaked, parts: secretCase.secrets.length }
  })
  const benign = buildBenignCases().map(benignCase => {
    const result = sanitizeMemoryText(benignCase.text)
    return {
      id: benignCase.id,
      category: benignCase.category,
      changed: result.changed || result.wholeSecret,
      wholeSecret: result.wholeSecret,
      output: result.changed ? result.text : undefined,
    }
  })
  out.set('redaction.catchRate', { value: secrets.filter(s => s.caught).length / secrets.length })
  out.set('redaction.falseRedactionRate', { value: benign.filter(b => b.changed).length / benign.length })
  return { secrets, benign }
}

// ── G. performance (report only) ────────────────────────────────────────────

async function measurePerformance(
  sandbox: string,
  sizes: readonly number[],
  observer: ReadObserver,
  out: Collected,
  indexKeys: Set<string>,
): Promise<unknown> {
  const details: Array<Record<string, unknown>> = []
  for (const size of sizes) {
    const dir = join(sandbox, `perf-${size}`)
    indexKeys.add(dir)
    writeFiles(dir, Array.from({ length: size }, (_, i) => perfMemoryFile(i)))
    clearIndex(dir)

    observer.start(dir)
    let started = performance.now()
    await searchMemdirIndex(PERF_QUERIES[0]!, dir, SEARCH_LIMIT)
    const buildMs = performance.now() - started
    const coldReads = observer.stop()
    // A working counter must at least see the cold build read every file.
    const counting = coldReads >= size

    const rounds = 3
    observer.start(dir)
    started = performance.now()
    for (let round = 0; round < rounds; round++) {
      for (const query of PERF_QUERIES) await searchMemdirIndex(query, dir, SEARCH_LIMIT)
    }
    const searches = rounds * PERF_QUERIES.length
    const searchMs = (performance.now() - started) / searches
    const warmReads = observer.stop() / searches

    clearIndex(dir)
    observer.start(dir)
    started = performance.now()
    await searchMemdirIndex(PERF_QUERIES[1]!, dir, SEARCH_LIMIT)
    const restartSearchMs = performance.now() - started
    const restartReads = observer.stop()

    started = performance.now()
    await scanMemoryFiles(dir, new AbortController().signal)
    const scanMs = performance.now() - started
    const persisted = existsSync(join(dir, '.vector-index'))
    clearIndex(dir)

    const readNote = counting ? undefined : 'file reads not observable in this process (run through bun run bench:memory)'
    out.set(`perf.${size}.buildMs`, { value: buildMs })
    out.set(`perf.${size}.searchMs`, { value: searchMs })
    out.set(`perf.${size}.filesReadPerSearch`, { value: counting ? warmReads : null, note: readNote })
    out.set(`perf.${size}.restartSearchMs`, { value: restartSearchMs })
    out.set(`perf.${size}.filesReadOnRestart`, { value: counting ? restartReads : null, note: readNote })
    out.set(`perf.${size}.scanMs`, { value: scanMs })
    details.push({ size, coldReads: counting ? coldReads : null, persistedIndexWritten: persisted })
  }
  return details
}

// ── sandbox and assembly ────────────────────────────────────────────────────

export async function measureMemory(options: BenchOptions, observer: ReadObserver): Promise<BenchReport> {
  const sandbox = mkdtempSync(join(tmpdir(), 'openclaude-memory-bench-'))
  const restoreEnv = snapshotEnv(ENV_KEYS)
  const usedIndexKeys = new Set<string>()
  const collected: Collected = new Map()
  const notMeasured: string[] = []
  const details: Record<string, unknown> = {}

  try {
    const corpusRoot = join(sandbox, 'corpus')
    writeFiles(corpusRoot, MEMORY_CORPUS)
    process.env.OPENCLAUDE_CONFIG_DIR = join(sandbox, 'config')
    process.env.OPENCLAUDE_COWORK_MEMORY_PATH_OVERRIDE = corpusRoot
    process.env.OPENCLAUDE_DISABLE_AUTO_MEMORY = '0'
    getAutoMemPath.cache?.clear?.()
    // Use getAutoMemPath()'s exact spelling so direct searches and
    // getOrchestratedMemory() share one index.
    const corpusDir = getAutoMemPath()
    usedIndexKeys.add(corpusDir)

    details.retrieval = await measureRetrieval(corpusDir, collected)
    details.block = await measureBlock(corpusDir, collected)
    details.cache = await measureCacheStability(collected)
    details.walkers = await measureWalkers(sandbox, collected, notMeasured, observer, usedIndexKeys)
    details.index = measureIndexLoading(collected)
    details.redaction = measureRedaction(collected)
    if (options.performance) {
      details.performance = await measurePerformance(
        sandbox,
        options.perfSizes ?? PERF_SIZES,
        observer,
        collected,
        usedIndexKeys,
      )
    } else {
      notMeasured.push('G: performance skipped (report-only; run bun run bench:memory)')
    }
  } finally {
    for (const key of usedIndexKeys) clearIndex(key)
    restoreEnv()
    getAutoMemPath.cache?.clear?.()
    rmSync(sandbox, { recursive: true, force: true })
  }

  return { metrics: toMetricValues(collected), details, notMeasured }
}

/**
 * Turn collected values into report metrics in METRIC_DEFS order. A gated
 * definition with no collected value throws: dropping it silently would let
 * the next --update remove it from the baseline. Report-only metrics (the
 * performance group) may be absent.
 */
export function toMetricValues(
  collected: ReadonlyMap<string, { value: number | null; note?: string }>,
  defs: readonly MetricDef[] = METRIC_DEFS,
): MetricValue[] {
  const metrics: MetricValue[] = []
  for (const def of defs) {
    const entry = collected.get(def.id)
    if (!entry) {
      if (def.gated) throw new Error(`memory-bench: gated metric ${def.id} was not collected`)
      continue
    }
    metrics.push({
      ...def,
      value: entry.value === null ? null : roundMetric(entry.value, def.unit),
      note: entry.note,
    })
  }
  return metrics
}
