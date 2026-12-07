import { describe, expect, test } from 'bun:test'

import { routeForPreset } from '../compatibility.js'
import { getProviderPresetUiMetadata } from '../providerUiMetadata.js'
import topxai from './topxai.js'

describe('topxai gateway', () => {
  test('registers the TopxAI route contract', () => {
    expect(topxai.id).toBe('topxai')
    expect(topxai.defaultBaseUrl).toBe('https://api.topxai.xyz/v1')
    expect(topxai.defaultModel).toBe('topx-pip')
    expect(topxai.setup.credentialEnvVars).toEqual(['TOPXAI_API_KEY'])
    expect(topxai.setup.dedicatedCredentialsOnly).not.toBe(true)
    expect(topxai.transportConfig.kind).toBe('openai-compatible')
    expect(topxai.transportConfig.openaiShim?.requiredApiFormat).toBe(
      'chat_completions',
    )
    expect(topxai.usage?.supported).toBe(false)
  })

  test('static catalog pins the published topx-* limits', () => {
    expect(topxai.catalog?.source).toBe('static')
    expect(
      (topxai.catalog?.models ?? []).map(model => [
        model.apiName,
        model.contextWindow,
        model.maxOutputTokens,
      ]),
    ).toEqual([
      ['topx-pip', 1_000_000, 128_000],
      ['topx-arc', 1_000_000, 128_000],
      ['topx-orb', 1_000_000, 128_000],
    ])
  })

  test('preset uses the generic OpenAI profile path', () => {
    expect(routeForPreset('topxai')).toEqual({
      vendorId: 'openai',
      gatewayId: 'topxai',
      routeId: 'topxai',
    })
    expect(
      getProviderPresetUiMetadata('topxai', {
        TOPXAI_API_KEY: 'topxai-key',
        OPENAI_API_KEY: 'fallback-key',
      }),
    ).toMatchObject({
      apiKey: 'topxai-key',
      baseUrl: 'https://api.topxai.xyz/v1',
      model: 'topx-pip',
      routeId: 'topxai',
    })
  })
})
