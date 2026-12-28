import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { closeSync, existsSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import { getApiKeyFromFd, setApiKeyFromFd } from '../../../bootstrap/state.js'
import { getAnthropicClient } from '../client.js'
import * as auth from '../../../utils/auth.js'
import * as config from '../../../utils/config.js'
import * as settings from '../../../utils/settings/settings.js'
import type { SettingsJson } from '../../../utils/settings/types.js'

const envKeys = [
  'OPENCLAUDE_USE_OPENAI',
  'OPENCLAUDE_USE_BEDROCK',
  'OPENCLAUDE_USE_VERTEX',
  'OPENCLAUDE_USE_FOUNDRY',
  'OPENCLAUDE_USE_GEMINI',
  'OPENCLAUDE_USE_GEMINI_VERTEX',
  'OPENCLAUDE_USE_GITHUB',
  'OPENCLAUDE_USE_MISTRAL',
  'OPENCLAUDE_PROVIDER_MANAGED_BY_HOST',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'OPENCLAUDE_API_KEY_FILE_DESCRIPTOR',
  'OPENCLAUDE_REMOTE',
  'OPENCLAUDE_OAUTH_TOKEN',
  'OPENCLAUDE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_FOUNDRY_BASE_URL',
  'ANTHROPIC_FOUNDRY_RESOURCE',
  'MINIMAX_API_KEY',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
] as const

let restoreEnv: (() => void) | undefined
let originalMacro: PropertyDescriptor | undefined
const tempDirs: string[] = []
const spies: Array<{ mockRestore(): void }> = []

beforeEach(async () => {
  await acquireSharedMutationLock('client.trust.test.ts')
  restoreEnv = snapshotEnv(envKeys, { clear: true })
  originalMacro = Object.getOwnPropertyDescriptor(globalThis, 'MACRO')
  ;(globalThis as Record<string, unknown>).MACRO = { VERSION: 'test-version' }
})

afterEach(() => {
  try {
    for (const spy of spies.splice(0)) spy.mockRestore()
    restoreEnv?.()
    if (originalMacro) {
      Object.defineProperty(globalThis, 'MACRO', originalMacro)
    } else {
      delete (globalThis as Record<string, unknown>).MACRO
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  } finally {
    releaseSharedMutationLock()
  }
})

function mockBlockedProjectApiKeyHelper(command: string): void {
  const projectSettings: SettingsJson = { apiKeyHelper: command }
  spies.push(
    spyOn(settings, 'getSettingsForSource').mockImplementation(source =>
      source === 'projectSettings' ? projectSettings : null,
    ),
    spyOn(settings, 'getSettings_DEPRECATED').mockReturnValue(projectSettings),
    spyOn(config, 'checkHasTrustDialogAccepted').mockReturnValue(false),
  )
}

function createBlockedHelper(): { command: string; markerPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'openclaude-client-trust-'))
  tempDirs.push(dir)
  const markerPath = join(dir, 'helper-ran')
  const scriptPath = join(dir, 'helper.cjs')
  writeFileSync(
    scriptPath,
    `require('fs').writeFileSync(${JSON.stringify(markerPath)}, 'ran'); process.stdout.write('blocked-helper-key')`,
  )
  return {
    command: `"${process.execPath}" "${scriptPath}"`,
    markerPath,
  }
}

function response(messageId: string): Response {
  return new Response(
    JSON.stringify({
      id: messageId,
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      container: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
    { headers: { 'Content-Type': 'application/json' } },
  )
}

function captureStderr<T>(fn: () => Promise<T>): Promise<{
  result: T | undefined
  error: unknown
  stderr: string
}> {
  const chunks: string[] = []
  const stderrSpy = spyOn(process.stderr, 'write').mockImplementation(((
    chunk: unknown,
  ) => {
    chunks.push(typeof chunk === 'string' ? chunk : String(chunk))
    return true
  }) as never)
  return fn()
    .then(result => ({ result, error: undefined, stderr: chunks.join('') }))
    .catch(error => ({ result: undefined, error, stderr: chunks.join('') }))
    .finally(() => stderrSpy.mockRestore())
}

test('blocked apiKeyHelper is skipped when the caller supplies an API key', async () => {
  const { command, markerPath } = createBlockedHelper()
  mockBlockedProjectApiKeyHelper(command)
  let capturedHeaders: Headers | undefined
  const fetchOverride = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    capturedHeaders = new Headers(init?.headers)
    return response('msg_caller_key')
  }) as typeof fetch

  const { result: client, error, stderr } = await captureStderr(async () => {
    const anthropic = await getAnthropicClient({
      apiKey: 'caller-api-key',
      maxRetries: 0,
      model: 'claude-sonnet-4-6',
      fetchOverride,
    })
    await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hello' }],
    })
    return anthropic
  })

  expect(error).toBeUndefined()
  expect(client).toBeDefined()
  expect(existsSync(markerPath)).toBe(false)
  expect(capturedHeaders?.get('x-api-key')).toBe('caller-api-key')
  expect(stderr).toContain('apiKeyHelper')
})

test('blocked apiKeyHelper is skipped when ANTHROPIC_API_KEY is available', async () => {
  const { command, markerPath } = createBlockedHelper()
  mockBlockedProjectApiKeyHelper(command)
  process.env.ANTHROPIC_API_KEY = 'env-api-key'
  let capturedHeaders: Headers | undefined
  const fetchOverride = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    capturedHeaders = new Headers(init?.headers)
    return response('msg_env_key')
  }) as typeof fetch

  const { result: client, error } = await captureStderr(async () => {
    const anthropic = await getAnthropicClient({
      maxRetries: 0,
      model: 'claude-sonnet-4-6',
      fetchOverride,
    })
    await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hello' }],
    })
    return anthropic
  })

  expect(error).toBeUndefined()
  expect(client).toBeDefined()
  expect(existsSync(markerPath)).toBe(false)
  expect(capturedHeaders?.get('x-api-key')).toBe('env-api-key')
})

test('blocked apiKeyHelper still fails with a trust diagnostic when no credential is available', async () => {
  const { command, markerPath } = createBlockedHelper()
  mockBlockedProjectApiKeyHelper(command)

  const { result, error, stderr } = await captureStderr(() =>
    getAnthropicClient({
      maxRetries: 0,
      model: 'claude-sonnet-4-6',
      fetchOverride: (async () => response('unused')) as unknown as typeof fetch,
    }),
  )

  expect(result).toBeUndefined()
  expect(String(error)).toContain('Workspace trust is required')
  expect(String(error)).toContain('apiKeyHelper')
  expect(stderr).toContain('Workspace trust is required')
  expect(existsSync(markerPath)).toBe(false)
})

test('blocked apiKeyHelper fails with the diagnostic when ANTHROPIC_API_KEY is not approved', async () => {
  const { command, markerPath } = createBlockedHelper()
  mockBlockedProjectApiKeyHelper(command)
  process.env.ANTHROPIC_API_KEY = 'unapproved-env-key'
  // What the lookup returns for an unapproved key. The approval check itself
  // is skipped under NODE_ENV=test.
  spies.push(
    spyOn(auth, 'getAnthropicApiKeyWithSource').mockReturnValue({
      key: null,
      source: 'apiKeyHelper',
    }),
  )

  const { result, error } = await captureStderr(() =>
    getAnthropicClient({
      maxRetries: 0,
      model: 'claude-sonnet-4-6',
      fetchOverride: (async () => response('unused')) as unknown as typeof fetch,
    }),
  )

  expect(result).toBeUndefined()
  expect(String(error)).toContain('Workspace trust is required')
  expect(existsSync(markerPath)).toBe(false)
})

test('blocked apiKeyHelper preserves a cached file-descriptor API key credential', async () => {
  const { command, markerPath } = createBlockedHelper()
  mockBlockedProjectApiKeyHelper(command)
  const setFdCache = setApiKeyFromFd as (
    value: string | null | undefined,
  ) => void
  const previousFdCache = getApiKeyFromFd()
  setFdCache('fd-api-key')
  let capturedHeaders: Headers | undefined
  const fetchOverride = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    capturedHeaders = new Headers(init?.headers)
    return response('msg_fd_cached_key')
  }) as typeof fetch

  try {
    const { result: client, error, stderr } = await captureStderr(async () => {
      const anthropic = await getAnthropicClient({
        maxRetries: 0,
        model: 'claude-sonnet-4-6',
        fetchOverride,
      })
      await anthropic.messages.create({
        model: 'claude-sonnet-4-6',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hello' }],
      })
      return anthropic
    })

    expect(error).toBeUndefined()
    expect(client).toBeDefined()
    expect(existsSync(markerPath)).toBe(false)
    expect(capturedHeaders?.get('x-api-key')).toBe('fd-api-key')
    expect(stderr).toContain('apiKeyHelper')
  } finally {
    setFdCache(previousFdCache)
  }
})

const FD_SUPPORTED_PLATFORMS = ['linux', 'darwin', 'freebsd']
test.skipIf(!FD_SUPPORTED_PLATFORMS.includes(process.platform))(
  'blocked apiKeyHelper preserves a valid file-descriptor API key credential',
  async () => {
  const { command, markerPath } = createBlockedHelper()
  mockBlockedProjectApiKeyHelper(command)
  const dir = mkdtempSync(join(tmpdir(), 'openclaude-client-fd-'))
  tempDirs.push(dir)
  const keyPath = join(dir, 'api-key.txt')
  writeFileSync(keyPath, 'fd-api-key\n')
  const fd = openSync(keyPath, 'r')
  const setFdCache = setApiKeyFromFd as (
    value: string | null | undefined,
  ) => void
  const previousFdCache = getApiKeyFromFd()
  setFdCache(undefined)
  process.env.OPENCLAUDE_API_KEY_FILE_DESCRIPTOR = String(fd)
  let capturedHeaders: Headers | undefined
  const fetchOverride = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    capturedHeaders = new Headers(init?.headers)
    return response('msg_fd_key')
  }) as typeof fetch

  try {
    const { result: client, error, stderr } = await captureStderr(async () => {
      const anthropic = await getAnthropicClient({
        maxRetries: 0,
        model: 'claude-sonnet-4-6',
        fetchOverride,
      })
      await anthropic.messages.create({
        model: 'claude-sonnet-4-6',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hello' }],
      })
      return anthropic
    })

    expect(error).toBeUndefined()
    expect(client).toBeDefined()
    expect(existsSync(markerPath)).toBe(false)
    expect(capturedHeaders?.get('x-api-key')).toBe('fd-api-key')
    expect(stderr).toContain('apiKeyHelper')
  } finally {
    closeSync(fd)
    setFdCache(previousFdCache)
  }
  },
)
