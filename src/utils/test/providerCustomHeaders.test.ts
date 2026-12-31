import { expect, test } from 'bun:test'
import { parseCustomHeadersEnv, parseProfileCustomHeadersInput } from '../providerCustomHeaders.js'

test('profile headers may carry tracing data but cannot replace managed credentials', () => {
  expect(parseProfileCustomHeadersInput('X-Trace: abc')).toEqual({
    headers: { 'X-Trace': 'abc' },
  })
  expect(parseProfileCustomHeadersInput('Authorization: Bearer example')).toMatchObject({
    error: expect.any(String),
  })
  expect(parseCustomHeadersEnv('X-Trace: abc\r\nX-Other: value')).toBeUndefined()
})
