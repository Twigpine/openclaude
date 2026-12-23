import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import { getAnthropicClient } from '../client.js'

const originalMacro = (globalThis as Record<string, unknown>).MACRO

describe('GitHub native Anthropic mode env fallback', () => {
  let restoreEnv: (() => void) | undefined

  beforeEach(() => {
    restoreEnv = snapshotEnv(
      [
        'OPENCLAUDE_USE_GITHUB',
        'OPENCLAUDE_USE_OPENAI',
        'OPENAI_BASE_URL',
        'OPENAI_API_BASE',
        'OPENAI_API_FORMAT',
        'OPENAI_AZURE_STYLE',
        'OPENAI_AUTH_HEADER',
        'OPENAI_AUTH_HEADER_VALUE',
        'OPENAI_AUTH_SCHEME',
        'OPENAI_MODEL',
        'ANTHROPIC_BASE_URL',
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_MODEL',
        'MINIMAX_API_KEY',
        'GITHUB_TOKEN',
        'GH_TOKEN',
      ],
      { clear: true },
    )
    ;(globalThis as Record<string, unknown>).MACRO = { VERSION: '0.0.0-test' }
  })

  afterEach(() => {
    ;(globalThis as Record<string, unknown>).MACRO = originalMacro
    restoreEnv?.()
  })

  test('falls back to default baseURL and GH_TOKEN when OPENAI_BASE_URL and GITHUB_TOKEN are empty', async () => {
    process.env.OPENCLAUDE_USE_GITHUB = '1'
    process.env.OPENAI_BASE_URL = ''
    process.env.GITHUB_TOKEN = ''
    process.env.GH_TOKEN = 'gh-fallback-token'

    const client = await getAnthropicClient({
      model: 'claude-sonnet-4-5',
      maxRetries: 0,
    })
    expect(client.baseURL).toBe('https://api.githubcopilot.com')
    expect(client.authToken).toBe('gh-fallback-token')
  })

  test('ignores whitespace-only OPENAI_BASE_URL and GITHUB_TOKEN', async () => {
    process.env.OPENCLAUDE_USE_GITHUB = '1'
    process.env.OPENAI_BASE_URL = '   '
    process.env.GITHUB_TOKEN = '   '
    process.env.GH_TOKEN = '  gh-trimmed-token  '

    const client = await getAnthropicClient({
      model: 'claude-sonnet-4-5',
      maxRetries: 0,
    })
    expect(client.baseURL).toBe('https://api.githubcopilot.com')
    expect(client.authToken).toBe('gh-trimmed-token')
  })
})
