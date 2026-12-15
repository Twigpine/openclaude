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
 * Map Token Kiosk's public GET /v1/models payload into a catalog entry.
 * Keeps text-output chat models, including the `auto` routing tiers, and
 * drops control characters and known non-coding routes. The catalog reports
 * `context_length` but a uniform `max_completion_tokens` default, so only the
 * context window is carried over.
 */
export function mapTokenKioskModel(raw: unknown): ModelCatalogEntry | null {
  if (!isRecord(raw)) {
    return null
  }

  const id = getTrimmedString(raw, 'id')
  if (
    !id ||
    CONTROL_CHARACTER_PATTERN.test(id) ||
    isKnownNonCodingModelId(id)
  ) {
    return null
  }

  const architecture = isRecord(raw.architecture) ? raw.architecture : null
  const modality = getTrimmedString(architecture ?? {}, 'modality')
  if (modality && !modality.endsWith('->text')) {
    return null
  }

  const topProvider = isRecord(raw.top_provider) ? raw.top_provider : null
  const rawName = getTrimmedString(raw, 'name')
  const label =
    rawName && !CONTROL_CHARACTER_PATTERN.test(rawName) ? rawName : id

  const contextWindow = firstPositiveNumber(
    raw.context_length,
    topProvider?.context_length,
  )

  return {
    id,
    apiName: id,
    label,
    ...(contextWindow ? { contextWindow } : {}),
  }
}

export default defineGateway({
  id: 'token-kiosk',
  label: 'Token Kiosk',
  category: 'aggregating',
  defaultBaseUrl: 'https://api-token-kiosk.gaib.ai/v1',
  defaultModel: 'auto',
  supportsModelRouting: true,
  setup: {
    requiresAuth: true,
    authMode: 'api-key',
    credentialEnvVars: ['TOKEN_KIOSK_API_KEY'],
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
    id: 'token-kiosk',
    description: 'Token Kiosk OpenAI-compatible gateway',
    apiKeyEnvVars: ['TOKEN_KIOSK_API_KEY'],
    vendorId: 'openai',
  },
  validation: {
    kind: 'credential-env',
    routing: {
      matchDefaultBaseUrl: true,
      matchBaseUrlHosts: ['api-token-kiosk.gaib.ai'],
    },
    credentialEnvVars: [
      'TOKEN_KIOSK_API_KEY',
      'OPENAI_API_KEYS',
      'OPENAI_API_KEY',
    ],
    missingCredentialMessage:
      'Set TOKEN_KIOSK_API_KEY or OPENAI_API_KEYS / OPENAI_API_KEY for the Token Kiosk gateway.',
  },
  catalog: {
    source: 'hybrid',
    discovery: {
      kind: 'openai-compatible',
      // The public model list works without a key; inference still needs one.
      requiresAuth: false,
      mapModel: mapTokenKioskModel,
    },
    discoveryCacheTtl: '1d',
    discoveryRefreshMode: 'background-if-stale',
    allowManualRefresh: true,
    models: [
      {
        id: 'token-kiosk-auto',
        apiName: 'auto',
        label: 'Auto Mode, balanced (via Token Kiosk)',
        contextWindow: 1_000_000,
      },
      {
        id: 'token-kiosk-auto-cheap',
        apiName: 'auto-cheap',
        label: 'Auto Mode, cheap (via Token Kiosk)',
        contextWindow: 1_000_000,
      },
      {
        id: 'token-kiosk-claude-sonnet-latest',
        apiName: 'claude-sonnet-latest',
        label: 'Claude Sonnet, latest (via Token Kiosk)',
        contextWindow: 1_000_000,
      },
      {
        id: 'token-kiosk-claude-opus-latest',
        apiName: 'claude-opus-latest',
        label: 'Claude Opus, latest (via Token Kiosk)',
        contextWindow: 1_000_000,
      },
    ],
  },
  usage: { supported: false },
})
