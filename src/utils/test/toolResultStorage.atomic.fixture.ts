import assert from 'node:assert/strict'
import * as fs from 'fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spyOn } from 'bun:test'
import { setProjectRoot } from '../../bootstrap/state.js'
import { setClaudeConfigHomeDirForTesting } from '../envUtils.js'
import { getToolResultsDir, persistToolResult } from '../toolResultStorage.js'

const mode = process.argv[2]
const root = await fs.mkdtemp(join(tmpdir(), 'openclaude-spill-atomic-'))
setClaudeConfigHomeDirForTesting(root)
setProjectRoot(join(root, 'workspace'))
const content = '完整 output\n'.repeat(1000)
const writeFile = fs.writeFile
let releaseWrite: () => void = () => {}
let pendingWrite: Promise<unknown> | undefined
let restoreWrite: () => void = () => {}

try {
  if (mode === 'partial-failure' || mode === 'concurrent') {
    let notifyPartial!: () => void
    const partialWritten = new Promise<void>(resolve => { notifyPartial = resolve })
    const continueWrite = new Promise<void>(resolve => { releaseWrite = resolve })
    let first = true
    const spy = spyOn(fs, 'writeFile').mockImplementation(async (path, data, options) => {
      if (!first || typeof data !== 'string') return writeFile(path, data, options)
      first = false
      await writeFile(path, data.slice(0, 12), options)
      notifyPartial()
      if (mode === 'partial-failure') {
        throw Object.assign(new Error('injected partial write failure'), { code: 'EIO' })
      }
      await continueWrite
      await fs.appendFile(path, data.slice(12))
    })
    restoreWrite = () => { spy.mockRestore() }
    const firstWrite = persistToolResult(content, 'atomic-spill')
    pendingWrite = firstWrite
    await partialWritten

    if (mode === 'partial-failure') {
      const failed = await firstWrite
      assert('error' in failed)
      assert.deepEqual(await fs.readdir(getToolResultsDir()), [], 'failed writes must leave no reusable spill')
      restoreWrite()
      const retry = await persistToolResult(content, 'atomic-spill')
      assert(!('error' in retry))
      assert.equal(await fs.readFile(retry.filepath, 'utf8'), content)
    } else {
      // The second call finishes while the first has only written a prefix.
      // A returned spill path must already point to complete content.
      const second = await persistToolResult(content, 'atomic-spill')
      assert(!('error' in second))
      assert.equal(await fs.readFile(second.filepath, 'utf8'), content)
      releaseWrite()
      const completed = await firstWrite
      assert(!('error' in completed))
      assert.deepEqual(completed, second)
      assert.deepEqual(await fs.readdir(getToolResultsDir()), ['atomic-spill.txt'])
    }
  } else {
    const input = mode === 'json' ? [{ type: 'text' as const, text: content }] : content
    const expected = typeof input === 'string' ? input : JSON.stringify(input, null, 2)
    const first = await persistToolResult(input, 'complete-spill')
    assert(!('error' in first))
    assert.equal(await fs.readFile(first.filepath, 'utf8'), expected)
    const original = await fs.stat(first.filepath)
    const replay = await persistToolResult(input, 'complete-spill')
    assert.deepEqual(replay, first)
    const after = await fs.stat(first.filepath)
    assert.equal(after.ino, original.ino, 'replay must retain the published file')
    assert.equal(after.mtimeMs, original.mtimeMs)
    assert.deepEqual(await fs.readdir(getToolResultsDir()), [`complete-spill.${mode === 'json' ? 'json' : 'txt'}`])
  }
  console.log('ok')
} finally {
  releaseWrite()
  await pendingWrite
  restoreWrite()
  await fs.rm(root, { recursive: true, force: true })
}
