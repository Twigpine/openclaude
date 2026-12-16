import { describe, expect, test } from 'bun:test'
import { snapshotEnv } from '../test/envSnapshot.js'
import { subprocessEnv } from './subprocessEnv.js'

describe('subprocessEnv', () => {
  test('scrubs canonical and legacy OAuth tokens in GHA hardening mode', () => {
    const keys = [
      'OPENCLAUDE_SUBPROCESS_ENV_SCRUB',
      'OPENCLAUDE_OAUTH_TOKEN',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'INPUT_CLAUDE_CODE_OAUTH_TOKEN',
    ]
    const restore = snapshotEnv(keys, { clear: true })
    try {
      process.env.OPENCLAUDE_SUBPROCESS_ENV_SCRUB = '1'
      process.env.OPENCLAUDE_OAUTH_TOKEN = 'canonical-token'
      process.env.CLAUDE_CODE_OAUTH_TOKEN = 'legacy-token'
      process.env.INPUT_CLAUDE_CODE_OAUTH_TOKEN = 'legacy-input-token'

      const env = subprocessEnv()

      expect(env.OPENCLAUDE_OAUTH_TOKEN).toBeUndefined()
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
      expect(env.INPUT_CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
    } finally {
      restore()
    }
  })

  test('honors the legacy scrub flag at the read site', () => {
    const keys = [
      'OPENCLAUDE_SUBPROCESS_ENV_SCRUB',
      'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB',
      'ANTHROPIC_API_KEY',
      'TWIGPINE_API_KEY',
      'INPUT_TWIGPINE_AUTH_TOKEN',
    ]
    const restore = snapshotEnv(keys, { clear: true })
    try {
      process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = '1'
      process.env.ANTHROPIC_API_KEY = 'secret'
      process.env.TWIGPINE_API_KEY = 'key'
      process.env.INPUT_TWIGPINE_AUTH_TOKEN = 'token'

      const env = subprocessEnv()

      expect(env.ANTHROPIC_API_KEY).toBeUndefined()
      expect(env.TWIGPINE_API_KEY).toBeUndefined()
      expect(env.INPUT_TWIGPINE_AUTH_TOKEN).toBeUndefined()
    } finally {
      restore()
    }
  })

  test('does not scrub when neither flag is set', () => {
    const keys = [
      'OPENCLAUDE_SUBPROCESS_ENV_SCRUB',
      'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB',
      'ANTHROPIC_API_KEY',
    ]
    const restore = snapshotEnv(keys, { clear: true })
    try {
      process.env.ANTHROPIC_API_KEY = 'secret'

      const env = subprocessEnv()

      expect(env.ANTHROPIC_API_KEY).toBe('secret')
    } finally {
      restore()
    }
  })
})
