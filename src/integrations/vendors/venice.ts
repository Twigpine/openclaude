import { defineVendor } from '../define.js'

export default defineVendor({
  id: 'venice',
  label: 'Venice',
  classification: 'openai-compatible',
  defaultBaseUrl: 'https://api.venice.ai/api/v1',
  defaultModel: 'venice-uncensored',
  requiredEnvVars: ['VENICE_API_KEY'],
  setup: {
    requiresAuth: true,
    authMode: 'api-key',
    credentialEnvVars: ['VENICE_API_KEY'],
  },
  transportConfig: {
    kind: 'openai-compatible',
    openaiShim: {
      supportsApiFormatSelection: false,
      supportsAuthHeaders: false,
    },
  },
  preset: {
    id: 'venice',
    description: 'Venice OpenAI-compatible endpoint',
    apiKeyEnvVars: ['VENICE_API_KEY'],
    modelEnvVars: ['OPENAI_MODEL'],
  },
  validation: {
    kind: 'credential-env',
    routing: {
      matchDefaultBaseUrl: true,
      matchBaseUrlHosts: ['api.venice.ai'],
    },
    credentialEnvVars: ['VENICE_API_KEY', 'OPENAI_API_KEYS', 'OPENAI_API_KEY'],
    missingCredentialMessage:
      'Venice auth is required. Set VENICE_API_KEY or OPENAI_API_KEYS / OPENAI_API_KEY.',
  },
  catalog: {
    source: 'static',
    models: [
      {
        id: 'venice-uncensored',
        apiName: 'venice-uncensored',
        label: 'Venice Uncensored',
      },
      {
        id: 'obliteratus-kimi-k3-1-pro',
        apiName: 'obliteratus-kimi-k3-1-pro',
        label: 'Obliteratus Kimi K3.1 Pro',
        // K3.1 Pro is post-trained from K3 and shares its low/high/max effort
        // mapping. Limits and capabilities below are Venice's own.
        modelDescriptorId: 'k3',
        contextWindow: 1_000_000,
        maxOutputTokens: 131_072,
        capabilities: {
          supportsVision: true,
          supportsStreaming: true,
          supportsFunctionCalling: true,
          supportsJsonMode: true,
          supportsReasoning: true,
        },
        reasoning: {
          mode: 'levels',
          levels: ['low', 'high', 'max'],
          defaultLevel: 'high',
          wireFormat: 'reasoning_effort',
        },
        // The `obliteratus-` prefix bypasses the Kimi name inference that
        // replays reasoning between tool calls, so opt in explicitly.
        transportOverrides: {
          openaiShim: {
            preserveReasoningContent: true,
            reasoningContentFallback: '',
          },
        },
      },
    ],
  },
  usage: { supported: true },
})
