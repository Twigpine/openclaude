import { expect, test } from 'bun:test'

import {
  isCloudflareBaseUrl,
  isLongcatBaseUrl,
  resolveActiveRouteIdFromEnv,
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
