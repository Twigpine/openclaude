import { afterEach, beforeEach, expect, test } from 'bun:test'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import { getPromptCachingEnabled } from '../claude.js'

const CLAUDE = 'anthropic/claude-sonnet-5.6'
const OPENROUTER = 'https://openrouter.ai/api/v1'

let restoreEnv: () => void

beforeEach(async () => {
  await acquireSharedMutationLock('claude.promptCachingEnabled.test.ts')
  const keys = Object.keys(process.env).filter(key =>
    /^(OPENCLAUDE_USE_|DISABLE_PROMPT_CACHING|OPENAI_|ANTHROPIC_BASE_URL)/.test(
      key,
    ),
  )
  restoreEnv = snapshotEnv([
    ...new Set([
      ...keys,
      'OPENCLAUDE_USE_OPENAI',
      'OPENAI_BASE_URL',
      'DISABLE_PROMPT_CACHING',
    ]),
  ])
  for (const key of keys) delete process.env[key]
  process.env.OPENCLAUDE_USE_OPENAI = '1'
  process.env.OPENAI_BASE_URL = OPENROUTER
})

afterEach(() => {
  try {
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
