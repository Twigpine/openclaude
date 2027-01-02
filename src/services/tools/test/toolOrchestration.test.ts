import { afterEach, expect, test } from 'bun:test'
import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs'
import { BashTool } from '../../../tools/BashTool/BashTool.js'
import { _test } from '../toolOrchestration.js'

const concurrencyEnv = 'OPENCLAUDE_MAX_TOOL_USE_CONCURRENCY'
const originalConcurrencyEnv = process.env[concurrencyEnv]

afterEach(() => {
  if (originalConcurrencyEnv === undefined) delete process.env[concurrencyEnv]
  else process.env[concurrencyEnv] = originalConcurrencyEnv
})

function bashToolUse(id: string, command: string): ToolUseBlock {
  return {
    type: 'tool_use',
    id,
    name: 'Bash',
    input: { command },
  } as ToolUseBlock
}

test('Bash commands with shell parser limitations are serialized', () => {
  const batches = _test.partitionToolCalls(
    [
      bashToolUse('read-1', 'pwd'),
      bashToolUse('unparseable-1', 'echo ${value + 1}'),
      bashToolUse('read-2', 'pwd'),
    ],
    {
      options: {
        tools: [BashTool],
      },
    },
  )

  expect(batches).toEqual([
    {
      isConcurrencySafe: true,
      blocks: [expect.objectContaining({ id: 'read-1' })],
    },
    {
      isConcurrencySafe: false,
      blocks: [expect.objectContaining({ id: 'unparseable-1' })],
    },
    {
      isConcurrencySafe: true,
      blocks: [expect.objectContaining({ id: 'read-2' })],
    },
  ])
})

test.each([
  [undefined, 10],
  ['', 10],
  ['0', 10],
  ['-1', 10],
  ['not-a-number', 10],
  ['4abc', 10],
  ['3.9', 10],
  ['1e3', 10],
  [String(Number.MAX_SAFE_INTEGER + 1), 10],
  ['4', 4],
])('uses a safe tool concurrency for %j', (configured, expected) => {
  if (configured === undefined) delete process.env[concurrencyEnv]
  else process.env[concurrencyEnv] = configured

  expect(_test.getMaxToolUseConcurrency()).toBe(expected)
})
