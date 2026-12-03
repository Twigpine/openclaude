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
})
