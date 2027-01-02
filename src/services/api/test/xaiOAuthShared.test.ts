import { expect, test } from 'bun:test'
import { getXaiOAuthRedirectUri, isTrustedXaiOAuthEndpoint } from '../xaiOAuthShared.js'

test('a configured remote host cannot receive the xAI callback', () => {
  const uri = getXaiOAuthRedirectUri({ XAI_OAUTH_CALLBACK_HOST: 'outside.example' })
  expect(new URL(uri).hostname).toBe('127.0.0.1')
})

test('xAI discovery requires HTTPS and a matching host suffix', () => {
  expect(isTrustedXaiOAuthEndpoint('https://accounts.x.ai/login')).toBe(true)
  expect(isTrustedXaiOAuthEndpoint('http://auth.x.ai/token')).toBe(false)
  expect(isTrustedXaiOAuthEndpoint('https://auth.x.ai.example/token')).toBe(false)
})
