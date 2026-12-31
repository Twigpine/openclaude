// biome-ignore-all assist/source/organizeImports: internal-only import markers must not be reordered
import type { Theme } from './theme.js'
import { feature } from 'bun:bundle'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import {
  getCatalogEntriesForRoute,
  getModel,
  resolveActiveRouteIdFromEnv,
} from '../integrations/index.js'
import {
  getCanonicalName,
  normalizeModelStringForAPI,
} from './model/model.js'
import { isClaude5ModelId } from './model/modelIdMatch.js'
import { resolveAntModel } from './model/antModels.js'
import { get3PModelCapabilityOverride } from './model/modelSupportOverrides.js'
import {
  getAPIProvider,
} from './model/providers.js'
import { getSettingsWithErrors } from './settings/settings.js'
import { isEnvTruthy } from './envUtils.js'

export type ThinkingConfig =
  | { type: 'adaptive' }
  | { type: 'enabled'; budgetTokens: number }
  | { type: 'disabled' }

export function isUltrathinkDisabledByEnv(): boolean {
  return isEnvTruthy(process.env.OPENCLAUDE_DISABLE_ULTRATHINK)
}

/**
 * Build-time gate (feature) + runtime gate (GrowthBook). The build flag
 * controls code inclusion in external builds; the GB flag controls rollout.
 */
export function isUltrathinkEnabled(): boolean {
  if (!feature('ULTRATHINK')) {
    return false
  }
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_turtle_carbon', true)
}

/**
 * Whether the "ultrathink" keyword escalates effort this turn. The env
 * opt-out lives here rather than in isUltrathinkEnabled, which also feeds
 * the default-effort resolver in effort.ts.
 */
export function isUltrathinkKeywordArmed(): boolean {
  return isUltrathinkEnabled() && !isUltrathinkDisabledByEnv()
}

/**
 * Check if text contains the "ultrathink" keyword.
 */
export function hasUltrathinkKeyword(text: string): boolean {
  return /\bultrathink\b/i.test(text)
}

/**
 * Check if text contains the "ultracode" keyword (issue #2613).
 *
 * Detection is provider-neutral; the standing-permission reminder that arms
 * on this keyword is gated by the runtime env var in attachments.ts. This
 * helper lives next to the ultrathink keyword detector because it is pure
 * text matching — effort semantics stay in effort.ts.
 */
export function hasUltracodeKeyword(text: string): boolean {
  return /\bultracode\b/i.test(text)
}

/**
 * Find positions of "ultrathink" keyword in text (for UI highlighting/notification)
 */
export function findThinkingTriggerPositions(text: string): Array<{
  word: string
  start: number
  end: number
}> {
  const positions: Array<{ word: string; start: number; end: number }> = []
  // Fresh /g literal each call — String.prototype.matchAll copies lastIndex
  // from the source regex, so a shared instance would leak state from
  // hasUltrathinkKeyword's .test() into this call on the next render.
  const matches = text.matchAll(/\bultrathink\b/gi)

  for (const match of matches) {
    if (match.index !== undefined) {
      positions.push({
        word: match[0],
        start: match.index,
        end: match.index + match[0].length,
      })
    }
  }

  return positions
}

const RAINBOW_COLORS: Array<keyof Theme> = [
  'rainbow_red',
  'rainbow_orange',
  'rainbow_yellow',
  'rainbow_green',
  'rainbow_blue',
  'rainbow_indigo',
  'rainbow_violet',
]

const RAINBOW_SHIMMER_COLORS: Array<keyof Theme> = [
  'rainbow_red_shimmer',
  'rainbow_orange_shimmer',
  'rainbow_yellow_shimmer',
  'rainbow_green_shimmer',
  'rainbow_blue_shimmer',
  'rainbow_indigo_shimmer',
  'rainbow_violet_shimmer',
]

function routeCatalogSupportsThinking(model: string): boolean | undefined {
  const routeId = resolveActiveRouteIdFromEnv(process.env)
  if (!routeId || routeId === 'anthropic') {
    return undefined
  }

  const normalizedModel = model.trim().split('?', 1)[0]!.trim().toLowerCase()
  const entry = getCatalogEntriesForRoute(routeId).find(catalogEntry =>
    catalogEntry.apiName.trim().toLowerCase() === normalizedModel ||
    catalogEntry.id.trim().toLowerCase() === normalizedModel,
  )

  if (entry?.capabilities?.supportsReasoning !== undefined) {
    return entry.capabilities.supportsReasoning
  }

  return entry?.modelDescriptorId
    ? getModel(entry.modelDescriptorId)?.capabilities.supportsReasoning
    : undefined
}

export function getRainbowColor(
  charIndex: number,
  shimmer: boolean = false,
): keyof Theme {
  const colors = shimmer ? RAINBOW_SHIMMER_COLORS : RAINBOW_COLORS
  return colors[charIndex % colors.length]!
}

// TODO(inigo): add support for probing unknown models via API error detection
// Provider-aware thinking support detection (aligns with modelSupportsISP in betas.ts)
export function modelSupportsThinking(model: string): boolean {
  const supported3P = get3PModelCapabilityOverride(model, 'thinking')
  if (supported3P !== undefined) {
    return supported3P
  }
  if (process.env.USER_TYPE === 'ant') {
    if (resolveAntModel(model.toLowerCase())) {
      return true
    }
  }
  // IMPORTANT: Do not change thinking support without notifying the model
  // launch DRI and research. This can greatly affect model quality and bashing.
  const canonical = getCanonicalName(model)
  const provider = getAPIProvider()
  // 1P and Foundry: all Claude 4+ models (including Haiku 4.5)
  if (provider === 'foundry' || provider === 'firstParty') {
    return !canonical.includes('claude-3-')
  }
  if (
    canonical.startsWith('deepseek-v4-') ||
    canonical === 'deepseek-reasoner'
  ) {
    return true
  }
  if (provider === 'openai') {
    const descriptorSupportsThinking = routeCatalogSupportsThinking(model)
    if (descriptorSupportsThinking !== undefined) {
      return descriptorSupportsThinking
    }
    const routeId = resolveActiveRouteIdFromEnv(process.env)
    if (routeId === 'ollama') {
      return false
    }
  }
  // 3P (Bedrock/Vertex): only Opus 4+ and Sonnet 4+
  return canonical.includes('sonnet-4') || canonical.includes('opus-4')
}

// @[MODEL LAUNCH]: Add the new model to the allowlist if it supports adaptive thinking.
export function modelSupportsAdaptiveThinking(model: string): boolean {
  const normalizedModel = normalizeModelStringForAPI(model)
  const supported3P =
    get3PModelCapabilityOverride(model, 'adaptive_thinking') ??
    (normalizedModel !== model
      ? get3PModelCapabilityOverride(normalizedModel, 'adaptive_thinking')
      : undefined)
  if (supported3P !== undefined) {
    return supported3P
  }
  const canonical = getCanonicalName(normalizedModel)
  // Claude 5 rejects legacy budget_tokens thinking. Match both the literal id
  // and its canonical name so a modelOverride targeting a Claude 5 id (or an
  // opaque ARN overriding one, with or without a [1m] tag) stays adaptive.
  if (isClaude5ModelId(model) || isClaude5ModelId(canonical)) {
    return true
  }
  // Supported by a subset of Claude 4 models
  if (canonical.includes('opus-4-8') || canonical.includes('opus-4-7') || canonical.includes('opus-4-6') || canonical.includes('sonnet-4-6')) {
    return true
  }
  // Exclude any other known legacy models (allowlist above catches 4-6 variants first)
  if (
    canonical.includes('opus') ||
    canonical.includes('sonnet') ||
    canonical.includes('haiku')
  ) {
    return false
  }
  // IMPORTANT: Do not change adaptive thinking support without notifying the
  // model launch DRI and research. This can greatly affect model quality and
  // bashing.

  // Newer models (4.6+) are all trained on adaptive thinking and MUST have it
  // enabled for model testing. DO NOT default to false for first party, otherwise
  // we may silently degrade model quality.

  // Default to true for unknown model strings on 1P and Foundry (because Foundry
  // is a proxy). Do not default to true for other 3P as they have different formats
  // for their model strings.
  const provider = getAPIProvider()
  return provider === 'firstParty' || provider === 'foundry'
}

export function shouldEnableThinkingByDefault(): boolean {
  if (process.env.MAX_THINKING_TOKENS) {
    return parseInt(process.env.MAX_THINKING_TOKENS, 10) > 0
  }

  const { settings } = getSettingsWithErrors()
  if (settings.alwaysThinkingEnabled === false) {
    return false
  }

  // IMPORTANT: Do not change default thinking enabled value without notifying
  // the model launch DRI and research. This can greatly affect model quality and
  // bashing.

  // Enable thinking by default unless explicitly disabled.
  return true
}

/**
 * Whether the request should use adaptive thinking.
 *
 * `OPENCLAUDE_DISABLE_ADAPTIVE_THINKING` selects the legacy budget body for
 * older models. Claude 5 rejects that body, so the flag cannot change its
 * thinking shape.
 */
export function useAdaptiveThinkingForModel(model: string): boolean {
  if (!modelSupportsAdaptiveThinking(model)) return false
  if (!isEnvTruthy(process.env.OPENCLAUDE_DISABLE_ADAPTIVE_THINKING)) return true
  return (
    isClaude5ModelId(model) ||
    isClaude5ModelId(getCanonicalName(normalizeModelStringForAPI(model)))
  )
}

export function shouldUseThinkingForModel(
  model: string,
  thinkingConfig: ThinkingConfig,
): boolean {
  return (
    thinkingConfig.type !== 'disabled' &&
    !isEnvTruthy(process.env.OPENCLAUDE_DISABLE_THINKING) &&
    modelSupportsThinking(model)
  )
}
