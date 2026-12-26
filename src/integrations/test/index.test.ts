// src/integrations/test/index.test.ts
// Integration test: validates the full registry after loading all descriptors.

import { describe, expect, test } from 'bun:test'
import {
  getBrandsForVendor,
  getAllGateways,
  getAllVendors,
  getCatalogEntriesForRoute,
  getModel,
  getModelsForVendor,
  routeSupportsApiFormatSelection,
  routeSupportsAuthHeaders,
  routeSupportsCustomHeaders,
  validateIntegrationRegistry,
} from '../index.js'

describe('loaded registry validation', () => {
  test('registry is valid after loading all descriptors', () => {
    const result = validateIntegrationRegistry()
    expect(result.valid).toBe(true)
    expect(result.errors).toHaveLength(0)
  })

  test('MiniMax has shared brand and model descriptors wired to its route catalog', () => {
    expect(getBrandsForVendor('minimax').map(brand => brand.id)).toContain(
      'minimax',
    )
    expect(getModelsForVendor('minimax').map(model => model.id)).toContain(
      'minimax-m2.7',
    )
    expect(
      getCatalogEntriesForRoute('minimax').every(entry =>
        Boolean(entry.modelDescriptorId),
      ),
    ).toBe(true)
    expect(routeSupportsApiFormatSelection('minimax')).toBe(false)
    expect(routeSupportsAuthHeaders('minimax')).toBe(false)
    expect(routeSupportsCustomHeaders('minimax')).toBe(false)
    expect(routeSupportsCustomHeaders('custom-anthropic')).toBe(true)
  })

  test('route catalogs do not duplicate defaultModel with catalog default flags', () => {
    const routes = [...getAllVendors(), ...getAllGateways()]
    expect(
      routes.flatMap(route =>
        (route.catalog?.models ?? [])
          .filter(model => model.default)
          .map(model => `${route.id}:${model.id}`),
      ),
    ).toEqual([])
  })

  test('dynamic route catalogs rely entirely on discovery', () => {
    const routes = [...getAllVendors(), ...getAllGateways()]
    const dynamicCatalogsWithCuratedModels = routes
      .filter(route => route.catalog?.source === 'dynamic')
      .filter(route => (route.catalog?.models ?? []).length > 0)
      .map(route => route.id)

    expect(dynamicCatalogsWithCuratedModels).toEqual([])
  })

  test('static gateway catalog entries use shared model descriptors when known', () => {
    const descriptorOptionalEntries = new Set([
      'azure-openai:azure-deployment',
      // Virtual model — the gateway's smart router resolves it server-side,
      // so there is no concrete model descriptor to reference.
      'gitlawb-opengateway:opengateway-auto',
      // OpenGateway's offline floor for its live catalog. No shared MiMo
      // V2.6 descriptor exists yet, so the entries pin the gateway's
      // advertised context window themselves.
      'gitlawb-opengateway:opengateway-mimo-v2.6-pro',
      'gitlawb-opengateway:opengateway-mimo-v2.6-flash',
      'merge-gateway:merge-gateway-default-routing',
      // Virtual model — OrcaRouter's `orcarouter/auto` router resolves the
      // serving model server-side, so there is no concrete descriptor.
      'orcarouter:orcarouter-auto',
      // Runcrate's DeepSeek, Qwen, and GPT-OSS entries serve third-party
      // OpenAI-compatible model names (`deepseek-ai/DeepSeek-V4.1-Flash`,
      // `Qwen/Qwen3.8-Flash`, `openai/gpt-oss-120b`) that do not map to a
      // shared OpenClaude model descriptor, so they are exempt from the
      // catalog-uses-shared-descriptors contract. Its GLM entries reference
      // the shared `glm-5.3` / `glm-5.3-flash` descriptors via
      // `modelDescriptorId`.
      'runcrate:runcrate-deepseek-v4.1-flash',
      'runcrate:runcrate-qwen3.8-flash',
      'runcrate:runcrate-gpt-oss-120b',
      // Straitly's offline fallback entries use live Straitly catalog IDs
      // (`deepseek/deepseek-v4-1-flash-1017`, `claude-sonnet-5-5`,
      // `gpt-6.1-sol`) that do not have shared OpenClaude model descriptors
      // yet, so they pin their advertised limits directly.
      'straitly:straitly-deepseek-v4-1-flash-1017',
      'straitly:straitly-claude-sonnet-5-5',
      'straitly:straitly-gpt-6.1-sol',
      // MartLLM's DeepSeek and GPT fallback entries use vendor-prefixed live
      // catalog ids (`deepseek/deepseek-v4.1-flash`, `openai/gpt-6.1-sol`)
      // with no shared descriptor under that id, so they pin their advertised
      // limits directly. Its Gemini entry references the shared
      // `google/gemini-3.1-pro-preview` descriptor via `modelDescriptorId`.
      'martllm:martllm-deepseek-v4.1-flash',
      'martllm:martllm-gpt-6.1-sol',
      // Cloudflare Workers AI serves provider-specific quantized builds
      // (`@cf/...`) with no shared cross-provider model descriptor, the same
      // situation as azure-deployment above. See gateways/cloudflare.ts (#1100).
      'cloudflare:@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      'cloudflare:@cf/meta/llama-3.1-8b-instruct',
      'cloudflare:@cf/deepseek-ai/deepseek-r1-distill-qwen-32b',
      'cloudflare:@cf/qwen/qwen2.5-coder-32b-instruct',
    ])
    const missingDescriptors = getAllGateways().flatMap(gateway =>
      (gateway.catalog?.models ?? [])
        .filter(entry => !descriptorOptionalEntries.has(`${gateway.id}:${entry.id}`))
        .filter(entry => !entry.modelDescriptorId)
        .map(entry => `${gateway.id}:${entry.id}`),
    )

    expect(missingDescriptors).toEqual([])
  })

  test('gateway defaultModel values are present unless provided outside curated catalog metadata', () => {
    const routesWithExternalDefaultModelSources = new Set([
      'atomic-chat',
      'concentrate',
      'custom',
      'lmstudio',
      'ollama',
      'rapid-mlx',
    ])
    const missingDefaults = getAllGateways()
      .filter(gateway => gateway.defaultModel)
      .filter(gateway => !routesWithExternalDefaultModelSources.has(gateway.id))
      .filter(gateway => {
        const defaultModel = gateway.defaultModel?.trim()
        return !(gateway.catalog?.models ?? []).some(
          entry =>
            entry.id === defaultModel ||
            entry.apiName === defaultModel ||
            entry.modelDescriptorId === defaultModel,
        )
      })
      .map(gateway => `${gateway.id}:${gateway.defaultModel}`)

    expect(missingDefaults).toEqual([])
  })

  test('rapid-mlx is a local no-auth preset and is not auto-detectable', () => {
    const gateway = getAllGateways().find(route => route.id === 'rapid-mlx')
    expect(gateway).toMatchObject({
      label: 'Rapid-MLX',
      category: 'local',
      defaultBaseUrl: 'http://localhost:8000/v1',
      defaultModel: 'local-model',
      setup: { requiresAuth: false, authMode: 'none' },
      startup: {
        autoDetectable: false,
        probeReadiness: 'openai-compatible-models',
      },
      transportConfig: { kind: 'local' },
      catalog: {
        source: 'dynamic',
        discovery: { kind: 'openai-compatible' },
      },
      usage: { supported: false },
      preset: {
        id: 'rapid-mlx',
        description: 'Local Rapid-MLX endpoint',
        vendorId: 'openai',
      },
    })
  })

  test('gateway modelDescriptorId references have model metadata', () => {
    const missingModels = getAllGateways().flatMap(gateway =>
      (gateway.catalog?.models ?? [])
        .filter(entry => entry.modelDescriptorId)
        .filter(entry => !getModel(entry.modelDescriptorId!))
        .map(entry => `${gateway.id}:${entry.id}:${entry.modelDescriptorId}`),
    )

    expect(missingModels).toEqual([])
  })
})
