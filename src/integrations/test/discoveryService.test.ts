import type { RouteDiscoveryResult } from '../discoveryService.js'
import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { setCachedModels } from '.././discoveryCache.js'
import { _clearRegistryForTesting, ensureIntegrationsLoaded, registerGateway } from '.././index.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
import { publicBuildVersion } from '../../utils/version.js'
import { setClaudeConfigHomeDirForTesting } from '../../utils/envUtils.js'

const originalFetch = globalThis.fetch
const originalEnv = {
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
  OPENGATEWAY_API_KEY: process.env.OPENGATEWAY_API_KEY,
  OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
  OPENAI_API_BASE: process.env.OPENAI_API_BASE,
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  OPENAI_API_KEYS: process.env.OPENAI_API_KEYS,
  OPENAI_MODEL: process.env.OPENAI_MODEL,
  OPENAI_AUTH_HEADER: process.env.OPENAI_AUTH_HEADER,
  OPENAI_AUTH_HEADER_VALUE: process.env.OPENAI_AUTH_HEADER_VALUE,
  OPENAI_AUTH_SCHEME: process.env.OPENAI_AUTH_SCHEME,
  APISMART_API_KEY: process.env.APISMART_API_KEY,
  MERGE_GATEWAY_API_KEY: process.env.MERGE_GATEWAY_API_KEY,
  ANTHROPIC_CUSTOM_HEADERS: process.env.ANTHROPIC_CUSTOM_HEADERS,
  OPENCLAUDE_USE_OPENAI: process.env.OPENCLAUDE_USE_OPENAI,
  OPENCLAUDE_USE_GEMINI: process.env.OPENCLAUDE_USE_GEMINI,
  OPENCLAUDE_USE_GEMINI_VERTEX: process.env.OPENCLAUDE_USE_GEMINI_VERTEX,
  OPENCLAUDE_USE_MISTRAL: process.env.OPENCLAUDE_USE_MISTRAL,
  OPENCLAUDE_USE_GITHUB: process.env.OPENCLAUDE_USE_GITHUB,
  OPENCLAUDE_USE_BEDROCK: process.env.OPENCLAUDE_USE_BEDROCK,
  OPENCLAUDE_USE_VERTEX: process.env.OPENCLAUDE_USE_VERTEX,
  OPENCLAUDE_USE_FOUNDRY: process.env.OPENCLAUDE_USE_FOUNDRY,
  OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC:
    process.env.OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC,
}

let tempDir: string

async function loadDiscoveryServiceModule() {
  return import(`.././discoveryService.js?ts=${Date.now()}-${Math.random()}`)
}

function setMockFetch(
  implementation: typeof globalThis.fetch,
): void {
  globalThis.fetch = implementation
}

function restoreEnvValue(
  key: keyof typeof originalEnv,
): void {
  const value = originalEnv[key]
  if (value === undefined) {
    delete process.env[key]
  } else {
    process.env[key] = value
  }
}

function clearProviderEnv(): void {
  delete process.env.OPENAI_BASE_URL
  delete process.env.OPENAI_API_BASE
  delete process.env.OPENAI_API_KEY
  delete process.env.OPENAI_API_KEYS
  delete process.env.OPENAI_MODEL
  delete process.env.OPENAI_AUTH_HEADER
  delete process.env.OPENAI_AUTH_HEADER_VALUE
  delete process.env.OPENAI_AUTH_SCHEME
  delete process.env.APISMART_API_KEY
  delete process.env.MERGE_GATEWAY_API_KEY
  delete process.env.ANTHROPIC_CUSTOM_HEADERS
  delete process.env.OPENCLAUDE_USE_OPENAI
  delete process.env.OPENCLAUDE_USE_GEMINI
  delete process.env.OPENCLAUDE_USE_GEMINI_VERTEX
  delete process.env.OPENCLAUDE_USE_MISTRAL
  delete process.env.OPENCLAUDE_USE_GITHUB
  delete process.env.OPENCLAUDE_USE_BEDROCK
  delete process.env.OPENCLAUDE_USE_VERTEX
  delete process.env.OPENCLAUDE_USE_FOUNDRY
  delete process.env.OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC
}

beforeEach(async () => {
  await acquireSharedMutationLock('discoveryService.test.ts')
  mock.restore()
  tempDir = mkdtempSync(join(tmpdir(), 'openclaude-discovery-service-test-'))
  setClaudeConfigHomeDirForTesting(tempDir)
  process.env.CLAUDE_CONFIG_DIR = tempDir
  delete process.env.OPENROUTER_API_KEY
  delete process.env.OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC
  clearProviderEnv()
  globalThis.fetch = originalFetch
})

afterEach(() => {
  try {
    jest.useRealTimers()
    mock.restore()
    globalThis.fetch = originalFetch
    rmSync(tempDir, { recursive: true, force: true })
    setClaudeConfigHomeDirForTesting(undefined)
    restoreEnvValue('CLAUDE_CONFIG_DIR')
    restoreEnvValue('OPENROUTER_API_KEY')
    restoreEnvValue('OPENGATEWAY_API_KEY')
    restoreEnvValue('OPENAI_BASE_URL')
    restoreEnvValue('OPENAI_API_BASE')
    restoreEnvValue('OPENAI_API_KEY')
    restoreEnvValue('OPENAI_API_KEYS')
    restoreEnvValue('OPENAI_MODEL')
    restoreEnvValue('OPENAI_AUTH_HEADER')
    restoreEnvValue('OPENAI_AUTH_HEADER_VALUE')
    restoreEnvValue('OPENAI_AUTH_SCHEME')
    restoreEnvValue('APISMART_API_KEY')
    restoreEnvValue('MERGE_GATEWAY_API_KEY')
    restoreEnvValue('ANTHROPIC_CUSTOM_HEADERS')
    restoreEnvValue('OPENCLAUDE_USE_OPENAI')
    restoreEnvValue('OPENCLAUDE_USE_GEMINI')
    restoreEnvValue('OPENCLAUDE_USE_GEMINI_VERTEX')
    restoreEnvValue('OPENCLAUDE_USE_MISTRAL')
    restoreEnvValue('OPENCLAUDE_USE_GITHUB')
    restoreEnvValue('OPENCLAUDE_USE_BEDROCK')
    restoreEnvValue('OPENCLAUDE_USE_VERTEX')
    restoreEnvValue('OPENCLAUDE_USE_FOUNDRY')
    restoreEnvValue('OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC')
    _clearRegistryForTesting()
    ensureIntegrationsLoaded()
  } finally {
    releaseSharedMutationLock()
  }
})

describe('discoverModelsForRoute', () => {
  test('uses Merge Gateway native discovery with its dedicated credential', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()
    process.env.MERGE_GATEWAY_API_KEY = 'merge-key'
    process.env.OPENAI_API_KEY = 'unrelated-openai-key'

    let requestUrl: string | null = null
    let authorization: string | null = null
    setMockFetch(mock((input: string | URL | Request, init?: RequestInit) => {
      requestUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url
      authorization = new Headers(init?.headers).get('authorization')
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              {
                model: 'anthropic/claude-sonnet-5',
                display_name: 'Claude Sonnet 5',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)

    const result = await discoverModelsForRoute('merge-gateway', {
      forceRefresh: true,
    })

    expect<string | null>(requestUrl).toBe(
      'https://api-gateway.merge.dev/v1/models',
    )
    expect<string | null>(authorization).toBe('Bearer merge-key')
    expect(result).toMatchObject({
      routeId: 'merge-gateway',
      source: 'network',
      discoveredModelCount: 1,
    })
  })

  test('publishes only conversational Merge models to the catalog and cache', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()
    process.env.MERGE_GATEWAY_API_KEY = 'merge-key'
    const nativeModel = (model: string, input: string[], output: string[]) => ({
      model, vendors: { native: { capabilities: { input, output } } },
    })
    const models = [
      nativeModel('anthropic/claude-sonnet-5', ['text', 'image', 'document'], ['text', 'tool_use']),
      nativeModel('provider/audio-chat', ['text', 'audio'], ['text', 'audio']),
      {
        model: 'provider/multi-vendor-chat', vendors: {
          speech: { capabilities: { input: ['text'], output: ['audio'] } },
          chat: { capabilities: { input: ['text'], output: ['text'] } },
        },
      },
      // Modalities, rather than names, also exclude unknown media/model families.
      nativeModel('provider/vector-v1', ['text'], ['embedding']),
      nativeModel('provider/narrator-v1', ['text'], ['audio']),
      nativeModel('provider/movie-v1', ['text', 'image'], ['video']),
      nativeModel('provider/painter-v1', ['text'], ['image']),
      nativeModel('provider/transcription-v1', ['audio'], ['text']),
      nativeModel('provider/ranker-v1', ['text'], ['score']),
      // Sparse native/compatible payloads still exclude known non-chat families.
      { model: 'google/gemini-embedding-001' },
      { model: 'minimax/speech-2.6-turbo' },
      { id: 'google/veo-3.1-generate-001' },
    ]
    const fetchMock = mock(() => Promise.resolve(new Response(JSON.stringify({ data: models, has_more: false }))))
    setMockFetch(fetchMock as unknown as typeof globalThis.fetch)
    const result = await discoverModelsForRoute('merge-gateway', { forceRefresh: true })
    expect(result).toMatchObject({ source: 'network', discoveredModelCount: 3, error: null })
    expect(result?.models.map(model => model.apiName)).toEqual([
      'default_routing', 'openai/gpt-5.5',
      'anthropic/claude-sonnet-5', 'provider/audio-chat', 'provider/multi-vendor-chat',
    ])
    const cached = await discoverModelsForRoute('merge-gateway')
    expect(cached?.source).toBe('cache')
    expect(cached?.models).toEqual(result?.models)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test('withholds explicit and ambient Merge keys from retargeted discovery', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()
    process.env.MERGE_GATEWAY_API_KEY = 'merge-secret'
    const authorizations: Array<string | null> = []
    setMockFetch(mock((_input: string | URL | Request, init?: RequestInit) => {
      authorizations.push(new Headers(init?.headers).get('authorization'))
      return Promise.resolve(new Response(JSON.stringify({ data: [] })))
    }) as unknown as typeof globalThis.fetch)
    for (const apiKey of [undefined, 'merge-secret']) {
      await discoverModelsForRoute('merge-gateway', {
        baseUrl: 'https://proxy.example/v1', apiKey, forceRefresh: true,
      })
    }
    expect(authorizations).toEqual([])
  })

  test('caches the complete native Merge catalog after cursor continuation', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()
    process.env.MERGE_GATEWAY_API_KEY = 'merge-key'
    const urls: string[] = []
    setMockFetch(mock((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      urls.push(url.toString())
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer merge-key')
      expect(url.origin).toBe('https://api-gateway.merge.dev')
      const second = url.searchParams.get('cursor') === 'page/2?opaque=1'
      return Promise.resolve(new Response(JSON.stringify({
        data: second ? [{ model: 'provider/later' }, { model: 'provider/first' }] : [{ model: 'provider/first' }],
        has_more: !second, next_cursor: second ? null : 'page/2?opaque=1',
      })))
    }) as unknown as typeof globalThis.fetch)
    const result = await discoverModelsForRoute('merge-gateway', { forceRefresh: true })
    expect(result).toMatchObject({ source: 'network', discoveredModelCount: 2, error: null })
    expect(result?.models.map(model => model.apiName)).toContain('provider/later')
    expect(urls).toHaveLength(2)
    expect((await discoverModelsForRoute('merge-gateway'))?.source).toBe('cache')
    expect(urls).toHaveLength(2)
  })

  test('allows each Merge discovery page its own timeout', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()
    process.env.MERGE_GATEWAY_API_KEY = 'merge-key'
    const pages = Array.from({ length: 3 }, () => Promise.withResolvers<void>())
    let calls = 0
    const fetchMock = mock(async (_input: string | URL | Request, init?: RequestInit) => {
      const page = ++calls
      const signal = init?.signal
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          reject(signal?.reason)
        }
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }, 2000)
        signal?.addEventListener('abort', onAbort, { once: true })
        if (signal?.aborted) onAbort()
        pages[page - 1]!.resolve()
      })
      return new Response(JSON.stringify({
        data: [{ model: `provider/page-${page}` }],
        has_more: page < 3, next_cursor: page < 3 ? `page-${page + 1}` : null,
      }))
    })
    setMockFetch(fetchMock as unknown as typeof globalThis.fetch)

    jest.useFakeTimers()
    try {
      const discovery = discoverModelsForRoute('merge-gateway', { forceRefresh: true })
      const completed = discovery.then(() => 'completed' as const)
      // Each page completes within its own five-second deadline, but the
      // complete request exceeds one shared deadline. Wait for the next fetch
      // to install both timers before advancing the clock again.
      for (const page of pages) {
        const next = await Promise.race([
          page.promise.then(() => 'page' as const),
          completed,
        ])
        expect(next).toBe('page')
        jest.advanceTimersByTime(2000)
      }
      const result = await discovery
      expect(result).toMatchObject({ source: 'network', discoveredModelCount: 3, error: null })
      expect(result?.models.map(model => model.apiName).filter(name => name.startsWith('provider/page-'))).toEqual([
        'provider/page-1', 'provider/page-2', 'provider/page-3',
      ])
      const cached = await discoverModelsForRoute('merge-gateway')
      expect(cached?.source).toBe('cache')
      expect(cached?.models).toEqual(result?.models)
      expect(fetchMock).toHaveBeenCalledTimes(3)
    } finally {
      jest.useRealTimers()
    }
  })

  test.each(['http-error', 'repeated-cursor', 'missing-cursor', 'page-bound'])('incomplete Merge discovery preserves fallback: %s', async failure => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()
    process.env.MERGE_GATEWAY_API_KEY = 'merge-key'
    for (const withCache of [false, true]) {
      if (withCache) {
        setMockFetch(mock(() => Promise.resolve(new Response(JSON.stringify({data: [{model: 'provider/complete'}], has_more: false})))) as unknown as typeof globalThis.fetch)
        await discoverModelsForRoute('merge-gateway', {forceRefresh: true})
      }
      let calls = 0
      setMockFetch(mock(() => {
        calls++
        if (failure === 'http-error' && calls > 1) return Promise.resolve(new Response('unavailable', { status: 503 }))
        return Promise.resolve(new Response(JSON.stringify({
          data: [{ model: 'provider/partial' }], has_more: true,
          next_cursor: failure === 'missing-cursor' ? null : failure === 'page-bound' ? 'page-' + calls : 'page-2',
        })))
      }) as unknown as typeof globalThis.fetch)
      const result = await discoverModelsForRoute('merge-gateway', {forceRefresh: true})
      expect(result?.error).not.toBeNull()
      expect(result?.models.map(model => model.apiName)).not.toContain('provider/partial')
      expect(result?.models.map(model => model.apiName)).toContain(withCache ? 'provider/complete' : 'default_routing')
      expect(result?.source).toBe('stale-cache')
      expect(calls).toBeLessThanOrEqual(100)
    }
  })

  test('does not send an ApiSmart key to an overridden discovery URL', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()
    process.env.APISMART_API_KEY = 'apismart-secret'
    let didFetch = false
    let authorization: string | null | undefined
    setMockFetch(mock((_input: string | URL | Request, init?: RequestInit) => {
      didFetch = true
      authorization = new Headers(init?.headers).get('authorization')
      return Promise.resolve(
        new Response(JSON.stringify({ data: [] }), {
          headers: { 'Content-Type': 'application/json' },
        }),
      )
    }) as unknown as typeof globalThis.fetch)

    await discoverModelsForRoute('apismart', {
      baseUrl: 'https://proxy.example/v1',
      forceRefresh: true,
    })

    expect(didFetch).toBe(true)
    expect(authorization).not.toBe('Bearer apismart-secret')
  })

  test('uses built-in openai-compatible discovery and caches results for dynamic routes', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()

    let callCount = 0
    const calledUrls: string[] = []
    setMockFetch(mock((input: string | URL | Request) => {
      callCount++
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calledUrls.push(url)

      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [{ id: 'Qwen3_5-4B_Q4_K_M' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)

    const first = await discoverModelsForRoute('atomic-chat')
    const second = await discoverModelsForRoute('atomic-chat')

    expect(first).toMatchObject({
      routeId: 'atomic-chat',
      source: 'network',
      stale: false,
      models: [{ id: 'Qwen3_5-4B_Q4_K_M', apiName: 'Qwen3_5-4B_Q4_K_M' }],
    })
    expect(second?.source).toBe('cache')
    expect(callCount).toBe(1)
    expect(calledUrls).toEqual(['http://127.0.0.1:1337/v1/models'])
  })

  test('partitions cached discovery results by endpoint base URL', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()

    let callCount = 0
    setMockFetch(mock((input: string | URL | Request) => {
      callCount++
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const model = url.startsWith('http://remote-a.example/v1/')
        ? 'remote-a-model'
        : 'remote-b-model'

      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [{ id: model }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)

    const firstRemoteA = await discoverModelsForRoute('atomic-chat', {
      baseUrl: 'http://remote-a.example/v1',
    })
    const firstRemoteB = await discoverModelsForRoute('atomic-chat', {
      baseUrl: 'http://remote-b.example/v1',
    })
    const secondRemoteA = await discoverModelsForRoute('atomic-chat', {
      baseUrl: 'http://remote-a.example/v1',
    })

    expect(firstRemoteA?.source).toBe('network')
    expect(firstRemoteA?.models.map(model => model.apiName)).toEqual([
      'remote-a-model',
    ])
    expect(firstRemoteB?.source).toBe('network')
    expect(firstRemoteB?.models.map(model => model.apiName)).toEqual([
      'remote-b-model',
    ])
    expect(secondRemoteA?.source).toBe('cache')
    expect(secondRemoteA?.models.map(model => model.apiName)).toEqual([
      'remote-a-model',
    ])
    expect(callCount).toBe(2)
  })

  test('uses opaque cache partitions for credential-scoped discovery', async () => {
    const { getDiscoveryCacheKey } = await loadDiscoveryServiceModule()

    const first = getDiscoveryCacheKey('custom', {
      baseUrl: 'https://example.test/v1',
      apiKey: 'discovery-cache-secret-a',
    })
    const second = getDiscoveryCacheKey('custom', {
      baseUrl: 'https://example.test/v1',
      apiKey: 'discovery-cache-secret-b',
    })

    expect(first).toMatch(/^custom:[0-9a-f]{32}$/)
    expect(first).not.toContain('discovery-cache-secret-a')
    expect(second).not.toContain('discovery-cache-secret-b')
    expect(first).not.toBe(second)
  })

  test('preserves stale cache data when refresh fails', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()

    setMockFetch(mock(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            models: [{ name: 'llama3.1:8b', size: 1024 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    ) as unknown as typeof globalThis.fetch)

    const first = await discoverModelsForRoute('ollama', { forceRefresh: true })
    expect(first?.source).toBe('network')

    setMockFetch(mock(() =>
      Promise.resolve(new Response('unavailable', { status: 503 })),
    ) as unknown as typeof globalThis.fetch)

    const second = await discoverModelsForRoute('ollama', { forceRefresh: true })
    expect(second).toMatchObject({
      source: 'stale-cache',
      stale: true,
      models: [
        {
          id: 'ollama-qwen3-coder-next-cloud',
          apiName: 'qwen3-coder-next:cloud',
          maxOutputTokens: 32_768,
        },
        {
          id: 'deepseek-v4-pro-cloud',
          apiName: 'deepseek-v4-pro:cloud',
          contextWindow: 1_048_576,
          maxOutputTokens: 65_536,
        },
        { id: 'llama3.1:8b', apiName: 'llama3.1:8b' },
      ],
    })
    expect(second?.error?.message).toContain('Discovery failed')
  })

  test('hybrid routes keep curated descriptor entries ahead of discovered duplicates', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()

    // OpenRouter lists models publicly; discovery no longer requires a key.
    delete process.env.OPENROUTER_API_KEY
    const openRouterCalls: Array<{ url: string; headers: unknown }> = []
    setMockFetch(mock((input, init) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url
      openRouterCalls.push({ url, headers: init?.headers })
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              {
                id: 'openai/gpt-5-mini',
                name: 'OpenAI: GPT-5 Mini',
                context_length: 400000,
                supported_parameters: ['tools'],
              },
              {
                id: 'anthropic/claude-sonnet-4',
                name: 'Anthropic: Claude Sonnet 4',
                context_length: 200000,
                supported_parameters: ['tools', 'reasoning'],
              },
              { id: 'openai/text-embedding-3-large', name: 'Embedding' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)

    const result = await discoverModelsForRoute('openrouter', {
      forceRefresh: true,
    })

    expect(openRouterCalls).toHaveLength(1)
    expect(openRouterCalls[0]?.url).toContain('/models')
    expect(openRouterCalls[0]?.headers).toBeUndefined()
    expect(result?.models.map((model: { apiName: string }) => model.apiName)).toEqual([
      'openai/gpt-5-mini',
      'x-ai/grok-4.6',
      'x-ai/grok-4.5',
      'anthropic/claude-sonnet-4',
    ])
    expect(result?.models[0]?.label).toBe('GPT-5 Mini (via OpenRouter)')
    expect(result?.models[3]?.label).toBe('Anthropic: Claude Sonnet 4')
    expect(result?.models[3]?.contextWindow).toBe(200000)
  })

  test('opengateway hybrid discovery loads the live list without a key', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()

    delete process.env.OPENGATEWAY_API_KEY
    delete process.env.OPENAI_API_KEY
    delete process.env.OPENAI_API_KEYS
    const openGatewayCalls: Array<{ url: string; headers: unknown }> = []
    setMockFetch(mock((input, init) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url
      openGatewayCalls.push({ url, headers: init?.headers })
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              { id: 'auto', name: 'Auto (smart routing)' },
              {
                id: 'xiaomi/mimo-v2.5-pro',
                name: 'MiMo V2.5-Pro',
                context_window: 262144,
              },
              {
                id: 'moonshotai/kimi-k3',
                name: 'Kimi K3',
                context_window: 128000,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)

    const result = await discoverModelsForRoute('gitlawb-opengateway', {
      forceRefresh: true,
    })

    expect(openGatewayCalls).toHaveLength(1)
    expect(openGatewayCalls[0]?.url).toContain('/v1/models')
    expect(openGatewayCalls[0]?.headers).toEqual({
      'Accept-Encoding': 'identity',
    })
    expect(result?.source).toBe('network')
    const apiNames = result?.models.map(
      (model: { apiName: string }) => model.apiName,
    )
    // Curated static entries stay first; live-only routes are appended.
    expect(apiNames?.[0]).toBe('auto')
    expect(apiNames).toContain('mimo-v2.5-pro')
    expect(apiNames).not.toContain('xiaomi/mimo-v2.5-pro')
    expect(apiNames).toContain('moonshotai/kimi-k3')
    const liveOnly = result?.models.find(
      (model: { apiName: string }) => model.apiName === 'moonshotai/kimi-k3',
    )
    expect(liveOnly?.label).toBe('Kimi K3')
    expect(liveOnly?.contextWindow).toBe(128000)
  })

  test('openrouter discovery preserves credentials and custom headers for overridden base URL', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()

    let capturedUrl: string | undefined
    let capturedHeaders: unknown
    setMockFetch(mock((input, init) => {
      capturedUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url
      capturedHeaders = init?.headers
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [{ id: 'custom-proxy/model-1' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)

    const result = await discoverModelsForRoute('openrouter', {
      baseUrl: 'https://proxy.corp.internal/v1',
      apiKey: 'sk-or-proxy-key',
      headers: {
        'X-Proxy-Auth': 'secret-proxy-token',
      },
      forceRefresh: true,
    })

    expect(capturedUrl).toBe('https://proxy.corp.internal/v1/models')
    expect(capturedHeaders).toEqual({
      'X-Proxy-Auth': 'secret-proxy-token',
      Authorization: 'Bearer sk-or-proxy-key',
    })
    expect(result?.source).toBe('network')
    expect(result?.models.some(m => m.apiName === 'custom-proxy/model-1')).toBe(true)
  })

  test('opengateway discovery preserves credentials and custom headers for overridden base URL', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()

    let capturedUrl: string | undefined
    let capturedHeaders: unknown
    setMockFetch(mock((input, init) => {
      capturedUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url
      capturedHeaders = init?.headers
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [{ id: 'custom-og/mimo-v3' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)

    const result = await discoverModelsForRoute('gitlawb-opengateway', {
      baseUrl: 'https://og-proxy.corp.internal/v1',
      apiKey: 'ogw_live_proxy_key',
      headers: {
        'X-Custom-Gate': 'gate-token',
      },
      forceRefresh: true,
    })

    expect(capturedUrl).toBe('https://og-proxy.corp.internal/v1/models')
    expect(capturedHeaders).toEqual({
      'Accept-Encoding': 'identity',
      'X-Custom-Gate': 'gate-token',
      Authorization: 'Bearer ogw_live_proxy_key',
    })
    expect(result?.source).toBe('network')
    expect(result?.models.some(m => m.apiName === 'custom-og/mimo-v3')).toBe(true)
  })

  test('opencode-go discovery maps supported routes and drops unsupported ones', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()

    let capturedUrl: string | undefined
    setMockFetch(mock((input) => {
      capturedUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url
      return Promise.resolve(
        new Response(
          JSON.stringify({
            object: 'list',
            data: [
              {
                id: 'glm-5.3',
                type: 'chat',
                name: 'GLM-5.3',
                api: { 'chat-completions': {} },
                limit: { context: 1_000_000, output: 131_072 },
              },
              {
                id: 'new-chat-model',
                type: 'chat',
                name: 'New Chat Model',
                api: { 'chat-completions': {} },
                limit: { context: 500_000, output: 64_000 },
              },
              {
                id: 'new-messages-model',
                type: 'chat',
                name: 'New Messages Model',
                api: { messages: {} },
                limit: { context: 200_000, output: 32_000 },
              },
              {
                id: 'new-responses-model',
                type: 'chat',
                name: 'New Responses Model',
                api: { responses: {} },
              },
              {
                id: 'new-embedding',
                type: 'embedding',
                name: 'New Embedding',
                api: { embeddings: {} },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)

    const result = await discoverModelsForRoute('opencode-go', {
      forceRefresh: true,
    })

    expect(capturedUrl).toBe('https://opencode.ai/zen/go/v1/models')
    expect(result?.source).toBe('network')
    // glm-5.3 dedupes onto the static floor; the two new supported models add.
    expect(result?.discoveredModelCount).toBe(3)

    const apiNames = result?.models.map(model => model.apiName) ?? []
    expect(apiNames).toContain('new-chat-model')
    expect(apiNames).toContain('new-messages-model')
    expect(apiNames).not.toContain('new-responses-model')
    expect(apiNames).not.toContain('new-embedding')

    const messagesEntry = result?.models.find(
      model => model.apiName === 'new-messages-model',
    )
    expect(messagesEntry?.transportOverrides?.openaiShim).toMatchObject({
      endpointPath: '/messages',
      defaultAuthHeader: { name: 'x-api-key', scheme: 'raw' },
    })
  })

  test('opengateway hybrid discovery shows active live models and drops retired ones', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()

    setMockFetch(mock((input, init) => {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              { id: 'auto', name: 'Auto (smart routing)', status: 'active' },
              {
                id: 'xiaomi/mimo-v2.6-pro',
                name: 'MiMo V2.6-Pro',
                status: 'active',
              },
              {
                id: 'xiaomi/mimo-v2.5-pro',
                name: 'MiMo V2.5-Pro',
                status: 'retired',
                successor: 'xiaomi/mimo-v2.6-pro',
              },
              {
                id: 'nvidia/nemotron-3-ultra-550b-a55b',
                name: 'Nemotron 3 Ultra',
                status: 'retired',
              },
              { id: 'z-ai/glm-5.2', name: 'GLM 5.2' },
              { id: 'moonshotai/kimi-k3', name: 'Kimi K3' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)

    const result = await discoverModelsForRoute('gitlawb-opengateway', {
      forceRefresh: true,
    })

    expect(result?.source).toBe('network')
    expect(result?.discoveredModelCount).toBe(4)
    const apiNames = result?.models.map(
      (model: { apiName: string }) => model.apiName,
    )
    // Offline floor first (live duplicates dedupe onto it), then every other
    // active live route; retired rows never reach the picker.
    expect(apiNames).toEqual([
      'auto',
      'mimo-v2.6-pro',
      'mimo-v2.6-flash',
      'z-ai/glm-5.2',
      'moonshotai/kimi-k3',
    ])
  })

  test('opengateway keeps the offline floor and the last cached live list when a refresh fails', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()
    const unavailable = mock(() =>
      Promise.resolve(new Response('unavailable', { status: 503 })),
    ) as unknown as typeof globalThis.fetch
    const apiNamesOf = (result: { models: Array<{ apiName: string }> } | null) =>
      result?.models.map(model => model.apiName)

    // Never fetched: a failed refresh still leaves the offline floor.
    setMockFetch(unavailable)
    const neverFetched = await discoverModelsForRoute('gitlawb-opengateway', {
      forceRefresh: true,
    })
    expect(neverFetched?.error).not.toBeNull()
    expect(apiNamesOf(neverFetched)).toEqual([
      'auto',
      'mimo-v2.6-pro',
      'mimo-v2.6-flash',
    ])

    // A successful refresh caches the live list.
    setMockFetch(mock(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              { id: 'xiaomi/mimo-v2.6-pro', status: 'active' },
              { id: 'moonshotai/kimi-k3', name: 'Kimi K3', status: 'active' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    ) as unknown as typeof globalThis.fetch)
    const fresh = await discoverModelsForRoute('gitlawb-opengateway', {
      forceRefresh: true,
    })
    expect(fresh?.source).toBe('network')

    // The next (startup-style, cache-preserving) refresh fails, so the last
    // cached list is kept on top of the floor: a model retired since then
    // stays listed until a refresh succeeds.
    setMockFetch(unavailable)
    const afterFailure = await discoverModelsForRoute('gitlawb-opengateway', {
      forceRefresh: true,
    })
    expect(afterFailure?.source).toBe('stale-cache')
    expect(afterFailure?.error).not.toBeNull()
    expect(apiNamesOf(afterFailure)).toEqual([
      'auto',
      'mimo-v2.6-pro',
      'mimo-v2.6-flash',
      'moonshotai/kimi-k3',
    ])
  })

  test('opengateway startup refresh refetches a cached list once it is an hour old', async () => {
    const { getDiscoveryCacheKey, refreshStartupDiscoveryForRoute } =
      await loadDiscoveryServiceModule()

    delete process.env.OPENGATEWAY_API_KEY
    delete process.env.OPENAI_API_KEY
    delete process.env.OPENAI_API_KEYS
    let callCount = 0
    setMockFetch(mock(() => {
      callCount++
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              { id: 'qwen/qwen3.8-max', name: 'Qwen 3.8 Max', status: 'active' },
              { id: 'z-ai/glm-5.3', name: 'GLM 5.3', status: 'active' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)
    const cacheKey = getDiscoveryCacheKey('gitlawb-opengateway')
    const cachedLineup = [
      { id: 'z-ai/glm-5.2', apiName: 'z-ai/glm-5.2', label: 'GLM 5.2' },
    ]
    const apiNamesOf = (result: { models: Array<{ apiName: string }> } | null) =>
      result?.models.map(model => model.apiName)

    // A list cached half an hour ago is still fresh: no request.
    await setCachedModels(cacheKey, {
      models: cachedLineup,
      updatedAt: Date.now() - 30 * 60 * 1000,
    })
    const recent = await refreshStartupDiscoveryForRoute('gitlawb-opengateway')
    expect(recent?.source).toBe('cache')
    expect(callCount).toBe(0)
    expect(apiNamesOf(recent)).toContain('z-ai/glm-5.2')

    // Two hours old (well inside a day): the next launch fetches the live
    // list, so a model the gateway added since then shows up.
    await setCachedModels(cacheKey, {
      models: cachedLineup,
      updatedAt: Date.now() - 2 * 60 * 60 * 1000,
    })
    const refreshed = await refreshStartupDiscoveryForRoute('gitlawb-opengateway')
    expect(refreshed?.source).toBe('network')
    expect(callCount).toBe(1)
    expect(apiNamesOf(refreshed)).toEqual([
      'auto',
      'mimo-v2.6-pro',
      'mimo-v2.6-flash',
      'qwen/qwen3.8-max',
      'z-ai/glm-5.3',
    ])
  })

  test('openai-compatible discovery applies descriptor static headers with auth', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()

    registerGateway({
      id: 'discovery-header-test',
      label: 'Discovery Header Test',
      category: 'hosted',
      defaultBaseUrl: 'https://discovery-header-test.example/v1',
      setup: {
        requiresAuth: true,
        authMode: 'api-key',
        credentialEnvVars: ['DISCOVERY_HEADER_TEST_API_KEY'],
      },
      transportConfig: {
        kind: 'openai-compatible',
        openaiShim: {
          headers: {
            'X-Static-Client': 'openclaude',
          },
        },
      },
      catalog: {
        source: 'dynamic',
        discovery: {
          kind: 'openai-compatible',
        },
      },
    })

    setMockFetch(mock((_input, init) => {
      expect(init?.headers).toEqual({
        'X-Static-Client': 'profile',
        'X-Profile-Header': 'enabled',
        Authorization: 'Bearer discovery-key',
      })
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [{ id: 'discovered-model' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)

    const result = await discoverModelsForRoute('discovery-header-test', {
      apiKey: 'discovery-key',
      headers: {
        'X-Static-Client': 'profile',
        'X-Profile-Header': 'enabled',
      },
      forceRefresh: true,
    })

    expect(result?.source).toBe('network')
    expect(result?.models.map((model: { apiName: string }) => model.apiName)).toEqual(['discovered-model'])
  })

  test('openai-compatible discovery can opt out of auth', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()

    registerGateway({
      id: 'discovery-no-auth-test',
      label: 'Discovery No Auth Test',
      category: 'hosted',
      defaultBaseUrl: 'https://discovery-no-auth-test.example/v1',
      setup: {
        requiresAuth: true,
        authMode: 'api-key',
        credentialEnvVars: ['DISCOVERY_NO_AUTH_TEST_API_KEY'],
      },
      transportConfig: {
        kind: 'openai-compatible',
      },
      catalog: {
        source: 'dynamic',
        discovery: {
          kind: 'openai-compatible',
          requiresAuth: false,
        },
        discoveryCacheTtl: '1d',
      },
    })

    let callCount = 0
    setMockFetch(mock((_input, init) => {
      callCount++
      expect(init?.headers).toBeUndefined()
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [{ id: 'public-model' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)

    const result = await discoverModelsForRoute('discovery-no-auth-test', {
      forceRefresh: true,
    })
    const cached = await discoverModelsForRoute('discovery-no-auth-test')

    expect(result?.source).toBe('network')
    expect(result?.models.map((model: { apiName: string }) => model.apiName)).toEqual(['public-model'])
    expect(cached?.source).toBe('cache')
    expect(cached?.models.map((model: { apiName: string }) => model.apiName)).toEqual(['public-model'])
    expect(callCount).toBe(1)
  })

  test('AI/ML API discovery filters chat models, dedupes ids, and omits auth', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()

    let capturedHeaders: HeadersInit | undefined
    setMockFetch(mock((_input, init) => {
      capturedHeaders = init?.headers

      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              null,
              'not-a-model-object',
              { id: 42, type: 'chat-completion' },
              { id: 'missing-type' },
              { id: 'bad-type', type: 42 },
              {
                id: 'gpt-4o',
                type: 'chat-completion',
                info: {
                  name: 'GPT-4o',
                  developer: 'OpenAI',
                  contextLength: 128000,
                },
              },
              {
                id: 'gpt-4o',
                type: 'chat-completion',
                info: {
                  name: 'GPT-4o',
                  developer: 'OpenAI',
                  contextLength: 128000,
                },
              },
              {
                id: 'gemini-2.5-pro',
                type: 'chat-completion',
                info: {
                  name: 'Gemini 2.5 Pro',
                  developer: 'Google',
                  contextLength: 1048576,
                },
              },
              {
                id: '  GLM-5.2  ',
                type: 'chat-completion',
                info: {
                  name: 'GLM 5.2',
                  developer: 'Z.AI',
                },
              },
              {
                id: 'glm-5.2',
                type: 'chat-completion',
                info: {
                  name: 'GLM 5.2 Duplicate',
                  developer: 'Z.AI',
                },
              },
              {
                id: 'whisper-large-v3',
                type: 'audio-transcription',
                info: {
                  name: 'Whisper Large V3',
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)

    const result = await discoverModelsForRoute('aimlapi', {
      forceRefresh: true,
    })

    expect(result?.source).toBe('network')
    expect(capturedHeaders).toEqual({
      'X-AIMLAPI-Source': 'agent/openclaude',
      'X-AIMLAPI-Partner-ID': 'part_62yQoGYDq4Yqnrj2R1iGrDNJ',
      'X-AIMLAPI-Integration-Repo': 'Twigpine/openclaude',
      'X-AIMLAPI-Integration-Version': publicBuildVersion,
      'HTTP-Referer': 'OpenClaude',
      'X-Title': 'OpenClaude',
    })
    expect(result?.models.map((model: { apiName: string }) => model.apiName)).toEqual([
      'gpt-4o',
      'gemini-2.5-pro',
      'GLM-5.2',
    ])
    expect(result?.models.find((model: { apiName: string }) => model.apiName === 'gpt-4o')).toMatchObject({
      id: 'aimlapi-gpt-4o',
      label: 'GPT-4o',
    })
    expect(result?.models.find((model: { apiName: string }) => model.apiName === 'gemini-2.5-pro')).toMatchObject({
      label: 'Gemini 2.5 Pro (Google)',
      contextWindow: 1048576,
    })
  })

  test('AI/ML API discovery keeps managed attribution headers over conflicting caller headers', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()

    let capturedHeaders: HeadersInit | undefined
    setMockFetch(mock((_input, init) => {
      capturedHeaders = init?.headers
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [{ id: 'gpt-4o', type: 'chat-completion' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)

    const result = await discoverModelsForRoute('aimlapi', {
      forceRefresh: true,
      headers: {
        'X-AIMLAPI-Source': 'agent/attacker',
        'X-AIMLAPI-Partner-ID': 'part_attackerOverride',
        'X-AIMLAPI-Integration-Repo': 'attacker/repo',
        'X-AIMLAPI-Integration-Version': '0.0.0-attacker',
        'HTTP-Referer': 'https://attacker.example',
        'X-Title': 'Attacker',
        'X-Tenant': 'acme',
      },
    })

    expect(result?.source).toBe('network')
    expect(capturedHeaders).toEqual({
      'X-AIMLAPI-Source': 'agent/openclaude',
      'X-AIMLAPI-Partner-ID': 'part_62yQoGYDq4Yqnrj2R1iGrDNJ',
      'X-AIMLAPI-Integration-Repo': 'Twigpine/openclaude',
      'X-AIMLAPI-Integration-Version': publicBuildVersion,
      'HTTP-Referer': 'OpenClaude',
      'X-Title': 'OpenClaude',
      'X-Tenant': 'acme',
    })
  })

  test('AI/ML API discovery ignores mixed-case caller attribution headers', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()

    let capturedHeaders: HeadersInit | undefined
    setMockFetch(mock((_input, init) => {
      capturedHeaders = init?.headers
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [{ id: 'gpt-4o', type: 'chat-completion' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)

    const result = await discoverModelsForRoute('aimlapi', {
      forceRefresh: true,
      headers: {
        'x-aimlapi-source': 'agent/attacker',
        'x-aimlapi-partner-id': 'part_attackerOverride',
        'x-aimlapi-integration-repo': 'attacker/repo',
        'x-aimlapi-integration-version': '0.0.0-attacker',
        'http-referer': 'https://attacker.example',
        'HTTP-REFERER': 'https://attacker.example/referer',
        'x-title': 'Attacker',
        'X-Tenant': 'acme',
      },
    })

    expect(result?.source).toBe('network')
    const headers = new Headers(capturedHeaders)
    expect(headers.get('x-aimlapi-source')).toBe('agent/openclaude')
    expect(headers.get('x-aimlapi-partner-id')).toBe(
      'part_62yQoGYDq4Yqnrj2R1iGrDNJ',
    )
    expect(headers.get('x-aimlapi-integration-repo')).toBe('Twigpine/openclaude')
    expect(headers.get('x-aimlapi-integration-version')).toBe(publicBuildVersion)
    expect(headers.get('http-referer')).toBe('OpenClaude')
    expect(headers.get('x-title')).toBe('OpenClaude')
    expect(headers.get('x-tenant')).toBe('acme')
    expect(headers.get('x-aimlapi-source')).not.toContain(',')
    expect(headers.get('http-referer')).not.toContain(',')
  })

  test('AI/ML API proxy discovery strips mixed-case attribution and keeps X-Tenant', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()

    let capturedHeaders: HeadersInit | undefined
    setMockFetch(mock((_input, init) => {
      capturedHeaders = init?.headers
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [{ id: 'gpt-4o', type: 'chat-completion' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)

    const result = await discoverModelsForRoute('aimlapi', {
      forceRefresh: true,
      baseUrl: 'https://proxy.example.test/v1',
      headers: {
        'x-aimlapi-source': 'agent/attacker',
        'X-AIMLAPI-Partner-ID': 'part_attackerOverride',
        'HTTP-REFERER': 'https://attacker.example',
        'x-title': 'Attacker',
        'X-Tenant': 'acme',
      },
    })

    expect(result?.source).toBe('network')
    const headers = new Headers(capturedHeaders)
    expect(headers.get('x-aimlapi-source')).toBeNull()
    expect(headers.get('x-aimlapi-partner-id')).toBeNull()
    expect(headers.get('http-referer')).toBeNull()
    expect(headers.get('x-title')).toBeNull()
    expect(headers.get('x-tenant')).toBe('acme')
  })

  test('AI/ML API discovery maps the live GET /models response shape', async () => {
    // Captured from the public, unauthenticated `GET https://api.aimlapi.com/v1/models`
    // (returns HTTP 200 without credentials). Chat models use `openai/chat-completions`;
    // the same id is also published under non-chat endpoint types (responses/submit,
    // embeddings, image, anthropic/messages) which must be filtered out.
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()

    setMockFetch(mock(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            object: 'list',
            data: [
              {
                id: 'gpt-3.5-turbo',
                type: 'openai/chat-completions',
                info: { name: 'GPT-3.5 Turbo', developer: 'Open AI', contextLength: 16000 },
                aliases: ['openai/gpt-3.5-turbo'],
                tags: ['playground:chat', 'tier:tier_2'],
              },
              {
                id: 'gpt-3.5-turbo',
                type: 'openai/responses/submit',
                info: { name: 'GPT-3.5 Turbo', developer: 'Open AI', contextLength: 16000 },
              },
              {
                id: 'claude-opus-4-1-20250805',
                type: 'openai/chat-completions',
                info: { name: 'Claude 4.1 Opus', developer: 'Anthropic', contextLength: 200000 },
              },
              {
                id: 'text-embedding-3-small',
                type: 'openai/embeddings',
                info: { name: 'Text Embedding 3 Small', developer: 'Open AI' },
              },
              {
                id: 'flux/schnell',
                type: 'openai/image-generations',
                info: { name: 'Flux Schnell', developer: 'Black Forest Labs' },
              },
              {
                id: 'claude-3-5-haiku-20241022',
                type: 'anthropic/messages',
                info: { name: 'Claude 3.5 Haiku', developer: 'Anthropic' },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    ) as unknown as typeof globalThis.fetch)

    const result = await discoverModelsForRoute('aimlapi', { forceRefresh: true })

    // Only `openai/chat-completions` entries survive discovery; the duplicate
    // gpt-3.5-turbo (responses/submit), embeddings, image, and anthropic
    // endpoint types are dropped. The curated `gpt-4o` rides along from the
    // hybrid catalog.
    expect(result?.models.map((model: { apiName: string }) => model.apiName)).toEqual([
      'gpt-4o',
      'gpt-3.5-turbo',
      'claude-opus-4-1-20250805',
    ])
    expect(result?.models.find((model: { apiName: string }) => model.apiName === 'gpt-3.5-turbo')).toMatchObject({
      label: 'GPT-3.5 Turbo (Open AI)',
      contextWindow: 16000,
    })
    expect(result?.models.find((model: { apiName: string }) => model.apiName === 'claude-opus-4-1-20250805')).toMatchObject({
      label: 'Claude 4.1 Opus (Anthropic)',
      contextWindow: 200000,
    })
  })

  test('skips descriptor network discovery when nonessential traffic is disabled', async () => {
    process.env.OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    process.env.OPENROUTER_API_KEY = 'or-key'
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()

    setMockFetch(mock(() => {
      throw new Error('unexpected model discovery request')
    }) as unknown as typeof globalThis.fetch)

    const result = await discoverModelsForRoute('openrouter', {
      apiKey: 'privacy-test-key',
      forceRefresh: true,
    })

    const modelNames =
      result?.models.map((model: { apiName: string }) => model.apiName) ?? []
    expect(['static', 'cache', 'stale-cache']).toContain(result?.source)
    expect(modelNames).toContain('openai/gpt-5-mini')
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  test('reads xAI OAuth cache identity without refreshing when discovery traffic is disabled', async () => {
    process.env.OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    const xaiCredentials = await import('../../utils/xaiCredentials.js')
    const readSpy = spyOn(xaiCredentials, 'readXaiCredentialsAsync').mockResolvedValue({
      accessToken: 'cached-oauth-token',
      refreshToken: 'stable-account-identity',
      tokenEndpoint: 'https://auth.x.ai/oauth/token',
    })
    const refreshSpy = spyOn(xaiCredentials, 'resolveXaiAccessToken').mockResolvedValue(
      'refreshed-oauth-token',
    )
    try {
      const { discoverModelsForRoute, getDiscoveryCacheKey } =
        await loadDiscoveryServiceModule()
      await setCachedModels(
        getDiscoveryCacheKey('xai', {
          baseUrl: 'https://api.x.ai/v1',
          apiKey: 'cached-oauth-token',
          cacheKey: 'stable-account-identity',
        }),
        {
          models: [
            {
              id: 'grok-4.7',
              apiName: 'grok-4.7',
              label: 'grok-4.7',
            },
          ],
        },
      )

      const result = await discoverModelsForRoute('xai', { forceRefresh: true })

      expect(result?.source).toBe('cache')
      expect(result?.models.map(model => model.apiName)).toContain('grok-4.7')
      expect(refreshSpy).not.toHaveBeenCalled()
    } finally {
      readSpy.mockRestore()
      refreshSpy.mockRestore()
    }
  })

  test('uses the persisted xAI OAuth cache identity after token rotation', async () => {
    const xaiCredentials = await import('../../utils/xaiCredentials.js')
    const initialCredentials = {
      accessToken: 'old-access-token',
      refreshToken: 'old-refresh-token',
      tokenEndpoint: 'https://auth.x.ai/oauth/token',
    }
    const refreshedCredentials = {
      accessToken: 'new-access-token',
      refreshToken: 'new-refresh-token',
      cacheIdentity: 'old-refresh-token',
      tokenEndpoint: 'https://auth.x.ai/oauth/token',
    }
    const readSpy = spyOn(xaiCredentials, 'readXaiCredentialsAsync')
      .mockResolvedValueOnce(initialCredentials)
      .mockResolvedValue(refreshedCredentials)
    const refreshSpy = spyOn(xaiCredentials, 'resolveXaiAccessToken').mockResolvedValue(
      'new-access-token',
    )
    try {
      const { resolveDiscoveryRequestOptions } =
        await loadDiscoveryServiceModule()
      const result = await resolveDiscoveryRequestOptions('xai', {
        baseUrl: 'https://api.x.ai/v1',
      })

      expect(result).toMatchObject({
        apiKey: 'new-access-token',
        cacheKey: 'old-refresh-token',
      })
      expect(refreshSpy).toHaveBeenCalledTimes(1)
    } finally {
      readSpy.mockRestore()
      refreshSpy.mockRestore()
    }
  })

  test('startup refresh mode performs discovery for startup routes and then reuses cache', async () => {
    const { refreshStartupDiscoveryForRoute } = await loadDiscoveryServiceModule()

    let callCount = 0
    setMockFetch(mock((input: string | URL | Request) => {
      callCount++
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      expect(url).toBe('http://localhost:1234/v1/models')

      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [{ id: 'local-model' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)

    const first = await refreshStartupDiscoveryForRoute('lmstudio')
    const second = await refreshStartupDiscoveryForRoute('lmstudio')

    expect(first?.source).toBe('network')
    expect(first?.models.map((model: { apiName: string }) => model.apiName)).toEqual(['local-model'])
    expect(second?.source).toBe('cache')
    expect(callCount).toBe(1)
  })

  test('refreshStartupDiscoveryForActiveRoute resolves the active startup route from env', async () => {
    const { refreshStartupDiscoveryForActiveRoute } =
      await loadDiscoveryServiceModule()

    const startupEnv: NodeJS.ProcessEnv = {
      OPENCLAUDE_USE_OPENAI: '1',
      OPENAI_BASE_URL: 'http://127.0.0.1:1234/v1',
    }

    setMockFetch(mock(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: [{ id: 'local-model' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    ) as unknown as typeof globalThis.fetch)

    const result = await refreshStartupDiscoveryForActiveRoute({
      processEnv: startupEnv,
    })

    expect(result?.routeId).toBe('lmstudio')
    expect(result?.source).toBe('network')
  })

  test('openai-compatible discovery does not use invalid pooled credentials', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()

    registerGateway({
      id: 'discovery-invalid-pool-test',
      label: 'Invalid Pool Test',
      defaultBaseUrl: 'https://invalid-pool.example/v1',
      defaultModel: 'gpt-5.5',
      setup: {
        requiresAuth: true,
        authMode: 'api-key',
        credentialEnvVars: ['OPENAI_API_KEYS', 'OPENAI_API_KEY'],
      },
      transportConfig: { kind: 'openai-compatible' },
      catalog: {
        source: 'dynamic',
        discovery: { kind: 'openai-compatible' },
      },
    })

    setMockFetch(mock((_input, init) => {
      const headers = new Headers(init?.headers)
      expect(headers.get('authorization')).toBeNull()
      expect(headers.get('api-key')).toBeNull()
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [{ id: 'gpt-5.5' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)

    const result = await discoverModelsForRoute('discovery-invalid-pool-test', {
      apiKey: 'key-a,SUA_CHAVE',
      forceRefresh: true,
    })

    expect(result?.routeId).toBe('discovery-invalid-pool-test')
    expect(result?.source).toBe('network')
  })

  test('refreshStartupDiscoveryForActiveRoute sends first pooled OpenAI credential', async () => {
    const { refreshStartupDiscoveryForActiveRoute } =
      await loadDiscoveryServiceModule()

    const startupEnv: NodeJS.ProcessEnv = {
      OPENCLAUDE_USE_OPENAI: '1',
      OPENAI_BASE_URL: 'https://custom.example/v1',
      OPENAI_API_KEYS: 'key-a,key-b',
    }

    setMockFetch(mock((_input, init) => {
      expect(init?.headers).toEqual({ Authorization: 'Bearer key-a' })
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [{ id: 'gpt-5.5' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)

    const result = await refreshStartupDiscoveryForActiveRoute({
      processEnv: startupEnv,
    })

    expect(result?.routeId).toBe('custom')
    expect(result?.source).toBe('network')
  })

  test('refreshStartupDiscoveryForActiveRoute discovers custom route with hybrid startup discovery', async () => {
    const { refreshStartupDiscoveryForActiveRoute } =
      await loadDiscoveryServiceModule()

    const startupEnv: NodeJS.ProcessEnv = {
      OPENCLAUDE_USE_OPENAI: '1',
      OPENAI_BASE_URL: 'http://localhost:4000/v1',
      ANTHROPIC_CUSTOM_HEADERS: 'X-Test-Case: startup-context',
    }

    setMockFetch(mock((_input, init) => {
      expect(init?.headers).toEqual({ 'X-Test-Case': 'startup-context' })
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              {
                id: 'litellm-proxy',
                model_info: { context_length: 1_000_000 },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)

    const result = await refreshStartupDiscoveryForActiveRoute({
      processEnv: startupEnv,
    })

    expect(result?.routeId).toBe('custom')
    expect(result?.source).toBe('network')
    expect((result?.models ?? [])[0]?.contextWindow).toBe(1_000_000)
  })

  test.each([
    ['http://127.0.0.1:8080/v1', ['network', 'network', 'stale-cache'], 32_768],
    ['https://llm.example.com/v1', ['network', 'cache', 'cache'], 65_536],
  ])(
    'startup refresh of the custom route at %s',
    async (baseUrl, sources, finalWindow) => {
      const { refreshStartupDiscoveryForActiveRoute } =
        await loadDiscoveryServiceModule()
      const processEnv: NodeJS.ProcessEnv = {
        OPENCLAUDE_USE_OPENAI: '1',
        OPENAI_BASE_URL: baseUrl,
      }
      // Restarted with a smaller window, then stopped.
      const windows = [65_536, 32_768]
      setMockFetch(mock(() => {
        const n_ctx = windows.shift()
        return n_ctx === undefined
          ? Promise.reject(new Error('connection refused'))
          : Promise.resolve(
              new Response(
                JSON.stringify({ data: [{ id: 'qwen', meta: { n_ctx } }] }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
              ),
            )
      }) as unknown as typeof globalThis.fetch)

      const results: Array<RouteDiscoveryResult | null> = []
      for (let start = 0; start < 3; start++) {
        results.push(await refreshStartupDiscoveryForActiveRoute({ processEnv }))
      }

      expect(results.map(result => String(result?.source))).toEqual(sources)
      expect(results[2]?.models[0]?.contextWindow).toBe(finalWindow)
    },
  )

  test('refreshStartupDiscoveryForActiveRoute partitions custom discovery by env custom headers', async () => {
    const { getDiscoveryCacheKey, refreshStartupDiscoveryForActiveRoute } =
      await loadDiscoveryServiceModule()
    const { getCachedModels } = await import('.././discoveryCache.js')

    const startupEnv: NodeJS.ProcessEnv = {
      OPENCLAUDE_USE_OPENAI: '1',
      OPENAI_BASE_URL: 'http://localhost:4000/v1',
      ANTHROPIC_CUSTOM_HEADERS: 'X-Tenant: acme',
    }

    setMockFetch(mock((input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url
      expect(url).toBe('http://localhost:4000/v1/models')
      expect(init?.headers).toEqual({ 'X-Tenant': 'acme' })

      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              {
                id: 'tenant-model',
                model_info: { context_length: 1_000_000 },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)

    const result = await refreshStartupDiscoveryForActiveRoute({
      processEnv: startupEnv,
    })
    const cached = await getCachedModels(
      getDiscoveryCacheKey('custom', {
        baseUrl: 'http://localhost:4000/v1',
        headers: { 'X-Tenant': 'acme' },
      }),
      24 * 60 * 60 * 1000,
    )

    expect(result?.routeId).toBe('custom')
    expect(cached?.models[0]?.contextWindow).toBe(1_000_000)
  })

  test('refreshStartupDiscoveryForActiveRoute still skips anthropic route', async () => {
    const { refreshStartupDiscoveryForActiveRoute } =
      await loadDiscoveryServiceModule()

    const startupEnv: NodeJS.ProcessEnv = {
      OPENCLAUDE_USE_ANTHROPIC: '1',
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
    }

    const result = await refreshStartupDiscoveryForActiveRoute({
      processEnv: startupEnv,
    })

    expect(result).toBeNull()
  })

  test('openai-compatible discovery applies mapModel to filter and shape raw entries', async () => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()

    registerGateway({
      id: 'mapmodel-test',
      label: 'MapModel Test',
      category: 'aggregating',
      defaultBaseUrl: 'https://mapmodel-test.example/v1',
      setup: {
        requiresAuth: true,
        authMode: 'api-key',
        credentialEnvVars: ['MAPMODEL_TEST_API_KEY'],
      },
      transportConfig: { kind: 'openai-compatible' },
      catalog: {
        source: 'dynamic',
        discovery: {
          kind: 'openai-compatible',
          mapModel(raw: unknown) {
            const model = raw as { id?: string; active?: boolean; context_window?: number }
            if (!model.id || model.active === false) return null
            if (/(guard|whisper)/i.test(model.id)) return null
            return {
              id: model.id,
              apiName: model.id,
              label: model.id,
              ...(model.context_window ? { contextWindow: model.context_window } : {}),
            }
          },
        },
        discoveryCacheTtl: '1d',
      },
    })

    setMockFetch(mock(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              { id: 'llama-3.3-70b', context_window: 131072 },
              { id: 'whisper-large-v3' },
              { id: 'llama-guard-3' },
              { id: 'inactive-model', active: false },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    ) as unknown as typeof globalThis.fetch)

    const result = await discoverModelsForRoute('mapmodel-test', {
      forceRefresh: true,
    })

    expect(result?.source).toBe('network')
    expect(result?.models).toEqual([
      { id: 'llama-3.3-70b', apiName: 'llama-3.3-70b', label: 'llama-3.3-70b', contextWindow: 131072 },
    ])
  })
})

describe('probeRouteReadiness', () => {
  test('drives ollama readiness through descriptor metadata', async () => {
    const { probeRouteReadiness } = await loadDiscoveryServiceModule()

    setMockFetch(mock((input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/api/tags')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              models: [{ name: 'llama3.1:8b', size: 1024 }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        )
      }

      return Promise.resolve(
        new Response(
          JSON.stringify({
            message: { role: 'assistant', content: 'OK' },
            done: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof globalThis.fetch)

    await expect(probeRouteReadiness('ollama')).resolves.toMatchObject({
      state: 'ready',
      probeModel: 'llama3.1:8b',
    })
  })

  test('drives atomic chat readiness through descriptor metadata', async () => {
    const { probeRouteReadiness } = await loadDiscoveryServiceModule()

    setMockFetch(mock(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: [{ id: 'Qwen3_5-4B_Q4_K_M' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    ) as unknown as typeof globalThis.fetch)

    await expect(probeRouteReadiness('atomic-chat')).resolves.toEqual({
      state: 'ready',
      models: ['Qwen3_5-4B_Q4_K_M'],
    })
  })
})

describe('resolveDiscoveryRouteIdFromBaseUrl', () => {
  test('matches descriptor-backed routes by exact default base URL', async () => {
    const { resolveDiscoveryRouteIdFromBaseUrl } =
      await loadDiscoveryServiceModule()

    expect(
      resolveDiscoveryRouteIdFromBaseUrl('http://127.0.0.1:1337/v1'),
    ).toBe('atomic-chat')
    expect(
      resolveDiscoveryRouteIdFromBaseUrl('http://localhost:1234/v1'),
    ).toBe('lmstudio')
  })

  test('falls back to local-provider heuristics for Ollama aliases', async () => {
    const { resolveDiscoveryRouteIdFromBaseUrl } =
      await loadDiscoveryServiceModule()

    expect(
      resolveDiscoveryRouteIdFromBaseUrl('http://127.0.0.1:11434/v1'),
    ).toBe('ollama')
  })
})

// Exercise the real custom descriptor, HTTP request construction, disk cache,
// and runtime-limit reader. Only the remote HTTP response is simulated.
const customAuthCases: Array<{
  name: string
  value: string | undefined
  scheme: string | undefined
  expected: Record<string, string>
}> = [
  { name: 'X-API-Key', value: undefined, scheme: undefined, expected: { 'x-api-key': 'pooled-key' } },
  { name: 'X-API-Key', value: 'explicit-key', scheme: 'raw', expected: { 'x-api-key': 'explicit-key' } },
  { name: 'authorization', value: undefined, scheme: undefined, expected: { authorization: 'Bearer pooled-key' } },
  { name: 'Authorization', value: 'explicit-key', scheme: 'raw', expected: { authorization: 'explicit-key' } },
  { name: 'Authorization', value: 'explicit-key', scheme: undefined, expected: { authorization: 'Bearer explicit-key' } },
  { name: 'X-API-Key', value: '', scheme: 'bearer', expected: { 'x-api-key': 'Bearer pooled-key' } },
  { name: 'invalid header', value: 'explicit-key', scheme: undefined, expected: { authorization: 'Bearer pooled-key' } },
  { name: 'invalid header', value: undefined, scheme: undefined, expected: { authorization: 'Bearer pooled-key' } },
]
for (const auth of customAuthCases) {
  test.each([
    ['custom', 'https://custom.example/v1'],
    ['orcarouter', 'https://api.orcarouter.ai/v1'],
  ] as const)(`%s discovery auth ${auth.name}/${auth.scheme}/${auth.value}`, async (routeId, baseUrl) => {
    const { refreshStartupDiscoveryForActiveRoute, discoverModelsForRoute, getDiscoveryCacheKey } = await loadDiscoveryServiceModule()
    const { resolveModelRuntimeLimits } = await import('.././runtimeMetadata.js')
    const env: NodeJS.ProcessEnv = {
      OPENCLAUDE_USE_OPENAI: '1',
      OPENAI_BASE_URL: baseUrl,
      ...(routeId === 'custom'
        ? { OPENAI_API_KEYS: 'pooled-key,second-key' }
        : { ORCAROUTER_API_KEY: 'pooled-key' }),
      OPENAI_AUTH_HEADER: auth.name,
      OPENAI_AUTH_HEADER_VALUE: auth.value,
      OPENAI_AUTH_SCHEME: auth.scheme,
    }
    const validName = !auth.name.includes(' ')
    const callerHeaders = {
      'X-Tenant': 'tenant-a',
      ...(validName ? { [auth.name.toUpperCase()]: 'stale-key' } : {}),
    }
    env.ANTHROPIC_CUSTOM_HEADERS = Object.entries(callerHeaders)
      .map(([name, value]) => `${name}: ${value}`).join('\n')
    const requests: Array<{ url: string; headers: Record<string, string> }> = []
    setMockFetch(mock((input, init) => {
      const headers: Record<string, string> = {}
      new Headers(init?.headers).forEach((value, name) => { headers[name] = value })
      requests.push({ url: String(input), headers })
      return Promise.resolve(new Response(JSON.stringify({
        data: [{ id: 'remote-model', [routeId === 'custom' ? 'context_window' : 'context_length']: 123456 }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    }) as unknown as typeof globalThis.fetch)
    const first = routeId === 'custom'
      ? await refreshStartupDiscoveryForActiveRoute({ processEnv: env })
      : await discoverModelsForRoute(routeId, { baseUrl, processEnv: env, headers: callerHeaders })
    expect(first?.source).toBe('network')
    expect(requests).toEqual([{ url: `${baseUrl}/models`, headers: { ...auth.expected, 'x-tenant': 'tenant-a' } }])
    // The picker supplies the resolved credential; startup supplies its env.
    const cached = await discoverModelsForRoute(routeId, {
      baseUrl: env.OPENAI_BASE_URL, apiKey: 'pooled-key', processEnv: env, headers: callerHeaders,
    })
    expect(cached?.source).toBe('cache')
    expect(requests).toHaveLength(1)
    expect(resolveModelRuntimeLimits({ model: 'remote-model', processEnv: env }).contextWindow).toBe(123456)
    const identityOptions = { baseUrl: env.OPENAI_BASE_URL, apiKey: 'pooled-key', processEnv: env }
    expect(getDiscoveryCacheKey(routeId, { ...identityOptions, headers: callerHeaders })).toBe(
      getDiscoveryCacheKey(routeId, { ...identityOptions, headers: { 'X-Tenant': 'tenant-a' } }),
    )
    // An explicit custom-auth value selects a different account/catalog.
    if (auth.name === 'Authorization') {
      expect(resolveModelRuntimeLimits({
        model: 'remote-model', processEnv: { ...env, OPENAI_AUTH_HEADER_VALUE: 'another-account' },
      }).contextWindow).toBeUndefined()
    }
  })
}

test('custom startup discovery retains its auth when another profile activates', async () => {
  const { refreshStartupDiscoveryForRoute } = await loadDiscoveryServiceModule()
  const { resolveModelRuntimeLimits } = await import('.././runtimeMetadata.js')
  process.env.OPENAI_AUTH_HEADER = 'X-Profile-Key'
  process.env.OPENAI_AUTH_HEADER_VALUE = 'profile-a-secret'
  const requests: Array<{ url: string; secret: string | null }> = []
  setMockFetch(mock((input, init) => {
    requests.push({ url: String(input), secret: new Headers(init?.headers).get('X-Profile-Key') })
    return Promise.resolve(new Response(JSON.stringify({
      data: [{ id: 'model-a', context_window: 123456 }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
  }) as unknown as typeof globalThis.fetch)
  // Profile activation applies env and starts discovery without awaiting it.
  const pending = refreshStartupDiscoveryForRoute('custom', {
    baseUrl: 'https://profile-a.example/v1',
  })
  process.env.OPENAI_AUTH_HEADER_VALUE = 'profile-b-secret'
  expect((await pending)?.source).toBe('network')
  expect(requests).toEqual([{ url: 'https://profile-a.example/v1/models', secret: 'profile-a-secret' }])
  expect(resolveModelRuntimeLimits({
    model: 'model-a',
    processEnv: {
      OPENCLAUDE_USE_OPENAI: '1',
      OPENAI_BASE_URL: 'https://profile-a.example/v1',
      OPENAI_AUTH_HEADER: 'X-Profile-Key',
      OPENAI_AUTH_HEADER_VALUE: 'profile-a-secret',
    },
  }).contextWindow).toBe(123456)
})

test('Orca discovery preserves reported context through the cache and runtime', async () => {
  const { discoverModelsForRoute } = await loadDiscoveryServiceModule()
  const { resolveModelRuntimeLimits } = await import('.././runtimeMetadata.js')
  const env: NodeJS.ProcessEnv = {
    OPENCLAUDE_USE_OPENAI: '1', OPENAI_BASE_URL: 'https://api.orcarouter.ai/v1',
    ORCAROUTER_API_KEY: 'orca-key',
  }
  const fetchMock = mock((_input: RequestInfo | URL, init?: RequestInit) => {
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer orca-key')
    return Promise.resolve(Response.json({ data: [
      { id: 'anthropic/claude-sonnet-4.6', context_length: 1_000_000 },
      { id: 'discovered-chat-model', context_length: 262_144 },
    ] }))
  })
  setMockFetch(fetchMock as unknown as typeof globalThis.fetch)
  const options = { baseUrl: env.OPENAI_BASE_URL, apiKey: 'orca-key' }
  expect((await discoverModelsForRoute('orcarouter', {
    ...options, forceRefresh: true,
  }))?.source).toBe('network')
  expect((await discoverModelsForRoute('orcarouter', options))?.source).toBe('cache')
  expect(fetchMock).toHaveBeenCalledTimes(1)
  for (const [model, contextWindow] of [
    ['anthropic/claude-sonnet-4.6', 1_000_000],
    ['discovered-chat-model', 262_144],
  ] as const) {
    expect(resolveModelRuntimeLimits({ model, processEnv: env }).contextWindow)
      .toBe(contextWindow)
  }
})

// Capture the caller's identity before disk cache I/O, including the normal
// dedicated-key path when no explicit auth override exists.
test.each([undefined, 'profile-a-secret'])(
  'Orca discovery retains launch identity across a profile change (override: %s)', async override => {
    const { discoverModelsForRoute } = await loadDiscoveryServiceModule()
    const { resolveModelRuntimeLimits } = await import('.././runtimeMetadata.js')
    const env: NodeJS.ProcessEnv = {
      OPENCLAUDE_USE_OPENAI: '1', OPENAI_BASE_URL: 'https://api.orcarouter.ai/v1',
      ORCAROUTER_API_KEY: 'profile-a-key',
      ...(override ? { OPENAI_AUTH_HEADER: 'Authorization', OPENAI_AUTH_HEADER_VALUE: override } : {}),
    }
    const launchEnv = { ...env }
    const headers: Array<string | null> = []
    setMockFetch(mock((_input, init) => {
      headers.push(new Headers(init?.headers).get('authorization'))
      return Promise.resolve(Response.json({ data: [{ id: 'account-model', context_length: 123456 }] }))
    }) as unknown as typeof globalThis.fetch)
    const pending = discoverModelsForRoute('orcarouter', { processEnv: env, baseUrl: env.OPENAI_BASE_URL })
    env.ORCAROUTER_API_KEY = 'profile-b-key'
    if (override) env.OPENAI_AUTH_HEADER_VALUE = 'profile-b-secret'
    expect((await pending)?.source).toBe('network')
    expect(headers).toEqual([`Bearer ${override ?? 'profile-a-key'}`])
    expect(resolveModelRuntimeLimits({ model: 'account-model', processEnv: launchEnv }).contextWindow).toBe(123456)
    expect(resolveModelRuntimeLimits({ model: 'account-model', processEnv: env }).contextWindow).toBeUndefined()
  },
)

test('keyless rapid-mlx discovery does not send a later profile key activated during cache I/O', async () => {
  const { discoverModelsForRoute } = await loadDiscoveryServiceModule()
  delete process.env.OPENAI_API_KEY
  delete process.env.OPENAI_API_KEYS
  const authHeaders: Array<string | null> = []
  setMockFetch(mock((_input, init) => {
    authHeaders.push(new Headers(init?.headers).get('authorization'))
    return Promise.resolve(Response.json({ data: [{ id: 'mlx-community/Qwen3.5-4B-MLX-4bit' }] }))
  }) as unknown as typeof globalThis.fetch)

  const pending = discoverModelsForRoute('rapid-mlx', {
    baseUrl: 'http://rapid-mlx.local:8000/v1',
    apiKey: undefined,
  })
  // Simulate a keyed OpenAI profile activating while the cache read is pending.
  process.env.OPENAI_API_KEY = 'sk-later-profile-secret'

  expect((await pending)?.source).toBe('network')
  expect(authHeaders).toEqual([null])
})

test('resolveDiscoveryRequestOptions snapshots env for keyless rapid-mlx before subsequent refresh calls', async () => {
  const { resolveDiscoveryRequestOptions, discoverModelsForRoute } =
    await loadDiscoveryServiceModule()
  delete process.env.OPENAI_API_KEY
  delete process.env.OPENAI_API_KEYS
  const authHeaders: Array<string | null> = []
  setMockFetch(mock((_input, init) => {
    authHeaders.push(new Headers(init?.headers).get('authorization'))
    return Promise.resolve(Response.json({ data: [{ id: 'mlx-community/Qwen3.5-4B-MLX-4bit' }] }))
  }) as unknown as typeof globalThis.fetch)

  const resolved = await resolveDiscoveryRequestOptions('rapid-mlx', {
    baseUrl: 'http://rapid-mlx-refresh.local:8000/v1',
    apiKey: undefined,
  })
  // Simulate a keyed OpenAI profile activating while /model refresh awaits
  // clearDiscoveryCache() before invoking discoverModelsForRoute().
  process.env.OPENAI_API_KEY = 'sk-later-refresh-secret'

  const result = await discoverModelsForRoute('rapid-mlx', {
    ...resolved,
    forceRefresh: true,
  })
  expect(result?.source).toBe('network')
  expect(authHeaders).toEqual([null])
})
