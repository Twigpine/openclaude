import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../../test/sharedMutationLock.js'
import { snapshotEnv } from '../../../../test/envSnapshot.js'
import { linkupProvider } from '../linkup.js'

const ENV_KEYS = ['LINKUP_API_KEY', 'WEB_SEARCH_TIMEOUT_SEC'] as const
const originalFetch = globalThis.fetch
let restoreEnv: () => void = () => {}

beforeEach(async () => {
  await acquireSharedMutationLock('WebSearchTool/providers/linkup.test.ts')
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

describe('Linkup search', () => {
  test('requests searchResults output and maps the results', async () => {
    process.env.LINKUP_API_KEY = 'linkup-key'
    let requestedUrl = ''
    let requestedInit: RequestInit | undefined
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requestedUrl = String(input)
      requestedInit = init
      return new Response(JSON.stringify({
        results: [{
          type: 'text',
          name: 'Example',
          url: 'https://example.com/article',
          content: 'An example article body',
        }],
      }))
    }) as typeof fetch

    const output = await linkupProvider.search({ query: 'example article' })

    expect(requestedUrl).toBe('https://api.linkup.so/v1/search')
    expect(requestedInit?.method).toBe('POST')
    expect(requestedInit?.headers).toHaveProperty('Authorization', 'Bearer linkup-key')
    expect(JSON.parse(String(requestedInit?.body))).toEqual({
      q: 'example article',
      depth: 'standard',
      outputType: 'searchResults',
    })
    expect(output.hits).toEqual([{
      title: 'Example',
      url: 'https://example.com/article',
      description: 'An example article body',
      source: 'example.com',
    }])
  })
})
