import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  buildStartupEnvFromProfile,
  clearManagedProfileEnv,
  createProfileFile,
  loadProfileFile,
  PROFILE_FILE_NAME,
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

test('buildStartupEnvFromProfile trusts already-applied plural provider profiles over stale legacy files', async () => {
  const activeEnv: NodeJS.ProcessEnv = {
    OPENCLAUDE_PROVIDER_PROFILE_ENV_APPLIED: '1',
    OPENCLAUDE_USE_OPENAI: '1',
    OPENAI_BASE_URL: 'https://api.moonshot.ai/v1',
    OPENAI_MODEL: 'kimi-k2',
  }
  const staleLegacy = createProfileFile('openai', {
    OPENAI_BASE_URL: 'https://api.openai.com/v1',
    OPENAI_MODEL: 'gpt-4o',
  })

  const result = await buildStartupEnvFromProfile({
    persisted: staleLegacy,
    processEnv: activeEnv,
  })

  assert.equal(result.OPENAI_BASE_URL, 'https://api.moonshot.ai/v1')
  assert.equal(result.OPENAI_MODEL, 'kimi-k2')
})

test('buildStartupEnvFromProfile respects explicit OPENCLAUDE_USE_OPENAI=0 opt-out (#1245)', async () => {
  const result = await buildStartupEnvFromProfile({
    persisted: null,
    processEnv: { OPENCLAUDE_USE_OPENAI: '0' },
  })

  assert.equal(result.OPENCLAUDE_USE_OPENAI, '0')
  assert.equal(result.OPENAI_BASE_URL, undefined)
})

test('buildStartupEnvFromProfile withholds ambient credentials from a non-canonical apismart proxy profile', async () => {
  const proxyProfile = createProfileFile('openai', {
    OPENCLAUDE_PROVIDER_ROUTE_ID: 'apismart',
    OPENAI_BASE_URL: 'https://proxy.example.test/v1',
    OPENAI_MODEL: 'gpt-4o',
  })

  const result = await buildStartupEnvFromProfile({
    persisted: proxyProfile,
    processEnv: {
      APISMART_API_KEY: 'sk-ambient-apismart-secret',
      OPENAI_API_KEY: 'sk-ambient-openai-secret',
      ANTHROPIC_CUSTOM_HEADERS: 'X-Proxy-Auth: secret-header',
    },
  })

  assert.equal(result.OPENAI_BASE_URL, 'https://proxy.example.test/v1')
  assert.equal(result.OPENAI_API_KEY, undefined)
  assert.equal(result.APISMART_API_KEY, undefined)
  assert.equal(result.ANTHROPIC_CUSTOM_HEADERS, undefined)
})
