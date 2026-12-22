import { describe, expect, test } from 'bun:test'
import {
  isOpenRouterClaudeModel,
  requestsPromptCaching,
} from '../openrouterPromptCaching.js'

const OPENROUTER = 'https://openrouter.ai/api/v1'
const marker = { cache_control: { type: 'ephemeral' } }

describe('isOpenRouterClaudeModel', () => {
  test.each([
    'anthropic/claude-sonnet-5.6',
    '~anthropic/claude-sonnet-latest',
    'Anthropic/Claude-Opus-5.6',
  ])('accepts %s on OpenRouter', model => {
    expect(isOpenRouterClaudeModel(OPENROUTER, model)).toBe(true)
  })

  test.each([
    [OPENROUTER, 'openai/gpt-5-mini'],
    [OPENROUTER, 'vendor/anthropic/claude-clone'],
    ['https://proxy.example/v1', 'anthropic/claude-sonnet-5.6'],
    [undefined, 'anthropic/claude-sonnet-5.6'],
  ])('rejects %p with %s', (baseUrl, model) => {
    expect(isOpenRouterClaudeModel(baseUrl, model)).toBe(false)
  })
})

describe('requestsPromptCaching', () => {
  test('finds markers on system and message blocks', () => {
    expect(
      requestsPromptCaching({
        system: [{ type: 'text', text: 'hi', ...marker }],
        messages: [],
      }),
    ).toBe(true)
    expect(
      requestsPromptCaching({
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'hi', ...marker }] },
        ],
      }),
    ).toBe(true)
  })

  test('is false without markers', () => {
    expect(
      requestsPromptCaching({
        system: 'plain',
        messages: [
          { role: 'user', content: 'plain' },
          { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        ],
      }),
    ).toBe(false)
  })
})
