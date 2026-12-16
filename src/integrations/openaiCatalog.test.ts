import { expect, test } from 'bun:test'
import { resolveProviderRequest } from '../services/api/providerConfig.js'
import { getBrand, getCatalogEntriesForRoute, getModel } from './index.js'
import { resolveModelRuntimeLimitsWithSource } from './runtimeMetadata.js'

const baseUrl = 'https://api.openai.com/v1'
const processEnv = { OPENCLAUDE_USE_OPENAI: '1' }
const gpt6 = [
  'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra',
  'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-sol',
  'gpt-6.1-terra', 'gpt-6-luna',
]

test.each([
  ...gpt6.map(id => [id, 1_050_000] as const),
  ['gpt-5.4-pro', 1_050_000],
  ['gpt-5.4-mini', 400_000],
  ['gpt-5.2', 400_000],
  ['gpt-5.2-pro', 400_000],
] as const)('direct OpenAI resolves %s through the GPT catalog', (id, contextWindow) => {
  const entries = getCatalogEntriesForRoute('openai').filter(entry => entry.apiName === id)
  expect(entries).toHaveLength(1)
  expect(entries[0]?.modelDescriptorId).toBe(id)
  expect(getBrand('gpt')?.modelIds).toContain(id)
  expect(getModel(id)).toMatchObject({ contextWindow, maxOutputTokens: 128_000 })
  expect(resolveModelRuntimeLimitsWithSource({
    model: id + '?reasoning=high', processEnv, baseUrl,
  })).toEqual({ contextWindow, contextWindowSource: 'route-catalog', maxOutputTokens: 128_000 })
})

test.each(gpt6)('%s stays on the direct API and does not change gateway behavior', model => {
  const direct = resolveProviderRequest({ model, processEnv })
  expect(direct.baseUrl).toBe(baseUrl)
  expect(direct.resolvedModel).toBe(model)
  expect(direct.transport).toBe(model === 'gpt-6-luna' ? 'chat_completions' : 'responses')
  expect(resolveProviderRequest({
    model: model + '?reasoning=max', processEnv, baseUrl, apiFormat: 'responses',
  }).reasoning).toEqual({ effort: 'max' })

  const gateway = { model, processEnv, baseUrl: 'https://gateway.example/v1' }
  const gatewayRequest = resolveProviderRequest({ ...gateway, reasoningEffortOverride: 'max' })
  expect(gatewayRequest.transport).toBe('chat_completions')
  expect(gatewayRequest.reasoning).toBeUndefined()
  expect(resolveModelRuntimeLimitsWithSource(gateway).contextWindow).toBeUndefined()
})

test('regional OpenAI uses the same catalog without rewriting the base URL', () => {
  const regional = 'https://eu.api.openai.com/v1'
  const options = {
    model: 'gpt-6.2-sol',
    processEnv: { ...processEnv, OPENAI_API_BASE: regional },
  }
  expect(resolveProviderRequest({ ...options, reasoningEffortOverride: 'max' })).toMatchObject({
    baseUrl: regional,
    transport: 'responses',
    reasoning: { effort: 'max' },
  })
  expect(resolveModelRuntimeLimitsWithSource(options)).toMatchObject({
    contextWindow: 1_050_000,
    contextWindowSource: 'route-catalog',
    maxOutputTokens: 128_000,
  })
  expect(resolveProviderRequest({ ...options, apiFormat: 'chat_completions' }).transport)
    .toBe('chat_completions')
})

test.each([
  'https://eu.api.openai.com.example/v1',
  'https://gateway.example/eu.api.openai.com/v1',
  'https://notapi.openai.com/v1',
])('keeps %s outside the direct OpenAI catalog', baseUrl => {
  const options = { baseUrl, processEnv, model: 'gpt-5.2-pro' }
  expect(resolveProviderRequest(options).transport).toBe('chat_completions')
  expect(resolveModelRuntimeLimitsWithSource(options).contextWindow).toBeUndefined()
})

test.each([baseUrl, 'https://us.api.openai.com/v1'])('requires Responses for streaming Pro models on %s', baseUrl => {
  expect(getCatalogEntriesForRoute('openai').map(entry => entry.id)).not.toContain('gpt-5.5-pro')
  for (const model of ['gpt-5.4-pro', 'gpt-5.2-pro']) {
    const request = resolveProviderRequest({
      model, baseUrl, processEnv, apiFormat: 'chat_completions', reasoningEffortOverride: 'low',
    })
    expect(request.transport).toBe('responses')
    expect(request.reasoning).toBeUndefined()
  }
})
