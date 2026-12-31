import { describe, expect, test } from 'bun:test'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import { runAutoFixCheck } from '../autoFixRunner.js'

const TEST_CWD = process.cwd()

describe('runAutoFixCheck', () => {
  test('skips test if lint fails', async () => {
    const result = await runAutoFixCheck({
      lint: 'echo "lint error" && exit 1',
      test: 'echo "should not run"',
      timeout: 5000,

      cwd: TEST_CWD,
    })
    expect(result.hasErrors).toBe(true)
    expect(result.lintOutput).toContain('lint error')
    expect(result.testOutput).toBeUndefined()
  }, 10_000)

  test('handles timeout gracefully', async () => {
    const result = await runAutoFixCheck({
      lint: 'node -e "setTimeout(() => {}, 10000)"',
      timeout: 100,

      cwd: TEST_CWD,
    })
    expect(result.hasErrors).toBe(true)
    expect(result.timedOut).toBe(true)
  }, 10_000)

  test('applies the opt-in subprocess environment scrub to lint commands', async () => {
    const keys = [
      'OPENCLAUDE_SUBPROCESS_ENV_SCRUB',
      'ANTHROPIC_API_KEY',
      'OPENCLAUDE_OAUTH_TOKEN',
    ]
    const restore = snapshotEnv(keys, { clear: true })
    try {
      process.env.OPENCLAUDE_SUBPROCESS_ENV_SCRUB = '1'
      process.env.ANTHROPIC_API_KEY = 'super-secret'
      process.env.OPENCLAUDE_OAUTH_TOKEN = 'oauth-secret'

      const result = await runAutoFixCheck({
        lint: 'node -e "console.log(JSON.stringify({ api: process.env.ANTHROPIC_API_KEY ?? null, oauth: process.env.OPENCLAUDE_OAUTH_TOKEN ?? null }))"',
        timeout: 5000,

        cwd: TEST_CWD,
      })

      expect(result.hasErrors).toBe(false)
      expect(result.lintOutput).toContain('{"api":null,"oauth":null}')
    } finally {
      restore()
    }
  }, 10_000)
})
