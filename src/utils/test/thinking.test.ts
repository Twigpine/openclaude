import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
import {
  getAllowedSettingSources,
  getFlagSettingsInline,
  setAllowedSettingSources,
  setFlagSettingsInline,
} from '../../bootstrap/state.js'
import { resetSettingsCache } from '.././settings/settingsCache.js'

const realProvidersModule = await import(
  `.././model/providers.js?real=${Date.now()}-${Math.random()}`
)
const realProviders = { ...realProvidersModule }

const ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'OPENCLAUDE_USE_OPENAI',
  'OPENCLAUDE_USE_GEMINI',
  'OPENCLAUDE_USE_GITHUB',
  'OPENCLAUDE_USE_MISTRAL',
  'OPENCLAUDE_USE_BEDROCK',
  'OPENCLAUDE_USE_VERTEX',
  'OPENCLAUDE_USE_FOUNDRY',
  'OPENAI_BASE_URL',
  'OPENAI_API_BASE',
  'OPENAI_MODEL',
  'NVIDIA_NIM',
  'MINIMAX_API_KEY',
  'XAI_API_KEY',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES',
  'OPENCLAUDE_DISABLE_ADAPTIVE_THINKING',
  'OPENCLAUDE_DISABLE_THINKING',
  'USER_TYPE',
]

const originalEnv: Record<string, string | undefined> = {}

beforeEach(async () => {
  await acquireSharedMutationLock('utils/thinking.test.ts')
  for (const key of ENV_KEYS) {
    originalEnv[key] = process.env[key]
    delete process.env[key]
  }
  resetSettingsCache()
})

afterEach(() => {
  try {
    mock.restore()
    // mock.restore() does not unregister Bun's process-global module mocks.
    mock.module('.././model/providers.js', () => realProviders)
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = originalEnv[key]
      }
    }
    resetSettingsCache()
  } finally {
    releaseSharedMutationLock()
  }
})

async function importFreshThinkingModule(
  provider: ReturnType<typeof realProviders.getAPIProvider> = 'openai',
) {
  mock.restore()
  mock.module('.././model/providers.js', () => {
    return {
      ...realProviders,
      getAPIProvider: () => provider,
    }
  })
  const nonce = `${Date.now()}-${Math.random()}`
  return import(`.././thinking.js?ts=${nonce}`)
}

describe('modelSupportsThinking — Z.AI GLM', () => {
  test('enables thinking for exact GLM models on api.z.ai', async () => {
    process.env.OPENCLAUDE_USE_OPENAI = '1'
    process.env.OPENAI_BASE_URL = 'https://api.z.ai/api/coding/paas/v4'
    const { modelSupportsThinking } = await importFreshThinkingModule()

    expect(modelSupportsThinking('GLM-5.1')).toBe(true)
    expect(modelSupportsThinking('GLM-5-Turbo')).toBe(true)
    expect(modelSupportsThinking('GLM-4.7')).toBe(true)
    expect(modelSupportsThinking('GLM-4.5-Air')).toBe(true)
    expect(modelSupportsThinking('glm-5.3-flash')).toBe(true)
    expect(modelSupportsThinking('glm-5.3-flash?reasoning=low')).toBe(true)
    expect(modelSupportsThinking('glm-5.3-flash?reasoning=xhigh')).toBe(true)
    expect(modelSupportsThinking('glm-5.3')).toBe(true)
    expect(modelSupportsThinking('glm-5.3?reasoning=low')).toBe(true)
    expect(modelSupportsThinking('glm-5.2?thinking=disabled')).toBe(true)
    expect(modelSupportsThinking('glm-5.2 ?thinking=disabled')).toBe(true)
  })

  test('does not enable GLM thinking on non-Z.AI OpenAI-compatible endpoints', async () => {
    process.env.OPENCLAUDE_USE_OPENAI = '1'
    process.env.OPENAI_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
    const { modelSupportsThinking } = await importFreshThinkingModule()

    expect(modelSupportsThinking('glm-5.1')).toBe(false)
    expect(modelSupportsThinking('GLM-5.1')).toBe(false)
  })

  test('does not match unrelated GLM-looking model names', async () => {
    process.env.OPENCLAUDE_USE_OPENAI = '1'
    process.env.OPENAI_BASE_URL = 'https://api.z.ai/api/coding/paas/v4'
    const { modelSupportsThinking } = await importFreshThinkingModule()

    expect(modelSupportsThinking('glm-50')).toBe(false)
  })

  test('does not reuse stale capability overrides after env changes', async () => {
    process.env.OPENCLAUDE_USE_OPENAI = '1'
    process.env.OPENAI_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
    process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'GLM-5.1'
    process.env.ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES = ''
    const { modelSupportsThinking } = await importFreshThinkingModule()

    expect(modelSupportsThinking('GLM-5.1')).toBe(false)

    delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL
    delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES
    process.env.OPENAI_BASE_URL = 'https://api.z.ai/api/coding/paas/v4'

    expect(modelSupportsThinking('GLM-5.1')).toBe(true)
  })
})

describe('modelSupportsAdaptiveThinking — Claude 4 allowlist', () => {
  // Provider is mocked to 'openai', so unknown Claude models default to false.
  // That makes the allowlist the only reason opus-4-8 returns true here, so
  // this test fails if opus-4-8 is dropped from the allowlist (#1769).
  test('includes Opus 4.8 in the adaptive-thinking allowlist', async () => {
    const { modelSupportsAdaptiveThinking } = await importFreshThinkingModule()

    expect(modelSupportsAdaptiveThinking('claude-opus-4-8')).toBe(true)
    // 4.7 stays supported (guards against an accidental allowlist rewrite).
    expect(modelSupportsAdaptiveThinking('claude-opus-4-7')).toBe(true)
    // A non-allowlisted Claude 4 opus is still excluded on non-1P providers.
    expect(modelSupportsAdaptiveThinking('claude-opus-4-2')).toBe(false)
  })
})

describe('useAdaptiveThinkingForModel', () => {
  test('Claude 5 stays adaptive when the legacy disable flag is set', async () => {
    process.env.OPENCLAUDE_DISABLE_ADAPTIVE_THINKING = '1'
    const disabled = await importFreshThinkingModule()
    expect(disabled.useAdaptiveThinkingForModel('claude-opus-5')).toBe(true)
    expect(disabled.useAdaptiveThinkingForModel('claude-fable-5-2')).toBe(true)
    expect(disabled.useAdaptiveThinkingForModel('claude-opus-4-6')).toBe(false)
    delete process.env.OPENCLAUDE_DISABLE_ADAPTIVE_THINKING
    const enabled = await importFreshThinkingModule()
    expect(enabled.useAdaptiveThinkingForModel('claude-opus-4-6')).toBe(true)
  })

  test('Claude 5 stays adaptive under modelOverrides mapping an older id to Claude 5', async () => {
    const previousSources = getAllowedSettingSources()
    const previousInline = getFlagSettingsInline()
    setAllowedSettingSources(['flagSettings'])
    setFlagSettingsInline({
      modelOverrides: {
        'claude-opus-4-8': 'claude-opus-5',
      },
    })
    resetSettingsCache()
    process.env.OPENCLAUDE_DISABLE_ADAPTIVE_THINKING = '1'
    try {
      const mod = await importFreshThinkingModule()
      expect(mod.useAdaptiveThinkingForModel('claude-opus-5')).toBe(true)
      expect(mod.useAdaptiveThinkingForModel('claude-opus-4-8')).toBe(false)
    } finally {
      setAllowedSettingSources(previousSources)
      setFlagSettingsInline(previousInline)
      resetSettingsCache()
    }
  })

  test('preserves explicit third-party adaptive_thinking exclusion for Claude 5', async () => {
    process.env.ANTHROPIC_BASE_URL = 'https://custom-anthropic.example/v1'
    process.env.ANTHROPIC_DEFAULT_OPUS_MODEL = 'claude-opus-5'
    process.env.ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES = 'thinking'
    const mod = await importFreshThinkingModule('firstParty')
    expect(mod.modelSupportsAdaptiveThinking('claude-opus-5')).toBe(false)
    expect(mod.useAdaptiveThinkingForModel('claude-opus-5')).toBe(false)
  })

  test('preserves explicit third-party adaptive_thinking exclusion for [1m]-tagged opaque Claude 5 overrides', async () => {
    const opaqueArn =
      'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/opaque-opus5'
    const taggedArn = `${opaqueArn}[1m]`
    const previousSources = getAllowedSettingSources()
    const previousInline = getFlagSettingsInline()
    setAllowedSettingSources(['flagSettings'])
    setFlagSettingsInline({
      modelOverrides: {
        'claude-opus-5': opaqueArn,
      },
    })
    resetSettingsCache()
    process.env.OPENCLAUDE_USE_BEDROCK = '1'
    process.env.ANTHROPIC_DEFAULT_OPUS_MODEL = opaqueArn
    process.env.ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES = 'thinking'
    try {
      const mod = await importFreshThinkingModule('bedrock')
      expect(mod.modelSupportsAdaptiveThinking(opaqueArn)).toBe(false)
      expect(mod.useAdaptiveThinkingForModel(opaqueArn)).toBe(false)
      expect(mod.modelSupportsAdaptiveThinking(taggedArn)).toBe(false)
      expect(mod.useAdaptiveThinkingForModel(taggedArn)).toBe(false)

      delete process.env.ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES
      expect(mod.modelSupportsAdaptiveThinking(taggedArn)).toBe(true)
      expect(mod.useAdaptiveThinkingForModel(taggedArn)).toBe(true)
    } finally {
      setAllowedSettingSources(previousSources)
      setFlagSettingsInline(previousInline)
      resetSettingsCache()
    }
  })

  test('keeps [1m]-tagged opaque Claude 5 overrides adaptive across providers with flag on or off', async () => {
    const opaqueArn =
      'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/opaque-opus5'
    const taggedArn = `${opaqueArn}[1m]`
    const previousSources = getAllowedSettingSources()
    const previousInline = getFlagSettingsInline()
    setAllowedSettingSources(['flagSettings'])
    setFlagSettingsInline({
      modelOverrides: {
        'claude-opus-5': opaqueArn,
      },
    })
    resetSettingsCache()
    try {
      const providers = [
        ['firstParty', {}],
        ['foundry', { OPENCLAUDE_USE_FOUNDRY: '1' }],
        ['bedrock', { OPENCLAUDE_USE_BEDROCK: '1' }],
        ['vertex', { OPENCLAUDE_USE_VERTEX: '1' }],
      ] as const
      for (const [provider, envOverrides] of providers) {
        delete process.env.OPENCLAUDE_USE_FOUNDRY
        delete process.env.OPENCLAUDE_USE_BEDROCK
        delete process.env.OPENCLAUDE_USE_VERTEX
        Object.assign(process.env, envOverrides)

        for (const disableFlag of [undefined, '1'] as const) {
          if (disableFlag === undefined) {
            delete process.env.OPENCLAUDE_DISABLE_ADAPTIVE_THINKING
          } else {
            process.env.OPENCLAUDE_DISABLE_ADAPTIVE_THINKING = disableFlag
          }
          const mod = await importFreshThinkingModule(provider)
          expect(mod.modelSupportsAdaptiveThinking(taggedArn)).toBe(true)
          expect(mod.useAdaptiveThinkingForModel(taggedArn)).toBe(true)
        }
      }
    } finally {
      setAllowedSettingSources(previousSources)
      setFlagSettingsInline(previousInline)
      resetSettingsCache()
    }
  })
})

describe('shouldUseThinkingForModel — Ollama', () => {
  test('does not use thinking for Ollama models when app-level thinking is enabled', async () => {
    process.env.OPENCLAUDE_USE_OPENAI = '1'
    process.env.OPENAI_BASE_URL = 'http://localhost:11434/v1'
    const { shouldUseThinkingForModel } = await importFreshThinkingModule()
    const enabledThinking = { type: 'enabled' as const, budgetTokens: 1024 }

    expect(shouldUseThinkingForModel('llama3.1:8b', enabledThinking)).toBe(false)
    // Covers catalog-missing local names that would otherwise match Claude 4 heuristics.
    expect(shouldUseThinkingForModel('claude-sonnet-4-local', enabledThinking)).toBe(false)
  })
})
