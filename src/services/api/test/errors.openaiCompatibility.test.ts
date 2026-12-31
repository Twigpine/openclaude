import { APIError } from '@anthropic-ai/sdk'
import { expect, test } from 'bun:test'

import { categorizeRetryableAPIError, getAssistantMessageFromError } from '../errors.js'

function getFirstText(message: ReturnType<typeof getAssistantMessageFromError>): string {
  const first = message.message.content[0]
  if (!first || typeof first !== 'object' || !('text' in first)) {
    return ''
  }
  return typeof first.text === 'string' ? first.text : ''
}

test.each([401, 403])('keeps native authentication retry categories for HTTP %i', status => {
  const error = APIError.generate(
    status,
    undefined,
    'Infrastructure auth unavailable',
    new Headers(),
  )

  expect(categorizeRetryableAPIError(error)).toBe('authentication_failed')
})

test('strips host-bearing openai_category markers before displaying unknown errors', () => {
  for (const host of ['::1', '127.0.0.1', 'localhost', 'api.example.com']) {
    const error = APIError.generate(
      400,
      undefined,
      `OpenAI API error 400: something odd happened [openai_category=unknown,host=${host}]`,
      new Headers(),
    )

    const message = getAssistantMessageFromError(error, 'local-model')
    const text = getFirstText(message)

    expect(text).toContain('something odd happened')
    expect(text).not.toContain('[openai_category=')
    expect(text).not.toContain(`host=${host}`)
  }
})
