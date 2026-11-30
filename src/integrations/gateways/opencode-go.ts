import { defineGateway } from '../define.js'
import type {
  ModelCatalogEntry,
  ReasoningControlMode,
  ReasoningEffortLevel,
  ReasoningWireFormat,
} from '../descriptors.js'
import {
  firstPositiveNumber,
  getTrimmedString,
  isFreeModel,
  isKnownNonCodingModelId,
  isRecord,
} from '../modelMapping.js'
import { ZAI_GLM_OPENAI_SHIM } from '../transport/zaiGlmShim.js'

type OpenCodeGoCatalogSpec = {
  id: string
  label: string
  endpointPath?: string
  // GLM reasoning models served by this Z.AI-contract gateway: opt in to the
  // zai-compatible request shaping explicitly rather than via name inference.
  zaiGlm?: boolean
}

const MESSAGES_ENDPOINT_PATH = '/messages'

function isZaiGlmModelId(id: string): boolean {
  return /^glm-/i.test(id)
}

function isOpenCodeGoFreeModel(
  id: string,
  raw: Record<string, unknown>,
): boolean {
  if (isFreeModel(id, raw) || id.toLowerCase().endsWith('-free')) {
    return true
  }
  // Some free tiers may not carry the suffix; a zero-cost text contract is
  // the other signal the live catalog publishes.
  const cost = isRecord(raw.cost) ? raw.cost : null
  const text = isRecord(cost?.text) ? cost.text : null
  const input = isRecord(text?.input) ? text.input : null
  const output = isRecord(text?.output) ? text.output : null
  return input?.price === 0 && output?.price === 0
}

const REASONING_LEVELS = new Set([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
])

function reasoningLevelsFromRaw(rawCapabilities: Record<string, unknown> | null) {
  const reasoning = isRecord(rawCapabilities?.reasoning)
    ? rawCapabilities.reasoning
    : null
  const efforts = Array.isArray(reasoning?.effort) ? reasoning.effort : []
  const levels = efforts.filter(
    (value): value is ReasoningEffortLevel =>
      typeof value === 'string' && REASONING_LEVELS.has(value as ReasoningEffortLevel),
  )
  return levels.length > 0 ? levels : (['high', 'xhigh'] as ReasoningEffortLevel[])
}

function zaiGlmReasoning(levels: ReasoningEffortLevel[] = ['high', 'xhigh']) {
  return {
    mode: 'levels' as ReasoningControlMode,
    levels,
    wireFormat: 'zai_compatible' as ReasoningWireFormat,
  }
}

function zaiGlmCatalogFields() {
  return {
    capabilities: {
      supportsFunctionCalling: true,
      supportsJsonMode: true,
      supportsReasoning: true,
    },
    reasoning: zaiGlmReasoning(),
  }
}

function catalogEntry(spec: OpenCodeGoCatalogSpec) {
  const openaiShim = {
    ...(spec.zaiGlm ? ZAI_GLM_OPENAI_SHIM : {}),
    ...(spec.endpointPath
      ? {
          endpointPath: spec.endpointPath,
          defaultAuthHeader: { name: 'x-api-key', scheme: 'raw' as const },
        }
      : {}),
  }

  return {
    id: `opencode-go-${spec.id}`,
    apiName: spec.id,
    label: spec.label,
    ...(spec.id.toLowerCase().endsWith('-free') ? { notes: 'Free' } : {}),
    modelDescriptorId: `opencode-go-${spec.id}`,
    ...(spec.zaiGlm ? zaiGlmCatalogFields() : {}),
    ...(Object.keys(openaiShim).length > 0
      ? { transportOverrides: { openaiShim } }
      : {}),
  }
}

/**
 * OpenCode Go serves chat models over several API contracts. The OpenAI shim
 * can drive `chat-completions` and Anthropic-shaped `messages`, so discovery
 * keeps those and drops `responses` / `generate-content` (their transport is
 * not expressible yet), plus non-chat `decision` and `embedding` entries.
 */
function resolveOpenCodeGoApi(
  raw: Record<string, unknown>,
): 'chat-completions' | 'messages' | null {
  const api = isRecord(raw.api) ? raw.api : null
  if (!api) {
    return null
  }
  if (isRecord(api['chat-completions'])) {
    return 'chat-completions'
  }
  if (isRecord(api.messages)) {
    return 'messages'
  }
  return null
}

/**
 * Map an OpenCode Go `GET /zen/go/v1/models` row into a catalog entry.
 * The live payload carries names, limits, capabilities, modalities and the
 * API routes each model serves, so discovery does not need a curated copy.
 */
export function mapOpenCodeGoModel(raw: unknown): ModelCatalogEntry | null {
  if (!isRecord(raw)) {
    return null
  }

  const id = getTrimmedString(raw, 'id')
  if (!id || isKnownNonCodingModelId(id)) {
    return null
  }
  if (raw.type !== undefined && raw.type !== 'chat') {
    return null
  }

  const apiKind = resolveOpenCodeGoApi(raw)
  if (!apiKind) {
    return null
  }

  const rawCapabilities = isRecord(raw.capabilities) ? raw.capabilities : null
  const tools = isRecord(rawCapabilities?.tools) ? rawCapabilities.tools : null
  const reasoning = isRecord(rawCapabilities?.reasoning)
    ? rawCapabilities.reasoning
    : null
  const modalities = isRecord(raw.modalities) ? raw.modalities : null
  const inputModalities = Array.isArray(modalities?.input)
    ? modalities.input.filter(
        (value): value is string => typeof value === 'string',
      )
    : []
  const limit = isRecord(raw.limit) ? raw.limit : null

  const supportsFunctionCalling = tools?.supported === true
  const supportsReasoning = reasoning?.supported === true
  const supportsJsonMode = rawCapabilities?.structured_output === true
  const supportsVision = inputModalities.some(value =>
    value.startsWith('image/'),
  )

  const contextWindow = firstPositiveNumber(limit?.context)
  const maxOutputTokens = firstPositiveNumber(limit?.output)
  const free = isOpenCodeGoFreeModel(id, raw)
  const label = getTrimmedString(raw, 'name') || id
  const zaiGlm = isZaiGlmModelId(id)

  const openaiShim = {
    ...(zaiGlm ? ZAI_GLM_OPENAI_SHIM : {}),
    ...(apiKind === 'messages'
      ? {
          endpointPath: MESSAGES_ENDPOINT_PATH,
          defaultAuthHeader: { name: 'x-api-key', scheme: 'raw' as const },
        }
      : {}),
  }

  const capabilities = {
    ...(supportsVision ? { supportsVision: true } : {}),
    ...(supportsFunctionCalling ? { supportsFunctionCalling: true } : {}),
    ...(supportsJsonMode ? { supportsJsonMode: true } : {}),
    ...(supportsReasoning ? { supportsReasoning: true } : {}),
  }

  return {
    id: `opencode-go-${id}`,
    apiName: id,
    label,
    ...(free ? { notes: 'Free' } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
    ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
    ...(zaiGlm
      ? { reasoning: zaiGlmReasoning(reasoningLevelsFromRaw(rawCapabilities)) }
      : {}),
    ...(Object.keys(openaiShim).length > 0
      ? { transportOverrides: { openaiShim } }
      : {}),
  }
}

const goModels: OpenCodeGoCatalogSpec[] = [
  { id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash' },
  { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
  { id: 'glm-5.3', label: 'GLM 5.3', zaiGlm: true },
  { id: 'glm-5.3-flash', label: 'GLM 5.3 Flash', zaiGlm: true },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', endpointPath: MESSAGES_ENDPOINT_PATH },
  { id: 'hy3', label: 'Hy3' },
  { id: 'hy4-preview', label: 'Hy4 Preview' },
  { id: 'kimi-k2.7-code', label: 'Kimi K2.7 Code' },
  { id: 'kimi-k3', label: 'Kimi K3' },
  { id: 'mimo-v2.6-flash', label: 'MiMo V2.6 Flash' },
  { id: 'mimo-v2.6-pro', label: 'MiMo V2.6 Pro' },
  { id: 'minimax-m3', label: 'MiniMax M3', endpointPath: MESSAGES_ENDPOINT_PATH },
  { id: 'minimax-m3.1-flash', label: 'MiniMax M3.1 Flash' },
  { id: 'step-5-preview', label: 'Step 5 Preview' },
  { id: 'beam-free', label: 'Beam Free' },
  { id: 'qwen3.8-max', label: 'Qwen3.8 Max', endpointPath: MESSAGES_ENDPOINT_PATH },
  { id: 'qwen3.8-flash', label: 'Qwen3.8 Flash', endpointPath: MESSAGES_ENDPOINT_PATH },
  { id: 'qwen3.7-plus', label: 'Qwen3.7 Plus', endpointPath: MESSAGES_ENDPOINT_PATH },
  { id: 'kimi-k3.1-pro', label: 'Kimi K3.1 Pro' },
  { id: 'iceman-contributor-free', label: 'Iceman Contributor Free' },
  { id: 'hy4', label: 'Hy4' },
  { id: 'hy4-flash-free', label: 'Hy4 Flash Free' },
  { id: 'qwen4-max', label: 'Qwen4 Max', endpointPath: MESSAGES_ENDPOINT_PATH },
  { id: 'longcat-2.5', label: 'LongCat 2.5' },
  { id: 'hungerg-free', label: 'HungerG Free' },
]

export default defineGateway({
  id: 'opencode-go',
  label: 'OpenCode Go',
  category: 'aggregating',
  defaultBaseUrl: 'https://opencode.ai/zen/go/v1',
  defaultModel: 'glm-5.3',
  setup: {
    requiresAuth: true,
    authMode: 'api-key',
    credentialEnvVars: ['OPENCODE_API_KEY'],
  },
  validation: {
    kind: 'credential-env',
    routing: {
      matchDefaultBaseUrl: true,
    },
    credentialEnvVars: ['OPENCODE_API_KEY', 'OPENAI_API_KEYS', 'OPENAI_API_KEY'],
    missingCredentialMessage:
      'OPENCODE_API_KEY or OPENAI_API_KEYS / OPENAI_API_KEY is required. Get your API key from https://opencode.ai',
  },
  transportConfig: {
    kind: 'openai-compatible',
    openaiShim: {
      supportsAuthHeaders: true,
    },
  },
  preset: {
    id: 'opencode-go',
    vendorId: 'openai',
    description: 'OpenCode Go - $10/mo subscription for open models',
    apiKeyEnvVars: ['OPENCODE_API_KEY'],
    modelEnvVars: ['OPENAI_MODEL'],
  },
  catalog: {
    source: 'hybrid',
    discovery: {
      kind: 'openai-compatible',
      // The model list is public; inference still requires the API key.
      requiresAuth: false,
      mapModel: mapOpenCodeGoModel,
    },
    // OpenCode adds models frequently; an hourly refresh lets new launches
    // reach the picker without a release. The offline floor below stays
    // selectable when discovery is unavailable.
    discoveryCacheTtl: '1h',
    discoveryRefreshMode: 'background-if-stale',
    allowManualRefresh: true,
    models: goModels.map(catalogEntry),
  },
  usage: { supported: false },
})
