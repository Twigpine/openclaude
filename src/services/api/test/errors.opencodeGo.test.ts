import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { APIError } from '@anthropic-ai/sdk'
import { afterEach, beforeEach, expect, test } from 'bun:test'

import { clearOAuthTokenCache } from '../../../utils/auth.js'
import { setClaudeConfigHomeDirForTesting } from '../../../utils/envUtils.js'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import {
  classifyAPIError,
  getAssistantMessageFromError,
  OPENCODE_GO_FREE_LIMIT_ERROR_MESSAGE,
} from '../errors.js'
import { shouldRetry } from '../withRetry.js'

function getFirstText(message: ReturnType<typeof getAssistantMessageFromError>): string {
  const first = message.message.content[0]
  if (!first || typeof first !== 'object' || !('text' in first)) {
    return ''
  }
  return typeof first.text === 'string' ? first.text : ''
}

let restoreEnv: (() => void) | undefined
let tempDir: string

beforeEach(() => {
  restoreEnv = snapshotEnv(['OPENAI_BASE_URL'])
  tempDir = mkdtempSync(join(tmpdir(), 'openclaude-opencode-go-error-test-'))
  setClaudeConfigHomeDirForTesting(tempDir)
  clearOAuthTokenCache()
})

afterEach(() => {
  setClaudeConfigHomeDirForTesting(undefined)
  try {
    rmSync(tempDir, { recursive: true, force: true })
  } catch {
    // ignore
  }
  restoreEnv?.()
  restoreEnv = undefined
})

function makeGoError(body: string, headers?: Record<string, string>): APIError {
  const h = new Headers({
    'x-opencode-request-url': 'https://opencode.ai/zen/go/v1/messages',
    ...(headers ?? {}),
  })
  return APIError.generate(429, undefined, body, h)
}

test('falls back to OPENAI_BASE_URL env check when header is missing', () => {
  process.env.OPENAI_BASE_URL = 'https://opencode.ai/zen/go/v1'
  const error = APIError.generate(
    429,
    undefined,
    JSON.stringify({
      error: { type: 'FreeUsageLimitError', message: 'free exhausted' },
    }),
    new Headers(),
  )
  const text = getFirstText(getAssistantMessageFromError(error, 'glm-4.6'))
  expect(text).toBe(OPENCODE_GO_FREE_LIMIT_ERROR_MESSAGE)
})

test('OpenAI compatibility quota marker does not hide OpenCode Go message', () => {
  const error = APIError.generate(
    429,
    undefined,
    'OpenAI API error 429: {"type":"FreeUsageLimitError","message":"free usage limit reached"} [openai_category=quota_exhausted,host=opencode.ai] Hint: Provider quota or usage allotment has run out.',
    new Headers({ 'x-opencode-request-url': 'https://opencode.ai/zen/go/v1/messages' }),
  )
  const text = getFirstText(getAssistantMessageFromError(error, 'glm-4.6'))

  expect(text).toBe(OPENCODE_GO_FREE_LIMIT_ERROR_MESSAGE)
})

test('non-opencode-go 429 with similar body is NOT mapped to opencode-go message', () => {
  // Same error body shape but no opencode.ai/zen/go URL anywhere
  const savedBaseUrl = process.env.OPENAI_BASE_URL
  delete process.env.OPENAI_BASE_URL
  try {
    const error = APIError.generate(
      429,
      undefined,
      JSON.stringify({
        error: { type: 'FreeUsageLimitError', message: 'free exhausted' },
      }),
      new Headers({ 'x-opencode-request-url': 'https://api.openai.com/v1/messages' }),
    )
    const text = getFirstText(getAssistantMessageFromError(error, 'glm-4.6'))
    expect(text).not.toContain('OpenCode Go')
  } finally {
    if (savedBaseUrl !== undefined) {
      process.env.OPENAI_BASE_URL = savedBaseUrl
    }
  }
})

test('classifyAPIError returns opencode_go_quota_exhausted for GoUsageLimitError', () => {
  const error = makeGoError(
    JSON.stringify({ error: { type: 'GoUsageLimitError' } }),
  )
  expect(classifyAPIError(error)).toBe('opencode_go_quota_exhausted')
})

test('classifyAPIError returns opencode_go_quota_exhausted for FreeUsageLimitError', () => {
  const error = makeGoError(
    JSON.stringify({ error: { type: 'FreeUsageLimitError' } }),
  )
  expect(classifyAPIError(error)).toBe('opencode_go_quota_exhausted')
})

test('classifyAPIError returns rate_limit for generic opencode-go 429', () => {
  const error = makeGoError(JSON.stringify({ error: { message: 'slow down' } }))
  expect(classifyAPIError(error)).toBe('rate_limit')
})

test('shouldRetry returns false for OpenCode Go usage limits', () => {
  const freeError = makeGoError(
    JSON.stringify({ error: { type: 'FreeUsageLimitError' } }),
  )
  expect(shouldRetry(freeError, false)).toBe(false)

  const goError = makeGoError(
    JSON.stringify({ error: { type: 'GoUsageLimitError' } }),
  )
  expect(shouldRetry(goError, false)).toBe(false)
})

test('shouldRetry returns true for similar body on non-OpenCode 429', () => {
  const savedBaseUrl = process.env.OPENAI_BASE_URL
  delete process.env.OPENAI_BASE_URL
  try {
    const error = APIError.generate(
      429,
      undefined,
      JSON.stringify({ error: { type: 'FreeUsageLimitError' } }),
      new Headers({ 'x-opencode-request-url': 'https://api.openai.com/v1/messages' }),
    )
    expect(shouldRetry(error, false)).toBe(true)
  } finally {
    if (savedBaseUrl !== undefined) {
      process.env.OPENAI_BASE_URL = savedBaseUrl
    }
  }
})

test('precedence: when request header points to non-OpenCode, environment variable is ignored', () => {
  // Set env var to OpenCode Go url (simulating stale config)
  process.env.OPENAI_BASE_URL = 'https://opencode.ai/zen/go/v1'

  const error = APIError.generate(
    429,
    undefined,
    JSON.stringify({
      error: { type: 'FreeUsageLimitError', message: 'free exhausted' },
    }),
    new Headers({ 'x-opencode-request-url': 'https://api.openai.com/v1/messages' }),
  )

  // Message should NOT be OpenCode Go message
  const text = getFirstText(getAssistantMessageFromError(error, 'glm-4.6'))
  expect(text).not.toContain('OpenCode Go')

  // Retry gate should allow retry
  expect(shouldRetry(error, false)).toBe(true)
})
