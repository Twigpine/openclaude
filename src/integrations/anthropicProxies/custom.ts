import { defineAnthropicProxy } from '../define.js'

// A generic user-configured Anthropic Messages API endpoint. Unlike the
// first-party Anthropic preset, this route can use a provider-issued Bearer
// token or native x-api-key authentication.
export default defineAnthropicProxy({
  id: 'custom-anthropic',
  label: 'Custom (Anthropic-compatible)',
  classification: 'anthropic-proxy',
  defaultBaseUrl: 'https://anthropic-proxy.example',
  defaultModel: 'claude-sonnet-4-6',
  setup: {
    requiresAuth: true,
    authMode: 'token',
    credentialEnvVars: ['TWIGPINE_AUTH_TOKEN', 'TWIGPINE_API_KEY'],
    setupPrompt: 'Paste the credential for your Anthropic-compatible endpoint.',
  },
  envVarConfig: {
    authTokenEnvVar: 'TWIGPINE_AUTH_TOKEN',
    baseUrlEnvVar: 'TWIGPINE_BASE_URL',
    modelEnvVar: 'TWIGPINE_MODEL',
  },
  capabilities: {
    supportsStreaming: true,
    supportsFunctionCalling: true,
    supportsVision: true,
  },
  transportConfig: {
    kind: 'anthropic-proxy',
    anthropicProxy: { supportsCustomHeaders: true },
  },
  usage: { supported: false },
  preset: {
    id: 'custom-anthropic',
    description: 'Any Anthropic Messages API-compatible provider',
    label: 'Custom (Anthropic-compatible)',
    name: 'Custom (Anthropic-compatible)',
    vendorId: 'anthropic',
    apiKeyEnvVars: ['TWIGPINE_AUTH_TOKEN', 'TWIGPINE_API_KEY'],
    baseUrlEnvVars: ['TWIGPINE_BASE_URL'],
    modelEnvVars: ['TWIGPINE_MODEL'],
    fallbackBaseUrl: 'https://anthropic-proxy.example',
    fallbackModel: 'claude-sonnet-4-6',
  },
})
