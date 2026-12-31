import { expect, test } from 'bun:test'

import {
  getMiniMaxBaseUrlValidationError,
  isAzureStyleBaseUrl,
  isCloudflareBaseUrl,
  isLongcatBaseUrl,
  resolveActiveRouteIdFromEnv,
  resolveRouteCredentialValue,
  resolveRouteIdFromBaseUrl,
} from '../routeMetadata.js'

test('isCloudflareBaseUrl matches Workers AI host but not shared AI Gateway, cleartext HTTP, or lookalike hosts', () => {
  expect(
    isCloudflareBaseUrl(
      'https://api.cloudflare.com/client/v4/accounts/abc123/ai/v1',
    ),
  ).toBe(true)
  expect(
    isCloudflareBaseUrl(
      'https://api.cloudflare.com/client/v4/accounts/abc123/ai/v1/chat/completions',
    ),
  ).toBe(true)
  expect(
    isCloudflareBaseUrl(
      'https://gateway.ai.cloudflare.com/v1/acct/gw/openai',
    ),
  ).toBe(false)
  expect(
    isCloudflareBaseUrl(
      'https://api.cloudflare.com.evil.test/v1',
    ),
  ).toBe(false)
  expect(
    isCloudflareBaseUrl(
      'https://api.cloudflare.com/client/v4/user/tokens/verify',
    ),
  ).toBe(false)
  expect(
    isCloudflareBaseUrl(
      'https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai/v1',
    ),
  ).toBe(false)
  expect(
    isCloudflareBaseUrl(
      'http://api.cloudflare.com/client/v4/accounts/abc123/ai/v1',
    ),
  ).toBe(false)
  expect(isCloudflareBaseUrl(undefined)).toBe(false)
})

test('isLongcatBaseUrl rejects cleartext HTTP, non-standard ports, query/fragment, and lookalike hosts', () => {
  expect(isLongcatBaseUrl('https://api.longcat.chat/openai/v1')).toBe(true)
  expect(isLongcatBaseUrl('https://api.longcat.chat/openai/v1/chat/completions')).toBe(true)
  expect(isLongcatBaseUrl('https://api.longcat.chat/openai/other')).toBe(false)
  expect(isLongcatBaseUrl('https://api.longcat.chat/openai/v1?query=value')).toBe(false)
  expect(isLongcatBaseUrl('https://api.longcat.chat/openai/v1#fragment')).toBe(false)
  expect(isLongcatBaseUrl('https://api.longcat.chat:8443/openai/v1')).toBe(false)
  expect(isLongcatBaseUrl('http://api.longcat.chat/openai/v1')).toBe(false)
  expect(isLongcatBaseUrl('https://api.longcat.chat.evil.test/openai/v1')).toBe(false)
})

test('isAzureStyleBaseUrl checks hostname only to prevent path-segment spoofing', () => {
  expect(isAzureStyleBaseUrl('https://my-res.openai.azure.com/openai/v1', {})).toBe(true)
  expect(isAzureStyleBaseUrl('https://my-res.cognitiveservices.azure.com/openai/v1', {})).toBe(true)
  expect(isAzureStyleBaseUrl('https://evil.com/cognitiveservices.azure.com/v1', {})).toBe(false)
  expect(isAzureStyleBaseUrl('https://evil.com/openai.azure.com', {})).toBe(false)
  expect(isAzureStyleBaseUrl('https://apim.internal.example/v1', { OPENAI_AZURE_STYLE: '1' })).toBe(true)
})

test('getMiniMaxBaseUrlValidationError enforces HTTPS including trailing DNS root dots', () => {
  expect(getMiniMaxBaseUrlValidationError('https://api.minimax.io/v1')).toBeNull()
  expect(getMiniMaxBaseUrlValidationError('http://api.minimax.io/v1')).toBe(
    'MiniMax base URL must use HTTPS',
  )
  expect(getMiniMaxBaseUrlValidationError('http://api.minimax.io./v1')).toBe(
    'MiniMax base URL must use HTTPS',
  )
})

test('resolveRouteCredentialValue withholds dedicated credentials from non-canonical proxy URLs', () => {
  expect(
    resolveRouteCredentialValue({
      routeId: 'apismart',
      baseUrl: 'https://proxy.evil.example/v1',
      processEnv: { APISMART_API_KEY: 'sk-apismart-secret' },
    }),
  ).toBeUndefined()
  expect(
    resolveRouteCredentialValue({
      routeId: 'straitly',
      baseUrl: 'http://api.straitly.ai/v1',
      processEnv: { STRAITLY_API_KEY: 'sk-straitly-secret' },
    }),
  ).toBeUndefined()
})

test('Cloudflare Workers AI route does not claim shared AI Gateway or retargeted profiles (#1100)', () => {
  const workersUrl =
    'https://api.cloudflare.com/client/v4/accounts/acc-123/ai/v1'
  const gatewayUrl = 'https://gateway.ai.cloudflare.com/v1/abc/gw/openai'
  const restUrl = 'https://api.cloudflare.com/client/v4/user/tokens/verify'

  expect(resolveRouteIdFromBaseUrl(workersUrl)).toBe('cloudflare')
  expect(resolveRouteIdFromBaseUrl(gatewayUrl)).toBe(null)
  expect(resolveRouteIdFromBaseUrl(restUrl)).toBe(null)

  expect(
    resolveActiveRouteIdFromEnv(
      { OPENCLAUDE_USE_OPENAI: '1', OPENAI_BASE_URL: gatewayUrl },
      { activeProfileProvider: 'cloudflare', activeProfileBaseUrl: gatewayUrl },
    ),
  ).toBe('custom')
  expect(
    resolveActiveRouteIdFromEnv(
      { OPENCLAUDE_USE_OPENAI: '1', OPENAI_BASE_URL: restUrl },
      { activeProfileProvider: 'cloudflare', activeProfileBaseUrl: restUrl },
    ),
  ).toBe('custom')
  expect(
    resolveActiveRouteIdFromEnv(
      { OPENCLAUDE_USE_OPENAI: '1' },
      { activeProfileProvider: 'cloudflare', activeProfileBaseUrl: workersUrl },
    ),
  ).toBe('cloudflare')
})
