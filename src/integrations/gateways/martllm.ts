import { defineGateway } from '../define.js'
import type { ModelCatalogEntry } from '../descriptors.js'
import {
  firstPositiveNumber,
  getTrimmedString,
  isKnownNonCodingModelId,
  isRecord,
} from '../modelMapping.js'

// Model ids are rendered in the model picker. Drop anything carrying control
// characters (including ESC for ANSI sequences) instead of trying to clean it.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/

/**
 * Map MartLLM's public GET /v1/models payload into a catalog entry.
 * Keeps available text-output chat models and drops control characters and
 * known non-coding routes.
 */
export function mapMartllmModel(raw: unknown): ModelCatalogEntry | null {
  if (!isRecord(raw)) {
    return null
  }

  const id = getTrimmedString(raw, 'id')
  if (
    !id ||
    CONTROL_CHARACTER_PATTERN.test(id) ||
    isKnownNonCodingModelId(id) ||
    raw.available === false ||
    raw.nsfw === true
  ) {
    return null
  }

  // Prefer models that advertise Chat Completions when the payload lists
  // endpoints; some marketplace routes only expose /v1/messages or /v1/responses.
  if (
    Array.isArray(raw.endpoints) &&
    raw.endpoints.length > 0 &&
    !raw.endpoints.some(value => value === '/v1/chat/completions')
  ) {
    return null
  }

  const architecture = isRecord(raw.architecture) ? raw.architecture : null
  const outputModalities = Array.isArray(architecture?.output_modalities)
    ? architecture.output_modalities.filter(
        (value): value is string => typeof value === 'string',
      )
    : []
  if (outputModalities.length > 0 && !outputModalities.includes('text')) {
    return null
  }

  const rawName =
    getTrimmedString(raw, 'display_name') ?? getTrimmedString(raw, 'name')
  const label =
    rawName && !CONTROL_CHARACTER_PATTERN.test(rawName) ? rawName : id

  const contextWindow = firstPositiveNumber(raw.context_length)
  const maxOutputTokens = firstPositiveNumber(raw.max_output_tokens)
  const inputs = Array.isArray(raw.input_modalities)
    ? raw.input_modalities
    : Array.isArray(architecture?.input_modalities)
      ? architecture.input_modalities
      : []
  const vision = inputs.some(value => value === 'image')

  return {
    id,
    apiName: id,
    label,
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
    ...(vision ? { capabilities: { supportsVision: true } } : {}),
  }
}

export default defineGateway({
  id: 'martllm',
  label: 'MartLLM',
  category: 'aggregating',
  defaultBaseUrl: 'https://api.martllm.com/v1',
  defaultModel: 'deepseek/deepseek-v4.1-flash',
  supportsModelRouting: true,
  setup: {
    requiresAuth: true,
    authMode: 'api-key',
    credentialEnvVars: ['MARTLLM_API_KEY'],
  },
  startup: {
    probeReadiness: 'openai-compatible-models',
  },
  transportConfig: {
    kind: 'openai-compatible',
    openaiShim: {
      supportsAuthHeaders: true,
    },
  },
  preset: {
    id: 'martllm',
    description: 'MartLLM OpenAI-compatible marketplace gateway',
    apiKeyEnvVars: ['MARTLLM_API_KEY'],
    vendorId: 'openai',
  },
  validation: {
    kind: 'credential-env',
    routing: {
      matchDefaultBaseUrl: true,
      matchBaseUrlHosts: ['api.martllm.com'],
    },
    credentialEnvVars: ['MARTLLM_API_KEY', 'OPENAI_API_KEYS', 'OPENAI_API_KEY'],
    missingCredentialMessage:
      'Set MARTLLM_API_KEY or OPENAI_API_KEYS / OPENAI_API_KEY for the MartLLM gateway.',
  },
  catalog: {
    source: 'hybrid',
    discovery: {
      kind: 'openai-compatible',
      // The public model list works without a key; inference still needs one.
      requiresAuth: false,
      mapModel: mapMartllmModel,
    },
    discoveryCacheTtl: '1d',
    discoveryRefreshMode: 'background-if-stale',
    allowManualRefresh: true,
    models: [
      {
        id: 'martllm-deepseek-v4.1-flash',
        apiName: 'deepseek/deepseek-v4.1-flash',
        label: 'DeepSeek V4.1 Flash (via MartLLM)',
        contextWindow: 1_048_576,
        maxOutputTokens: 384_000,
        capabilities: { supportsVision: true },
      },
      {
        id: 'martllm-gpt-6.1-sol',
        apiName: 'openai/gpt-6.1-sol',
        label: 'GPT-6.1 Sol (via MartLLM)',
        contextWindow: 1_050_000,
        maxOutputTokens: 128_000,
        capabilities: { supportsVision: true },
      },
      {
        id: 'martllm-gemini-3.1-pro-preview',
        apiName: 'google/gemini-3.1-pro-preview',
        modelDescriptorId: 'google/gemini-3.1-pro-preview',
        label: 'Gemini 3.1 Pro Preview (via MartLLM)',
        contextWindow: 1_000_000,
        maxOutputTokens: 32_768,
        capabilities: { supportsVision: true },
      },
    ],
  },
  usage: { supported: false },
})
