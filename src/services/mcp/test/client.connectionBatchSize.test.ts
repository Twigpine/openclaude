import assert from 'node:assert/strict'
import test from 'node:test'
import {
  _test,
  getMcpServerConnectionBatchSize,
} from '../client.js'

const invalidBatchSizeValues = [
  undefined,
  '',
  '0',
  '-2',
  'invalid',
  '5abc',
  '2.9',
  '1e3',
  String(Number.MAX_SAFE_INTEGER + 1),
] as const

test('local MCP connection batch size accepts only a complete positive integer', t => {
  const envName = 'MCP_SERVER_CONNECTION_BATCH_SIZE'
  const original = process.env[envName]
  t.after(() => {
    if (original === undefined) delete process.env[envName]
    else process.env[envName] = original
  })

  for (const configured of invalidBatchSizeValues) {
    if (configured === undefined) delete process.env[envName]
    else process.env[envName] = configured
    assert.equal(getMcpServerConnectionBatchSize(), 3)
  }
  process.env[envName] = '5'
  assert.equal(getMcpServerConnectionBatchSize(), 5)
})

test('remote MCP connection batch size accepts only a complete positive integer', t => {
  const envName = 'MCP_REMOTE_SERVER_CONNECTION_BATCH_SIZE'
  const original = process.env[envName]
  t.after(() => {
    if (original === undefined) delete process.env[envName]
    else process.env[envName] = original
  })

  for (const configured of invalidBatchSizeValues) {
    if (configured === undefined) delete process.env[envName]
    else process.env[envName] = configured
    assert.equal(_test.getRemoteMcpServerConnectionBatchSize(), 20)
  }
  process.env[envName] = '5'
  assert.equal(_test.getRemoteMcpServerConnectionBatchSize(), 5)
})
