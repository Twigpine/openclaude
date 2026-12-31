import { expect, test } from 'bun:test'
import { resolveProviderRequest } from '../providerConfig.js'

test('ambient credentials cannot override an explicitly selected provider', () => {
  const endpoint = 'https://api.cline.bot/api/v1'
  const request = resolveProviderRequest({
    processEnv: {
      APISMART_API_KEY: 'ambient-key',
      CLINE_API_KEY: 'selected-key',
      CLINE_API_MODEL: 'cline-pass/qwen3.7-max',
      OPENAI_BASE_URL: endpoint,
    },
  })
  expect(request.baseUrl).toBe(endpoint)
  expect(request.requestedModel).toBe('cline-pass/qwen3.7-max')
})
