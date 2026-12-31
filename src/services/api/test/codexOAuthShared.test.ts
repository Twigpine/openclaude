import { expect, test } from 'bun:test'
import { getCodexOAuthCallbackOrigin } from '../codexOAuthShared.js'

test('the Codex callback stays on loopback when the configured host is remote', () => {
  const origin = (host: string) =>
    getCodexOAuthCallbackOrigin(8765, { CODEX_OAUTH_CALLBACK_HOST: host })
  expect(origin('127.0.0.1')).toBe('http://127.0.0.1:8765')
  expect(origin('outside.example')).toBe('http://localhost:8765')
})
