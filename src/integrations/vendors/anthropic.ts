import { defineVendor } from '../define.js'

export default defineVendor({
  id: 'anthropic',
  label: 'Anthropic',
  classification: 'anthropic',
  defaultBaseUrl: 'https://api.anthropic.com',
  defaultModel: 'claude-sonnet-4-6',
  requiredEnvVars: ['TWIGPINE_API_KEY'],
  setup: {
    requiresAuth: true,
    authMode: 'api-key',
    credentialEnvVars: ['TWIGPINE_API_KEY'],
  },
  transportConfig: {
    kind: 'anthropic-native',
  },
  preset: {
    id: 'anthropic',
    description: 'Native Claude API (x-api-key auth)',
    apiKeyEnvVars: ['TWIGPINE_API_KEY'],
    baseUrlEnvVars: ['TWIGPINE_BASE_URL'],
    modelEnvVars: ['TWIGPINE_MODEL'],
  },
  isFirstParty: true,
  usage: { supported: true },
})
