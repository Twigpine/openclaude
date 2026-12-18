import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { truncateEntrypointContent } from '../../src/memdir/memdir.js'
import { parseMemoryType } from '../../src/memdir/memoryTypes.js'
import { scanMemoryFiles } from '../../src/memdir/memoryScan.js'
import { parseFrontmatter } from '../../src/utils/frontmatterParser.js'
import { MEMORY_INDEX_NAME, memoryFileName, seedBytes, seedProblems } from './memoryFormat.js'
import type { MemorySeed } from './types.js'

/** One MEMORY.md entry: `- [Title](file.md)`, optionally ` — hook`. */
const INDEX_LINE = /^- \[([^\]\n]+)\]\(([^()\s]+)\)(?: — .*)?$/

export type SeedValidation = {
  ok: boolean
  problems: string[]
  entries: number
  bytes: number
}

/**
 * Validate a written memory directory with the repository's own parsers:
 * frontmatter parsing, memory-type parsing, the directory scanner used for
 * recall, and the MEMORY.md truncation applied before it reaches the prompt.
 */
export async function validateMemoryDir(
  memoryDir: string,
  seed: MemorySeed,
): Promise<SeedValidation> {
  const result = (problems: string[]): SeedValidation => ({
    ok: problems.length === 0,
    problems,
    entries: seed.entries.length,
    bytes: seedBytes(seed),
  })
  // An invalid seed is never written, so there are no files to read.
  const invalid = seedProblems(seed)
  if (invalid.length) return result(invalid)

  const problems: string[] = []
  for (const entry of seed.entries) {
    const raw = readFileSync(join(memoryDir, memoryFileName(entry)), 'utf8')
    const { frontmatter, content } = parseFrontmatter(raw, memoryFileName(entry))
    if (frontmatter.name !== entry.name) {
      problems.push(`${entry.name}: frontmatter name did not parse`)
    }
    if (frontmatter.description !== entry.description) {
      problems.push(`${entry.name}: frontmatter description did not parse`)
    }
    if (parseMemoryType(frontmatter.type) !== entry.type) {
      problems.push(`${entry.name}: frontmatter type did not parse`)
    }
    if (!content.trim()) {
      problems.push(`${entry.name}: empty body`)
    }
  }

  const headers = await scanMemoryFiles(memoryDir, new AbortController().signal)
  for (const entry of seed.entries) {
    const header = headers.find(h => h.filename === memoryFileName(entry))
    if (!header) {
      problems.push(`${entry.name}: not found by scanMemoryFiles`)
    } else if (header.description !== entry.description || header.type !== entry.type) {
      problems.push(`${entry.name}: scanMemoryFiles read a different header`)
    }
  }
  if (headers.length !== seed.entries.length) {
    problems.push(
      `scanMemoryFiles found ${headers.length} files, expected ${seed.entries.length}`,
    )
  }

  const index = readFileSync(join(memoryDir, MEMORY_INDEX_NAME), 'utf8')
  if (parseFrontmatter(index).content !== index) {
    problems.push('MEMORY.md must not have frontmatter')
  }
  const truncation = truncateEntrypointContent(index)
  if (truncation.wasLineTruncated || truncation.wasByteTruncated) {
    problems.push('MEMORY.md would be truncated before reaching the prompt')
  }
  // Check the links the index actually holds, one entry per line.
  const links = new Map<string, string>()
  for (const line of index.split('\n')) {
    const match = INDEX_LINE.exec(line)
    if (match) links.set(match[2]!, match[1]!)
  }
  for (const entry of seed.entries) {
    const title = links.get(memoryFileName(entry))
    if (title === undefined) {
      problems.push(`${entry.name}: no MEMORY.md line links to ${memoryFileName(entry)}`)
    } else if (title !== entry.title) {
      problems.push(`${entry.name}: MEMORY.md link title is ${JSON.stringify(title)}`)
    }
  }

  return result(problems)
}
