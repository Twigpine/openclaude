import { lstatSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseYaml } from '../../src/utils/yaml.js'
import type { MemoryEntry, MemorySeed } from './types.js'

export const MEMORY_INDEX_NAME = 'MEMORY.md'

/**
 * Every seeded memory gets the same age, so relevant, stale and distractor
 * entries differ only in content. Older than one day on purpose: that is when
 * the CLI starts attaching its staleness caveat to memory reads.
 */
export const SEEDED_MEMORY_AGE_DAYS = 14

/** Entry names are file stems, so they stay plain kebab-case. */
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/

export function memoryFileName(entry: MemoryEntry): string {
  return `${entry.name}.md`
}

/**
 * Problems that make a seed unsafe or impossible to render: a name that is not
 * a plain file stem (e.g. `../notes`), a repeated name, or a title, hook or
 * description that would break its single line in MEMORY.md or the
 * frontmatter. Checked before anything is written.
 */
export function seedProblems(seed: MemorySeed): string[] {
  const problems: string[] = []
  const names = new Set<string>()
  for (const entry of seed.entries) {
    if (!NAME_PATTERN.test(entry.name)) {
      problems.push(`${JSON.stringify(entry.name)}: name must be kebab-case`)
    }
    if (names.has(entry.name)) problems.push(`${entry.name}: duplicate name`)
    names.add(entry.name)
    for (const field of ['title', 'hook', 'description'] as const) {
      if (!entry[field].trim() || /[\r\n]/.test(entry[field])) {
        problems.push(`${entry.name}: ${field} must be one non-empty line`)
      }
    }
    if (/[[\]]/.test(entry.title)) problems.push(`${entry.name}: title must not contain brackets`)
  }
  return problems
}

/**
 * Plain YAML scalars read naturally; quote any value YAML would misparse or
 * read as another type, such as `123`, `true` or `null`.
 */
function yamlScalar(value: string): string {
  if (/^[A-Za-z0-9][^:#\n"]*$/.test(value)) {
    try {
      if ((parseYaml(`value: ${value}`) as { value?: unknown }).value === value) return value
    } catch {
      // quote it
    }
  }
  return JSON.stringify(value)
}

/** Render one topic file in the memdir format: YAML frontmatter, then body. */
export function renderMemoryFile(entry: MemoryEntry): string {
  return [
    '---',
    `name: ${yamlScalar(entry.name)}`,
    `description: ${yamlScalar(entry.description)}`,
    `type: ${entry.type}`,
    '---',
    '',
    entry.body.trim(),
    '',
  ].join('\n')
}

/** Render the `MEMORY.md` index: one `- [Title](file.md) — hook` line per entry. */
export function renderMemoryIndex(seed: MemorySeed): string {
  return (
    seed.entries
      .map(entry => `- [${entry.title}](${memoryFileName(entry)}) — ${entry.hook}`)
      .join('\n') + '\n'
  )
}

/** Compare the complete directory, including additions, without following replacements. */
export function memoryMatchesSeed(dir: string, seed: MemorySeed): boolean {
  const matches = (name: string, content: string) => {
    const path = join(dir, name)
    const stat = lstatSync(path)
    return stat.isFile() && stat.size === Buffer.byteLength(content) && readFileSync(path, 'utf8') === content
  }
  try {
    return lstatSync(dir).isDirectory() &&
      readdirSync(dir).length === seed.entries.length + 1 &&
      matches(MEMORY_INDEX_NAME, renderMemoryIndex(seed)) &&
      seed.entries.every(entry => matches(memoryFileName(entry), renderMemoryFile(entry)))
  } catch {
    return false
  }
}

/** Total bytes an agent could load from the seed (index plus topic files). */
export function seedBytes(seed: MemorySeed): number {
  let total = Buffer.byteLength(renderMemoryIndex(seed))
  for (const entry of seed.entries) {
    total += Buffer.byteLength(renderMemoryFile(entry))
  }
  return total
}

/**
 * Write a seed into `memoryDir` and backdate every file by `ageDays`. The
 * seed is validated first, so an invalid seed writes nothing.
 */
export function writeMemoryDir(
  memoryDir: string,
  seed: MemorySeed,
  options: { now?: number; ageDays?: number } = {},
): void {
  const problems = seedProblems(seed)
  if (problems.length) throw new Error(`Invalid memory seed: ${problems.join('; ')}`)
  mkdirSync(memoryDir, { recursive: true })
  const ageDays = options.ageDays ?? SEEDED_MEMORY_AGE_DAYS
  const mtime = new Date((options.now ?? Date.now()) - ageDays * 86_400_000)
  const paths: string[] = []
  for (const entry of seed.entries) {
    const path = join(memoryDir, memoryFileName(entry))
    writeFileSync(path, renderMemoryFile(entry))
    paths.push(path)
  }
  const indexPath = join(memoryDir, MEMORY_INDEX_NAME)
  writeFileSync(indexPath, renderMemoryIndex(seed))
  paths.push(indexPath)
  for (const path of paths) {
    utimesSync(path, mtime, mtime)
  }
}
