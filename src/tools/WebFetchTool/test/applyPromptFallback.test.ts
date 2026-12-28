import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'

// Mock the Anthropic-API-side before importing the module under test, so
// queryHaiku resolves into whatever the individual test wants (slow, failing,
// or successful). We preserve every other export from claude.js so unrelated
// transitive imports still work.
const haikuMock = mock()

beforeEach(async () => {
  await acquireSharedMutationLock('tools/WebFetchTool/applyPromptFallback.test.ts')
  haikuMock.mockReset()
  const actual = await import('../../../services/api/claude.js')
  mock.module('../../../services/api/claude.js', () => ({
    ...actual,
    queryHaiku: haikuMock,
  }))
})

afterEach(() => {
  try {
    mock.restore()
  } finally {
    releaseSharedMutationLock()
  }
})

async function runApply(markdown = 'Hello world.', signal?: AbortSignal): Promise<string> {
  const nonce = `${Date.now()}-${Math.random()}`
  const { applyPromptToMarkdown } =
    await import(`../utils.js?ts=${nonce}`)
  const ctrl = new AbortController()
  return applyPromptToMarkdown(
    'summarize',
    markdown,
    signal ?? ctrl.signal,
    false,
    false,
  )
}

test('returns raw truncated markdown when queryHaiku throws', async () => {
  haikuMock.mockImplementation(async () => {
    throw new Error('MiniMax rejected the model name')
  })

  const output = await runApply('Gitlawb homepage content.')
  expect(output).toContain('[Secondary-model summarization unavailable')
  expect(output).toContain('Gitlawb homepage content.')
})

test('returns raw truncated markdown when queryHaiku simulates a timeout', async () => {
  // Simulating raceWithTimeout's rejection path directly — we can't actually
  // wait 45s in a test. The error shape matches what raceWithTimeout produces.
  haikuMock.mockImplementation(async () => {
    const err = new Error('Secondary-model summarization timed out after 45000ms')
    ;(err as NodeJS.ErrnoException).code = 'SECONDARY_MODEL_TIMEOUT'
    throw err
  })

  const output = await runApply('Slow provider content.')
  expect(output).toContain('[Secondary-model summarization unavailable')
  expect(output).toContain('Slow provider content.')
})

test('returns the model response when queryHaiku succeeds', async () => {
  haikuMock.mockImplementation(async () => ({
    message: {
      content: [{ type: 'text', text: 'This page is about GitLawb, an AI legal platform.' }],
    },
  }))

  const output = await runApply('some page content')
  expect(output).toBe('This page is about GitLawb, an AI legal platform.')
})

test('extracts text blocks when queryHaiku returns leading thinking blocks', async () => {
  haikuMock.mockImplementation(async () => ({
    message: {
      content: [
        { type: 'thinking', thinking: 'Let me summarize this page.' },
        { type: 'text', text: 'Real concise summary of the page.' },
      ],
    },
  }))

  const output = await runApply('Raw fetched page content.')
  expect(output).toBe('Real concise summary of the page.')
})

test('returns fallback when queryHaiku returns only thinking blocks with no text', async () => {
  haikuMock.mockImplementation(async () => ({
    message: {
      content: [{ type: 'thinking', thinking: 'Ran out of tokens before answering.' }],
    },
  }))

  const output = await runApply('Raw fetched page content.')
  expect(output).toContain('[Secondary-model summarization unavailable')
  expect(output).toContain('Raw fetched page content.')
})

test('returns fallback when queryHaiku returns thinking followed by an empty text block', async () => {
  haikuMock.mockImplementation(async () => ({
    message: {
      content: [
        { type: 'thinking', thinking: 'Thinking without final answer.' },
        { type: 'text', text: '' },
      ],
    },
  }))

  const output = await runApply('Raw fetched page content.')
  expect(output).toContain('[Secondary-model summarization unavailable')
  expect(output).toContain('Raw fetched page content.')
})

test('returns fallback when queryHaiku returns thinking followed by whitespace-only text blocks', async () => {
  haikuMock.mockImplementation(async () => ({
    message: {
      content: [
        { type: 'thinking', thinking: 'Thinking with blank output.' },
        { type: 'text', text: '   ' },
        { type: 'text', text: '\n\t' },
      ],
    },
  }))

  const output = await runApply('Raw fetched page content.')
  expect(output).toContain('[Secondary-model summarization unavailable')
  expect(output).toContain('Raw fetched page content.')
})

test('returns fallback when queryHaiku resolves with empty content', async () => {
  haikuMock.mockImplementation(async () => ({ message: { content: [] } }))

  const output = await runApply('some page content')
  expect(output).toContain('[Secondary-model summarization unavailable')
  expect(output).toContain('some page content')
})

test('propagates AbortError from the caller signal', async () => {
  const ctrl = new AbortController()
  haikuMock.mockImplementation(async () => {
    ctrl.abort()
    return new Promise(() => {})
  })

  await expect(runApply('content', ctrl.signal)).rejects.toThrow()
})
