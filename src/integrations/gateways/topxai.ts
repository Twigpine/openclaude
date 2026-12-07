import { defineGateway } from '../define.js'

export default defineGateway({
  id: 'topxai',
  label: 'TopxAI',
  category: 'hosted',
  defaultBaseUrl: 'https://api.topxai.xyz/v1',
  defaultModel: 'topx-pip',
  supportsModelRouting: true,
  setup: {
    requiresAuth: true,
    authMode: 'api-key',
    credentialEnvVars: ['TOPXAI_API_KEY'],
  },
  startup: {
    probeReadiness: 'openai-compatible-models',
  },
  transportConfig: {
    kind: 'openai-compatible',
    openaiShim: {
      requiredApiFormat: 'chat_completions',
      supportsAuthHeaders: true,
    },
  },
  preset: {
    id: 'topxai',
    description: 'TopxAI OpenAI-compatible API',
    apiKeyEnvVars: ['TOPXAI_API_KEY'],
    vendorId: 'openai',
  },
  validation: {
    kind: 'credential-env',
    routing: {
      matchDefaultBaseUrl: true,
      matchBaseUrlHosts: ['api.topxai.xyz'],
    },
    credentialEnvVars: ['TOPXAI_API_KEY', 'OPENAI_API_KEYS', 'OPENAI_API_KEY'],
    missingCredentialMessage:
      'Set TOPXAI_API_KEY or OPENAI_API_KEYS / OPENAI_API_KEY for TopxAI.',
  },
  catalog: {
    source: 'static',
    // Limits match the public https://api.topxai.xyz/api/pricing feed.
    models: [
      { id: 'topxai-topx-pip', apiName: 'topx-pip', label: 'topx-pip', contextWindow: 1_000_000, maxOutputTokens: 128_000 },
      { id: 'topxai-topx-arc', apiName: 'topx-arc', label: 'topx-arc', contextWindow: 1_000_000, maxOutputTokens: 128_000 },
      { id: 'topxai-topx-orb', apiName: 'topx-orb', label: 'topx-orb', contextWindow: 1_000_000, maxOutputTokens: 128_000 },
    ],
  },
  usage: { supported: false },
})
