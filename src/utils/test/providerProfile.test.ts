import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  clearManagedProfileEnv,
  createProfileFile,
  loadProfileFile,
  PROFILE_FILE_NAME,
  redactSecretValueForDisplay,
  saveProfileFile,
} from '../providerProfile.js'

test('clearManagedProfileEnv drops legacy provider-selection aliases without touching unrelated env vars', () => {
  const env: NodeJS.ProcessEnv = {
    OPENCLAUDE_USE_OPENAI: '1',
    CLAUDE_CODE_USE_OPENAI: '1',
    CLAUDE_CODE_USE_GEMINI_VERTEX: '1',
    OPENAI_BASE_URL: 'https://api.openai.com/v1',
    KEEP_ME: '1',
  }

  clearManagedProfileEnv(env)

  assert.equal(env.OPENCLAUDE_USE_OPENAI, undefined)
  assert.equal(env.CLAUDE_CODE_USE_OPENAI, undefined)
  assert.equal(env.CLAUDE_CODE_USE_GEMINI_VERTEX, undefined)
  assert.equal(env.OPENAI_BASE_URL, undefined)
  assert.equal(env.KEEP_ME, '1')
})

test('saveProfileFile writes credentials with 0600 permissions and tightens pre-existing loose permissions', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'openclaude-profile-perms-'))
  try {
    const filePath = join(cwd, PROFILE_FILE_NAME)
    writeFileSync(filePath, '{}', { mode: 0o644 })
    if (process.platform !== 'win32') {
      chmodSync(filePath, 0o644)
    }

    saveProfileFile(
      createProfileFile('anthropic', {
        ANTHROPIC_AUTH_TOKEN: 'custom-bearer-token',
      }),
      { cwd },
    )

    if (process.platform !== 'win32') {
      assert.equal(statSync(filePath).mode & 0o777, 0o600)
    }
    const loaded = loadProfileFile({ cwd })
    assert.equal(loaded?.env.ANTHROPIC_AUTH_TOKEN, 'custom-bearer-token')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('redactSecretValueForDisplay never exposes full API secrets', () => {
  const secret = 'sk-proj-supersecretvalue1234567890'
  const redacted = redactSecretValueForDisplay(secret)
  assert.ok(typeof redacted === 'string' && redacted.length > 0)
  assert.ok(!redacted.includes(secret))
  assert.ok(!redacted.includes('supersecretvalue'))
})
