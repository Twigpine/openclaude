import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import { feature } from 'bun:bundle'
import { createAssistantMessage, createUserMessage } from '../../../utils/messages.js'
import type {
  BetaMessage,
  BetaMessageStreamParams,
} from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  resetModelStringsForTestingOnly,
  setAllowedSettingSources,
  setFlagSettingsInline,
  setFlagSettingsPath,
} from '../../../bootstrap/state.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import { resetGrowthBook } from '../../analytics/growthbook.js'
import { getEmptyToolPermissionContext } from '../../../Tool.js'
import type { Message } from '../../../types/message.js'
import { QueryLifecycleOperationTracker } from '../../../utils/queryLifecycle.js'
import {
  __getInterruptionTraceSnapshotForTests,
  __resetInterruptionTraceForTests,
  __waitForInterruptionTraceFlushForTests,
  isInterruptionTraceEnabled,
} from '../../../utils/interruptionTrace.js'
import { asSystemPrompt } from '../../../utils/systemPromptType.js'
import { getClaudeAIOAuthTokens } from '../../../utils/auth.js'
import { enableConfigs } from '../../../utils/config.js'
import { SETTING_SOURCES } from '../../../utils/settings/constants.js'
import { resetSettingsCache } from '../../../utils/settings/settingsCache.js'
import { type Options } from '../claude.js'
import { EMPTY_USAGE } from '../emptyUsage.js'
import {
  providerModuleIsMocked,
  REAL_PROVIDER_TEST_CHILD_ENV,
  REAL_PROVIDER_TEST_TIMEOUT_MS,
  runTestFileWithRealProviders,
} from '../../../test/providerModuleIsolation.js'

// Bun keeps mock.module() registrations process-global across test files.
// Bind request modules only when the canonical provider module is real. When a
// prior file replaced it, run this file in a clean child process instead.
const _realProvidersModule = await import(
  `../../../utils/model/providers.js?attributionReal=${Date.now()}-${Math.random()}`
)
const _loadedProvidersModule = await import('src/utils/model/providers.js')
const runInProviderIsolatedChild =
  process.env[REAL_PROVIDER_TEST_CHILD_ENV] !== '1' &&
  providerModuleIsMocked(_loadedProvidersModule, _realProvidersModule)
type ClaudeModule = typeof import('../claude.js')
let executeNonStreamingRequest!: ClaudeModule['executeNonStreamingRequest']
let queryHaiku!: ClaudeModule['queryHaiku']
let queryModelWithStreaming!: ClaudeModule['queryModelWithStreaming']
if (!runInProviderIsolatedChild) {
  ;({ executeNonStreamingRequest, queryHaiku, queryModelWithStreaming } =
    await import(
      `../claude.js?attributionReal=${Date.now()}-${Math.random()}`
    ))
}

const envKeys = [
  'AIMLAPI_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_FIRST_PARTY_PROXY_HOSTS',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'OPENCLAUDE_ALWAYS_ENABLE_EFFORT',
  'ANTHROPIC_UNIX_SOCKET',
  'OPENCLAUDE_ATTRIBUTION_HEADER',
  'OPENCLAUDE_ENTRYPOINT',
  'OPENCLAUDE_OAUTH_TOKEN',
  'OPENCLAUDE_REMOTE',
  'OPENCLAUDE_TEST_FIXTURES_ROOT',
  'OPENCLAUDE_PROVIDER_PROFILE_ENV_APPLIED',
  'OPENCLAUDE_PROVIDER_PROFILE_ENV_APPLIED_ID',
  'OPENCLAUDE_USE_BEDROCK',
  'OPENCLAUDE_USE_FOUNDRY',
  'OPENCLAUDE_USE_GEMINI',
  'OPENCLAUDE_USE_GITHUB',
  'OPENCLAUDE_USE_MISTRAL',
  'OPENCLAUDE_USE_OPENAI',
  'OPENCLAUDE_USE_VERTEX',
  'OPENCLAUDE_DISABLE_NONSTREAMING_FALLBACK',
  'OPENCLAUDE_DISABLE_STREAM_WATCHDOG',
  'OPENCLAUDE_FEATURE_FLAGS_FILE',
  'OPENCLAUDE_STREAM_IDLE_TIMEOUT_MS',
  'CODEX_ACCOUNT_ID',
  'CODEX_API_KEY',
  'GEMINI_API_KEY',
  'GITHUB_TOKEN',
  'LONGCAT_API_KEY',
  'MINIMAX_API_KEY',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'OPENCLAUDE_CONFIG_DIR',
  'OPENCLAUDE_INTERRUPT_TRACE',
  'OPENCLAUDE_MAX_RETRIES',
  'OPENCLAUDE_CACHED_MICROCOMPACT',
  'DISABLE_PROMPT_CACHING',
  'DISABLE_PROMPT_CACHING_HAIKU',
  'DISABLE_PROMPT_CACHING_SONNET',
  'DISABLE_PROMPT_CACHING_OPUS',
  'VCR_RECORD',
] as const
const originalFetch = globalThis.fetch
// Captured under the per-test lock (see beforeEach) so restoration never
// overwrites a value another suite wrote while this suite held the lock.
let envRestore: (() => void) | undefined
const hadSavedMacro = Object.hasOwn(globalThis, 'MACRO')
const savedMacro = (globalThis as Record<string, unknown>).MACRO
const originalNodeEnv = process.env.NODE_ENV
let fixturesRoot: string | undefined
const unexpectedInterruptionTraces: ReturnType<
  typeof __getInterruptionTraceSnapshotForTests
>[] = []

type FetchOverride = NonNullable<Options['fetchOverride']>
type LifecycleSnapshot = ReturnType<QueryLifecycleOperationTracker['snapshot']>
const TEST_STREAM_IDLE_TIMEOUT_MS = 25
const STREAM_IDLE_RECOVERY_ASSERTION_MS = 1_000
const STALLING_STREAM_CLEANUP_MS = 2_000

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'request-id': `req-${status}`,
    },
  })
}

function makeErrorResponse(status: number, message: string): Response {
  return makeJsonResponse(
    {
      type: 'error',
      error: {
        type: 'api_error',
        message,
      },
    },
    status,
  )
}

function makeBetaMessage(): BetaMessage {
  return {
    id: 'msg-lifecycle-test',
    type: 'message',
    role: 'assistant',
    model: 'claude-lifecycle-test',
    content: [],
    container: null,
    context_management: null,
    diagnostics: null,
    stop_details: null,
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: {
      ...EMPTY_USAGE,
      input_tokens: 1,
      output_tokens: 1,
    },
  }
}

function makeOpenAIChatCompletionResponse(): Response {
  return makeJsonResponse({
    id: 'chatcmpl-lifecycle-fallback',
    object: 'chat.completion',
    created: 1_771_264_800,
    model: 'gpt-override',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: 'fallback ok',
        },
        finish_reason: 'stop',
      },
    ],
    usage: {
      prompt_tokens: 1,
      completion_tokens: 1,
      total_tokens: 2,
    },
  })
}

function makeOpenAIStreamChunk(
  delta: Record<string, unknown>,
  finishReason: string | null = null,
): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-lifecycle-stream',
    object: 'chat.completion.chunk',
    created: 1_771_264_800,
    model: 'glm-5.2',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`
}

function makeOpenAIStreamingResponse(): Response {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            makeOpenAIStreamChunk({ role: 'assistant', content: 'ok' }),
          ),
        )
        controller.enqueue(encoder.encode(makeOpenAIStreamChunk({}, 'stop')))
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        controller.close()
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

function makeAnthropicStreamingResponse(): Response {
  const events = [
    {
      event: 'message_start',
      data: { type: 'message_start', message: makeBetaMessage() },
    },
    {
      event: 'content_block_start',
      data: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      },
    },
    {
      event: 'content_block_delta',
      data: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'ok' },
      },
    },
    {
      event: 'content_block_stop',
      data: { type: 'content_block_stop', index: 0 },
    },
    {
      event: 'message_delta',
      data: {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 1 },
      },
    },
    { event: 'message_stop', data: { type: 'message_stop' } },
  ]
  const body = events
    .map(event => `event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`)
    .join('')
  return new Response(body, {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function makeStallingOpenAIStreamResponse(
  onCancel?: (reason: unknown) => void,
): Response {
  const encoder = new TextEncoder()
  let closeTimer: ReturnType<typeof setTimeout> | undefined

  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            makeOpenAIStreamChunk({ role: 'assistant', content: 'partial' }),
          ),
        )
        // Bounded cleanup for current/baseline behavior: the idle-timeout
        // assertions should fail before this close fires.
        closeTimer = setTimeout(() => {
          try {
            controller.close()
          } catch {
            // stream may already be cancelled by the idle timeout path
          }
        }, STALLING_STREAM_CLEANUP_MS)
      },
      cancel(reason) {
        if (closeTimer !== undefined) {
          clearTimeout(closeTimer)
        }
        onCancel?.(reason)
      },
    }),
    {
      headers: {
        'content-type': 'text/event-stream',
      },
    },
  )
}

function makeRoleOnlyStallingOpenAIStreamResponse(
  onInitialChunk: () => void,
  onCancel?: (reason: unknown) => void,
): Response {
  const encoder = new TextEncoder()
  let closeTimer: ReturnType<typeof setTimeout> | undefined
  let sentInitialChunk = false

  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sentInitialChunk) return
        sentInitialChunk = true
        controller.enqueue(
          encoder.encode(makeOpenAIStreamChunk({ role: 'assistant' })),
        )
        onInitialChunk()
        closeTimer = setTimeout(() => {
          try {
            controller.close()
          } catch {
            // stream may already be cancelled by the abort path
          }
        }, 500)
      },
      cancel(reason) {
        if (closeTimer !== undefined) {
          clearTimeout(closeTimer)
        }
        onCancel?.(reason)
      },
    }),
    {
      headers: {
        'content-type': 'text/event-stream',
      },
    },
  )
}

function parseRequestBody(init: RequestInit | undefined): Record<string, unknown> {
  if (typeof init?.body !== 'string') return {}
  const parsed = JSON.parse(init.body) as unknown
  return parsed && typeof parsed === 'object'
    ? (parsed as Record<string, unknown>)
    : {}
}

async function drainGenerator<T>(
  generator: AsyncGenerator<unknown, T>,
): Promise<T> {
  while (true) {
    const result = await generator.next()
    if (result.done) return result.value
  }
}

function makeParams(context: { model: string }): BetaMessageStreamParams {
  return {
    model: context.model,
    max_tokens: 64,
    messages: [{ role: 'user', content: 'hello' }],
  } as BetaMessageStreamParams
}

function makeOptions(
  queryLifecycle: QueryLifecycleOperationTracker,
): Options {
  return {
    getToolPermissionContext: async () => getEmptyToolPermissionContext(),
    model: 'claude-lifecycle-test',
    isNonInteractiveSession: false,
    querySource: 'sdk',
    agents: [],
    hasAppendSystemPrompt: false,
    mcpTools: [],
    queryLifecycle,
  }
}

async function capturePrimaryRequest({
  model = 'claude-lifecycle-test',
  systemPrompt = asSystemPrompt(['stable system prompt']),
  history = [],
}: {
  model?: string
  systemPrompt?: ReturnType<typeof asSystemPrompt>
  history?: Message[]
} = {}): Promise<{ system: unknown[]; messages: unknown; headers: Headers }> {
  const queryLifecycle = new QueryLifecycleOperationTracker()
  let requestBody: Record<string, unknown> | undefined
  let requestHeaders: Headers | undefined
  const fetchOverride: FetchOverride = async (_input, init) => {
    requestBody = parseRequestBody(init)
    requestHeaders = new Headers(init?.headers)
    return makeErrorResponse(400, 'captured request')
  }

  const generator = queryModelWithStreaming({
    messages: [
      ...history,
      {
        type: 'user',
        uuid: '00000000-0000-0000-0000-000000000009',
        timestamp: '2026-08-21T00:00:00.000Z',
        message: { role: 'user', content: 'hello' },
      } as Message,
    ],
    systemPrompt,
    thinkingConfig: { type: 'disabled' },
    tools: [],
    signal: new AbortController().signal,
    options: {
      ...makeOptions(queryLifecycle),
      model,
      fetchOverride,
    },
  })

  await generator.next()
  await generator.return(undefined)

  if (!Array.isArray(requestBody?.system)) {
    throw new Error('expected captured Anthropic system blocks')
  }
  if (!requestHeaders) {
    throw new Error('expected captured Anthropic request headers')
  }
  return {
    system: requestBody.system,
    messages: requestBody.messages,
    headers: requestHeaders,
  }
}

async function capturePrimarySystemBlocks(options: {
  model?: string
  systemPrompt?: ReturnType<typeof asSystemPrompt>
} = {}): Promise<unknown[]> {
  return (await capturePrimaryRequest(options)).system
}

function systemBlockTexts(blocks: unknown[]): string[] {
  return blocks.flatMap(block => {
    if (
      typeof block === 'object' &&
      block !== null &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      return [(block as { text: string }).text]
    }
    return []
  })
}

function setTestMacro(): void {
  ;(globalThis as Record<string, unknown>).MACRO = {
    VERSION: '0.0.0-test',
    DISPLAY_VERSION: '0.0.0-test',
    BUILD_TIME: 'test',
    ISSUES_EXPLAINER: 'test',
    PACKAGE_URL: 'test',
    NATIVE_PACKAGE_URL: undefined,
  }
}

async function cachedMCState(): Promise<{
  isCachedMicrocompactEnabled: () => boolean
  isModelSupportedForCacheEditing: (model: string) => boolean
  isCacheEditingTransportEnabled: () => boolean
  isPromptCachingActive: (model: string) => boolean
}> {
  return await import('../../compact/cachedMicrocompact.js')
}

function setClientTestEnv(): void {
  setTestMacro()
  fixturesRoot = mkdtempSync(join(tmpdir(), 'claude-lifecycle-vcr-'))
  for (const key of envKeys) {
    delete process.env[key]
  }
  process.env.ANTHROPIC_API_KEY = 'sk-test-lifecycle'
  process.env.OPENCLAUDE_CONFIG_DIR = fixturesRoot
  process.env.OPENCLAUDE_TEST_FIXTURES_ROOT = fixturesRoot
  process.env.OPENCLAUDE_FEATURE_FLAGS_FILE = join(
    fixturesRoot,
    'feature-flags.json',
  )
  process.env.VCR_RECORD = '1'
  getClaudeAIOAuthTokens.cache?.clear?.()
  resetGrowthBook()
}

function setIgnoredApiKeyHelper(): void {
  delete process.env.ANTHROPIC_API_KEY
  setFlagSettingsPath(undefined)
  setFlagSettingsInline({ apiKeyHelper: 'ignored-test-helper' })
  setAllowedSettingSources(['flagSettings'])
  resetSettingsCache()
  enableConfigs()
  process.env.NODE_ENV = 'development'
}

beforeEach(async () => {
  await acquireSharedMutationLock('claude.lifecycle.test.ts')
  // Capture the env baseline under the lock so restoration is relative to the
  // current state, not the module-load snapshot (which can be stale when a
  // concurrent writer flips a value before this suite acquires the lock).
  // Reset any prior restore first so it cannot resurrect keys this test's
  // beforeEach deleted (setClientTestEnv) after the restore was captured.
  envRestore?.()
  envRestore = snapshotEnv(envKeys)
  resetModelStringsForTestingOnly()
  setFlagSettingsPath(undefined)
  setFlagSettingsInline(null)
  setAllowedSettingSources([...SETTING_SOURCES])
  resetSettingsCache()
  getClaudeAIOAuthTokens.cache?.clear?.()
})

afterEach(async () => {
  let flushTimeout: ReturnType<typeof setTimeout> | undefined
  try {
    // Match graceful shutdown's budget so a stuck append cannot hold the lock.
    await Promise.race([
      __waitForInterruptionTraceFlushForTests(),
      new Promise<void>(resolve => {
        flushTimeout = setTimeout(resolve, 500)
      }),
    ])
    // Only cases that enabled tracing may leave entries before cleanup.
    if (!isInterruptionTraceEnabled()) {
      const trace = __getInterruptionTraceSnapshotForTests()
      if (trace.length > 0) unexpectedInterruptionTraces.push(trace)
    }
    __resetInterruptionTraceForTests()
    envRestore?.()
    if (hadSavedMacro) {
      ;(globalThis as Record<string, unknown>).MACRO = savedMacro
    } else {
      delete (globalThis as Record<string, unknown>).MACRO
    }
    globalThis.fetch = originalFetch
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV
    } else {
      process.env.NODE_ENV = originalNodeEnv
    }
    setFlagSettingsPath(undefined)
    setFlagSettingsInline(null)
    setAllowedSettingSources([...SETTING_SOURCES])
    resetModelStringsForTestingOnly()
    resetSettingsCache()
    getClaudeAIOAuthTokens.cache?.clear?.()
    resetGrowthBook()
    if (fixturesRoot) {
      rmSync(fixturesRoot, { force: true, recursive: true })
      fixturesRoot = undefined
    }
  } finally {
    if (flushTimeout !== undefined) clearTimeout(flushTimeout)
    releaseSharedMutationLock()
  }
})

afterAll(() => {
  expect(unexpectedInterruptionTraces).toEqual([])
})

if (runInProviderIsolatedChild) {
  test('runs Claude lifecycle cases with the real provider module', async () => {
    await runTestFileWithRealProviders(import.meta.path, [
      '--feature=CACHED_MICROCOMPACT',
    ])
  }, { timeout: REAL_PROVIDER_TEST_TIMEOUT_MS + 5_000 })
}

const cachedMCFEATURE = feature('CACHED_MICROCOMPACT') ? true : false

const describeLifecycle = runInProviderIsolatedChild
  ? describe.skip
  : describe

describeLifecycle('Claude API lifecycle tracking', () => {
  test.each([
    { provider: 'firstParty', count: 20, withDocument: false, rejects: false },
    { provider: 'firstParty', count: 21, withDocument: false, rejects: true },
    { provider: 'firstParty', count: 20, withDocument: true, rejects: false },
    { provider: 'bedrock', count: 20, withDocument: true, rejects: true },
    { provider: 'vertex', count: 20, withDocument: true, rejects: true },
  ])('validates retained media before dispatch: %j', async ({ provider, count, withDocument, rejects }) => {
    setClientTestEnv()
    if (provider === 'bedrock') process.env.OPENCLAUDE_USE_BEDROCK = '1'
    if (provider === 'vertex') process.env.OPENCLAUDE_USE_VERTEX = '1'
    // A recognizable 4K header that cannot be decoded exercises the awaited
    // local failure path without requiring partner credentials or a live API.
    const buffer = Buffer.alloc(24)
    buffer.write('89504e470d0a1a0a', 'hex')
    buffer.writeUInt32BE(3840, 16)
    buffer.writeUInt32BE(2160, 20)
    let requests = 0
    const events: unknown[] = []
    const generator = queryModelWithStreaming({
      messages: [{
        type: 'user',
        uuid: '00000000-0000-0000-0000-000000000019',
        timestamp: '2026-08-21T00:00:00.000Z',
        message: {
          role: 'user',
          content: [...Array.from({ length: count }, () => ({
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: buffer.toString('base64') },
          })), ...(withDocument ? [{
            type: 'document',
            source: { type: 'text', media_type: 'text/plain', data: 'Reference document' },
          }] : [])],
        },
      } as Message],
      systemPrompt: asSystemPrompt(['stable system prompt']),
      thinkingConfig: { type: 'disabled' },
      tools: [],
      signal: new AbortController().signal,
      options: {
        ...makeOptions(new QueryLifecycleOperationTracker()),
        fetchOverride: async () => {
          requests++
          return makeErrorResponse(400, 'captured request')
        },
      },
    })
    for await (const event of generator) events.push(event)
    expect(requests).toBe(rejects ? 0 : 1)
    if (rejects) {
      expect(JSON.stringify(events)).toContain('Resize the image before sending')
      if (withDocument) expect(JSON.stringify(events)).toContain('20 images and documents combined')
    }
  })

  for (const [label, envKey, envValue, ambientAuth] of [
    ['remote', 'OPENCLAUDE_REMOTE', '1', 'api-key'],
    [
      'Claude Desktop',
      'OPENCLAUDE_ENTRYPOINT',
      'claude-desktop',
      'api-key-helper',
    ],
    [
      'Unix-socket OAuth proxy',
      'ANTHROPIC_UNIX_SOCKET',
      '/tmp/openclaude-auth-test.sock',
      'auth-token',
    ],
  ] as const) {
    test(`uses OAuth headers and attribution in managed ${label} sessions`, async () => {
      setClientTestEnv()
      process.env[envKey] = envValue
      process.env.OPENCLAUDE_OAUTH_TOKEN = 'oauth-test-token'
      process.env.OPENCLAUDE_ATTRIBUTION_HEADER = '0'
      process.env.OPENCLAUDE_MAX_RETRIES = '0'
      if (ambientAuth === 'api-key-helper') setIgnoredApiKeyHelper()
      if (ambientAuth === 'auth-token') {
        process.env.ANTHROPIC_AUTH_TOKEN = 'ignored-test-auth-token'
      }
      getClaudeAIOAuthTokens.cache?.clear?.()

      const request = await capturePrimaryRequest()
      const texts = systemBlockTexts(request.system)

      expect(
        texts.some(text => text.startsWith('x-anthropic-billing-header')),
      ).toBe(true)
      expect(request.headers.get('authorization')).toBe(
        'Bearer oauth-test-token',
      )
      expect(request.headers.has('x-api-key')).toBe(false)
    })
  }

  test('Haiku side queries omit effort from native Anthropic requests when force enabled', async () => {
    setClientTestEnv()
    process.env.OPENCLAUDE_ALWAYS_ENABLE_EFFORT = '1'
    process.env.ANTHROPIC_SMALL_FAST_MODEL = 'claude-haiku-4-5-20251001'
    process.env.OPENCLAUDE_MAX_RETRIES = '0'
    const queryLifecycle = new QueryLifecycleOperationTracker()
    let requestBody: Record<string, unknown> | undefined
    let requestHeaders: Headers | undefined
    const fetchOverride: FetchOverride = async (_input, init) => {
      requestBody = parseRequestBody(init)
      requestHeaders = new Headers(init?.headers)
      return makeAnthropicStreamingResponse()
    }

    await queryHaiku({
      userPrompt: 'summarize this turn',
      systemPrompt: asSystemPrompt([]),
      signal: new AbortController().signal,
      options: {
        isNonInteractiveSession: false,
        querySource: 'sdk',
        agents: [],
        hasAppendSystemPrompt: false,
        mcpTools: [],
        queryLifecycle,
        fetchOverride,
        effortValue: 'medium',
      },
    })

    expect(requestBody?.model).toBe('claude-haiku-4-5-20251001')
    expect(requestBody).not.toHaveProperty('output_config.effort')
    expect(requestBody).not.toHaveProperty('reasoning_effort')
    expect(requestBody).not.toHaveProperty('effort')
    expect(requestHeaders?.get('anthropic-beta')).not.toContain('effort')
  })

  test('keeps Unix-socket API-key auth when the OAuth placeholder is absent', async () => {
    setClientTestEnv()
    writeFileSync(
      join(fixturesRoot!, '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'stored-test-oauth-token',
          refreshToken: null,
          expiresAt: null,
          scopes: ['user:inference'],
          subscriptionType: null,
          rateLimitTier: null,
        },
      }),
    )
    process.env.ANTHROPIC_UNIX_SOCKET = '/tmp/openclaude-auth-test.sock'
    process.env.OPENCLAUDE_ATTRIBUTION_HEADER = '0'
    process.env.OPENCLAUDE_MAX_RETRIES = '0'
    getClaudeAIOAuthTokens.cache?.clear?.()

    const request = await capturePrimaryRequest()
    const texts = systemBlockTexts(request.system)

    expect(
      texts.some(text => text.startsWith('x-anthropic-billing-header')),
    ).toBe(false)
    expect(request.headers.get('x-api-key')).toBe('sk-test-lifecycle')
    expect(request.headers.has('authorization')).toBe(false)
  })

  test('honors a trusted free-plan override in a managed OAuth context', async () => {
    setClientTestEnv()
    writeFileSync(
      join(fixturesRoot!, 'settings.json'),
      JSON.stringify({ subscriptionType: 'free' }),
    )
    resetSettingsCache()
    process.env.OPENCLAUDE_REMOTE = '1'
    process.env.OPENCLAUDE_OAUTH_TOKEN = 'oauth-test-token'
    process.env.OPENCLAUDE_ATTRIBUTION_HEADER = '0'
    process.env.OPENCLAUDE_MAX_RETRIES = '0'
    getClaudeAIOAuthTokens.cache?.clear?.()

    const request = await capturePrimaryRequest()
    const texts = systemBlockTexts(request.system)

    expect(
      texts.some(text => text.startsWith('x-anthropic-billing-header')),
    ).toBe(false)
    expect(request.headers.get('x-api-key')).toBe('sk-test-lifecycle')
    expect(request.headers.has('authorization')).toBe(false)
  })

  // Reasoning converted from another provider is stored without a signature
  // (missing, or '' from the stream accumulator).
  const historyWithUnsignedThinking = (): Message[] => [
    createUserMessage({ content: 'first' }),
    createAssistantMessage({
      content: [
        { type: 'thinking', thinking: 'streamed', signature: '' },
        { type: 'text', text: 'first answer', citations: [] },
      ],
    }),
    createUserMessage({ content: 'second' }),
    createAssistantMessage({
      content: [
        { type: 'thinking', thinking: 'non-streamed' },
        { type: 'thinking', thinking: 'from Claude', signature: 'signed' },
        { type: 'text', text: 'second answer', citations: [] },
      ] as BetaMessage['content'],
    }),
    createUserMessage({ content: 'third' }),
    createAssistantMessage({
      content: [
        { type: 'thinking', thinking: 'only a thought', signature: '' },
      ],
    }),
  ]
  const assistantContents = (messages: unknown) =>
    (messages as Array<{ role: string; content: unknown }>)
      .filter(message => message.role === 'assistant')
      .map(message => message.content)

  test('omits unsigned thinking from native Anthropic requests', async () => {
    setClientTestEnv()
    process.env.OPENCLAUDE_MAX_RETRIES = '0'

    const { messages } = await capturePrimaryRequest({
      history: historyWithUnsignedThinking(),
    })

    const contents = assistantContents(messages)
    expect(contents.slice(0, 2)).toMatchObject([
      [{ type: 'text', text: 'first answer' }],
      [
        { type: 'thinking', thinking: 'from Claude', signature: 'signed' },
        { type: 'text', text: 'second answer' },
      ],
    ])
    expect(JSON.stringify(contents)).not.toContain('only a thought')
  })

  test('keeps unsigned thinking for a custom Anthropic-compatible endpoint', async () => {
    setClientTestEnv()
    process.env.ANTHROPIC_BASE_URL = 'https://custom-anthropic.example/v1'
    process.env.OPENCLAUDE_MAX_RETRIES = '0'

    const { messages } = await capturePrimaryRequest({
      history: historyWithUnsignedThinking(),
    })

    expect(assistantContents(messages).slice(0, 2)).toMatchObject([
      [{ type: 'thinking', thinking: 'streamed' }, { type: 'text' }],
      [
        { type: 'thinking', thinking: 'non-streamed' },
        { type: 'thinking', thinking: 'from Claude' },
        { type: 'text' },
      ],
    ])
  })

  test('strips Anthropic billing attribution from a custom native endpoint', async () => {
    setClientTestEnv()
    process.env.ANTHROPIC_BASE_URL = 'https://custom-anthropic.example/v1'
    process.env.OPENCLAUDE_MAX_RETRIES = '0'

    const texts = systemBlockTexts(await capturePrimarySystemBlocks())

    expect(
      texts.some(text => text.startsWith('x-anthropic-billing-header')),
    ).toBe(false)
    expect(texts).toContain('stable system prompt')
  })

  test('keeps required billing attribution for official OAuth when globally disabled', async () => {
    setClientTestEnv()
    delete process.env.ANTHROPIC_API_KEY
    process.env.OPENCLAUDE_OAUTH_TOKEN = 'oauth-test-token'
    process.env.OPENCLAUDE_ATTRIBUTION_HEADER = '0'
    process.env.OPENCLAUDE_MAX_RETRIES = '0'
    getClaudeAIOAuthTokens.cache?.clear?.()

    const texts = systemBlockTexts(await capturePrimarySystemBlocks())

    expect(
      texts.some(text => text.startsWith('x-anthropic-billing-header')),
    ).toBe(true)
    expect(texts).toContain('stable system prompt')
  })

  test('preserves the disable setting for an official API key', async () => {
    setClientTestEnv()
    process.env.OPENCLAUDE_ATTRIBUTION_HEADER = '0'
    process.env.OPENCLAUDE_MAX_RETRIES = '0'

    const texts = systemBlockTexts(await capturePrimarySystemBlocks())

    expect(
      texts.some(text => text.startsWith('x-anthropic-billing-header')),
    ).toBe(false)
  })

  test('does not trust an Anthropic lookalike host with leftover OAuth state', async () => {
    setClientTestEnv()
    delete process.env.ANTHROPIC_API_KEY
    process.env.OPENCLAUDE_OAUTH_TOKEN = 'oauth-test-token'
    process.env.ANTHROPIC_BASE_URL =
      'https://api.anthropic.com.attacker.example/secret/path'
    process.env.OPENCLAUDE_MAX_RETRIES = '0'

    const texts = systemBlockTexts(await capturePrimarySystemBlocks())

    expect(
      texts.some(text => text.startsWith('x-anthropic-billing-header')),
    ).toBe(false)
  })

  test('keeps OAuth attribution through an approved loopback first-party proxy', async () => {
    setClientTestEnv()
    delete process.env.ANTHROPIC_API_KEY
    process.env.OPENCLAUDE_OAUTH_TOKEN = 'oauth-test-token'
    process.env.OPENCLAUDE_ATTRIBUTION_HEADER = '0'
    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:47821'
    process.env.ANTHROPIC_FIRST_PARTY_PROXY_HOSTS = '127.0.0.1:47821'
    process.env.OPENCLAUDE_MAX_RETRIES = '0'
    getClaudeAIOAuthTokens.cache?.clear?.()

    const texts = systemBlockTexts(await capturePrimarySystemBlocks())

    expect(
      texts.some(text => text.startsWith('x-anthropic-billing-header')),
    ).toBe(true)
  })

  test('uses the normalized MiniMax native route before building attribution', async () => {
    setClientTestEnv()
    process.env.MINIMAX_API_KEY = 'minimax-test-key'
    process.env.OPENCLAUDE_MAX_RETRIES = '0'

    const texts = systemBlockTexts(
      await capturePrimarySystemBlocks({ model: 'MiniMax-M2.7' }),
    )

    expect(process.env.ANTHROPIC_BASE_URL).toBe(
      'https://api.minimax.io/anthropic',
    )
    expect(
      texts.some(text => text.startsWith('x-anthropic-billing-header')),
    ).toBe(false)
  })

  test('strips attribution from GitHub native Anthropic transport', async () => {
    setClientTestEnv()
    process.env.OPENCLAUDE_USE_GITHUB = '1'
    process.env.GITHUB_TOKEN = 'github-test-token'
    process.env.OPENCLAUDE_MAX_RETRIES = '0'

    const texts = systemBlockTexts(
      await capturePrimarySystemBlocks({ model: 'claude-sonnet-4-6' }),
    )

    expect(
      texts.some(text => text.startsWith('x-anthropic-billing-header')),
    ).toBe(false)
  })

  test('keeps the generated block first and drops later stale copies', async () => {
    setClientTestEnv()
    process.env.OPENCLAUDE_MAX_RETRIES = '0'

    const texts = systemBlockTexts(
      await capturePrimarySystemBlocks({
        systemPrompt: asSystemPrompt([
          'stable system prompt',
          'x-anthropic-billing-header: stale',
          'second stable prompt',
        ]),
      }),
    )

    const attribution = texts.filter(text =>
      text.startsWith('x-anthropic-billing-header'),
    )
    expect(attribution).toHaveLength(1)
    expect(attribution[0]).not.toBe('x-anthropic-billing-header: stale')
    expect(texts[1]).toStartWith('You are OpenClaude')
    expect(texts[2]).toBe('stable system prompt\n\nsecond stable prompt')
  })

  test('uses the original codexplan selection for custom-gateway defaults', async () => {
    setClientTestEnv()
    process.env.OPENCLAUDE_USE_OPENAI = '1'
    process.env.OPENAI_BASE_URL = 'https://gateway.example/v1'
    process.env.OPENAI_API_KEY = 'test-key'
    process.env.OPENCLAUDE_MAX_RETRIES = '0'
    const queryLifecycle = new QueryLifecycleOperationTracker()
    let requestBody: Record<string, unknown> | undefined

    globalThis.fetch = (async (_input, init) => {
      requestBody = parseRequestBody(init)
      return makeOpenAIStreamingResponse()
    }) as typeof fetch

    const generator = queryModelWithStreaming({
      messages: [
        {
          type: 'user',
          uuid: '00000000-0000-0000-0000-000000000001',
          timestamp: '2026-06-17T00:00:00.000Z',
          message: { role: 'user', content: 'hello' },
        } as Message,
      ],
      systemPrompt: asSystemPrompt([]),
      thinkingConfig: { type: 'disabled' },
      tools: [],
      signal: new AbortController().signal,
      options: {
        ...makeOptions(queryLifecycle),
        model: 'gpt-5.6-sol',
        requestModel: 'codexplan',
      },
    })

    for await (const _message of generator) {
      // Drain the stream before asserting its request.
    }

    expect(requestBody?.model).toBe('gpt-5.6-sol')
    expect(requestBody?.reasoning_effort).toBe('high')
  })

  test('checks provider-request ownership immediately before dispatch', async () => {
    setClientTestEnv()
    process.env.OPENCLAUDE_MAX_RETRIES = '0'
    const queryLifecycle = new QueryLifecycleOperationTracker()
    const events: string[] = []
    let permissionContextReads = 0
    const fetchOverride: FetchOverride = async () => {
      events.push('fetch')
      return makeJsonResponse(makeBetaMessage())
    }

    const generator = queryModelWithStreaming({
      messages: [
        {
          type: 'user',
          uuid: '00000000-0000-0000-0000-000000000001',
          timestamp: '2026-06-17T00:00:00.000Z',
          message: { role: 'user', content: 'hello' },
        } as Message,
      ],
      systemPrompt: asSystemPrompt([]),
      thinkingConfig: { type: 'disabled' },
      tools: [],
      signal: new AbortController().signal,
      options: {
        ...makeOptions(queryLifecycle),
        fetchOverride,
        getToolPermissionContext: async () => {
          permissionContextReads++
          return getEmptyToolPermissionContext()
        },
        onProviderRequestStart: () => {
          events.push('ownership-check')
          return false
        },
      },
    })

    expect(await drainGenerator(generator)).toBeUndefined()
    expect(events).toEqual(['ownership-check'])
    expect(permissionContextReads).toBe(0)
  })

  test.skipIf(!cachedMCFEATURE)('rejected dispatch restores consumed pending cache edits', async () => {
    // This test exercises the consume/restore path, which is inside the
    // feature('CACHED_MICROCOMPACT') gate. Without the build flag the gate
    // is false, nothing is ever consumed, and the final-queue assertion
    // would pass without touching the restore at all. Fail fast instead so
    // the test can never silently degrade into a no-op. Run with
    // --feature=CACHED_MICROCOMPACT (see package.json test scripts) when
    // exercising this path.
    setClientTestEnv()
    process.env.OPENCLAUDE_MAX_RETRIES = '0'
    process.env.OPENCLAUDE_CACHED_MICROCOMPACT = '1'
    // Prompt caching must be active for the consume/restore path to run
    // (cachedMCEnabled folds in isPromptCachingActive). A disabled cache in
    // the ambient environment would skip consumption and leave both the
    // consumption and restore assertions passing vacuously.
    delete process.env.DISABLE_PROMPT_CACHING
    delete process.env.DISABLE_PROMPT_CACHING_HAIKU
    delete process.env.DISABLE_PROMPT_CACHING_SONNET
    delete process.env.DISABLE_PROMPT_CACHING_OPUS
    const queryLifecycle = new QueryLifecycleOperationTracker()
    const {
      _test: microCompactTest,
      resetMicrocompactState,
    } = await import('../../compact/microCompact.js')

    await microCompactTest.init()
    microCompactTest.setPendingEdits({
      type: 'cache_edits',
      edits: [{ type: 'delete', cache_reference: 'tool-cancelled' }],
    })
    expect(microCompactTest.getPendingEdits()).not.toBeNull()

    // Gate predicates must all hold, otherwise consumption never runs and
    // the restore assertions below would pass without consuming anything.
    const cachedMC = await cachedMCState()
    expect(cachedMC.isCachedMicrocompactEnabled()).toBe(true)
    expect(cachedMC.isModelSupportedForCacheEditing('claude-opus-5')).toBe(true)
    expect(cachedMC.isCacheEditingTransportEnabled()).toBe(true)
    expect(cachedMC.isPromptCachingActive('claude-opus-5')).toBe(true)

    let fetchCalls = 0
    let dispatchCalls = 0
    // The pending queue must be empty at dispatch time: consumption happens
    // before onProviderRequestStart. This distinguishes a real restore from
    // "nothing was ever consumed" — if consumption were skipped, this
    // assertion fails even though the final queue still holds the seed.
    let queueAtDispatch: unknown = null

    try {
      const generator = queryModelWithStreaming({
        messages: [
          {
            type: 'user',
            uuid: '00000000-0000-0000-0000-000000000002',
            timestamp: '2026-06-17T00:00:00.000Z',
            message: { role: 'user', content: 'hello' },
          } as Message,
        ],
        systemPrompt: asSystemPrompt([]),
        thinkingConfig: { type: 'disabled' },
        tools: [],
        signal: new AbortController().signal,
        options: {
          ...makeOptions(queryLifecycle),
          model: 'claude-opus-5',
          querySource: 'repl_main_thread',
          fetchOverride: async () => {
            fetchCalls++
            throw new Error('dispatch was rejected; fetch must not be called')
          },
          onProviderRequestStart: () => {
            dispatchCalls++
            queueAtDispatch = microCompactTest.getPendingEdits()
            return false
          },
        },
      })

      // The query exits (generator done) without dispatching.
      expect(await drainGenerator(generator)).toBeUndefined()
      // Dispatch was rejected at the ownership check, so fetch must never
      // run — independent of whether the thrown error is handled.
      expect(fetchCalls).toBe(0)
      expect(dispatchCalls).toBe(1)
      // Consumption happened before the ownership check rejected dispatch:
      // the queue was emptied at dispatch time.
      expect(queueAtDispatch).toBeNull()

      // The consumed edits must be restored so a later request can consume
      // them — deletedRefs already excludes them from re-selection, so
      // without the restore the reclamation would be lost until the next
      // reset. Assert the exact restored block, not merely non-null: a
      // restore that dropped the edits or queued a different block would
      // still pass the non-null check.
      const restored = microCompactTest.getPendingEdits()
      expect(restored).not.toBeNull()
      expect(restored!.edits).toEqual([
        { type: 'delete', cache_reference: 'tool-cancelled' },
      ])
    } finally {
      // Restore clean state for subsequent tests even when an assertion
      // fails, so the seeded shared module state never leaks.
      microCompactTest.setPendingEdits(null)
      resetMicrocompactState()
    }
  })

  test('ends a failed streaming dispatch before retry backoff is reported', async () => {
    setClientTestEnv()
    process.env.OPENCLAUDE_MAX_RETRIES = '1'
    const queryLifecycle = new QueryLifecycleOperationTracker()
    const dispatchSnapshots: ReturnType<
      QueryLifecycleOperationTracker['snapshot']
    >[] = []
    const fetchOverride: FetchOverride = async () => {
      dispatchSnapshots.push(queryLifecycle.snapshot())
      return makeErrorResponse(500, 'stream dispatch failed')
    }

    const generator = queryModelWithStreaming({
      messages: [
        {
          type: 'user',
          uuid: '00000000-0000-0000-0000-000000000001',
          timestamp: '2026-06-17T00:00:00.000Z',
          message: { role: 'user', content: 'hello' },
        } as Message,
      ],
      systemPrompt: asSystemPrompt([]),
      thinkingConfig: { type: 'disabled' },
      tools: [],
      signal: new AbortController().signal,
      options: {
        ...makeOptions(queryLifecycle),
        fetchOverride,
      },
    })

    const first = await generator.next()
    expect(first.done).toBe(false)
    expect(first.value).toMatchObject({
      type: 'system',
      subtype: 'api_error',
    })
    expect(dispatchSnapshots.length).toBeGreaterThanOrEqual(1)
    expect(dispatchSnapshots.some(snapshot => snapshot.apiCalls.length === 1)).toBe(
      true,
    )
    expect(queryLifecycle.snapshot().apiCalls).toEqual([])

    await generator.return(undefined)
  })

  test('preserves provider override and query source during 404 non-streaming fallback', async () => {
    setClientTestEnv()
    process.env.OPENCLAUDE_MAX_RETRIES = '0'
    process.env.OPENCLAUDE_INTERRUPT_TRACE = '1'
    __resetInterruptionTraceForTests()
    const queryLifecycle = new QueryLifecycleOperationTracker()
    const providerBaseURL = 'https://provider.example/v1'
    const requests: {
      authorization: string | null
      snapshot: LifecycleSnapshot
      stream: unknown
      url: string
    }[] = []

    globalThis.fetch = (async (input, init) => {
      const body = parseRequestBody(init)
      requests.push({
        authorization: new Headers(init?.headers).get('authorization'),
        snapshot: queryLifecycle.snapshot(),
        stream: body.stream,
        url: input instanceof Request ? input.url : String(input),
      })

      if (body.stream === true) {
        return makeErrorResponse(404, 'streaming unavailable')
      }

      return makeOpenAIChatCompletionResponse()
    }) as typeof fetch

    const messages: unknown[] = []
    const generator = queryModelWithStreaming({
      messages: [
        {
          type: 'user',
          uuid: '00000000-0000-0000-0000-000000000002',
          timestamp: '2026-06-17T00:00:00.000Z',
          message: { role: 'user', content: 'hello' },
        } as Message,
      ],
      systemPrompt: asSystemPrompt([]),
      thinkingConfig: { type: 'disabled' },
      tools: [],
      signal: new AbortController().signal,
      options: {
        ...makeOptions(queryLifecycle),
        providerOverride: {
          model: 'gpt-override',
          baseURL: providerBaseURL,
          apiKey: 'provider-test-key',
        },
      },
    })

    for await (const message of generator) {
      messages.push(message)
      if (
        typeof message === 'object' &&
        message !== null &&
        (message as { type?: unknown }).type === 'assistant'
      ) {
        break
      }
    }

    const streamingRequest = requests.find(request => request.stream === true)
    const fallbackRequest = requests.find(request => request.stream === false)

    expect(
      messages.some(
        message =>
          typeof message === 'object' &&
          message !== null &&
          (message as { type?: unknown }).type === 'assistant',
      ),
    ).toBe(true)
    expect(streamingRequest?.url.startsWith(providerBaseURL)).toBe(true)
    expect(fallbackRequest?.url.startsWith(providerBaseURL)).toBe(true)
    expect(fallbackRequest?.authorization).toBe('Bearer provider-test-key')
    expect(fallbackRequest?.snapshot.apiCalls).toHaveLength(1)
    expect(fallbackRequest?.snapshot.apiCalls[0]).toMatchObject({
      querySource: 'sdk',
    })
    expect(queryLifecycle.snapshot().apiCalls).toEqual([])
    const trace = __getInterruptionTraceSnapshotForTests()
    const creationError = trace.find(
      entry =>
        entry.event === 'claude_stream.error' &&
        entry.phase === 'stream_creation',
    )
    const fallbackStarted = trace.find(
      entry => entry.event === 'claude_stream.fallback_started',
    )
    const fallbackSettled = trace.find(
      entry => entry.event === 'claude_stream.fallback_settled',
    )
    expect(creationError).toBeDefined()
    expect(fallbackStarted).toMatchObject({
      trigger: '404_stream_creation',
      causalEventId: creationError?.eventId,
    })
    expect(fallbackSettled).toMatchObject({
      outcome: 'completed',
      causalEventId: fallbackStarted?.eventId,
    })
  })

  test.each([
    ['plain text', (key: string) => `too many tokens for ${key}`],
    [
      'JSON body with escaped slashes',
      (key: string) =>
        JSON.stringify({
          error: { message: `too many tokens for ${key}` },
        }).replaceAll('/', '\\/'),
    ],
    [
      'percent-encoded',
      (key: string) => `too many tokens for ${encodeURIComponent(key)}`,
    ],
  ])(
    'a context overflow never shows the key of a provider override: %s',
    async (_name, bodyFor) => {
      const key = 'agent/route/key+without+prefix'
      for (const [streamStatus, status] of [
        [400, 400],
        [500, 500],
        // The stream is not available and the fallback request overflows.
        [404, 400],
      ]) {
        setClientTestEnv()
        process.env.OPENCLAUDE_MAX_RETRIES = '0'
        globalThis.fetch = (async (_input, init) =>
          streamStatus === 404 && parseRequestBody(init).stream === true
            ? makeErrorResponse(404, 'streaming unavailable')
            : new Response(bodyFor(key), { status })) as typeof fetch

        const messages: unknown[] = []
        for await (const message of queryModelWithStreaming({
          messages: [createUserMessage({ content: 'hello' })],
          systemPrompt: asSystemPrompt([]),
          thinkingConfig: { type: 'disabled' },
          tools: [],
          signal: new AbortController().signal,
          options: {
            ...makeOptions(new QueryLifecycleOperationTracker()),
            providerOverride: {
              model: 'gpt-override',
              baseURL: 'https://provider.example/v1',
              apiKey: key,
            },
          },
        })) {
          messages.push(message)
        }

        const shown = JSON.stringify(
          messages.map(
            message =>
              (message as { message?: { content?: unknown } }).message?.content,
          ),
        )
        expect(shown).toContain(
          'Provider message: too many tokens for age...fix',
        )
        expect(shown).not.toContain(key)
        expect(shown).not.toContain(encodeURIComponent(key))
      }
    },
  )

  test('preserves the Codex SSE error from the default fallback', async () => {
    setClientTestEnv()
    process.env.OPENCLAUDE_USE_OPENAI = '1'
    process.env.OPENAI_BASE_URL = 'https://chatgpt.com/backend-api/codex'
    process.env.CODEX_API_KEY = 'codex-test-key'
    process.env.CODEX_ACCOUNT_ID = 'codex-test-account'
    process.env.OPENCLAUDE_MAX_RETRIES = '0'

    const requests: string[] = []
    const fallbackDiagnostic = 'Codex fallback provider diagnostic'

    globalThis.fetch = (async input => {
      requests.push(input instanceof Request ? input.url : String(input))
      const frame = requests.length === 1
        ? { type: 'error', message: 'Codex initial provider diagnostic' }
        : {
            type: 'error',
            message: '',
            response: { error: { message: '' } },
            error: { message: fallbackDiagnostic },
          }
      return new Response(`data: ${JSON.stringify(frame)}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      })
    }) as typeof fetch

    const generator = queryModelWithStreaming({
      messages: [
        {
          type: 'user',
          uuid: '00000000-0000-0000-0000-000000000010',
          timestamp: '2026-08-21T00:00:00.000Z',
          message: { role: 'user', content: 'hello' },
        } as Message,
      ],
      systemPrompt: asSystemPrompt([]),
      thinkingConfig: { type: 'disabled' },
      tools: [],
      signal: new AbortController().signal,
      options: {
        ...makeOptions(new QueryLifecycleOperationTracker()),
        model: 'gpt-5.4',
      },
    })

    const errorTexts: string[] = []
    for await (const event of generator) {
      if (event.type === 'assistant' && event.isApiErrorMessage) {
        for (const block of event.message.content) {
          if (block.type === 'text') errorTexts.push(block.text)
        }
      }
    }

    const endpoint = 'https://chatgpt.com/backend-api/codex/responses'
    expect(requests).toEqual([endpoint, endpoint])
    expect(errorTexts.join(' ')).toContain(fallbackDiagnostic)
  })

  test('parent abort during OpenAI-compatible stream does not start non-streaming fallback', async () => {
    setClientTestEnv()
    process.env.OPENCLAUDE_MAX_RETRIES = '0'
    process.env.OPENCLAUDE_STREAM_IDLE_TIMEOUT_MS = '1000'
    const queryLifecycle = new QueryLifecycleOperationTracker()
    const parent = new AbortController()
    let fallbackRequests = 0
    let fallbackNotifications = 0
    let streamCancelled = false
    const messages: unknown[] = []
    let resolveStreamingRequestStarted!: () => void
    const streamingRequestStarted = new Promise<void>(resolve => {
      resolveStreamingRequestStarted = resolve
    })
    let resolveInitialStreamChunk!: () => void
    const initialStreamChunk = new Promise<void>(resolve => {
      resolveInitialStreamChunk = resolve
    })

    globalThis.fetch = (async (_input, init) => {
      const body = parseRequestBody(init)
      if (body.stream === true) {
        resolveStreamingRequestStarted()
        return makeRoleOnlyStallingOpenAIStreamResponse(
          resolveInitialStreamChunk,
          () => {
            streamCancelled = true
          },
        )
      }
      fallbackRequests++
      return makeOpenAIChatCompletionResponse()
    }) as typeof fetch

    let drainError: unknown
    const drain = (async () => {
      try {
        const generator = queryModelWithStreaming({
          messages: [
            {
              type: 'user',
              uuid: '00000000-0000-0000-0000-000000000006',
              timestamp: '2026-06-17T00:00:00.000Z',
              message: { role: 'user', content: 'hello' },
            } as Message,
          ],
          systemPrompt: asSystemPrompt([]),
          thinkingConfig: { type: 'disabled' },
          tools: [],
          signal: parent.signal,
          options: {
            ...makeOptions(queryLifecycle),
            providerOverride: {
              model: 'glm-5.2',
              baseURL: 'https://provider.example/v1',
              apiKey: 'provider-test-key',
            },
            onStreamingFallback: () => {
              fallbackNotifications++
            },
          },
        })

        for await (const message of generator) {
          messages.push(message)
        }
      } catch (error) {
        drainError = error
      }
    })()

    await streamingRequestStarted
    await initialStreamChunk
    await Promise.resolve()
    parent.abort()

    await drain

    expect(drainError).toBeUndefined()
    expect(fallbackRequests).toBe(0)
    expect(fallbackNotifications).toBe(0)
    expect(streamCancelled).toBe(true)
    expect(
      messages.some(
        message =>
          typeof message === 'object' &&
          message !== null &&
          (message as { type?: unknown }).type === 'assistant',
      ),
    ).toBe(false)
  })

  test('stream idle timeout respects disabled non-streaming fallback guard', async () => {
    setClientTestEnv()
    process.env.OPENCLAUDE_INTERRUPT_TRACE = '1'
    __resetInterruptionTraceForTests()
    process.env.OPENCLAUDE_MAX_RETRIES = '0'
    process.env.OPENCLAUDE_STREAM_IDLE_TIMEOUT_MS = String(TEST_STREAM_IDLE_TIMEOUT_MS)
    process.env.OPENCLAUDE_DISABLE_NONSTREAMING_FALLBACK = '1'
    process.env.OPENCLAUDE_DISABLE_STREAM_WATCHDOG = '1'
    const queryLifecycle = new QueryLifecycleOperationTracker()
    const parent = new AbortController()
    let fallbackRequests = 0
    const messages: unknown[] = []
    const startedAt = Date.now()

    globalThis.fetch = (async (_input, init) => {
      const body = parseRequestBody(init)
      if (body.stream === true) {
        return makeStallingOpenAIStreamResponse()
      }
      fallbackRequests++
      return makeOpenAIChatCompletionResponse()
    }) as typeof fetch

    let drainError: unknown
    const drain = (async () => {
      try {
        const generator = queryModelWithStreaming({
          messages: [
            {
              type: 'user',
              uuid: '00000000-0000-0000-0000-000000000007',
              timestamp: '2026-06-17T00:00:00.000Z',
              message: { role: 'user', content: 'hello' },
            } as Message,
          ],
          systemPrompt: asSystemPrompt([]),
          thinkingConfig: { type: 'disabled' },
          tools: [],
          signal: parent.signal,
          options: {
            ...makeOptions(queryLifecycle),
            providerOverride: {
              model: 'glm-5.2',
              baseURL: 'https://provider.example/v1',
              apiKey: 'provider-test-key',
            },
          },
        })

        for await (const message of generator) {
          messages.push(message)
        }
      } catch (error) {
        drainError = error
      }
    })()

    await drain
    expect(Date.now() - startedAt).toBeLessThan(
      TEST_STREAM_IDLE_TIMEOUT_MS + STREAM_IDLE_RECOVERY_ASSERTION_MS,
    )

    expect(drainError).toBeUndefined()
    expect(fallbackRequests).toBe(0)
    expect(
      messages.some(
        message =>
          typeof message === 'object' &&
          message !== null &&
          (message as { type?: unknown }).type === 'assistant' &&
          JSON.stringify((message as { message?: { content?: unknown } }).message?.content).includes('Stream idle timeout'),
      ),
    ).toBe(true)
    const trace = __getInterruptionTraceSnapshotForTests()
    const providerIdle = trace.find(
      entry =>
        entry.event === 'provider_stream.idle_timeout' &&
        entry.transport === 'openai_chat_completions',
    )
    const claudeError = trace.find(
      entry => entry.event === 'claude_stream.error',
    )
    expect(providerIdle).toBeDefined()
    expect(claudeError?.causalEventId).toBe(providerIdle?.eventId)
  })

  test('tracks each non-streaming fallback request and clears it on success', async () => {
    const queryLifecycle = new QueryLifecycleOperationTracker()
    const requestSnapshots: ReturnType<
      QueryLifecycleOperationTracker['snapshot']
    >[] = []
    setClientTestEnv()
    const fetchOverride: FetchOverride = async () => {
      requestSnapshots.push(queryLifecycle.snapshot())
      return makeJsonResponse(makeBetaMessage())
    }

    const result = await drainGenerator(
      executeNonStreamingRequest(
        { model: 'claude-lifecycle-test', source: 'sdk', fetchOverride },
        {
          model: 'claude-lifecycle-test',
          thinkingConfig: { type: 'disabled' },
          signal: new AbortController().signal,
          querySource: 'sdk',
        },
        makeParams,
        () => {},
        () => {},
        null,
        queryLifecycle,
      ),
    )

    if (result === null) throw new Error('expected non-streaming response')
    expect(result.id).toBe('msg-lifecycle-test')
    expect(requestSnapshots).toHaveLength(1)
    expect(requestSnapshots[0]?.apiCalls).toHaveLength(1)
    expect(requestSnapshots[0]?.apiCalls[0]).toMatchObject({
      model: 'claude-lifecycle-test',
      querySource: 'sdk',
    })
    expect(queryLifecycle.snapshot().apiCalls).toEqual([])
  })

  test('non-streaming fallback checks ownership before dispatch', async () => {
    setClientTestEnv()
    const queryLifecycle = new QueryLifecycleOperationTracker()
    let fetchCalls = 0
    const fetchOverride: FetchOverride = async () => {
      fetchCalls++
      return makeJsonResponse(makeBetaMessage())
    }

    const result = await drainGenerator(
      executeNonStreamingRequest(
        { model: 'claude-lifecycle-test', source: 'sdk', fetchOverride },
        {
          model: 'claude-lifecycle-test',
          thinkingConfig: { type: 'disabled' },
          signal: new AbortController().signal,
          querySource: 'sdk',
        },
        makeParams,
        () => {},
        () => {},
        null,
        queryLifecycle,
        () => false,
      ),
    )

    expect(result).toBeNull()
    expect(fetchCalls).toBe(0)
    expect(queryLifecycle.snapshot().apiCalls).toEqual([])
  })

  test('clears non-streaming fallback lifecycle entries after request errors', async () => {
    setClientTestEnv()
    process.env.OPENCLAUDE_MAX_RETRIES = '0'
    const queryLifecycle = new QueryLifecycleOperationTracker()
    const requestSnapshots: ReturnType<
      QueryLifecycleOperationTracker['snapshot']
    >[] = []
    const fetchOverride: FetchOverride = async () => {
      requestSnapshots.push(queryLifecycle.snapshot())
      return makeErrorResponse(400, 'fallback failed')
    }

    await expect(
      drainGenerator(
        executeNonStreamingRequest(
          { model: 'claude-lifecycle-test', source: 'sdk', fetchOverride },
          {
            model: 'claude-lifecycle-test',
            thinkingConfig: { type: 'disabled' },
            signal: new AbortController().signal,
            querySource: 'sdk',
          },
          makeParams,
          () => {},
          () => {},
          null,
          queryLifecycle,
        ),
      ),
    ).rejects.toThrow('fallback failed')

    expect(requestSnapshots).toHaveLength(1)
    expect(requestSnapshots[0]?.apiCalls).toHaveLength(1)
    expect(queryLifecycle.snapshot().apiCalls).toEqual([])
  })

  test.skipIf(!cachedMCFEATURE)('non-streaming fallback rejected dispatch restores consumed pending cache edits', async () => {
    // Regression (PR review P2): when the streaming request hits the 404
    // stream-creation error and falls back to non-streaming, the fallback
    // attempt's ownership check must restore consumed pending cache edits
    // too — not just the streaming prep path. Without the restore, the
    // consumed edits never re-enter the pending queue and the reclamation
    // is lost until the next resetMicrocompactState.
    setClientTestEnv()
    process.env.OPENCLAUDE_MAX_RETRIES = '0'
    process.env.OPENCLAUDE_CACHED_MICROCOMPACT = '1'
    // Prompt caching must be active for the consume path to run.
    delete process.env.DISABLE_PROMPT_CACHING
    delete process.env.DISABLE_PROMPT_CACHING_HAIKU
    delete process.env.DISABLE_PROMPT_CACHING_SONNET
    delete process.env.DISABLE_PROMPT_CACHING_OPUS
    const queryLifecycle = new QueryLifecycleOperationTracker()
    const {
      _test: microCompactTest,
      resetMicrocompactState,
    } = await import('../../compact/microCompact.js')

    await microCompactTest.init()
    microCompactTest.setPendingEdits({
      type: 'cache_edits',
      edits: [{ type: 'delete', cache_reference: 'tool-fallback-rejected' }],
    })

    const cachedMC = await cachedMCState()
    expect(cachedMC.isCachedMicrocompactEnabled()).toBe(true)
    expect(cachedMC.isModelSupportedForCacheEditing('claude-opus-5')).toBe(true)
    expect(cachedMC.isCacheEditingTransportEnabled()).toBe(true)
    expect(cachedMC.isPromptCachingActive('claude-opus-5')).toBe(true)

    let dispatchCalls = 0
    let fetchCalls = 0
    globalThis.fetch = (async (input, init) => {
      fetchCalls++
      const body = parseRequestBody(init)
      if (body.stream === true) {
        // Streaming creation 404 triggers the non-streaming fallback.
        return makeErrorResponse(404, 'streaming unavailable')
      }
      // Non-streaming fallback reached fetch — should never happen when the
      // fallback dispatch is rejected at the ownership check.
      throw new Error('non-streaming fallback dispatch must be rejected')
    }) as typeof fetch

    try {
      const generator = queryModelWithStreaming({
        messages: [
          {
            type: 'user',
            uuid: '00000000-0000-0000-0000-000000000003',
            timestamp: '2026-06-17T00:00:00.000Z',
            message: { role: 'user', content: 'hello' },
          } as Message,
        ],
        systemPrompt: asSystemPrompt([]),
        thinkingConfig: { type: 'disabled' },
        tools: [],
        signal: new AbortController().signal,
        options: {
          ...makeOptions(queryLifecycle),
          model: 'claude-opus-5',
          querySource: 'repl_main_thread',
          onProviderRequestStart: () => {
            dispatchCalls++
            // First call: streaming prep — accept. Second call: fallback
            // attempt — reject before the request goes out.
            return dispatchCalls === 1
          },
        },
      })

      const messages: unknown[] = []
      for await (const message of generator) {
        messages.push(message)
      }

      // Both dispatch points were reached (streaming prep + fallback), and
      // the fallback was rejected at the ownership check: the consumed
      // edits are restored into the pending queue.
      expect(dispatchCalls).toBeGreaterThanOrEqual(2)
      // Only the streaming 404 fetch runs; the non-streaming fallback must
      // never reach fetch — the ownership check rejects dispatch before it.
      expect(fetchCalls).toBe(1)
      const restored = microCompactTest.getPendingEdits()
      expect(restored).not.toBeNull()
      expect(restored!.edits).toEqual([
        { type: 'delete', cache_reference: 'tool-fallback-rejected' },
      ])
    } finally {
      microCompactTest.setPendingEdits(null)
      resetMicrocompactState()
    }
  })

  test.skipIf(!cachedMCFEATURE).each([
    { key: 'OPENCLAUDE_CACHED_MICROCOMPACT', value: '0', attempt: 'stream' },
    { key: 'DISABLE_PROMPT_CACHING', value: '1', attempt: 'stream' },
    { key: 'DISABLE_PROMPT_CACHING', value: '1', attempt: 'retry' },
    { key: 'DISABLE_PROMPT_CACHING', value: '1', attempt: 'fallback' },
  ])('changing $key before the $attempt omits and requeues cache edits', async ({ key, value, attempt }) => {
    setClientTestEnv()
    process.env.OPENCLAUDE_MAX_RETRIES = attempt === 'retry' ? '1' : '0'
    process.env.OPENCLAUDE_CACHED_MICROCOMPACT = '1'
    const {
      _test: microCompactTest,
      getPinnedCacheEdits,
      resetMicrocompactState,
    } = await import('../../compact/microCompact.js')

    await microCompactTest.init()
    const edits = [
      { type: 'delete' as const, cache_reference: 'tool-opted-out' },
    ]
    microCompactTest.setPendingEdits({ type: 'cache_edits', edits })

    const failFirstStream = attempt !== 'stream'
    let queueAtDispatch: unknown
    const requests: { stream: boolean; messages: string }[] = []
    globalThis.fetch = (async (_input, init) => {
      const body = parseRequestBody(init)
      const stream = body.stream === true
      requests.push({ stream, messages: JSON.stringify(body.messages) })
      if (failFirstStream && requests.length === 1) {
        const error = makeErrorResponse(attempt === 'retry' ? 500 : 404, 'stream failed')
        error.headers.set('retry-after', '0')
        return error
      }
      return stream
        ? makeAnthropicStreamingResponse()
        : makeJsonResponse(makeBetaMessage())
    }) as typeof fetch

    try {
      const generator = queryModelWithStreaming({
        messages: [
          createAssistantMessage({
            content: [
              { type: 'tool_use', id: 'tool-opted-out', name: 'Read', input: {} },
            ],
          }),
          createUserMessage({
            content: [
              { type: 'tool_result', tool_use_id: 'tool-opted-out', content: 'ok' },
            ],
          }),
          createAssistantMessage({ content: 'done' }),
          createUserMessage({ content: 'next' }),
        ],
        systemPrompt: asSystemPrompt([]),
        thinkingConfig: { type: 'disabled' },
        tools: [],
        signal: new AbortController().signal,
        options: {
          ...makeOptions(new QueryLifecycleOperationTracker()),
          model: 'claude-opus-5',
          querySource: 'repl_main_thread',
          onProviderRequestStart: () => {
            // Let the failed stream pin the edit before disabling its replay.
            if (failFirstStream && requests.length === 0) return true
            queueAtDispatch = microCompactTest.getPendingEdits()
            process.env[key] = value
            return true
          },
        },
      })
      await drainGenerator(generator)

      expect(queueAtDispatch).toBeNull()
      expect(requests.map(r => r.stream)).toEqual(
        failFirstStream ? [true, attempt === 'retry'] : [true],
      )
      if (failFirstStream) {
        expect(requests[0]!.messages).toContain('cache_control')
        expect(requests[0]!.messages).toContain('cache_edits')
      }
      const last = requests.at(-1)!.messages
      if (key === 'DISABLE_PROMPT_CACHING') {
        expect(last).not.toContain('cache_control')
      }
      expect(last).not.toContain('cache_edits')
      expect(last).not.toContain('cache_reference')
      expect(getPinnedCacheEdits()).toHaveLength(failFirstStream ? 1 : 0)
      expect(microCompactTest.getPendingEdits()?.edits).toEqual(edits)
    } finally {
      microCompactTest.setPendingEdits(null)
      resetMicrocompactState()
    }
  })

  test.skipIf(!cachedMCFEATURE).each([
    { change: 'prepend', scenario: 'request-only context added' },
    { change: 'remove', scenario: 'request-only context removed' },
    { change: 'replace', scenario: 'pinned UUID no longer present' },
    { change: 'legacy', scenario: 'pin recorded without a UUID' },
  ])('places replayed cache edits correctly with $scenario', async ({ change }) => {
    setClientTestEnv()
    process.env.OPENCLAUDE_MAX_RETRIES = '0'
    process.env.OPENCLAUDE_CACHED_MICROCOMPACT = '1'
    const {
      _test: microCompactTest,
      resetMicrocompactState,
    } = await import('../../compact/microCompact.js')
    const edit = {
      type: 'cache_edits' as const,
      edits: [{ type: 'delete' as const, cache_reference: 'old-read' }],
    }
    const history = [
      createAssistantMessage({
        content: [{ type: 'tool_use', id: 'old-read', name: 'Read', input: {} }],
      }),
      createUserMessage({
        content: [{ type: 'tool_result', tool_use_id: 'old-read', content: 'ok' }],
      }),
      createAssistantMessage({ content: 'done' }),
    ]
    const context = createUserMessage({ content: 'request context', isMeta: true })
    const original = createUserMessage({ content: 'continue' })
    const before = change === 'remove' ? [context, ...history] : history
    const after = change === 'prepend' ? [context, ...history] : history
    const pinnedMessage = {
      role: 'user',
      content: [edit, { type: 'text', text: 'continue' }],
    }

    type WireMessage = { role: string; content: string | { type: string }[] }
    const send = async (messages: Message[]) => {
      const requests: WireMessage[][] = []
      const stream = queryModelWithStreaming({
        messages,
        systemPrompt: asSystemPrompt([]),
        thinkingConfig: { type: 'disabled' },
        tools: [],
        signal: new AbortController().signal,
        options: {
          ...makeOptions(new QueryLifecycleOperationTracker()),
          model: 'claude-opus-5',
          querySource: 'repl_main_thread',
          fetchOverride: async (_input, init) => {
            requests.push(parseRequestBody(init).messages as WireMessage[])
            return makeAnthropicStreamingResponse()
          },
        },
      })
      await drainGenerator(stream)
      expect(requests).toHaveLength(1)
      return requests[0]!
    }

    await microCompactTest.init()
    resetMicrocompactState()
    try {
      if (change === 'legacy') {
        // Only pins originally recorded without a UUID may use the index.
        microCompactTest.seedPinnedEdits(before.length, edit)
      } else {
        microCompactTest.queueCacheEdits(edit)
        const first = await send([...before, original])
        expect(first[before.length]).toMatchObject(pinnedMessage)
        expect(microCompactTest.getPendingEdits()).toBeNull()
      }

      // A replacement has the same text and position, but a different UUID.
      // A later user turn also rules out always inserting on the last user.
      const next = await send([
        ...after,
        change === 'replace' ? createUserMessage({ content: 'continue' }) : original,
        createAssistantMessage({ content: 'OK' }),
        createUserMessage({ content: 'next turn' }),
      ])
      const blocks = next.flatMap(({ content }) =>
        typeof content === 'string'
          ? []
          : content.filter(block => block.type === 'cache_edits'),
      )
      if (change === 'replace') {
        expect(blocks).toEqual([])
        expect(next[after.length]).toEqual({ role: 'user', content: 'continue' })
      } else {
        expect(blocks).toEqual([edit])
        expect(next[after.length]).toMatchObject(pinnedMessage)
      }
    } finally {
      resetMicrocompactState()
    }
  })

  test.skipIf(!cachedMCFEATURE).each([
    { optOut: true, deletable: 0 },
    { optOut: false, deletable: 8 },
  ])('non-streaming fallback counts only its own tagged tool results as sent (opt out: $optOut)', async ({ optOut, deletable }) => {
    setClientTestEnv()
    process.env.OPENCLAUDE_MAX_RETRIES = '0'
    process.env.OPENCLAUDE_CACHED_MICROCOMPACT = '1'
    delete process.env.DISABLE_PROMPT_CACHING
    delete process.env.DISABLE_PROMPT_CACHING_HAIKU
    delete process.env.DISABLE_PROMPT_CACHING_SONNET
    delete process.env.DISABLE_PROMPT_CACHING_OPUS
    const {
      _test: microCompactTest,
      microcompactMessages,
      resetMicrocompactState,
    } = await import('../../compact/microCompact.js')
    await microCompactTest.init()
    resetMicrocompactState()
    microCompactTest.setPendingEdits(null)

    const messages: Message[] = [
      ...Array.from({ length: 12 }, (_, i) => [
        createAssistantMessage({
          content: [
            { type: 'tool_use', id: `tool-${i}`, name: 'Read', input: {} },
          ] as never,
        }),
        createUserMessage({
          content: [
            { type: 'tool_result', tool_use_id: `tool-${i}`, content: 'ok' },
          ],
        }),
      ]).flat(),
      createAssistantMessage({ content: 'done' }),
      createUserMessage({ content: 'next' }),
    ]
    const toolUseContext = {
      options: { mainLoopModel: 'claude-opus-5' },
    } as Parameters<typeof microcompactMessages>[1]
    const compact = () =>
      microcompactMessages(messages, toolUseContext, 'repl_main_thread')

    let dispatchCalls = 0
    const requests: { stream: boolean; tagged: number }[] = []
    globalThis.fetch = (async (_input, init) => {
      const body = parseRequestBody(init)
      requests.push({
        stream: body.stream === true,
        tagged: JSON.stringify(body).split('"cache_reference"').length - 1,
      })
      return body.stream === true
        ? makeErrorResponse(404, 'streaming unavailable')
        : makeJsonResponse(makeBetaMessage())
    }) as typeof fetch

    try {
      await compact()
      expect(microCompactTest.getPendingEdits()).toBeNull()

      await drainGenerator(
        queryModelWithStreaming({
          messages,
          systemPrompt: asSystemPrompt([]),
          thinkingConfig: { type: 'disabled' },
          tools: [],
          signal: new AbortController().signal,
          options: {
            ...makeOptions(new QueryLifecycleOperationTracker()),
            model: 'claude-opus-5',
            querySource: 'repl_main_thread',
            onProviderRequestStart: () => {
              dispatchCalls++
              if (optOut && dispatchCalls === 2) {
                process.env.OPENCLAUDE_CACHED_MICROCOMPACT = '0'
              }
              return true
            },
          },
        }),
      )
      expect(requests).toEqual([
        { stream: true, tagged: 12 },
        { stream: false, tagged: optOut ? 0 : 12 },
      ])

      // Opted back in: only results the successful request tagged may be
      // selected for deletion.
      process.env.OPENCLAUDE_CACHED_MICROCOMPACT = '1'
      await compact()
      expect(microCompactTest.getPendingEdits()?.edits ?? []).toHaveLength(
        deletable,
      )
    } finally {
      microCompactTest.setPendingEdits(null)
      resetMicrocompactState()
    }
  })
})
