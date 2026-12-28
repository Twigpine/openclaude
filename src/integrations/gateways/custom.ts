import { defineGateway } from '../define.js'

function getContextWindow(value: unknown): number | undefined {
  if (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value > 0
  ) {
    return value
  }
  return undefined
}

function getObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export default defineGateway({
  id: 'custom',
  label: 'Custom (OpenAI-compatible)',
  category: 'hosted',
  defaultModel: 'llama3.1:8b',
  supportsModelRouting: true,
  setup: {
    requiresAuth: false,
    authMode: 'api-key',
  },
  transportConfig: {
    kind: 'openai-compatible',
    openaiShim: {
      supportsApiFormatSelection: true,
      supportsAuthHeaders: true,
    },
  },
  preset: {
    id: 'custom',
    description: 'Any OpenAI-compatible provider',
    label: 'Custom (OpenAI-compatible)',
    name: 'Custom (OpenAI-compatible)',
    apiKeyEnvVars: ['OPENAI_API_KEYS', 'OPENAI_API_KEY'],
    baseUrlEnvVars: ['OPENAI_BASE_URL', 'OPENAI_API_BASE'],
    modelEnvVars: ['OPENAI_MODEL'],
    fallbackBaseUrl: 'http://localhost:11434/v1',
    vendorId: 'openai',
  },
  catalog: {
    source: 'hybrid',
    discovery: {
      kind: 'openai-compatible',
      mapModel(raw: unknown) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          return null
        }

        const model = raw as Record<string, unknown>
        const modelId = typeof model.id === 'string' ? model.id.trim() : ''
        if (!modelId) {
          return null
        }
        const modelInfo = getObject(model.model_info)
        const contextWindow =
          getContextWindow(model.context_length) ??
          getContextWindow(model.context_window) ??
          getContextWindow(model.max_model_len) ??
          getContextWindow(model.max_input_tokens) ??
          getContextWindow(modelInfo?.context_length) ??
          getContextWindow(modelInfo?.context_window) ??
          getContextWindow(modelInfo?.max_model_len) ??
          getContextWindow(modelInfo?.max_input_tokens) ??
          // llama.cpp: the window each request gets. Its `n_ctx_train` is what
          // the model was trained for, which the server may not have allocated.
          getContextWindow(getObject(model.meta)?.n_ctx)
        return {
          id: modelId,
          apiName: modelId,
          label: modelId,
          ...(contextWindow !== undefined ? { contextWindow } : {}),
        }
      },
    },
    discoveryCacheTtl: '1d',
    discoveryRefreshMode: 'startup',
    allowManualRefresh: true,
    models: [],
  },
  usage: { supported: false },
})
