import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileInRange } from '../readFileInRange.js'

const directories: string[] = []
const chunkBytes = 512 * 1024
// Cross the reader's 10 MiB fast-path threshold with unselected lines.
const streamingTail = '\n' + 'tail\n'.repeat(2 * 1024 * 1024)

afterEach(async () => {
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function readFixture(content: string, offset: number, budget: number) {
  const dir = await mkdtemp(join(tmpdir(), 'openclaude-crlf-budget-'))
  directories.push(dir)
  const path = join(dir, 'input.txt')
  await writeFile(path, content)
  return readFileInRange(path, offset, 1, budget, undefined, { truncateOnByteLimit: true })
}

describe('readFileInRange CRLF byte budgets', () => {
  for (const [label, prefix, character] of [
    ['ASCII', '', 'a'],
    ['UTF-8', '', '界'],
    ['offset range', 'skip\n', 'a'],
  ] as const) {
    test(`retains a fitting ${label} line when CR and LF straddle chunks`, async () => {
      const lineBytes = chunkBytes - Buffer.byteLength(prefix) - 1
      const repeatedBytes = Buffer.byteLength(character)
      const line = character.repeat(Math.floor(lineBytes / repeatedBytes)) + 'a'.repeat(lineBytes % repeatedBytes)
      const offset = prefix ? 1 : 0
      // The first chunk ends in CR; LF is the first byte of the next chunk.
      const fast = await readFixture(prefix + line + '\r\n', offset, lineBytes)
      const streamed = await readFixture(prefix + line + '\r\n' + streamingTail, offset, lineBytes)
      for (const result of [fast, streamed]) {
        expect(result.content).toBe(line)
        expect(result.lineCount).toBe(1)
        expect(result.readBytes).toBe(lineBytes)
        expect(result.truncatedByBytes ?? false).toBe(false)
      }
    })
  }

  test('still rejects an oversized completed CRLF line', async () => {
    const line = 'a'.repeat(chunkBytes - 1)
    const result = await readFixture(line + '\r\n' + streamingTail, 0, line.length - 1)
    expect(result.content).toBe('')
    expect(result.truncatedByBytes).toBe(true)
  })

  test('counts a pending CR when it becomes part of the line content', async () => {
    const line = 'a'.repeat(chunkBytes - 1)
    const result = await readFixture(line + '\rx\n' + streamingTail, 0, line.length)
    expect(result.content).toBe('')
    expect(result.truncatedByBytes).toBe(true)
  })

  test('retains an LF-only line at the byte limit', async () => {
    const line = 'a'.repeat(chunkBytes - 1)
    const result = await readFixture(line + '\n' + streamingTail, 0, line.length)
    expect(result.content).toBe(line)
    expect(result.truncatedByBytes ?? false).toBe(false)
  })
})
