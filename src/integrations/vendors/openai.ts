import { defineVendor } from '../define.js'
import type {
  ModelCatalogEntry,
  OpenAIShimTransportConfig,
  ReasoningControlMetadata,
} from '../descriptors.js'
import { gpt6Models } from '../models/gpt.js'

// https://developers.openai.com/api/docs/models/all
// Keep the API catalog separate from Codex aliases and ChatGPT plan discovery.
function reasoningModel(
  id: string,
  label: string,
  contextWindow: number | undefined,
  reasoning: ReasoningControlMetadata,
  openaiShim?: OpenAIShimTransportConfig,
): ModelCatalogEntry {
  return {
    id,
    apiName: id,
    label,
    modelDescriptorId: id,
    contextWindow,
    maxOutputTokens: 128_000,
    capabilities: { supportsReasoning: true },
    reasoning,
    ...(openaiShim ? { transportOverrides: { openaiShim } } : {}),
  }
}

const gpt5Reasoning = {
  mode: 'levels',
  levels: ['low', 'medium', 'high', 'xhigh'],
  wireFormat: 'reasoning_effort',
} satisfies ReasoningControlMetadata

const gpt56Reasoning: ReasoningControlMetadata = {
  ...gpt5Reasoning,
  levels: [...gpt5Reasoning.levels, 'max'],
  defaultLevel: 'high',
}

const gpt6Reasoning: ReasoningControlMetadata = {
  ...gpt56Reasoning,
  defaultLevel: 'medium',
}

const proReasoning = {
  ...gpt5Reasoning,
  levels: ['medium', 'high', 'xhigh'],
} satisfies ReasoningControlMetadata

export default defineVendor({
  id: 'openai',
  label: 'OpenAI',
  classification: 'openai-compatible',
  defaultBaseUrl: 'https://api.openai.com/v1',
  defaultModel: 'gpt-5.4',
  requiredEnvVars: ['OPENAI_API_KEYS', 'OPENAI_API_KEY'],
  setup: {
    requiresAuth: true,
    authMode: 'api-key',
    credentialEnvVars: ['OPENAI_API_KEYS', 'OPENAI_API_KEY'],
  },
  transportConfig: {
    kind: 'openai-compatible',
    openaiShim: {
      supportsApiFormatSelection: true,
      supportsAuthHeaders: true,
    },
  },
  preset: {
    id: 'openai',
    description: 'OpenAI API with API key',
    apiKeyEnvVars: ['OPENAI_API_KEYS', 'OPENAI_API_KEY'],
  },
  validation: {
    kind: 'credential-env',
    routing: {
      matchDefaultBaseUrl: true,
      // Regional endpoints use the same model catalog and transport rules.
      matchBaseUrlHosts: ['api.openai.com', '*.api.openai.com'],
      fallbackWhenUseOpenAI: true,
    },
    credentialEnvVars: ['OPENAI_API_KEYS', 'OPENAI_API_KEY'],
    allowLocalBaseUrlWithoutCredential: true,
    missingCredentialMessage:
      'OPENAI_API_KEYS or OPENAI_API_KEY is required when OPENCLAUDE_USE_OPENAI=1 and OPENAI_BASE_URL is not local.',
    invalidCredentialValues: [
      {
        envVar: 'OPENAI_API_KEYS',
        value: 'SUA_CHAVE',
        message:
          'Invalid OPENAI_API_KEYS: placeholder value SUA_CHAVE detected. Set real key(s) or unset for local providers.',
      },
      {
        envVar: 'OPENAI_API_KEY',
        value: 'SUA_CHAVE',
        message:
          'Invalid OPENAI_API_KEY: placeholder value SUA_CHAVE detected. Set a real key or unset for local providers.',
      },
    ],
  },
  isFirstParty: true,
  catalog: {
    source: 'static',
    models: [
      // Use Responses for agent tools. Luna also supports tools on Chat
      // Completions with reasoning disabled, so keep its existing transport.
      ...gpt6Models.map(({ id, label, contextWindow }) =>
        reasoningModel(
          id, label, contextWindow, gpt6Reasoning,
          id === 'gpt-6-luna'
            ? { suppressReasoningWithChatTools: true }
            : { defaultApiFormat: 'responses' },
        ),
      ),
      // providerConfig auto-routes these models to Responses on OpenAI and
      // Azure. Preserve the explicit Chat Completions override and Codex cap.
      reasoningModel('gpt-5.6-sol', 'GPT-5.6 Sol', 1_050_000, gpt56Reasoning),
      reasoningModel('gpt-5.6-terra', 'GPT-5.6 Terra', 1_050_000, gpt56Reasoning),
      reasoningModel('gpt-5.6-luna', 'GPT-5.6 Luna', 1_050_000, gpt56Reasoning),
      reasoningModel('gpt-5.5', 'GPT-5.5', 272_000, { ...gpt5Reasoning, defaultLevel: 'high' }),
      reasoningModel('gpt-5.4', 'GPT-5.4', 1_050_000, { ...gpt5Reasoning, defaultLevel: 'high' }),
      // GPT-5.5 Pro lacks streaming. The two streaming Pro models are Responses-only.
      reasoningModel('gpt-5.4-pro', 'GPT-5.4 Pro', 1_050_000, proReasoning, { requiredApiFormat: 'responses' }),
      reasoningModel('gpt-5.4-mini', 'GPT-5.4 Mini', 400_000, gpt5Reasoning),
      reasoningModel('gpt-5.2', 'GPT-5.2', 400_000, gpt5Reasoning),
      reasoningModel('gpt-5.2-pro', 'GPT-5.2 Pro', 400_000, proReasoning, { requiredApiFormat: 'responses' }),
      { id: 'gpt-5-mini', apiName: 'gpt-5-mini', label: 'GPT-5 Mini' },
      { id: 'gpt-4o', apiName: 'gpt-4o', label: 'GPT-4o' },
      { id: 'gpt-4o-mini', apiName: 'gpt-4o-mini', label: 'GPT-4o Mini' },
    ],
  },
  usage: { supported: false },
})
