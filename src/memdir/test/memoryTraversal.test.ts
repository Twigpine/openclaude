import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { scanMemoryFiles } from '.././memoryScan.js'
import { classifyMemoryEntry, type MemoryDirEntry } from '.././memoryTraversal.js'
import { clearAllIndices, initMemdirIndex, searchMemdirIndex } from '.././vectorIndex.js'

describe('classifyMemoryEntry', () => {
  function entry(name: string, kind: 'file' | 'directory' | 'symlink' | 'other'): MemoryDirEntry {
    return {
      name,
      isFile: () => kind === 'file',
      isDirectory: () => kind === 'directory',
      isSymbolicLink: () => kind === 'symlink',
    }
  }

  it('accepts only regular .md files as memories', () => {
    expect(classifyMemoryEntry(entry('note.md', 'file'), 0)).toBe('memory-file')
    // A FIFO, socket or device named *.md: reading it from the index walker
    // could block, so it is never a memory.
    expect(classifyMemoryEntry(entry('pipe.md', 'other'), 0)).toBe('skip')
    expect(classifyMemoryEntry(entry('note.txt', 'file'), 0)).toBe('skip')
    expect(classifyMemoryEntry(entry('MEMORY.md', 'file'), 0)).toBe('skip')
    expect(classifyMemoryEntry(entry('.draft.md', 'file'), 0)).toBe('skip')
  })

  it('never follows symlinks to files or directories', () => {
    expect(classifyMemoryEntry(entry('linked.md', 'symlink'), 0)).toBe('skip')
    expect(classifyMemoryEntry(entry('linked-dir', 'symlink'), 0)).toBe('skip')
  })

  it('enters directories within the depth limit, and only .facts among dot-directories', () => {
    expect(classifyMemoryEntry(entry('team', 'directory'), 0)).toBe('directory')
    expect(classifyMemoryEntry(entry('two', 'directory'), 1)).toBe('directory')
    expect(classifyMemoryEntry(entry('three', 'directory'), 2)).toBe('skip')
    expect(classifyMemoryEntry(entry('.facts', 'directory'), 0)).toBe('directory')
    expect(classifyMemoryEntry(entry('.git', 'directory'), 0)).toBe('skip')
  })
})

describe('traversal rules shared by memoryScan and vectorIndex', () => {
  let memDir: string

  beforeEach(() => {
    memDir = mkdtempSync(join(tmpdir(), 'memory-traversal-test-'))
    clearAllIndices()
  })

  afterEach(() => {
    clearAllIndices()
    rmSync(memDir, { recursive: true, force: true })
  })

  function writeNested(relPath: string, token: string) {
    const fullPath = join(memDir, relPath)
    mkdirSync(join(fullPath, '..'), { recursive: true })
    writeFileSync(fullPath, `---\ntitle: ${token}\ntype: reference\ndescription: nested\n---\n\n${token}`, 'utf-8')
  }

  async function indexedPaths(tokens: string[]): Promise<string[]> {
    const paths: string[] = []
    for (const token of tokens) {
      const results = await searchMemdirIndex(token, memDir)
      paths.push(...results.filter(r => r.content.includes(token)).map(r => r.path))
    }
    return paths.sort()
  }

  it('does not index files below the shared depth limit', async () => {
    writeNested(join('one', 'two', 'two.md'), 'DEPTHTWOTOKEN')
    writeNested(join('one', 'two', 'three', 'three.md'), 'DEPTHTHREETOKEN')

    await initMemdirIndex(memDir)

    expect(await indexedPaths(['DEPTHTWOTOKEN', 'DEPTHTHREETOKEN'])).toEqual([
      join('one', 'two', 'two.md'),
    ])
  })

  it('indexes the same files that scanMemoryFiles lists', async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), 'memory-traversal-outside-'))
    try {
      const tokens = [
        'ROOTTOKEN',
        'TEAMTOKEN',
        'FACTSTOKEN',
        'DEEPOKTOKEN',
        'TOODEEPTOKEN',
        'HIDDENDIRTOKEN',
        'DOTFILETOKEN',
        'LINKEDTOKEN',
      ]
      writeNested('root.md', 'ROOTTOKEN')
      writeNested(join('team', 'shared.md'), 'TEAMTOKEN')
      writeNested(join('.facts', 'fact-user.md'), 'FACTSTOKEN')
      writeNested(join('one', 'two', 'two.md'), 'DEEPOKTOKEN')
      writeNested(join('one', 'two', 'three', 'three.md'), 'TOODEEPTOKEN')
      writeNested(join('.hidden', 'hidden.md'), 'HIDDENDIRTOKEN')
      writeNested('.draft.md', 'DOTFILETOKEN')
      writeFileSync(join(outsideDir, 'outside.md'), '---\ntitle: LINKEDTOKEN\ntype: reference\ndescription: outside\n---\n\nLINKEDTOKEN', 'utf-8')
      try {
        symlinkSync(join(outsideDir, 'outside.md'), join(memDir, 'linked.md'), 'file')
      } catch {
        // Symlinks unavailable (e.g. unprivileged Windows) — the rest still applies.
      }

      const expected = [
        join('.facts', 'fact-user.md'),
        join('one', 'two', 'two.md'),
        'root.md',
        join('team', 'shared.md'),
      ].sort()

      const scanned = await scanMemoryFiles(memDir, new AbortController().signal)
      expect(scanned.map(m => m.filename).sort()).toEqual(expected)

      await initMemdirIndex(memDir)
      expect(await indexedPaths(tokens)).toEqual(expected)
    } finally {
      rmSync(outsideDir, { recursive: true, force: true })
    }
  })
})
