import { afterEach, beforeEach, expect, test } from 'bun:test'
import { resetModelStringsForTestingOnly } from '../../../bootstrap/state.js'
import { CONTEXT_1M_BETA_HEADER } from '../../../constants/betas.js'
import { getBrand, getModel } from '../../../integrations/index.js'
import { isValidAdvisorModel, modelSupportsAdvisor } from '../../advisor.js'
import { getAllModelBetas, modelSupportsStructuredOutputs } from '../../betas.js'
import { sanitizeModelName } from '../../commitAttribution.js'
import {
  getContextWindowForModel,
  getModelMaxOutputTokens,
  modelSupports1M,
} from '../../context.js'
import {
  getAvailableEffortLevels,
  modelSupportsEffort,
} from '../../effort.js'
import { isFastModeSupportedByModel, modelPricedForFastModeToggle } from '../../fastMode.js'
import {
  COST_FABLE_52,
  COST_FABLE_52_FAST,
  COST_OPUS_55,
  COST_OPUS_55_FAST,
  COST_OPUS_5_FAST,
  COST_HAIKU_55,
  calculateUSDCost,
  getModelPricingString,
  COST_SONNET_5,
  COST_SONNET_55,
  COST_TIER_5_25,
  getModelCosts,
} from '../../modelCost.js'
import { modelSupportsAdaptiveThinking } from '../../thinking.js'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import { findFirstMatch } from '.././bedrock.js'
import {
  canonicalClaude5ModelId,
  matchesModelIdAtBoundary,
  modelRejectsDisabledThinking,
  modelRejectsForcedToolChoice,
  modelRejectsSamplingParameters,
} from '.././modelIdMatch.js'
import {
  firstPartyNameToCanonical,
  getDefaultHaikuModel,
  getDefaultOpusModel,
  getDefaultSonnetModel,
  getMarketingNameForModel,
} from '.././model.js'
import { getModelOptions } from '.././modelOptions.js'

const ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'TWIGPINE_CUSTOM_MODEL_OPTION',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_MODEL',
  'NVIDIA_NIM',
  'OPENAI_API_BASE',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'OPENCLAUDE_DISABLE_1M_CONTEXT',
  'OPENCLAUDE_DISABLE_FAST_MODE',
  'OPENCLAUDE_PROVIDER_PROFILE_ENV_APPLIED',
  'OPENCLAUDE_USE_BEDROCK',
  'OPENCLAUDE_USE_FOUNDRY',
  'OPENCLAUDE_USE_GEMINI',
  'OPENCLAUDE_USE_GEMINI_VERTEX',
  'OPENCLAUDE_USE_GITHUB',
  'OPENCLAUDE_USE_MISTRAL',
  'OPENCLAUDE_USE_OPENAI',
  'OPENCLAUDE_USE_VERTEX',
  'USER_TYPE',
] as const

let restoreEnv: () => void

beforeEach(async () => {
  await acquireSharedMutationLock('utils/model/claude5.catalog.test.ts')
  restoreEnv = snapshotEnv(ENV_KEYS, { clear: true })
  resetModelStringsForTestingOnly()
})

afterEach(() => {
  try {
    restoreEnv()
    resetModelStringsForTestingOnly()
  } finally {
    releaseSharedMutationLock()
  }
})

test('Claude 5 ids stay distinct from near matches and from each other', () => {
  expect(canonicalClaude5ModelId('claude-opus-5')).toBe('claude-opus-5')
  expect(canonicalClaude5ModelId('claude-opus-5[1m]')).toBe('claude-opus-5')
  expect(canonicalClaude5ModelId('global.anthropic.claude-opus-5-5')).toBe(
    'claude-opus-5-5',
  )
  expect(canonicalClaude5ModelId('claude-opus-5-v1')).toBe('claude-opus-5')
  expect(canonicalClaude5ModelId('claude-opus-50')).toBeUndefined()
  expect(canonicalClaude5ModelId('claude-opus-5x')).toBeUndefined()
  expect(canonicalClaude5ModelId('custom_claude-opus-5')).toBeUndefined()
  expect(canonicalClaude5ModelId('claude-sonnet-5-5')).toBe('claude-sonnet-5-5')
  expect(canonicalClaude5ModelId('claude-opus-5-6')).toBe('claude-opus-5-6')
  expect(canonicalClaude5ModelId('claude-sonnet-5-6')).toBe('claude-sonnet-5-6')
  expect(canonicalClaude5ModelId('global.anthropic.claude-opus-5-6')).toBe(
    'claude-opus-5-6',
  )
  expect(matchesModelIdAtBoundary('claude-opus-5-5', 'claude-opus-5')).toBe(
    false,
  )
  expect(matchesModelIdAtBoundary('claude-opus-5-6', 'claude-opus-5')).toBe(
    false,
  )
  expect(firstPartyNameToCanonical('us.anthropic.claude-sonnet-5')).toBe(
    'claude-sonnet-5',
  )
  expect(firstPartyNameToCanonical('claude-opus-5-5')).toBe('claude-opus-5-5')
  expect(canonicalClaude5ModelId('claude-fable-5-2')).toBe('claude-fable-5-2')
  expect(matchesModelIdAtBoundary('claude-fable-5-2', 'claude-fable-5')).toBe(
    false,
  )
})

test('Claude 5 uses adaptive thinking, native 1M context, and documented prices', () => {
  for (const model of [
    'claude-opus-5',
    'claude-opus-5[1m]',
    'claude-sonnet-5',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
    'claude-haiku-5-5',
    'claude-fable-5-2',
    'global.anthropic.claude-opus-5',
  ]) {
    expect(modelSupportsAdaptiveThinking(model)).toBe(true)
    expect(modelSupports1M(model)).toBe(true)
    expect(getContextWindowForModel(model)).toBe(1_000_000)
    expect(getModelMaxOutputTokens(model)).toEqual({
      default: 64_000,
      upperLimit: 128_000,
    })
  }

  expect(modelSupportsAdaptiveThinking('claude-opus-50')).toBe(false)
  expect(modelSupportsAdaptiveThinking('claude-opus-5x')).toBe(false)
  expect(modelSupports1M('claude-opus-50')).toBe(false)
  expect(getContextWindowForModel('claude-opus-4-5')).toBe(200_000)

  expect(getModelCosts('claude-opus-5', { speed: 'standard' } as never)).toEqual(
    COST_TIER_5_25,
  )
  expect(getModelCosts('claude-opus-5', { speed: 'fast' } as never)).toEqual(
    COST_OPUS_5_FAST,
  )
  expect(getModelCosts('claude-opus-5-5', { speed: 'standard' } as never)).toEqual(
    COST_OPUS_55,
  )
  expect(getModelCosts('claude-opus-5-5', { speed: 'fast' } as never)).toEqual(
    COST_OPUS_55_FAST,
  )
  expect(getModelCosts('claude-sonnet-5', { speed: 'fast' } as never)).toEqual(
    COST_SONNET_5,
  )
  expect(getModelCosts('claude-sonnet-5-5', { speed: 'standard' } as never)).toEqual(
    COST_SONNET_55,
  )
  expect(getModelCosts('claude-haiku-5-5', { speed: 'standard' } as never)).toEqual(
    COST_HAIKU_55,
  )
  expect(getModelCosts('claude-fable-5-2', { speed: 'standard' } as never)).toEqual(
    COST_FABLE_52,
  )
  expect(getModelCosts('claude-fable-5-2', { speed: 'fast' } as never)).toEqual(
    COST_FABLE_52_FAST,
  )
  expect(getModelCosts('claude-opus-5-5', { speed: 'standard' } as never)).not.toEqual(
    COST_TIER_5_25,
  )
})

test('Haiku 5.5 uses the higher rate only above 100K prompt tokens', () => {
  const usage = (
    input: number,
    output = 0,
    cacheWrite = 0,
    cacheRead = 0,
  ) => ({
    input_tokens: input,
    output_tokens: output,
    cache_creation_input_tokens: cacheWrite,
    cache_read_input_tokens: cacheRead,
  }) as never

  expect(calculateUSDCost('claude-haiku-5-5', usage(100_000))).toBeCloseTo(0.01)
  expect(calculateUSDCost('claude-haiku-5-5', usage(100_001))).toBeCloseTo(
    (100_001 / 1_000_000) * 0.5,
  )
  expect(calculateUSDCost('claude-haiku-5-5', usage(200_000, 1_000))).toBeCloseTo(
    0.1025,
  )
  expect(calculateUSDCost('claude-haiku-5-5', usage(50_000, 0, 0, 50_000))).toBeCloseTo(
    0.0055,
  )
  expect(calculateUSDCost('claude-haiku-5-5', usage(50_000, 0, 50_001, 0))).toBeCloseTo(
    (50_000 / 1_000_000) * 0.5 + (50_001 / 1_000_000) * 0.625,
  )
})

test('Claude 5 effort, fast mode, advisor, and betas follow the model docs', () => {
  for (const model of [
    'claude-opus-5',
    'claude-opus-5-5',
    'claude-sonnet-5',
    'claude-sonnet-5-5',
  ]) {
    expect(modelSupportsEffort(model)).toBe(true)
    expect(getAvailableEffortLevels(model)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'ultracode',
    ])
    expect(modelSupportsAdvisor(model)).toBe(true)
    expect(isValidAdvisorModel(model)).toBe(true)
    expect(modelSupportsStructuredOutputs(model)).toBe(true)
    expect(getMarketingNameForModel(model)).toBe(
      model.includes('opus-5-5')
        ? 'Opus 5.5'
        : model.includes('opus-5')
          ? 'Opus 5'
          : model.includes('sonnet-5-5')
            ? 'Sonnet 5.5'
            : 'Sonnet 5',
    )
    expect(sanitizeModelName(model)).toBe(model)
  }

  expect(isFastModeSupportedByModel('claude-fable-5-2')).toBe(true)
  expect(modelSupportsAdvisor('claude-fable-5-2')).toBe(true)
  expect(isValidAdvisorModel('claude-fable-5-2')).toBe(true)
  expect(modelSupportsStructuredOutputs('claude-fable-5-2')).toBe(true)
  expect(getMarketingNameForModel('claude-fable-5-2')).toBe('Fable 5.2')
  expect(isFastModeSupportedByModel('claude-opus-5')).toBe(true)
  expect(isFastModeSupportedByModel('claude-opus-5-5')).toBe(true)
  // Opus 5.6 has no fast mode on the Claude API, only on Google Cloud.
  expect(isFastModeSupportedByModel('claude-opus-5-6')).toBe(false)
  expect(isFastModeSupportedByModel('claude-sonnet-5')).toBe(false)
  expect(isFastModeSupportedByModel('claude-sonnet-5-5')).toBe(false)
  expect(isFastModeSupportedByModel('claude-haiku-5-5')).toBe(false)
  expect(modelRejectsForcedToolChoice('claude-opus-5-6')).toBe(true)
  expect(modelRejectsForcedToolChoice('claude-sonnet-5-6')).toBe(true)
  expect(modelRejectsForcedToolChoice('claude-opus-5-5')).toBe(true)
  expect(modelRejectsForcedToolChoice('claude-sonnet-5-5')).toBe(true)
  expect(modelRejectsForcedToolChoice('claude-fable-5-2')).toBe(true)
  expect(modelRejectsForcedToolChoice('claude-opus-5')).toBe(false)
  expect(modelRejectsForcedToolChoice('claude-sonnet-5')).toBe(false)
  expect(modelRejectsForcedToolChoice('claude-haiku-5-5')).toBe(false)
  expect(modelRejectsSamplingParameters('claude-opus-5-6')).toBe(true)
  expect(modelRejectsSamplingParameters('claude-sonnet-5-6')).toBe(true)
  expect(modelRejectsSamplingParameters('claude-sonnet-5-5')).toBe(true)
  expect(modelRejectsSamplingParameters('claude-haiku-5-5')).toBe(true)
  expect(modelRejectsSamplingParameters('claude-opus-5')).toBe(true)
  expect(modelRejectsSamplingParameters('claude-sonnet-5')).toBe(false)
  expect(modelRejectsDisabledThinking('claude-opus-5-6')).toBe(true)
  expect(modelRejectsDisabledThinking('claude-sonnet-5-6')).toBe(true)
  expect(
    getModelPricingString(modelPricedForFastModeToggle('claude-opus-5-5'), {
      speed: 'fast',
    }),
  ).toBe('$8/$40 per Mtok')
  expect(
    getModelPricingString(modelPricedForFastModeToggle('claude-fable-5-2'), {
      speed: 'fast',
    }),
  ).toBe('$16/$80 per Mtok')
  expect(
    getModelPricingString(modelPricedForFastModeToggle('claude-sonnet-5-5'), {
      speed: 'fast',
    }),
  ).toBe('$30/$150 per Mtok')
  expect(modelSupportsAdvisor('claude-haiku-5-5')).toBe(false)
  expect(isValidAdvisorModel('claude-haiku-5-5')).toBe(false)
  expect(getMarketingNameForModel('claude-haiku-5-5')).toBe('Haiku 5.5')
  expect(getAllModelBetas('claude-opus-5[1m]')).not.toContain(
    CONTEXT_1M_BETA_HEADER,
  )
  expect(getAllModelBetas('claude-opus-4-8[1m]')).toContain(
    CONTEXT_1M_BETA_HEADER,
  )
  expect(sanitizeModelName('global.anthropic.claude-sonnet-5-5')).toBe(
    'claude-sonnet-5-5',
  )
  expect(sanitizeModelName('claude-opus-50')).toBe('claude')
})

test('first-party picker lists Claude 5 without moving opus or sonnet aliases', () => {
  expect(getDefaultOpusModel()).toBe('claude-opus-4-8')
  expect(getDefaultSonnetModel()).toBe('claude-sonnet-4-6')
  expect(getDefaultHaikuModel()).toBe('claude-haiku-4-5-20251001')

  const values = getModelOptions().map(option => option.value)
  expect(values).toEqual(
    expect.arrayContaining([
      'claude-opus-5-5',
      'claude-opus-5',
      'claude-sonnet-5-5',
      'claude-sonnet-5',
      'claude-haiku-5-5',
      'claude-fable-5-2',
    ]),
  )

  const opus = getModel('claude-opus-5')
  const sonnet = getModel('claude-sonnet-5-5')
  const opus56 = getModel('claude-opus-5-6')
  const sonnet56 = getModel('claude-sonnet-5-6')
  expect(opus?.contextWindow).toBe(1_000_000)
  expect(opus?.maxOutputTokens).toBe(128_000)
  expect(sonnet?.label).toBe('Claude Sonnet 5.5')
  expect(opus56?.label).toBe('Claude Opus 5.6')
  expect(sonnet56?.label).toBe('Claude Sonnet 5.6')
  expect(getBrand('claude')?.modelIds).toEqual(
    expect.arrayContaining([
      'claude-opus-5',
      'claude-sonnet-5',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-opus-5-6',
      'claude-sonnet-5-6',
      'claude-haiku-5-5',
      'claude-fable-5-2',
    ]),
  )

  expect(
    findFirstMatch(
      [
        'global.anthropic.claude-opus-5-5',
        'global.anthropic.claude-opus-5',
      ],
      'claude-opus-5',
    ),
  ).toBe('global.anthropic.claude-opus-5')
  expect(
    findFirstMatch(
      ['us.anthropic.claude-opus-4-8-v1'],
      'claude-opus-4-8',
    ),
  ).toBe('us.anthropic.claude-opus-4-8-v1')
  for (const [profile, needle] of [
    ['us.anthropic.claude-opus-4-6-20260101-v1:0', 'claude-opus-4-6'],
    ['us.anthropic.claude-opus-4-7-20260101-v1:0', 'claude-opus-4-7'],
    ['us.anthropic.claude-opus-4-8-20260101-v1:0', 'claude-opus-4-8'],
    ['us.anthropic.claude-sonnet-4-6-20260101-v1:0', 'claude-sonnet-4-6'],
  ] as const) {
    expect(findFirstMatch([profile], needle)).toBe(profile)
  }
})

test('native 1M context honors the disable setting', () => {
  process.env.OPENCLAUDE_DISABLE_1M_CONTEXT = '1'
  expect(modelSupports1M('claude-opus-5')).toBe(false)
  expect(getContextWindowForModel('claude-opus-5')).toBe(200_000)
})

test('ant fast mode prices Claude 5 and Bedrock does not list it', () => {
  process.env.USER_TYPE = 'ant'
  resetModelStringsForTestingOnly()
  const fast = getModelOptions(true).find(option => option.value === 'claude-opus-5')
  expect(fast?.description).toContain('$10/$50')

  process.env.OPENCLAUDE_USE_BEDROCK = '1'
  resetModelStringsForTestingOnly()
  const values = getModelOptions(true).map(option => option.value)
  expect(values).not.toContain('claude-opus-5')
  expect(values).not.toContain('global.anthropic.claude-opus-5')
  expect(values).not.toContain('claude-haiku-5-5')
  expect(values).not.toContain('global.anthropic.claude-haiku-5-5')
  expect(values).not.toContain('claude-fable-5-2')
  expect(values).not.toContain('global.anthropic.claude-fable-5-2')
})

test('third-party defaults and picker stay on the previous Claude generation', () => {
  process.env.OPENCLAUDE_USE_BEDROCK = '1'
  resetModelStringsForTestingOnly()

  expect(getDefaultOpusModel()).toBe('us.anthropic.claude-opus-4-7-v1')
  expect(getDefaultSonnetModel()).toContain('claude-sonnet-4-5')
  const values = getModelOptions().map(option => option.value)
  expect(values).not.toContain('claude-opus-5')
  expect(values).not.toContain('claude-opus-5-5')
  expect(values).not.toContain('claude-sonnet-5')
  expect(values).not.toContain('claude-sonnet-5-5')
  expect(values).not.toContain('claude-haiku-5-5')
  expect(values).not.toContain('global.anthropic.claude-haiku-5-5')
  expect(values).not.toContain('claude-fable-5-2')
  expect(values).not.toContain('global.anthropic.claude-fable-5-2')
})
