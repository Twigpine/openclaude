import assert from 'node:assert/strict'
import * as fs from 'fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spyOn } from 'bun:test'
import { setProjectRoot } from '../../bootstrap/state.js'
import { setClaudeConfigHomeDirForTesting } from '../envUtils.js'
import { getToolResultsDir, getToolResultPath, persistToolResult, processPreMappedToolResultBlock } from '../toolResultStorage.js'
import { snapshotEnv } from '../../test/envSnapshot.js'
import * as tokenEstimation from '../../services/tokenEstimation.js'

const mode = process.argv[2]
const root = await fs.mkdtemp(join(tmpdir(), 'openclaude-spill-atomic-'))
setClaudeConfigHomeDirForTesting(root)
setProjectRoot(join(root, 'workspace'))
const content = '完整 output\n'.repeat(1000)
const writeFile = fs.writeFile
let releaseWrite: () => void = () => {}
let pendingWrite: Promise<unknown> | undefined
let restoreWrite: () => void = () => {}
const fallbackLink = mode === 'no-direct-fallback-write' || mode === 'concurrent-fallback'
  ? spyOn(fs, 'link').mockRejectedValue(
      Object.assign(new Error('link denied'), { code: 'EOPNOTSUPP' }),
    )
  : undefined

try {
  if (mode === 'unsupported-link-mcp' || mode === 'io-error-mcp') {
    const restoreEnv = snapshotEnv([
      'ENABLE_MCP_LARGE_OUTPUT_FILES', 'MAX_MCP_OUTPUT_TOKENS', 'OPENCLAUDE_TEST_FIXTURES_ROOT',
    ], { clear: true })
    process.env.MAX_MCP_OUTPUT_TOKENS = '25000'
    process.env.OPENCLAUDE_TEST_FIXTURES_ROOT = root
    // The token-count API is outside this persistence regression's boundary.
    const countSpy = spyOn(tokenEstimation, 'countMessagesTokensWithAPI').mockResolvedValue(1_000_000)
    const linkSpy = spyOn(fs, 'link').mockRejectedValue(
      Object.assign(new Error('injected link failure'), { code: mode === 'io-error-mcp' ? 'EIO' : 'EOPNOTSUPP' }),
    )
    try {
      const { processMCPResult } = await import('../../services/mcp/client.js')
      const output = 'MCP_OUTPUT_HEAD\n' + 'actual output word '.repeat(100_000) + '\nMCP_OUTPUT_TAIL'
      const fallback = await processMCPResult({ content: [{ type: 'text', text: output }] }, 'output', 'fixture')
      assert(countSpy.mock.calls.length > 0)
      assert.equal(typeof fallback, 'string')
      assert(typeof fallback === 'string')
      assert(Buffer.byteLength(fallback) < 16_000, 'fallback must remain bounded')
      if (mode === 'io-error-mcp') {
        assert(fallback.includes('MCP_OUTPUT_HEAD'), 'persistence failure must retain output inline')
        assert(fallback.includes('MCP_OUTPUT_TAIL'), 'retain the tail with a bounded preview')
        assert(fallback.includes('Failed to save output'))
        assert.deepEqual(await fs.readdir(getToolResultsDir()), [], 'failed publication leaves no partial spill')
      } else {
        assert(fallback.includes('Output has been saved to'))
        const files = await fs.readdir(getToolResultsDir())
        assert.equal(files.length, 1)
        const stored = JSON.parse(await fs.readFile(join(getToolResultsDir(), files[0]!), 'utf8'))
        assert.equal(stored[0].text, output, 'unsupported links must retain the complete MCP spill')
      }
    } finally {
      linkSpy.mockRestore()
      countSpy.mockRestore()
      restoreEnv()
    }
  } else if (mode?.startsWith('unsupported-')) {
    const code = mode.slice('unsupported-'.length)
    const linkSpy = spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('unsupported hard links'), { code }))
    try {
      const large = 'large grep result\n'.repeat(25_000)
      const result = await processPreMappedToolResultBlock({ type: 'tool_result', tool_use_id: 'unsupported-spill', content: large }, 'Grep', 100)
      assert(typeof result.content === 'string')
      assert(result.content.length < 16_000, 'the normal tool budget must still replace oversized output')
      assert.equal(await fs.readFile(getToolResultPath('unsupported-spill', false), 'utf8'), large)
      assert.deepEqual(await fs.readdir(getToolResultsDir()), ['unsupported-spill.txt'])
    } finally {
      linkSpy.mockRestore()
    }
  } else if (mode === 'no-direct-final-write' || mode === 'no-direct-fallback-write') {
    const finalPath = getToolResultPath('exclusive-publish', false)
    const writes: string[] = []
    const spy = spyOn(fs, 'writeFile').mockImplementation(async (path, data, options) => {
      writes.push(String(path))
      return writeFile(path, data, options)
    })
    try {
      const result = await persistToolResult(content, 'exclusive-publish')
      assert(!('error' in result))
      assert.equal(await fs.readFile(finalPath, 'utf8'), content)
      if (fallbackLink) assert.equal(fallbackLink.mock.calls.length, 1)
      assert(!writes.includes(finalPath), 'the final path must never be published with a direct write')
    } finally {
      spy.mockRestore()
    }
  } else if (mode === 'partial-failure' || mode === 'concurrent' || mode === 'concurrent-fallback') {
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
      if (fallbackLink) assert.equal(fallbackLink.mock.calls.length, 2)
      assert.equal(await fs.readFile(second.filepath, 'utf8'), content)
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
  fallbackLink?.mockRestore()
  await fs.rm(root, { recursive: true, force: true })
}
