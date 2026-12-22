import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import { enableConfigs } from '../../../utils/config.js'
import { asSystemPrompt } from '../../../utils/systemPromptType.js'
import { getPromptCachingEnabled, queryHaiku } from '../claude.js'

const CLAUDE = 'anthropic/claude-sonnet-5.6'
const OPENROUTER = 'https://openrouter.ai/api/v1'

let restoreEnv: () => void
let fixturesRoot: string | undefined
const originalFetch = globalThis.fetch
const hadSavedMacro = Object.hasOwn(globalThis, 'MACRO')
const savedMacro = (globalThis as Record<string, unknown>).MACRO

beforeEach(async () => {
  await acquireSharedMutationLock('claude.promptCachingEnabled.test.ts')
  enableConfigs()
  const keys = Object.keys(process.env).filter(key =>
    /^(OPENCLAUDE_USE_|DISABLE_PROMPT_CACHING|OPENAI_|ANTHROPIC_(BASE_URL|DEFAULT_|SMALL_FAST_))/.test(
      key,
    ),
  )
  restoreEnv = snapshotEnv([
    ...new Set([
      ...keys,
      'OPENCLAUDE_USE_OPENAI',
      'OPENAI_BASE_URL',
      'OPENAI_API_KEY',
      'OPENAI_MODEL',
      'DISABLE_PROMPT_CACHING',
      'DISABLE_PROMPT_CACHING_HAIKU',
      'DISABLE_PROMPT_CACHING_SONNET',
      'DISABLE_PROMPT_CACHING_OPUS',
      'OPENCLAUDE_TEST_FIXTURES_ROOT',
      'VCR_RECORD',
    ]),
  ])
  for (const key of keys) delete process.env[key]
  process.env.OPENCLAUDE_USE_OPENAI = '1'
  process.env.OPENAI_BASE_URL = OPENROUTER
})

afterEach(() => {
  try {
    globalThis.fetch = originalFetch
    if (fixturesRoot) {
      rmSync(fixturesRoot, { force: true, recursive: true })
      fixturesRoot = undefined
    }
    if (hadSavedMacro) {
      ;(globalThis as Record<string, unknown>).MACRO = savedMacro
    } else {
      delete (globalThis as Record<string, unknown>).MACRO
    }
    restoreEnv()
  } finally {
    releaseSharedMutationLock()
  }
})

test('enables prompt caching only for Claude models on OpenRouter', () => {
  expect(getPromptCachingEnabled(CLAUDE)).toBe(true)
  expect(getPromptCachingEnabled('openai/gpt-5-mini')).toBe(false)

  process.env.OPENAI_BASE_URL = 'https://proxy.example/v1'
  expect(getPromptCachingEnabled(CLAUDE)).toBe(false)
})

test('DISABLE_PROMPT_CACHING turns it off on OpenRouter', () => {
  process.env.DISABLE_PROMPT_CACHING = '1'
  expect(getPromptCachingEnabled(CLAUDE)).toBe(false)
})

test('follows the per-agent provider override instead of the main provider', () => {
  const override = { model: CLAUDE, baseURL: OPENROUTER, apiKey: 'test-key' }

  process.env.OPENAI_BASE_URL = 'https://api.openai.com/v1'
  expect(getPromptCachingEnabled('gpt-4o', override)).toBe(true)

  process.env.OPENAI_BASE_URL = OPENROUTER
  expect(
    getPromptCachingEnabled(CLAUDE, {
      ...override,
      baseURL: 'https://proxy.example/v1',
    }),
  ).toBe(false)
})

const FAMILIES = ['haiku', 'sonnet', 'opus'] as const

test.each(FAMILIES)('the %s opt-out covers only that family on OpenRouter', family => {
  process.env[`DISABLE_PROMPT_CACHING_${family.toUpperCase()}`] = '1'

  for (const other of FAMILIES) {
    const model = `anthropic/claude-${other}-5.5`
    const expected = other !== family
    // As the main model, where every per-family default is OPENAI_MODEL.
    process.env.OPENAI_BASE_URL = OPENROUTER
    process.env.OPENAI_MODEL = model
    expect(getPromptCachingEnabled(model)).toBe(expected)
    // As a per-agent override of another main model.
    process.env.OPENAI_BASE_URL = 'https://api.openai.com/v1'
    process.env.OPENAI_MODEL = 'gpt-4o'
    expect(
      getPromptCachingEnabled('gpt-4o', {
        model,
        baseURL: OPENROUTER,
        apiKey: 'test-key',
      }),
    ).toBe(expected)
  }
})

test.each([
  ['sends cache fields by default', undefined, true],
  ['respects DISABLE_PROMPT_CACHING', '1', false],
])('a helper call that asks for caching %s', async (_name, disabled, cached) => {
  // queryHaiku runs through the VCR: record into an empty throwaway directory so
  // every run reaches the mocked fetch, in CI too.
  fixturesRoot = mkdtempSync(join(tmpdir(), 'prompt-caching-vcr-'))
  process.env.OPENCLAUDE_TEST_FIXTURES_ROOT = fixturesRoot
  process.env.VCR_RECORD = '1'
  ;(globalThis as Record<string, unknown>).MACRO = { VERSION: '0.0.0-test' }
  if (disabled) process.env.DISABLE_PROMPT_CACHING = disabled
  process.env.OPENAI_API_KEY = 'test-key'
  process.env.OPENAI_MODEL = CLAUDE
  const bodies: Array<Record<string, unknown>> = []
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    bodies.push(body)
    const message = { role: 'assistant', content: 'ok' }
    if (!body.stream) {
      return Response.json({
        id: 'chatcmpl-1',
        model: CLAUDE,
        choices: [{ message, finish_reason: 'stop' }],
      })
    }
    const chunk = {
      id: 'chatcmpl-1',
      model: CLAUDE,
      choices: [{ index: 0, delta: message, finish_reason: 'stop' }],
    }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { 'Content-Type': 'text/event-stream' },
    })
  }) as unknown as typeof globalThis.fetch

  await queryHaiku({
    systemPrompt: asSystemPrompt(['Summarize.']),
    userPrompt: 'hello',
    signal: new AbortController().signal,
    options: {
      querySource: 'tool_use_summary_generation',
      enablePromptCaching: true,
      agents: [],
      isNonInteractiveSession: true,
      hasAppendSystemPrompt: false,
      mcpTools: [],
    },
  })

  expect(bodies).toHaveLength(1)
  expect('cache_control' in bodies[0]!).toBe(cached)
  expect('session_id' in bodies[0]!).toBe(cached)
})
