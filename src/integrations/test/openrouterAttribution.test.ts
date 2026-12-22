import { describe, expect, test } from 'bun:test'
import { getOpenRouterAttributionHeaders } from '../openrouterAttribution.js'

const ATTRIBUTION = {
  'HTTP-Referer': 'https://openclaude.twigpine.com',
  'X-OpenRouter-Title': 'OpenClaude',
  'X-OpenRouter-Categories': 'cli-agent,programming-app',
}

describe('OpenRouter app attribution', () => {
  test.each([
    'https://openrouter.ai/api/v1',
    'https://openrouter.ai/api/v1/',
    'https://OpenRouter.ai/api',
    'https://eu.openrouter.ai/api/v1',
  ])('identifies OpenClaude to %s', baseUrl => {
    expect(getOpenRouterAttributionHeaders(baseUrl)).toEqual(ATTRIBUTION)
  })

  test.each([
    undefined,
    '',
    'not a url',
    'http://openrouter.ai/api/v1',
    'https://proxy.example/openrouter.ai/v1',
    'https://openrouter.ai.evil.example/api/v1',
    'https://notopenrouter.ai/api/v1',
    'https://openrouter.ai@evil.example/api/v1',
  ])('sends nothing to %p', baseUrl => {
    expect(getOpenRouterAttributionHeaders(baseUrl)).toEqual({})
  })

  test.each(['http-referer', 'X-Title', 'x-openrouter-title', 'X-OpenRouter-Categories'])(
    'withholds the whole identity when a caller sets %s',
    name => {
      expect(
        getOpenRouterAttributionHeaders(
          'https://openrouter.ai/api/v1',
          undefined,
          { [name]: 'caller' },
        ),
      ).toEqual({})
    },
  )

  test('keeps the identity alongside unrelated caller headers', () => {
    expect(
      getOpenRouterAttributionHeaders('https://openrouter.ai/api/v1', {
        'X-Tenant': 'acme',
      }),
    ).toEqual(ATTRIBUTION)
  })
})
