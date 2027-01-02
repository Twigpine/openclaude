import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
import { snapshotEnv } from '../../test/envSnapshot.js'
import {
  calculateContextPercentages,
  clearSessionContextWindowOverride,
  getContextWindowForModel,
  getModelMaxOutputTokens,
  has1mContext,
  is1mContextDisabled,
  modelSupports1M,
  resolveContextWindowForModel,
  setSessionContextWindowOverride,
} from '../context.ts'

const contextEnvKeys = [
  'OPENCLAUDE_USE_OPENAI',
  'OPENCLAUDE_USE_BEDROCK',
  'OPENCLAUDE_USE_VERTEX',
  'OPENCLAUDE_USE_GEMINI',
  'OPENCLAUDE_USE_GEMINI_VERTEX',
  'OPENCLAUDE_USE_MISTRAL',
  'OPENCLAUDE_USE_GITHUB',
  'OPENCLAUDE_USE_FOUNDRY',
  'OPENCLAUDE_PROVIDER_PROFILE_ENV_APPLIED',
  'OPENCLAUDE_PROVIDER_PROFILE_ENV_APPLIED_ID',
  'OPENCLAUDE_DISABLE_1M_CONTEXT',
  'OPENCLAUDE_OPENAI_CONTEXT_WINDOWS',
  'OPENCLAUDE_OPENAI_MAX_OUTPUT_TOKENS',
  'OPENAI_BASE_URL',
  'OPENAI_API_BASE',
  'OPENAI_API_KEY',
  'OPENAI_MODEL',
  'OPENCLAUDE_MAX_CONTEXT_TOKENS',
  'USER_TYPE',
] as const

let restoreContextEnv: () => void

beforeEach(async () => {
  await acquireSharedMutationLock('context.test.ts')
  clearSessionContextWindowOverride()
  restoreContextEnv = snapshotEnv(contextEnvKeys, { clear: true })
})

afterEach(() => {
  try {
    restoreContextEnv()
  } finally {
    clearSessionContextWindowOverride()
    releaseSharedMutationLock()
  }
})

test('calculateContextPercentages preserves tiny nonzero usage', () => {
  expect(
    calculateContextPercentages(
      {
        input_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      1_000_000,
    ),
  ).toEqual({
    used: 0.01,
    remaining: 99.99,
  })
})

test('unknown openai-compatible models use the 128k fallback window (not 8k, see #635)', () => {
  process.env.OPENCLAUDE_USE_OPENAI = '1'
  process.env.OPENAI_BASE_URL = 'https://custom-endpoint.example/v1'
  process.env.OPENAI_MODEL = 'totally-unknown-custom-model-v9'

  expect(getContextWindowForModel('totally-unknown-custom-model-v9', [])).toBe(
    128_000,
  )
})

test('OPENCLAUDE_OPENAI_CONTEXT_WINDOWS env override takes precedence over defaults', () => {
  process.env.OPENCLAUDE_USE_OPENAI = '1'
  process.env.OPENAI_BASE_URL = 'https://custom-endpoint.example/v1'
  process.env.OPENCLAUDE_OPENAI_CONTEXT_WINDOWS = JSON.stringify({
    'my-custom-model': 262_144,
  })

  const resolved = resolveContextWindowForModel('my-custom-model', [])
  expect(resolved.contextWindow).toBe(262_144)
})

test('setSessionContextWindowOverride enforces the 33k minimum floor and normalizes prefixes', () => {
  expect(setSessionContextWindowOverride('openai/my-model', 32_999).ok).toBe(false)
  expect(setSessionContextWindowOverride('openai/my-model', 0).ok).toBe(false)
  const accepted = setSessionContextWindowOverride('openai/My-Model', 64_000)
  expect(accepted).toEqual({ ok: true, normalizedModel: 'my-model' })
  expect(getContextWindowForModel('my-model', [])).toBe(64_000)
})

test('OPENCLAUDE_DISABLE_1M_CONTEXT kills 1M context windows for HIPAA compliance', () => {
  process.env.OPENCLAUDE_DISABLE_1M_CONTEXT = '1'
  expect(is1mContextDisabled()).toBe(true)
  expect(has1mContext('claude-sonnet-4-6[1m]')).toBe(false)
  expect(modelSupports1M('claude-sonnet-4-6')).toBe(false)
})

test('getModelMaxOutputTokens honors explicit OpenAI-compatible output overrides above 64k (#1604)', () => {
  process.env.OPENCLAUDE_USE_OPENAI = '1'
  process.env.OPENAI_BASE_URL = 'http://127.0.0.1:11434/v1'
  process.env.OPENCLAUDE_OPENAI_MAX_OUTPUT_TOKENS = JSON.stringify({
    'qwen3-coder:30b': 131_072,
  })

  expect(getModelMaxOutputTokens('qwen3-coder:30b')).toEqual({
    default: 131_072,
    upperLimit: 131_072,
  })
})
