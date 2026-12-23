import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../../test/sharedMutationLock.js'
import { snapshotEnv } from '../../../../test/envSnapshot.js'
import { mojeekProvider } from '../mojeek.js'

const ENV_KEYS = ['MOJEEK_API_KEY', 'WEB_SEARCH_TIMEOUT_SEC'] as const
const originalFetch = globalThis.fetch
let restoreEnv: () => void = () => {}

beforeEach(async () => {
  await acquireSharedMutationLock('WebSearchTool/providers/mojeek.test.ts')
  restoreEnv = snapshotEnv(ENV_KEYS, { clear: true })
})

afterEach(() => {
  try {
    globalThis.fetch = originalFetch
    restoreEnv()
  } finally {
    releaseSharedMutationLock()
  }
})

function mockResponse(body: unknown): void {
  globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) =>
    new Response(JSON.stringify(body))) as typeof fetch
}

describe('Mojeek search', () => {
  test('sends the key as api_key to the API host and maps the results', async () => {
    process.env.MOJEEK_API_KEY = 'mojeek-key'
    let requestedUrl = ''
    let requestedInit: RequestInit | undefined
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requestedUrl = String(input)
      requestedInit = init
      return new Response(JSON.stringify({
        response: {
          status: 'OK',
          results: [{
            title: 'Example',
            url: 'https://example.com/article',
            desc: 'An example article',
          }],
        },
      }))
    }) as typeof fetch

    const output = await mojeekProvider.search({ query: 'example article' })

    const url = new URL(requestedUrl)
    expect(url.origin + url.pathname).toBe('https://api.mojeek.com/search')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      q: 'example article',
      fmt: 'json',
      t: '10',
      api_key: 'mojeek-key',
    })
    expect(requestedInit?.headers).not.toHaveProperty('Authorization')
    expect(output.hits).toEqual([{
      title: 'Example',
      url: 'https://example.com/article',
      description: 'An example article',
      source: 'example.com',
    }])
  })

  test('throws when a 200 response reports an error status', async () => {
    process.env.MOJEEK_API_KEY = 'mojeek-key'
    mockResponse({
      response: { status: 'Access Denied: invalid key/password', results: [] },
    })

    await expect(mojeekProvider.search({ query: 'example' })).rejects.toThrow(
      'Mojeek search error: Access Denied: invalid key/password',
    )
  })

  test('returns no hits when a successful search has no results', async () => {
    process.env.MOJEEK_API_KEY = 'mojeek-key'
    mockResponse({ response: { status: 'OK', results: [] } })

    const output = await mojeekProvider.search({ query: 'example' })

    expect(output.hits).toEqual([])
  })
})
