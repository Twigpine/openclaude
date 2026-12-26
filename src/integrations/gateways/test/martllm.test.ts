import { describe, expect, test } from 'bun:test'

import martllm, { mapMartllmModel } from '../martllm.js'

describe('martllm gateway live model mapping', () => {
  test('uses hybrid discovery against the public models list', () => {
    expect(martllm.catalog?.source).toBe('hybrid')
    expect(martllm.catalog?.discovery).toEqual(
      expect.objectContaining({
        kind: 'openai-compatible',
        requiresAuth: false,
      }),
    )
    expect(martllm.catalog?.discovery?.mapModel).toBe(mapMartllmModel)
  })

  test('maps MartLLM model fields into catalog entries', () => {
    expect(
      mapMartllmModel({
        id: 'deepseek/deepseek-v4.1-flash',
        display_name: 'DeepSeek V4.1 Flash',
        context_length: 1_048_576,
        max_output_tokens: 384_000,
        input_modalities: ['text', 'image'],
        output_modalities: ['text'],
        architecture: {
          input_modalities: ['text', 'image'],
          output_modalities: ['text'],
        },
        available: true,
      }),
    ).toEqual({
      id: 'deepseek/deepseek-v4.1-flash',
      apiName: 'deepseek/deepseek-v4.1-flash',
      label: 'DeepSeek V4.1 Flash',
      contextWindow: 1_048_576,
      maxOutputTokens: 384_000,
      capabilities: { supportsVision: true },
    })
  })

  test('filters unavailable, non-text and malformed entries', () => {
    expect(mapMartllmModel({ id: 'vendor/off', available: false })).toBeNull()
    // A neutral id, so only the output-modality check can reject it.
    expect(
      mapMartllmModel({
        id: 'vendor/nontext-model',
        architecture: { output_modalities: ['image'] },
      }),
    ).toBeNull()
    expect(
      mapMartllmModel({
        id: 'vendor/nontext-model',
        architecture: { output_modalities: ['text'] },
      }),
    ).toEqual({
      id: 'vendor/nontext-model',
      apiName: 'vendor/nontext-model',
      label: 'vendor/nontext-model',
    })
    expect(mapMartllmModel({ id: 'vendor/nsfw', nsfw: true })).toBeNull()
    expect(
      mapMartllmModel({ id: 'vendor/responses-only', endpoints: ['/v1/responses'] }),
    ).toBeNull()
    expect(
      mapMartllmModel({
        id: 'vendor/deepseek-v4.1-flash',
        endpoints: ['/v1/chat/completions', '/v1/responses'],
      }),
    ).toEqual({
      id: 'vendor/deepseek-v4.1-flash',
      apiName: 'vendor/deepseek-v4.1-flash',
      label: 'vendor/deepseek-v4.1-flash',
    })
    expect(mapMartllmModel({})).toBeNull()
    expect(mapMartllmModel({ id: '   ' })).toBeNull()
    expect(mapMartllmModel(null)).toBeNull()
    expect(mapMartllmModel('deepseek/deepseek-v4.1-flash')).toBeNull()
  })

  test('drops model ids carrying control or ANSI escape characters and sanitizes names', () => {
    expect(mapMartllmModel({ id: 'deepseek/deepseek-v4.1-flash\u001b[31m' })).toBeNull()
    expect(
      mapMartllmModel({ id: 'deepseek/deepseek-v4.1-flash', display_name: 'bad\u001b[31m' }),
    ).toEqual({
      id: 'deepseek/deepseek-v4.1-flash',
      apiName: 'deepseek/deepseek-v4.1-flash',
      label: 'deepseek/deepseek-v4.1-flash',
    })
  })
})
