import { defineCatalog, defineVendor } from '../define.js'

export default defineVendor({
  id: 'chatgpt-plan',
  label: 'ChatGPT plan',
  classification: 'openai-compatible',
  defaultBaseUrl: 'https://api.openai.com/v1',
  defaultModel: 'gpt-6.2-sol',
  setup: {
    requiresAuth: true,
    authMode: 'oauth',
    dedicatedCredentialsOnly: true,
    setupPrompt: 'Run openclaude auth chatgpt-plan login',
  },
  transportConfig: {
    kind: 'openai-compatible',
    openaiShim: {
      supportsApiFormatSelection: false,
      supportsAuthHeaders: false,
    },
  },
  catalog: defineCatalog({
    source: 'dynamic',
    discovery: { kind: 'custom', requiresAuth: true },
    discoveryRefreshMode: 'on-open',
    allowManualRefresh: true,
  }),
  usage: { supported: false },
})
