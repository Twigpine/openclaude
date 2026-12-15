import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, test } from 'bun:test'

import { clearManagedProfileEnv } from '../../utils/providerProfile.js'
import tokenKiosk, { mapTokenKioskModel } from './token-kiosk.js'

describe('token-kiosk gateway live model mapping', () => {
  test('uses hybrid discovery against the public models list', () => {
    expect(tokenKiosk.catalog?.source).toBe('hybrid')
    expect(tokenKiosk.catalog?.discovery).toEqual(
      expect.objectContaining({
        kind: 'openai-compatible',
        requiresAuth: false,
      }),
    )
    expect(tokenKiosk.catalog?.discovery?.mapModel).toBe(mapTokenKioskModel)
  })

  test('defaults to a model the gateway serves', () => {
    expect(tokenKiosk.defaultModel).toBe('auto')
    expect(tokenKiosk.defaultBaseUrl).toBe('https://api-token-kiosk.gaib.ai/v1')
    expect(
      tokenKiosk.catalog?.models?.some(model => model.apiName === 'auto'),
    ).toBe(true)
  })

  test('maps Token Kiosk model fields into catalog entries', () => {
    expect(
      mapTokenKioskModel({
        id: 'claude-sonnet-latest',
        name: 'claude-sonnet-5',
        context_length: 1_000_000,
        architecture: { modality: 'text->text', instruct_type: null },
        top_provider: {
          context_length: 1_000_000,
          max_completion_tokens: 8192,
          is_moderated: false,
        },
      }),
    ).toEqual({
      id: 'claude-sonnet-latest',
      apiName: 'claude-sonnet-latest',
      label: 'claude-sonnet-5',
      contextWindow: 1_000_000,
    })

    expect(
      mapTokenKioskModel({
        id: 'auto',
        name: 'Auto Mode (balanced)',
        top_provider: { context_length: 1_000_000 },
      }),
    ).toEqual({
      id: 'auto',
      apiName: 'auto',
      label: 'Auto Mode (balanced)',
      contextWindow: 1_000_000,
    })
  })

  test('filters non-text and non-coding models', () => {
    expect(
      mapTokenKioskModel({
        id: 'vendor/image-gen',
        architecture: { modality: 'text->image' },
      }),
    ).toBeNull()

    expect(mapTokenKioskModel({ id: 'openai/text-embedding-3-large' })).toBeNull()
    expect(mapTokenKioskModel({})).toBeNull()
    expect(mapTokenKioskModel({ id: '   ' })).toBeNull()
    expect(mapTokenKioskModel(null)).toBeNull()
    expect(mapTokenKioskModel('auto')).toBeNull()
  })

  test('drops model ids carrying control or ANSI escape characters and sanitizes names', () => {
    expect(mapTokenKioskModel({ id: 'auto\u001b[31m' })).toBeNull()
    expect(mapTokenKioskModel({ id: 'au\u0007to' })).toBeNull()
    expect(mapTokenKioskModel({ id: 'auto\u009b' })).toBeNull()
    expect(
      mapTokenKioskModel({ id: 'auto', name: 'Auto\u001b[31m' }),
    ).toEqual({
      id: 'auto',
      apiName: 'auto',
      label: 'auto',
    })
  })
})

// Run the shim in a fresh process with a clean provider env: inherited
// provider flags, Azure mode or auth settings cannot reach the request, and
// the test never mutates this process's env. 30s covers the child's startup.
test('sends TOKEN_KIOSK_API_KEY only to the canonical Token Kiosk URL', async () => {
  const configDir = mkdtempSync(join(tmpdir(), 'token-kiosk-gate-'))
  const env = { ...process.env }
  clearManagedProfileEnv(env)
  delete env.TOKEN_KIOSK_API_KEY
  env.CLAUDE_CONFIG_DIR = configDir
  env.OPENCLAUDE_CONFIG_DIR = configDir
  const source = `
    import { enableConfigs } from './src/utils/config.ts';
    import { createOpenAIShimClient } from './src/services/api/openaiShim.ts';
    enableConfigs();
    let authorization = null;
    globalThis.fetch = async (_url, init) => {
      authorization = new Headers(init?.headers).get('authorization');
      return new Response(JSON.stringify({
        id: 'chatcmpl-token-kiosk', model: 'auto',
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }), { headers: { 'Content-Type': 'application/json' } });
    };
    const results = {};
    for (const baseUrl of ${JSON.stringify([
      'https://api-token-kiosk.gaib.ai/v1',
      'http://api-token-kiosk.gaib.ai/v1',
      'https://api-token-kiosk.gaib.ai:8443/v1',
      'https://proxy.example/v1',
    ])}) {
      for (const openAIKey of [undefined, 'openai-key', 'pool']) {
        process.env.OPENCLAUDE_USE_OPENAI = '1';
        process.env.OPENAI_BASE_URL = baseUrl;
        process.env.OPENAI_MODEL = 'auto';
        process.env.TOKEN_KIOSK_API_KEY = 'token-kiosk-key';
        delete process.env.OPENAI_API_KEYS;
        if (openAIKey === 'pool') {
          delete process.env.OPENAI_API_KEY;
          process.env.OPENAI_API_KEYS = 'pool-key';
        } else if (openAIKey) process.env.OPENAI_API_KEY = openAIKey;
        else delete process.env.OPENAI_API_KEY;
        authorization = null;
        await createOpenAIShimClient({}).beta.messages.create({
          model: 'auto',
          messages: [{ role: 'user', content: 'hello' }],
          max_tokens: 32,
          stream: false,
        });
        results[baseUrl + (openAIKey === 'pool' ? ' +pool' : openAIKey ? ' +openai' : '')] = authorization;
      }
    }
    process.stdout.write(JSON.stringify(results));
  `
  try {
    const child = Bun.spawn([process.execPath, '--eval', source], {
      cwd: join(import.meta.dir, '../../..'),
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' })
    const tokenKioskAuth = 'Bearer token-kiosk-key'
    const openaiAuth = 'Bearer openai-key'
    const poolAuth = 'Bearer pool-key'
    expect(JSON.parse(stdout)).toEqual({
      'https://api-token-kiosk.gaib.ai/v1': tokenKioskAuth,
      'https://api-token-kiosk.gaib.ai/v1 +openai': tokenKioskAuth,
      // The dedicated key keeps precedence over a generic OPENAI_API_KEYS pool.
      'https://api-token-kiosk.gaib.ai/v1 +pool': tokenKioskAuth,
      'http://api-token-kiosk.gaib.ai/v1': null,
      'http://api-token-kiosk.gaib.ai/v1 +openai': openaiAuth,
      'http://api-token-kiosk.gaib.ai/v1 +pool': poolAuth,
      'https://api-token-kiosk.gaib.ai:8443/v1': null,
      'https://api-token-kiosk.gaib.ai:8443/v1 +openai': openaiAuth,
      'https://api-token-kiosk.gaib.ai:8443/v1 +pool': poolAuth,
      'https://proxy.example/v1': null,
      'https://proxy.example/v1 +openai': openaiAuth,
      'https://proxy.example/v1 +pool': poolAuth,
    })
  } finally {
    rmSync(configDir, { recursive: true, force: true })
  }
}, 30_000)
