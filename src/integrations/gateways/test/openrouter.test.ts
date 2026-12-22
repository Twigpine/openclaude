import { describe, expect, test } from 'bun:test'
import { mapOpenRouterModel } from '../openrouter.js'
import {
  expectGatewayCatalog,
  type GatewayCatalogExpectations,
} from '../../../test/gatewayCatalogTestHelpers.js'

describe('openrouter gateway live model mapping', () => {
  describe.each([
    {
      routeId: 'openrouter',
      expected: {
        catalogSource: 'hybrid',
        discovery: { requiresAuth: false, mapModel: mapOpenRouterModel },
      } satisfies GatewayCatalogExpectations,
    },
  ])('$routeId catalog', ({ routeId, expected }) => {
    test('satisfies the registered gateway catalog contract', () => {
      expectGatewayCatalog(routeId, expected)
    })
  })

  test('maps coding models with context length and free labels', () => {
    expect(
      mapOpenRouterModel({
        id: 'anthropic/claude-sonnet-4.5',
        name: 'Anthropic: Claude Sonnet 4.5',
        description: 'A long marketing blurb.',
        context_length: 200000,
        architecture: {
          input_modalities: ['text', 'image'],
          output_modalities: ['text'],
        },
        supported_parameters: ['tools', 'reasoning', 'temperature'],
      }),
    ).toEqual({
      id: 'anthropic/claude-sonnet-4.5',
      apiName: 'anthropic/claude-sonnet-4.5',
      label: 'Anthropic: Claude Sonnet 4.5',
      contextWindow: 200000,
      capabilities: {
        supportsFunctionCalling: true,
        supportsReasoning: true,
      },
    })

    expect(
      mapOpenRouterModel({
        id: 'nvidia/nemotron-3-ultra:free',
        name: 'Nemotron 3 Ultra',
        context_length: 128000,
        supported_parameters: ['tools'],
        is_free: true,
      }),
    ).toEqual({
      id: 'nvidia/nemotron-3-ultra:free',
      apiName: 'nvidia/nemotron-3-ultra:free',
      label: 'Nemotron 3 Ultra (free)',
      contextWindow: 128000,
      notes: 'Free',
      capabilities: {
        supportsFunctionCalling: true,
      },
    })
  })

  test('filters non-coding and non-text routes', () => {
    expect(
      mapOpenRouterModel({
        id: 'openai/text-embedding-3-large',
        name: 'Embedding',
      }),
    ).toBeNull()

    expect(
      mapOpenRouterModel({
        id: 'vendor/image-only',
        name: 'Image Only',
        architecture: {
          input_modalities: ['text'],
          output_modalities: ['image'],
        },
      }),
    ).toBeNull()

    expect(mapOpenRouterModel({})).toBeNull()
    expect(mapOpenRouterModel({ id: '   ' })).toBeNull()
    expect(mapOpenRouterModel(null)).toBeNull()
  })

  test('keeps unfamiliar text models without declared parameters', () => {
    expect(
      mapOpenRouterModel({ id: 'vendor/brand-new-1', name: 'New' }),
    ).toEqual({
      id: 'vendor/brand-new-1',
      apiName: 'vendor/brand-new-1',
      label: 'New',
    })
  })

  test('drops models that have no chat endpoint, such as batch variants', () => {
    const map = (id: string, endpoints?: string[]) =>
      mapOpenRouterModel({ id, name: id, endpoints })

    expect(
      map('anthropic/claude-opus-5.5:batch', ['/api/v1/batches']),
    ).toBeNull()
    expect(
      map('anthropic/claude-opus-5.5', [
        '/api/v1/chat/completions',
        '/api/v1/messages',
      ])?.id,
    ).toBe('anthropic/claude-opus-5.5')
    expect(map('vendor/no-endpoint-list')?.id).toBe('vendor/no-endpoint-list')
  })

  test('detects reasoning from the reasoning object', () => {
    expect(
      mapOpenRouterModel({
        id: 'vendor/brand-new-1',
        name: 'New',
        reasoning: { supported_efforts: ['low', 'high'] },
      })?.capabilities,
    ).toEqual({ supportsReasoning: true })
  })

  test('keeps text models with deep-research in their ID', () => {
    expect(
      mapOpenRouterModel({
        id: 'perplexity/sonar-deep-research',
        name: 'Perplexity: Sonar Deep Research',
        context_length: 128000,
        architecture: {
          input_modalities: ['text'],
          output_modalities: ['text'],
        },
        supported_parameters: ['tools', 'reasoning'],
      }),
    ).toEqual({
      id: 'perplexity/sonar-deep-research',
      apiName: 'perplexity/sonar-deep-research',
      label: 'Perplexity: Sonar Deep Research',
      contextWindow: 128000,
      capabilities: {
        supportsFunctionCalling: true,
        supportsReasoning: true,
      },
    })
  })
})
