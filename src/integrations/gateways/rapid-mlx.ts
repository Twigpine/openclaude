import { defineGateway } from '../define.js'

export default defineGateway({
  id: 'rapid-mlx',
  label: 'Rapid-MLX',
  category: 'local',
  defaultBaseUrl: 'http://localhost:8000/v1',
  defaultModel: 'local-model',
  supportsModelRouting: true,
  setup: {
    requiresAuth: false,
    authMode: 'none',
  },
  startup: {
    // Port 8000 is also vLLM's default. Do not claim it during auto-detection.
    autoDetectable: false,
    probeReadiness: 'openai-compatible-models',
  },
  transportConfig: {
    kind: 'local',
    openaiShim: {
      supportsAuthHeaders: true,
      maxTokensField: 'max_tokens',
    },
  },
  preset: {
    id: 'rapid-mlx',
    description: 'Local Rapid-MLX endpoint',
    modelEnvVars: ['OPENAI_MODEL'],
    vendorId: 'openai',
  },
  catalog: {
    source: 'dynamic',
    discovery: { kind: 'openai-compatible' },
    discoveryCacheTtl: '1d',
    discoveryRefreshMode: 'startup',
    allowManualRefresh: true,
  },
  usage: { supported: false },
})
