import assert from 'node:assert/strict'
import test from 'node:test'
import { getMcpServerConnectionBatchSize } from '../client.js'

test('MCP connection batch size falls back when its env value is invalid', t => {
  const envName = 'MCP_SERVER_CONNECTION_BATCH_SIZE'
  const original = process.env[envName]
  t.after(() => {
    if (original === undefined) delete process.env[envName]
    else process.env[envName] = original
  })

  for (const [configured, expected] of [
    [undefined, 3],
    ['', 3],
    ['0', 3],
    ['-2', 3],
    ['invalid', 3],
    ['5', 5],
  ] as const) {
    if (configured === undefined) delete process.env[envName]
    else process.env[envName] = configured
    assert.equal(getMcpServerConnectionBatchSize(), expected)
  }
})
