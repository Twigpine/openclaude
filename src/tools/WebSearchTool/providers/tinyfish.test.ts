import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import { tinyfishProvider } from './tinyfish.js'

const ENV_KEYS = ['TINYFISH_API_KEY', 'WEB_SEARCH_TIMEOUT_SEC'] as const
const originalFetch = globalThis.fetch
let restoreEnv: () => void = () => {}

beforeEach(async () => {
  await acquireSharedMutationLock('WebSearchTool/providers/tinyfish.test.ts')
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

describe('TinyFish search', () => {
  test('is configured only with a key', () => {
    expect(tinyfishProvider.isConfigured()).toBe(false)
    process.env.TINYFISH_API_KEY = '  '
    expect(tinyfishProvider.isConfigured()).toBe(false)
    process.env.TINYFISH_API_KEY = 'tf-secret'
    expect(tinyfishProvider.isConfigured()).toBe(true)
  })

  test('sends the key in X-API-Key and maps title, url and snippet', async () => {
    process.env.TINYFISH_API_KEY = 'tf-secret'
    let requestedUrl = ''
    let requestedInit: RequestInit | undefined
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requestedUrl = String(input)
      requestedInit = init
      return jsonResponse({
        query: 'example article',
        results: [
          {
            position: 1,
            title: 'Example',
            url: 'https://example.com/article',
            snippet: 'An example\n\narticle   body',
            site_name: 'example.com',
          },
          { title: '', url: 'https://example.org/untitled' },
          { title: 'No URL', snippet: 'skipped' },
        ],
      })
    }) as typeof fetch

    const output = await tinyfishProvider.search({ query: 'example article' })

    const url = new URL(requestedUrl)
    expect(url.origin + url.pathname).toBe('https://api.search.tinyfish.ai/')
    expect(url.searchParams.get('query')).toBe('example article')
    expect(url.searchParams.has('include_domains')).toBe(false)
    expect(url.searchParams.has('exclude_domains')).toBe(false)
    expect(requestedInit?.method).toBe('GET')
    expect(requestedInit?.headers).toHaveProperty('X-API-Key', 'tf-secret')
    expect(output.providerName).toBe('tinyfish')
    expect(output.hits).toEqual([
      {
        title: 'Example',
        url: 'https://example.com/article',
        description: 'An example article body',
        source: 'example.com',
      },
      {
        title: 'https://example.org/untitled',
        url: 'https://example.org/untitled',
        description: undefined,
        source: 'example.org',
      },
    ])
  })

  test('sends domain filters as bare hosts and still drops blocked hits', async () => {
    process.env.TINYFISH_API_KEY = 'tf-secret'
    let requestedUrl = ''
    globalThis.fetch = (async (input: RequestInfo | URL, _init?: RequestInit) => {
      requestedUrl = String(input)
      // The API can return pages from an excluded domain; they must not reach the model.
      return jsonResponse({
        results: [
          { title: 'Kept', url: 'https://docs.example.com/a', snippet: 'a' },
          { title: 'Blocked', url: 'https://www.github.com/x/y', snippet: 'b' },
          { title: 'Blocked sub', url: 'https://gist.github.com/z', snippet: 'c' },
        ],
      })
    }) as typeof fetch

    const output = await tinyfishProvider.search({
      query: 'docs',
      blocked_domains: ['https://www.GitHub.com/', 'github.com'],
    })

    const url = new URL(requestedUrl)
    expect(url.searchParams.get('exclude_domains')).toBe('github.com')
    expect(output.hits.map(hit => hit.title)).toEqual(['Kept'])
  })

  test('sends allowed domains as include_domains and drops other hits', async () => {
    process.env.TINYFISH_API_KEY = 'tf-secret'
    let requestedUrl = ''
    globalThis.fetch = (async (input: RequestInfo | URL, _init?: RequestInit) => {
      requestedUrl = String(input)
      return jsonResponse({
        results: [
          { title: 'Kept', url: 'https://docs.example.org/a', snippet: 'a' },
          { title: 'Dropped', url: 'https://other.com/b', snippet: 'b' },
        ],
      })
    }) as typeof fetch

    const output = await tinyfishProvider.search({
      query: 'docs',
      allowed_domains: ['example.com', 'https://docs.example.org/path'],
    })

    const url = new URL(requestedUrl)
    expect(url.searchParams.get('include_domains')).toBe('example.com,docs.example.org')
    expect(output.hits.map(hit => hit.title)).toEqual(['Kept'])
  })

  test('an allowed list that normalizes to nothing returns no hits', async () => {
    process.env.TINYFISH_API_KEY = 'tf-secret'
    globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({
      results: [{ title: 'Should not leak', url: 'https://example.com/a', snippet: 'a' }],
    })) as typeof fetch

    const output = await tinyfishProvider.search({ query: 'docs', allowed_domains: ['', '  '] })

    expect(output.hits).toEqual([])
  })

  test('caps long snippets at a word boundary', async () => {
    process.env.TINYFISH_API_KEY = 'tf-secret'
    globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({
      results: [{ title: 'Long', url: 'https://example.com/long', snippet: 'word '.repeat(400) }],
    })) as typeof fetch

    const output = await tinyfishProvider.search({ query: 'long' })

    const description = output.hits[0]?.description ?? ''
    expect(description.endsWith(' …')).toBe(true)
    expect(description.length).toBeLessThanOrEqual(802)
  })

  test('fails without a key and makes no request', async () => {
    let requested = false
    globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) => {
      requested = true
      return jsonResponse({ results: [] })
    }) as typeof fetch

    await expect(tinyfishProvider.search({ query: 'anything' })).rejects.toThrow(/TINYFISH_API_KEY/)
    expect(requested).toBe(false)
  })

  test('reports an auth failure with a hint and never echoes the key', async () => {
    process.env.TINYFISH_API_KEY = 'tf-secret'
    globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse({ error: 'Invalid or expired API key tf-secret' }, 401)) as typeof fetch

    const message = await tinyfishProvider.search({ query: 'x' }).then(
      () => '',
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    )

    expect(message).toContain('TinyFish search error HTTP 401 (check TINYFISH_API_KEY)')
    expect(message).toContain('[redacted]')
    expect(message).not.toContain('tf-secret')
  })

  test('rejects a response without a results array', async () => {
    process.env.TINYFISH_API_KEY = 'tf-secret'
    globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response('not json', { status: 200 })) as typeof fetch

    await expect(tinyfishProvider.search({ query: 'x' })).rejects.toThrow(
      'TinyFish search returned an invalid response',
    )
  })

  test('stops when the caller aborts', async () => {
    process.env.TINYFISH_API_KEY = 'tf-secret'
    const controller = new AbortController()
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })) as typeof fetch

    const pending = tinyfishProvider.search({ query: 'cancelled' }, controller.signal)
    controller.abort()
    const error = await pending.catch(err => err)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).name).toBe('AbortError')
  })

  test('reports a stalled request as a timeout', async () => {
    process.env.TINYFISH_API_KEY = 'tf-secret'
    process.env.WEB_SEARCH_TIMEOUT_SEC = '1'
    const activeNetwork = setInterval(() => {}, 50)
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })) as typeof fetch

    try {
      await expect(tinyfishProvider.search({ query: 'stalled' })).rejects.toThrow(
        /TinyFish search timed out after 1s/,
      )
    } finally {
      clearInterval(activeNetwork)
    }
  })
})
