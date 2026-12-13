import { describe, expect, test, beforeEach, afterEach, mock } from 'bun:test'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import { getProviderMode, getProviderChain, getAvailableProviders } from './index.js'
import { resetExaFreeRateLimiterForTests } from './exaFree.js'
import type { ProviderMode } from './index.js'

const WEB_SEARCH_ENV_KEYS = [
  'WEB_SEARCH_PROVIDER',
  'WEB_SEARCH_TIMEOUT_SEC',
  'FIRECRAWL_API_KEY',
  'FIRECRAWL_API_URL',
  'TAVILY_API_KEY',
  'ANYSEARCH_API_KEY',
  'KEENABLE_API_KEY',
  'TINYFISH_API_KEY',
  'AIMLAPI_API_KEY',
  'OPENAI_API_KEY',
  'EXA_API_KEY',
  'EXA_FREE_TIER',
  'YOU_API_KEY',
  'JINA_API_KEY',
  'BRAVE_API_KEY',
  'BING_API_KEY',
  'MOJEEK_API_KEY',
  'LINKUP_API_KEY',
  'OLLAMA_API_KEY',
  'OLLAMA_BASE_URL',
  'OPENCLAUDE_USE_OPENAI',
  'OPENAI_BASE_URL',
  'OPENAI_API_BASE',
  'OPENCLAUDE_PROVIDER_ROUTE_ID',
] as const
let restoreWebSearchEnv: () => void = () => {}

const originalFetch = globalThis.fetch
const originalConsoleError = console.error

beforeEach(async () => {
  await acquireSharedMutationLock('WebSearchTool/providers/index.test.ts')
  restoreWebSearchEnv = snapshotEnv(WEB_SEARCH_ENV_KEYS, { clear: true })
  // The keyless Exa free tier is always configured, so it would join every
  // auto chain and make real network calls. Tests that exercise it opt in.
  process.env.EXA_FREE_TIER = '0'
  resetExaFreeRateLimiterForTests()
})

afterEach(() => {
  try {
    restoreWebSearchEnv()
    globalThis.fetch = originalFetch
    console.error = originalConsoleError
    mock.restore()
  } finally {
    releaseSharedMutationLock()
  }
})

function configureAutoModeWithOnlyBrave(): void {
  process.env.WEB_SEARCH_PROVIDER = 'auto'
  delete process.env.FIRECRAWL_API_KEY
  delete process.env.FIRECRAWL_API_URL
  delete process.env.TAVILY_API_KEY
  delete process.env.EXA_API_KEY
  delete process.env.YOU_API_KEY
  delete process.env.JINA_API_KEY
  process.env.BRAVE_API_KEY = 'brv-test-key'
  delete process.env.BING_API_KEY
  delete process.env.MOJEEK_API_KEY
  delete process.env.LINKUP_API_KEY
  delete process.env.OLLAMA_API_KEY
  delete process.env.OLLAMA_BASE_URL
  delete process.env.OPENCLAUDE_USE_OPENAI
  delete process.env.OPENAI_BASE_URL
  delete process.env.OPENAI_API_BASE
  delete process.env.OPENCLAUDE_PROVIDER_ROUTE_ID
}

function mockDuckDuckGoSearch(
  search: () => Promise<{
    results: Array<{ title: string; url: string; description?: string }>
  }>,
): void {
  mock.module('duck-duck-scrape', () => ({
    SafeSearchType: {
      STRICT: 0,
      MODERATE: -1,
      OFF: -2,
    },
    search,
  }))
}

function stalledJsonResponse(): Response {
  return new Response(new ReadableStream({ start() {} }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

// ---------------------------------------------------------------------------
// getProviderMode
// ---------------------------------------------------------------------------

describe('getProviderMode', () => {
  test('returns auto by default', () => {
    delete process.env.WEB_SEARCH_PROVIDER
    expect(getProviderMode()).toBe('auto')
  })

  test('returns configured mode', () => {
    process.env.WEB_SEARCH_PROVIDER = 'tavily'
    expect(getProviderMode()).toBe('tavily')
  })

  test('returns ddg mode', () => {
    process.env.WEB_SEARCH_PROVIDER = 'ddg'
    expect(getProviderMode()).toBe('ddg')
  })

  test('returns ollama mode', () => {
    process.env.WEB_SEARCH_PROVIDER = 'ollama'
    expect(getProviderMode()).toBe('ollama')
  })

  test('returns anysearch mode', () => {
    process.env.WEB_SEARCH_PROVIDER = 'anysearch'
    expect(getProviderMode()).toBe('anysearch')
  })

  test('returns keenable mode', () => {
    process.env.WEB_SEARCH_PROVIDER = 'keenable'
    expect(getProviderMode()).toBe('keenable')
  })

  test('returns tinyfish mode', () => {
    process.env.WEB_SEARCH_PROVIDER = 'tinyfish'
    expect(getProviderMode()).toBe('tinyfish')
  })

  test('returns native mode', () => {
    process.env.WEB_SEARCH_PROVIDER = 'native'
    expect(getProviderMode()).toBe('native')
  })

  test('falls back to auto for invalid mode', () => {
    process.env.WEB_SEARCH_PROVIDER = 'nonexistent_provider'
    expect(getProviderMode()).toBe('auto')
  })
})

// ---------------------------------------------------------------------------
// getProviderChain
// ---------------------------------------------------------------------------

describe('getProviderChain', () => {
  test('auto mode returns at least one configured provider', () => {
    // DDG isAlways configured (no API key needed)
    const chain = getProviderChain('auto')
    expect(chain.length).toBeGreaterThan(0)
    expect(chain.some(p => p.name === 'duckduckgo')).toBe(true)
  })

  test('auto mode does NOT include custom provider', () => {
    const chain = getProviderChain('auto')
    expect(chain.some(p => p.name === 'custom')).toBe(false)
  })

  test('auto mode does not select AnySearch without an explicit choice', () => {
    const chain = getProviderChain('auto')
    expect(chain.some(p => p.name === 'anysearch')).toBe(false)
  })

  test('anysearch mode selects the built-in provider without a key', () => {
    delete process.env.ANYSEARCH_API_KEY
    const chain = getProviderChain('anysearch' as ProviderMode)
    expect(chain).toHaveLength(1)
    expect(chain[0].name).toBe('anysearch')
    expect(chain[0].isConfigured()).toBe(true)
  })

  test('auto mode does not select Keenable, even with a key', () => {
    process.env.KEENABLE_API_KEY = 'kn-test-key'
    const chain = getProviderChain('auto')
    expect(chain.some(p => p.name === 'keenable')).toBe(false)
  })

  test('keenable mode selects the built-in provider without a key', () => {
    delete process.env.KEENABLE_API_KEY
    const chain = getProviderChain('keenable' as ProviderMode)
    expect(chain).toHaveLength(1)
    expect(chain[0].name).toBe('keenable')
    expect(chain[0].isConfigured()).toBe(true)
  })

  test('auto mode does not select TinyFish, even with a key', () => {
    process.env.TINYFISH_API_KEY = 'tf-test-key'
    expect(getProviderChain('auto').some(p => p.name === 'tinyfish')).toBe(false)
    expect(getAvailableProviders().some(p => p.name === 'tinyfish')).toBe(false)
  })

  test('tinyfish mode selects the built-in provider, configured only with a key', () => {
    delete process.env.TINYFISH_API_KEY
    const chain = getProviderChain('tinyfish' as ProviderMode)
    expect(chain).toHaveLength(1)
    expect(chain[0].name).toBe('tinyfish')
    expect(chain[0].isConfigured()).toBe(false)
    process.env.TINYFISH_API_KEY = 'tf-test-key'
    expect(chain[0].isConfigured()).toBe(true)
  })

  test('auto mode never selects AI/ML API, even with an AIMLAPI_API_KEY set', () => {
    process.env.AIMLAPI_API_KEY = 'aiml-key'
    expect(getProviderChain('auto').some(p => p.name === 'aimlapi')).toBe(false)
    expect(getAvailableProviders().some(p => p.name === 'aimlapi')).toBe(false)
  })

  test('aimlapi mode selects the AI/ML API provider when the key is set', () => {
    process.env.AIMLAPI_API_KEY = 'aiml-key'
    process.env.WEB_SEARCH_PROVIDER = 'aimlapi'
    expect(getProviderMode()).toBe('aimlapi')
    const chain = getProviderChain('aimlapi' as ProviderMode)
    expect(chain).toHaveLength(1)
    expect(chain[0].name).toBe('aimlapi')
    expect(chain[0].isConfigured()).toBe(true)
  })

  test('custom mode explicitly returns custom provider', () => {
    const chain = getProviderChain('custom' as ProviderMode)
    expect(chain).toHaveLength(1)
    expect(chain[0].name).toBe('custom')
  })

  test('specific mode returns exactly one provider', () => {
    const chain = getProviderChain('tavily' as ProviderMode)
    expect(chain).toHaveLength(1)
    expect(chain[0].name).toBe('tavily')
  })

  test('ddg mode returns duckduckgo provider', () => {
    const chain = getProviderChain('ddg' as ProviderMode)
    expect(chain).toHaveLength(1)
    expect(chain[0].name).toBe('duckduckgo')
  })

  test('ollama mode returns the Ollama provider', () => {
    const chain = getProviderChain('ollama' as ProviderMode)
    expect(chain).toHaveLength(1)
    expect(chain[0].name).toBe('ollama')
  })

  test('native mode returns empty chain', () => {
    expect(getProviderChain('native')).toHaveLength(0)
  })

  test('unknown mode returns empty chain', () => {
    expect(getProviderChain('nonexistent' as ProviderMode)).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// AbortError stops the chain
// ---------------------------------------------------------------------------

describe('runSearch', () => {
  test('explicit AnySearch failure does not fall back to another provider', async () => {
    process.env.WEB_SEARCH_PROVIDER = 'anysearch'
    let requestCount = 0
    globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) => {
      requestCount += 1
      return new Response(JSON.stringify({ code: 429 }), { status: 429 })
    }) as typeof fetch

    const { runSearch } = await import('./index.js')
    await expect(runSearch({ query: 'quota' })).rejects.toThrow(/AnySearch search error HTTP 429/)
    expect(requestCount).toBe(1)
  })

  test('explicit Keenable failure does not fall back to another provider', async () => {
    process.env.WEB_SEARCH_PROVIDER = 'keenable'
    delete process.env.KEENABLE_API_KEY
    let requestCount = 0
    globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) => {
      requestCount += 1
      return new Response(JSON.stringify({ error: 'Too Many Requests' }), { status: 429 })
    }) as typeof fetch

    const { runSearch } = await import('./index.js')
    await expect(runSearch({ query: 'quota' })).rejects.toThrow(/Keenable search error HTTP 429/)
    expect(requestCount).toBe(1)
  })

  test('explicit TinyFish failure does not fall back to another provider', async () => {
    process.env.WEB_SEARCH_PROVIDER = 'tinyfish'
    process.env.TINYFISH_API_KEY = 'tf-test-key'
    let requestCount = 0
    globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) => {
      requestCount += 1
      return new Response(JSON.stringify({ error: 'Too Many Requests' }), { status: 429 })
    }) as typeof fetch

    const { runSearch } = await import('./index.js')
    await expect(runSearch({ query: 'quota' })).rejects.toThrow(/TinyFish search error HTTP 429/)
    expect(requestCount).toBe(1)
  })

  test('auto mode with an AIMLAPI_API_KEY never calls the AI/ML API Toolbox', async () => {
    configureAutoModeWithOnlyBrave()
    process.env.AIMLAPI_API_KEY = 'aiml-key'
    console.error = () => {}
    const hosts: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, _init?: RequestInit) => {
      hosts.push(new URL(String(input)).hostname)
      return new Response('unavailable', { status: 503 })
    }) as typeof fetch
    mockDuckDuckGoSearch(async () => ({
      results: [{ title: 'Fallback result', url: 'https://example.com/fallback' }],
    }))

    const { runSearch } = await import('./index.js')
    const output = await runSearch({ query: 'q' })

    expect(output.providerName).toBe('duckduckgo')
    expect(hosts).toEqual(['api.search.brave.com'])
  })

  test('explicit aimlapi mode without a key fails before any request', async () => {
    process.env.WEB_SEARCH_PROVIDER = 'aimlapi'
    delete process.env.AIMLAPI_API_KEY
    let requestCount = 0
    globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) => {
      requestCount += 1
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    const { runSearch } = await import('./index.js')
    await expect(runSearch({ query: 'q' })).rejects.toThrow(
      /Search provider "aimlapi" is not configured.*AIMLAPI_API_KEY/,
    )
    expect(requestCount).toBe(0)
  })

  test('aimlapi mode on a proxy aimlapi profile is not configured and sends nothing', async () => {
    process.env.WEB_SEARCH_PROVIDER = 'aimlapi'
    process.env.OPENCLAUDE_PROVIDER_ROUTE_ID = 'aimlapi'
    process.env.OPENAI_BASE_URL = 'https://proxy.example.com/v1'
    process.env.AIMLAPI_API_KEY = 'proxy-credential'
    process.env.OPENAI_API_KEY = 'proxy-credential'
    const hosts: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, _init?: RequestInit) => {
      hosts.push(new URL(String(input)).hostname)
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    const { runSearch } = await import('./index.js')
    await expect(runSearch({ query: 'q' })).rejects.toThrow(
      /Search provider "aimlapi" is not configured/,
    )
    expect(hosts).not.toContain('tools.aimlapi.com')
    expect(hosts).toEqual([])
  })

  test('AbortError stops the chain immediately in auto mode', async () => {
    // Use AbortController to cancel
    const controller = new AbortController()
    controller.abort() // cancel immediately

    await expect(
      // Dynamic import to avoid circular issues
      import('./index.js').then(m =>
        m.runSearch({ query: 'test' }, controller.signal),
      ),
    ).rejects.toThrow()
  })

  test('explicit mode fails fast when provider is not configured', async () => {
    // Save and clear tavily key
    const saved = process.env.TAVILY_API_KEY
    delete process.env.TAVILY_API_KEY
    const savedProvider = process.env.WEB_SEARCH_PROVIDER
    process.env.WEB_SEARCH_PROVIDER = 'tavily'

    try {
      const { runSearch } = await import('./index.js')
      await expect(runSearch({ query: 'test' })).rejects.toThrow(
        /not configured/i,
      )
    } finally {
      if (saved !== undefined) process.env.TAVILY_API_KEY = saved
      else delete process.env.TAVILY_API_KEY
      if (savedProvider !== undefined) process.env.WEB_SEARCH_PROVIDER = savedProvider
      else delete process.env.WEB_SEARCH_PROVIDER
    }
  })

  test('auto mode falls through when a provider times out', async () => {
    configureAutoModeWithOnlyBrave()
    process.env.WEB_SEARCH_TIMEOUT_SEC = '1'
    console.error = () => {}
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], _init: Parameters<typeof fetch>[1]) =>
      new Promise<Response>(() => undefined)) as typeof fetch
    mockDuckDuckGoSearch(async () => ({
      results: [
        {
          title: 'Fallback result',
          url: 'https://example.com/fallback',
          description: 'from ddg',
        },
      ],
    }))

    const { runSearch } = await import('./index.js')
    const output = await runSearch({ query: 'timeout fallback' })

    expect(output.providerName).toBe('duckduckgo')
    expect(output.hits).toHaveLength(1)
    expect(output.hits[0].title).toBe('Fallback result')
  })

  test('auto mode falls through when a provider response body stalls', async () => {
    configureAutoModeWithOnlyBrave()
    process.env.WEB_SEARCH_TIMEOUT_SEC = '1'
    console.error = () => {}
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1]) =>
      stalledJsonResponse()) as unknown as typeof fetch
    mockDuckDuckGoSearch(async () => ({
      results: [
        {
          title: 'Body fallback result',
          url: 'https://example.com/body-fallback',
          description: 'from ddg',
        },
      ],
    }))

    const { runSearch } = await import('./index.js')
    const output = await runSearch({ query: 'body timeout fallback' })

    expect(output.providerName).toBe('duckduckgo')
    expect(output.hits).toHaveLength(1)
    expect(output.hits[0].title).toBe('Body fallback result')
  })

  test('active Ollama search falls through to DuckDuckGo when Ollama is unavailable', async () => {
    process.env.WEB_SEARCH_PROVIDER = 'auto'
    process.env.OPENCLAUDE_USE_OPENAI = '1'
    process.env.OPENAI_BASE_URL = 'http://localhost:11434/v1'
    delete process.env.OLLAMA_API_KEY
    delete process.env.OLLAMA_BASE_URL
    delete process.env.FIRECRAWL_API_KEY
    delete process.env.FIRECRAWL_API_URL
    delete process.env.TAVILY_API_KEY
    delete process.env.EXA_API_KEY
    delete process.env.YOU_API_KEY
    delete process.env.JINA_API_KEY
    delete process.env.BRAVE_API_KEY
    delete process.env.BING_API_KEY
    delete process.env.MOJEEK_API_KEY
    delete process.env.LINKUP_API_KEY
    console.error = () => {}

    let ollamaCalls = 0
    globalThis.fetch = (async () => {
      ollamaCalls++
      return new Response('not signed in', { status: 401 })
    }) as unknown as typeof fetch
    mockDuckDuckGoSearch(async () => ({
      results: [
        {
          title: 'DuckDuckGo fallback',
          url: 'https://example.com/ddg',
        },
      ],
    }))

    const { runSearch } = await import('./index.js')
    const output = await runSearch({ query: 'ollama fallback' })

    expect(ollamaCalls).toBe(1)
    expect(output.providerName).toBe('duckduckgo')
    expect(output.hits[0]?.title).toBe('DuckDuckGo fallback')
  })

  test('malformed local Ollama configuration falls through to DuckDuckGo', async () => {
    process.env.WEB_SEARCH_PROVIDER = 'auto'
    process.env.OLLAMA_BASE_URL = 'not a url'
    delete process.env.OLLAMA_API_KEY
    mockDuckDuckGoSearch(async () => ({
      results: [{ title: 'Fallback', url: 'https://example.com/fallback' }],
    }))

    const { runSearch } = await import('./index.js')
    const output = await runSearch({ query: 'invalid Ollama URL' })

    expect(output.providerName).toBe('duckduckgo')
  })

  test('auto mode does not fall through after caller abort', async () => {
    configureAutoModeWithOnlyBrave()
    process.env.WEB_SEARCH_TIMEOUT_SEC = '1'

    let fetchCalls = 0
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], _init: Parameters<typeof fetch>[1]) => {
      fetchCalls++
      return new Response(JSON.stringify({ web: { results: [] } }), { status: 200 })
    }) as typeof fetch

    let duckDuckGoCalls = 0
    mockDuckDuckGoSearch(async () => {
      duckDuckGoCalls++
      return { results: [] }
    })

    const controller = new AbortController()
    controller.abort()

    const { runSearch } = await import('./index.js')
    await expect(
      runSearch({ query: 'user abort' }, controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' })

    expect(fetchCalls).toBe(0)
    expect(duckDuckGoCalls).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// getAvailableProviders
// ---------------------------------------------------------------------------

describe('getAvailableProviders', () => {
  test('always includes duckduckgo (no API key required)', () => {
    const providers = getAvailableProviders()
    expect(providers.some(p => p.name === 'duckduckgo')).toBe(true)
  })

  test('auto mode puts Ollama first when its API key is configured', () => {
    delete process.env.EXA_API_KEY
    process.env.OLLAMA_API_KEY = 'ollama-test-key'
    const providers = getAvailableProviders()
    expect(providers[0]?.name).toBe('ollama')
  })

  test('does NOT include custom in available providers (auto chain)', () => {
    const providers = getAvailableProviders()
    expect(providers.some(p => p.name === 'custom')).toBe(false)
  })

  test('includes providers when API keys are set', () => {
    const saved = process.env.TAVILY_API_KEY
    process.env.TAVILY_API_KEY = 'test-key'
    const providers = getAvailableProviders()
    expect(providers.some(p => p.name === 'tavily')).toBe(true)
    if (saved === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = saved
  })

  test('excludes providers when API keys are missing', () => {
    const saved = process.env.TAVILY_API_KEY
    delete process.env.TAVILY_API_KEY
    const providers = getAvailableProviders()
    expect(providers.some(p => p.name === 'tavily')).toBe(false)
    if (saved !== undefined) process.env.TAVILY_API_KEY = saved
  })
})

// ---------------------------------------------------------------------------
// Exa as the default backend
// ---------------------------------------------------------------------------

function clearKeyedSearchProviders(): void {
  process.env.WEB_SEARCH_PROVIDER = 'auto'
  for (const key of [
    'FIRECRAWL_API_KEY',
    'FIRECRAWL_API_URL',
    'TAVILY_API_KEY',
    'EXA_API_KEY',
    'YOU_API_KEY',
    'JINA_API_KEY',
    'BRAVE_API_KEY',
    'BING_API_KEY',
    'MOJEEK_API_KEY',
    'LINKUP_API_KEY',
    'OLLAMA_API_KEY',
    'OLLAMA_BASE_URL',
    'OPENCLAUDE_USE_OPENAI',
    'OPENAI_BASE_URL',
    'OPENAI_API_BASE',
    'OPENCLAUDE_PROVIDER_ROUTE_ID',
  ]) {
    delete process.env[key]
  }
}

function exaFreeSseResponse(text: string, isError = false): Response {
  const payload = JSON.stringify({
    result: { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) },
    jsonrpc: '2.0',
    id: 1,
  })
  return new Response(`event: message\ndata: ${payload}\n\n`, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

describe('Exa default ordering', () => {
  test('keyed Exa leads the auto chain', () => {
    clearKeyedSearchProviders()
    process.env.EXA_API_KEY = 'exa-test-key'
    process.env.OLLAMA_API_KEY = 'ollama-test-key'
    process.env.TAVILY_API_KEY = 'tvly-test-key'

    const names = getProviderChain('auto').map(p => p.name)
    expect(names[0]).toBe('exa')
  })

  test('with no keys, the auto chain is the Exa free tier then DuckDuckGo', () => {
    clearKeyedSearchProviders()
    process.env.EXA_FREE_TIER = '1'

    const names = getProviderChain('auto').map(p => p.name)
    expect(names).toEqual(['exa-free', 'duckduckgo'])
  })

  test('user-configured keys run before the Exa free tier', () => {
    clearKeyedSearchProviders()
    delete process.env.EXA_FREE_TIER
    process.env.BRAVE_API_KEY = 'brv-test-key'

    const names = getProviderChain('auto').map(p => p.name)
    expect(names.indexOf('brave')).toBeLessThan(names.indexOf('exa-free'))
    expect(names.indexOf('exa-free')).toBeLessThan(names.indexOf('duckduckgo'))
  })

  test('EXA_FREE_TIER=0 removes the free tier from the auto chain', () => {
    clearKeyedSearchProviders()
    process.env.EXA_FREE_TIER = '0'

    const names = getProviderChain('auto').map(p => p.name)
    expect(names).not.toContain('exa-free')
  })

  test('exa mode uses the keyed API when EXA_API_KEY is set', () => {
    clearKeyedSearchProviders()
    delete process.env.EXA_FREE_TIER
    process.env.EXA_API_KEY = 'exa-test-key'

    expect(getProviderChain('exa').map(p => p.name)).toEqual(['exa'])
  })

  test('exa mode uses the free tier when no key is set', () => {
    clearKeyedSearchProviders()
    delete process.env.EXA_FREE_TIER

    expect(getProviderChain('exa').map(p => p.name)).toEqual(['exa-free'])
  })

  test('exa mode with no key and the free tier disabled fails as not configured', async () => {
    clearKeyedSearchProviders()
    process.env.WEB_SEARCH_PROVIDER = 'exa'
    process.env.EXA_FREE_TIER = 'off'

    const { runSearch } = await import('./index.js')
    await expect(runSearch({ query: 'anything' })).rejects.toThrow(
      /"exa" is not configured/,
    )
  })

  test('auto mode answers from the Exa free tier when no keys are set', async () => {
    clearKeyedSearchProviders()
    delete process.env.EXA_FREE_TIER
    globalThis.fetch = (async () =>
      exaFreeSseResponse(
        'Title: Exa result\nURL: https://example.com/exa\nPublished: N/A\nAuthor: N/A\nHighlights:\nFrom the free tier.',
      )) as unknown as typeof fetch

    let duckDuckGoCalls = 0
    mockDuckDuckGoSearch(async () => {
      duckDuckGoCalls++
      return { results: [] }
    })

    const { runSearch } = await import('./index.js')
    const output = await runSearch({ query: 'default backend' })

    expect(output.providerName).toBe('exa-free')
    expect(output.hits[0]?.title).toBe('Exa result')
    expect(duckDuckGoCalls).toBe(0)
  })

  test('auto mode tries DuckDuckGo when domain filtering empties the free-tier hits', async () => {
    clearKeyedSearchProviders()
    delete process.env.EXA_FREE_TIER
    console.error = () => {}
    globalThis.fetch = (async () =>
      exaFreeSseResponse(
        'Title: Off-domain\nURL: https://elsewhere.example.com/x\nPublished: N/A\nAuthor: N/A\nHighlights:\nnope',
      )) as unknown as typeof fetch
    mockDuckDuckGoSearch(async () => ({
      results: [{ title: 'On-domain', url: 'https://docs.example.org/page' }],
    }))

    const { runSearch } = await import('./index.js')
    const output = await runSearch({ query: 'q', allowed_domains: ['example.org'] })

    expect(output.providerName).toBe('duckduckgo')
    expect(output.hits.map(h => h.url)).toEqual(['https://docs.example.org/page'])
  })

  test('auto mode returns the filtered-empty result when no later backend does better', async () => {
    clearKeyedSearchProviders()
    delete process.env.EXA_FREE_TIER
    console.error = () => {}
    globalThis.fetch = (async () =>
      exaFreeSseResponse(
        'Title: Off-domain\nURL: https://elsewhere.example.com/x\nPublished: N/A\nAuthor: N/A\nHighlights:\nnope',
      )) as unknown as typeof fetch
    mockDuckDuckGoSearch(async () => {
      throw new Error('ddg down')
    })

    const { runSearch } = await import('./index.js')
    const output = await runSearch({ query: 'q', allowed_domains: ['example.org'] })

    expect(output.providerName).toBe('exa-free')
    expect(output.hits).toEqual([])
    expect('fallbackInAuto' in output).toBe(false)
  })

  test('explicit exa mode returns a filtered-empty result instead of falling through', async () => {
    clearKeyedSearchProviders()
    delete process.env.EXA_FREE_TIER
    process.env.WEB_SEARCH_PROVIDER = 'exa'
    globalThis.fetch = (async () =>
      exaFreeSseResponse(
        'Title: Off-domain\nURL: https://elsewhere.example.com/x\nPublished: N/A\nAuthor: N/A\nHighlights:\nnope',
      )) as unknown as typeof fetch
    let duckDuckGoCalls = 0
    mockDuckDuckGoSearch(async () => {
      duckDuckGoCalls++
      return { results: [] }
    })

    const { runSearch } = await import('./index.js')
    const output = await runSearch({ query: 'q', allowed_domains: ['example.org'] })

    expect(output.providerName).toBe('exa-free')
    expect(output.hits).toEqual([])
    expect(duckDuckGoCalls).toBe(0)
  })

  test('auto mode falls through to DuckDuckGo when the free tier is rate-limited', async () => {
    clearKeyedSearchProviders()
    delete process.env.EXA_FREE_TIER
    console.error = () => {}
    globalThis.fetch = (async () =>
      exaFreeSseResponse('Rate limit exceeded for free tier', true)) as unknown as typeof fetch
    mockDuckDuckGoSearch(async () => ({
      results: [{ title: 'DDG fallback', url: 'https://example.com/ddg' }],
    }))

    const { runSearch } = await import('./index.js')
    const output = await runSearch({ query: 'rate limited' })

    expect(output.providerName).toBe('duckduckgo')
    expect(output.hits[0]?.title).toBe('DDG fallback')
  })
})
