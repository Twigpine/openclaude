import type { BetaUsage as Usage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from 'src/services/analytics/index.js'
import { logEvent } from 'src/services/analytics/index.js'
import { setHasUnknownModelCost } from '../bootstrap/state.js'
import { isFastModeEnabled } from './fastMode.js'
import { getModelPricingOverride } from './settings/modelPricing.js'
import {
  CLAUDE_3_5_HAIKU_CONFIG,
  CLAUDE_3_5_V2_SONNET_CONFIG,
  CLAUDE_3_7_SONNET_CONFIG,
  CLAUDE_HAIKU_4_5_CONFIG,
  CLAUDE_HAIKU_5_5_CONFIG,
  CLAUDE_OPUS_4_1_CONFIG,
  CLAUDE_OPUS_4_5_CONFIG,
  CLAUDE_OPUS_4_6_CONFIG,
  CLAUDE_OPUS_4_7_CONFIG,
  CLAUDE_OPUS_4_8_CONFIG,
  CLAUDE_OPUS_4_CONFIG,
  CLAUDE_FABLE_5_2_CONFIG,
  CLAUDE_OPUS_5_5_CONFIG,
  CLAUDE_OPUS_5_CONFIG,
  CLAUDE_SONNET_4_5_CONFIG,
  CLAUDE_SONNET_4_6_CONFIG,
  CLAUDE_SONNET_4_CONFIG,
  CLAUDE_SONNET_5_5_CONFIG,
  CLAUDE_SONNET_5_CONFIG,
} from './model/configs.js'
import {
  firstPartyNameToCanonical,
  getCanonicalName,
  type ModelShortName,
} from './model/model.js'

// @see https://platform.claude.com/docs/en/about-claude/pricing
export type ModelCosts = {
  inputTokens: number
  outputTokens: number
  promptCacheWriteTokens: number
  promptCacheReadTokens: number
  webSearchRequests: number
}

// Standard pricing tier for Sonnet models: $3 input / $15 output per Mtok
export const COST_TIER_3_15 = {
  inputTokens: 3,
  outputTokens: 15,
  promptCacheWriteTokens: 3.75,
  promptCacheReadTokens: 0.3,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing tier for Opus 4/4.1: $15 input / $75 output per Mtok
export const COST_TIER_15_75 = {
  inputTokens: 15,
  outputTokens: 75,
  promptCacheWriteTokens: 18.75,
  promptCacheReadTokens: 1.5,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Fable 5.2: $8 / $40. Cache write is $10 (1.25x); cache read is $0.20 (0.025x).
export const COST_FABLE_52 = {
  inputTokens: 8,
  outputTokens: 40,
  promptCacheWriteTokens: 10,
  promptCacheReadTokens: 0.2,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Fable 5.2 fast mode: $16 / $80. Cache multipliers apply to the fast input price.
export const COST_FABLE_52_FAST = {
  inputTokens: 16,
  outputTokens: 80,
  promptCacheWriteTokens: 20,
  promptCacheReadTokens: 0.4,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Opus 5.5: $4 input / $20 output. Cache write is 1.25x; cache read is 0.05x.
export const COST_OPUS_55 = {
  inputTokens: 4,
  outputTokens: 20,
  promptCacheWriteTokens: 5,
  promptCacheReadTokens: 0.2,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Opus 5.5 fast mode: $8 / $40. Cache multipliers apply to the fast input price.
export const COST_OPUS_55_FAST = {
  inputTokens: 8,
  outputTokens: 40,
  promptCacheWriteTokens: 10,
  promptCacheReadTokens: 0.4,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Opus 5 fast mode: $10 / $50. Standard Opus 5 pricing stays on COST_TIER_5_25.
export const COST_OPUS_5_FAST = {
  inputTokens: 10,
  outputTokens: 50,
  promptCacheWriteTokens: 12.5,
  promptCacheReadTokens: 1,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Sonnet 5: $2 / $10, with the existing 1.25x cache write and 0.1x cache read.
export const COST_SONNET_5 = {
  inputTokens: 2,
  outputTokens: 10,
  promptCacheWriteTokens: 2.5,
  promptCacheReadTokens: 0.2,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Sonnet 5.5: same $2 / $10 list price, with cache reads at $0.10.
export const COST_SONNET_55 = {
  inputTokens: 2,
  outputTokens: 10,
  promptCacheWriteTokens: 2.5,
  promptCacheReadTokens: 0.1,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing tier for Opus 4.5: $5 input / $25 output per Mtok
export const COST_TIER_5_25 = {
  inputTokens: 5,
  outputTokens: 25,
  promptCacheWriteTokens: 6.25,
  promptCacheReadTokens: 0.5,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Fast mode pricing for Opus 4.6: $30 input / $150 output per Mtok
export const COST_TIER_30_150 = {
  inputTokens: 30,
  outputTokens: 150,
  promptCacheWriteTokens: 37.5,
  promptCacheReadTokens: 3,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing for Haiku 3.5: $0.80 input / $4 output per Mtok
export const COST_HAIKU_35 = {
  inputTokens: 0.8,
  outputTokens: 4,
  promptCacheWriteTokens: 1,
  promptCacheReadTokens: 0.08,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Haiku 5.5 for prompts of 100K tokens or fewer: $0.10 / $0.50.
// Cache write is 1.25x and cache read is 0.1x, matching the other Haiku tiers.
export const COST_HAIKU_55 = {
  inputTokens: 0.1,
  outputTokens: 0.5,
  promptCacheWriteTokens: 0.125,
  promptCacheReadTokens: 0.01,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Prompts above 100K tokens are published at $0.50 / $2.50, exactly 5x the
// standard input and output rates, so cache uses that same 5x scale.
export const COST_HAIKU_55_LONG = {
  inputTokens: 0.5,
  outputTokens: 2.5,
  promptCacheWriteTokens: 0.625,
  promptCacheReadTokens: 0.05,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing for Haiku 4.5: $1 input / $5 output per Mtok
export const COST_HAIKU_45 = {
  inputTokens: 1,
  outputTokens: 5,
  promptCacheWriteTokens: 1.25,
  promptCacheReadTokens: 0.1,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

export const DEFAULT_UNKNOWN_MODEL_COST = COST_TIER_5_25

/**
 * Get the cost tier for Opus 4.6 based on fast mode.
 */
export function getOpus46CostTier(
  fastMode: boolean,
  options?: { recordedSpeed?: boolean },
): ModelCosts {
  if (fastMode && (options?.recordedSpeed === true || isFastModeEnabled())) {
    return COST_TIER_30_150
  }
  return COST_TIER_5_25
}

// @[MODEL LAUNCH]: Add a pricing entry for the new model below.
// Costs from https://platform.claude.com/docs/en/about-claude/pricing
// Web search cost: $10 per 1000 requests = $0.01 per request
export const MODEL_COSTS: Record<ModelShortName, ModelCosts> = {
  [firstPartyNameToCanonical(CLAUDE_3_5_HAIKU_CONFIG.firstParty)]:
    COST_HAIKU_35,
  [firstPartyNameToCanonical(CLAUDE_HAIKU_4_5_CONFIG.firstParty)]:
    COST_HAIKU_45,
  [firstPartyNameToCanonical(CLAUDE_HAIKU_5_5_CONFIG.firstParty)]:
    COST_HAIKU_55,
  [firstPartyNameToCanonical(CLAUDE_3_5_V2_SONNET_CONFIG.firstParty)]:
    COST_TIER_3_15,
  [firstPartyNameToCanonical(CLAUDE_3_7_SONNET_CONFIG.firstParty)]:
    COST_TIER_3_15,
  [firstPartyNameToCanonical(CLAUDE_SONNET_4_CONFIG.firstParty)]:
    COST_TIER_3_15,
  [firstPartyNameToCanonical(CLAUDE_SONNET_4_5_CONFIG.firstParty)]:
    COST_TIER_3_15,
  [firstPartyNameToCanonical(CLAUDE_SONNET_4_6_CONFIG.firstParty)]:
    COST_TIER_3_15,
  [firstPartyNameToCanonical(CLAUDE_SONNET_5_CONFIG.firstParty)]: COST_SONNET_5,
  [firstPartyNameToCanonical(CLAUDE_SONNET_5_5_CONFIG.firstParty)]:
    COST_SONNET_55,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_CONFIG.firstParty)]: COST_TIER_15_75,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_1_CONFIG.firstParty)]:
    COST_TIER_15_75,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_5_CONFIG.firstParty)]:
    COST_TIER_5_25,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_6_CONFIG.firstParty)]:
    COST_TIER_5_25,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_7_CONFIG.firstParty)]:
    COST_TIER_5_25,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_8_CONFIG.firstParty)]:
    COST_TIER_5_25,
  [firstPartyNameToCanonical(CLAUDE_OPUS_5_CONFIG.firstParty)]: COST_TIER_5_25,
  [firstPartyNameToCanonical(CLAUDE_FABLE_5_2_CONFIG.firstParty)]: COST_FABLE_52,
  [firstPartyNameToCanonical(CLAUDE_OPUS_5_5_CONFIG.firstParty)]: COST_OPUS_55,
}

export type ModelCostUsage = {
  speed?: Usage['speed']
  input_tokens?: number
  cache_creation_input_tokens?: number | null
  cache_read_input_tokens?: number | null
}

export type TokenUsage = Pick<Usage, 'input_tokens' | 'output_tokens'> &
  Partial<
    Pick<
      Usage,
      'cache_creation_input_tokens' | 'cache_read_input_tokens' | 'server_tool_use'
    >
  > & {
    speed?: Usage['speed']
  }

/**
 * Calculates the USD cost based on token usage and model cost configuration
 */
function tokensToUSDCost(modelCosts: ModelCosts, usage: TokenUsage): number {
  return (
    (usage.input_tokens / 1_000_000) * modelCosts.inputTokens +
    (usage.output_tokens / 1_000_000) * modelCosts.outputTokens +
    ((usage.cache_read_input_tokens ?? 0) / 1_000_000) *
      modelCosts.promptCacheReadTokens +
    ((usage.cache_creation_input_tokens ?? 0) / 1_000_000) *
      modelCosts.promptCacheWriteTokens +
    (usage.server_tool_use?.web_search_requests ?? 0) *
      modelCosts.webSearchRequests
  )
}

export type UsagePromptTier = 'standard' | 'long'

export const HAIKU_55_LONG_PROMPT_THRESHOLD = 100_000

function haiku55PromptTokens(usage: {
  input_tokens?: number
  cache_creation_input_tokens?: number | null
  cache_read_input_tokens?: number | null
}): number {
  return (
    (usage.input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0)
  )
}

/**
 * Built-in prompt-size pricing tier for a single request on models with
 * prompt-size thresholds, or undefined for flat-rate models.
 */
export function getBuiltInPromptTier(
  model: string,
  usage: {
    input_tokens?: number
    cache_creation_input_tokens?: number | null
    cache_read_input_tokens?: number | null
  },
): UsagePromptTier | undefined {
  const shortName = getCanonicalName(model)
  if (
    shortName !== firstPartyNameToCanonical(CLAUDE_HAIKU_5_5_CONFIG.firstParty)
  ) {
    return undefined
  }
  return haiku55PromptTokens(usage) > HAIKU_55_LONG_PROMPT_THRESHOLD
    ? 'long'
    : 'standard'
}

type KnownCostOptions = {
  recordedSpeed?: boolean
  /** Set when the token counts are a sum of several requests. */
  requestCount?: number
  /** Recorded prompt-size tier for a rollup row of a tiered model. */
  promptTier?: UsagePromptTier
}

function fastPriceSelected(
  usage: { speed?: Usage['speed'] },
  options?: KnownCostOptions,
): boolean {
  // A stored event already records that the request ran at fast speed.
  // The current session's provider or disable flag must not reprice it.
  return usage.speed === 'fast' && (options?.recordedSpeed === true || isFastModeEnabled())
}

function getKnownModelCosts(
  model: string,
  usage: ModelCostUsage,
  options?: KnownCostOptions,
): ModelCosts | undefined {
  // Custom prices match the exact resolved model id before any canonical
  // first-party fallback. This intentionally does not normalize case, aliases,
  // prefixes, route names, or provider-specific identifiers.
  const override = getModelPricingOverride(model)
  if (override) {
    return override
  }

  const shortName = getCanonicalName(model)

  if (shortName === firstPartyNameToCanonical(CLAUDE_FABLE_5_2_CONFIG.firstParty)) {
    return fastPriceSelected(usage, options)
      ? COST_FABLE_52_FAST
      : COST_FABLE_52
  }
  if (shortName === firstPartyNameToCanonical(CLAUDE_HAIKU_5_5_CONFIG.firstParty)) {
    if (options?.promptTier === 'long') {
      return COST_HAIKU_55_LONG
    }
    if (options?.promptTier === 'standard') {
      return COST_HAIKU_55
    }
    const promptTokens = haiku55PromptTokens(usage)
    if (promptTokens <= HAIKU_55_LONG_PROMPT_THRESHOLD) {
      return COST_HAIKU_55
    }
    // A legacy multi-request row without a recorded tier cannot recover which
    // individual requests crossed the 100K threshold, so treat its cost as
    // unknown rather than mispricing it at a single tier.
    const oneRequest =
      options?.requestCount === undefined || options.requestCount <= 1
    return oneRequest ? COST_HAIKU_55_LONG : undefined
  }
  if (shortName === firstPartyNameToCanonical(CLAUDE_OPUS_5_5_CONFIG.firstParty)) {
    return fastPriceSelected(usage, options)
      ? COST_OPUS_55_FAST
      : COST_OPUS_55
  }
  if (shortName === firstPartyNameToCanonical(CLAUDE_OPUS_5_CONFIG.firstParty)) {
    return fastPriceSelected(usage, options)
      ? COST_OPUS_5_FAST
      : COST_TIER_5_25
  }

  // Check if this is a fast-mode-capable Opus model (4.8/4.7/4.6) with fast mode
  // active. These share the elevated fast-mode pricing the picker advertises, so
  // the tracked cost must match the displayed price for the current default
  // (4.8). Non-fast usage stays COST_TIER_5_25, same as the MODEL_COSTS entry.
  if (
    shortName === firstPartyNameToCanonical(CLAUDE_OPUS_4_8_CONFIG.firstParty) ||
    shortName === firstPartyNameToCanonical(CLAUDE_OPUS_4_7_CONFIG.firstParty) ||
    shortName === firstPartyNameToCanonical(CLAUDE_OPUS_4_6_CONFIG.firstParty)
  ) {
    const isFastMode = usage.speed === 'fast'
    return getOpus46CostTier(isFastMode, options)
  }

  // MODEL_COSTS is a plain object, so a bare `MODEL_COSTS[shortName]` inherits
  // Object.prototype members: a model id like `constructor` or `__proto__`
  // (arbitrary strings for custom/OpenAI-compatible providers, and lowercase so
  // getCanonicalName passes them through unchanged) would return a truthy
  // prototype value, skip the unknown-model path, and yield NaN costs downstream.
  // Match on own properties only.
  return Object.hasOwn(MODEL_COSTS, shortName)
    ? MODEL_COSTS[shortName]
    : undefined
}

export function getModelCosts(model: string, usage: ModelCostUsage): ModelCosts {
  const costs = getKnownModelCosts(model, usage)
  if (costs) {
    return costs
  }

  trackUnknownModelCost(model, getCanonicalName(model))
  return DEFAULT_UNKNOWN_MODEL_COST
}

function trackUnknownModelCost(model: string, shortName: ModelShortName): void {
  logEvent('tengu_unknown_model_cost', {
    model: model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    shortName:
      shortName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  setHasUnknownModelCost()
}

// Calculate the cost of a query in US dollars.
// Unknown models use the explicit unknown-model estimate and are marked in
// session state; they must never inherit an unrelated configured default.
export function calculateUSDCost(resolvedModel: string, usage: TokenUsage): number {
  const modelCosts = getModelCosts(resolvedModel, usage)
  return tokensToUSDCost(modelCosts, usage)
}

/**
 * Price usage only when the model has a configured (`modelPricing`) or
 * built-in price. Unknown models return undefined instead of borrowing the
 * unknown-model estimate, and the session is not flagged as having
 * unknown-model cost.
 */
export function calculateKnownUSDCost(
  model: string,
  usage: Usage,
  options?: KnownCostOptions,
): number | undefined {
  const modelCosts = getKnownModelCosts(model, usage, options)
  return modelCosts ? tokensToUSDCost(modelCosts, usage) : undefined
}

/**
 * Calculate cost from raw token counts without requiring a full BetaUsage object.
 * Useful for side queries (e.g. classifier) that track token counts independently.
 */
export function calculateCostFromTokens(
  model: string,
  tokens: {
    inputTokens: number
    outputTokens: number
    cacheReadInputTokens: number
    cacheCreationInputTokens: number
  },
): number {
  const usage: Usage = {
    input_tokens: tokens.inputTokens,
    output_tokens: tokens.outputTokens,
    cache_read_input_tokens: tokens.cacheReadInputTokens,
    cache_creation_input_tokens: tokens.cacheCreationInputTokens,
  } as Usage
  return calculateUSDCost(model, usage)
}

function formatPrice(price: number): string {
  // Format price: integers without decimals, others with 2 decimal places
  // e.g., 3 -> "$3", 0.8 -> "$0.80", 22.5 -> "$22.50"
  if (Number.isInteger(price)) {
    return `$${price}`
  }
  return `$${price.toFixed(2)}`
}

/**
 * Format model costs as a pricing string for display
 * e.g., "$3/$15 per Mtok"
 */
export function formatModelPricing(costs: ModelCosts): string {
  return `${formatPrice(costs.inputTokens)}/${formatPrice(costs.outputTokens)} per Mtok`
}

/**
 * Get formatted pricing string for a model
 * Accepts either a short name or full model name
 * Returns undefined if model is not found
 */
export function getModelPricingString(
  model: string,
  usage: { speed?: Usage['speed'] } = {},
): string | undefined {
  const costs = getKnownModelCosts(model, usage)
  return costs ? formatModelPricing(costs) : undefined
}
