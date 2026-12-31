import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
import { snapshotEnv } from '../../test/envSnapshot.js'
import { resetGrowthBook } from '../../services/analytics/growthbook.js'
import {
  calculateContextPercentages,
  clearSessionContextWindowOverride,
  getContextWindowForModel,
  resolveContextWindowForModel,
} from '../context.ts'

const contextEnvKeys = [
  'OPENCLAUDE_USE_OPENAI',
  'OPENCLAUDE_OPENAI_CONTEXT_WINDOWS',
  'OPENAI_BASE_URL',
  'OPENAI_API_BASE',
  'OPENAI_API_KEY',
  'OPENAI_MODEL',
  'OPENCLAUDE_MAX_CONTEXT_TOKENS',
] as const

let restoreContextEnv: () => void
let restoreFeatureFlagsEnv: () => void

beforeEach(async () => {
  await acquireSharedMutationLock('context.test.ts')
  clearSessionContextWindowOverride()
  restoreContextEnv = snapshotEnv(contextEnvKeys, { clear: true })
  restoreFeatureFlagsEnv = snapshotEnv(['OPENCLAUDE_FEATURE_FLAGS_FILE'])
  process.env.OPENCLAUDE_FEATURE_FLAGS_FILE =
    '/nonexistent/openclaude-context-feature-flags.json'
  resetGrowthBook()
})

afterEach(() => {
  try {
    restoreFeatureFlagsEnv()
    resetGrowthBook()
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
