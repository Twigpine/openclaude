import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  analyzeContinuationIntent,
  DEFAULT_CONTINUATION_NUDGE_MODE,
  getContinuationNudgeMode,
} from '../continuation.js'

const ENV_KEY = 'OPENCLAUDE_CONTINUATION_NUDGE'

let originalMode: string | undefined

beforeEach(() => {
  originalMode = process.env[ENV_KEY]
})

afterEach(() => {
  if (originalMode === undefined) {
    delete process.env[ENV_KEY]
  } else {
    process.env[ENV_KEY] = originalMode
  }
})

describe('getContinuationNudgeMode', () => {
  test('defaults to structural', () => {
    delete process.env[ENV_KEY]
    expect(DEFAULT_CONTINUATION_NUDGE_MODE).toBe('structural')
    expect(getContinuationNudgeMode()).toBe('structural')
    expect(getContinuationNudgeMode({})).toBe('structural')
  })

  test('parses off, structural, and full case-insensitively', () => {
    expect(getContinuationNudgeMode({ [ENV_KEY]: 'off' })).toBe('off')
    expect(getContinuationNudgeMode({ [ENV_KEY]: ' OFF ' })).toBe('off')
    expect(getContinuationNudgeMode({ [ENV_KEY]: 'structural' })).toBe(
      'structural',
    )
    expect(getContinuationNudgeMode({ [ENV_KEY]: 'FULL' })).toBe('full')
  })

  test('falls back to structural for empty or invalid values', () => {
    expect(getContinuationNudgeMode({ [ENV_KEY]: '' })).toBe('structural')
    expect(getContinuationNudgeMode({ [ENV_KEY]: 'aggressive' })).toBe(
      'structural',
    )
  })
})

describe('analyzeContinuationIntent modes', () => {
  test('default structural mode ignores prose-intent signals', () => {
    delete process.env[ENV_KEY]
    expect(analyzeContinuationIntent('So now I will start task 2')).toEqual({
      shouldNudge: false,
    })
    expect(
      analyzeContinuationIntent('Task 1 is done. Let me update the status.')
        .shouldNudge,
    ).toBe(false)
    expect(
      analyzeContinuationIntent('Next step is to add tests.').shouldNudge,
    ).toBe(false)
    expect(
      analyzeContinuationIntent('The plan is as follows:').shouldNudge,
    ).toBe(false)
    expect(analyzeContinuationIntent('◻ run the tests').shouldNudge).toBe(false)
  })

  test('structural mode still nudges on high-confidence truncation', () => {
    expect(
      analyzeContinuationIntent(
        'Task complete. Please inspect (src/query.ts',
        'structural',
      ),
    ).toEqual({ shouldNudge: true, reason: 'possible_truncation' })
    expect(
      analyzeContinuationIntent(
        'Setup is complete. Here is the code:\n```typescript\nfunction run() {',
        'structural',
      ),
    ).toEqual({ shouldNudge: true, reason: 'possible_truncation' })
    expect(
      analyzeContinuationIntent(
        'I am currently updating the following files and',
        'structural',
      ).shouldNudge,
    ).toBe(true)
  })

  test('a completed fenced code block at the end of a final answer is not truncation', () => {
    const finalAnswer =
      'All done.\n\n```sh\ncp ~/.openclaude/history.jsonl ~/.openclaude-security/history.jsonl\nchmod 600 ~/.openclaude-security/history.jsonl\n```'

    expect(analyzeContinuationIntent(finalAnswer)).toEqual({
      shouldNudge: false,
    })
    expect(
      analyzeContinuationIntent(finalAnswer, 'structural').shouldNudge,
    ).toBe(false)

    // An actually unclosed fence is still a structural truncation signal.
    expect(
      analyzeContinuationIntent(
        'All done.\n\n```sh\ncp ~/.openclaude/history.jsonl',
        'structural',
      ),
    ).toEqual({ shouldNudge: true, reason: 'possible_truncation' })
  })

  test('an opening fence after inline code backticks is still detected as truncation', () => {
    const text = 'The fence delimiter is `` ``` ``.\n\n```sh\n'
    expect(analyzeContinuationIntent(text, 'structural')).toEqual({
      shouldNudge: true,
      reason: 'possible_truncation',
    })
  })

  test('full mode retains the prose-intent heuristics', () => {
    expect(
      analyzeContinuationIntent(
        'Task 1 is done. Let me update the status.',
        'full',
      ).shouldNudge,
    ).toBe(true)
    expect(
      analyzeContinuationIntent('The plan is as follows:', 'full').shouldNudge,
    ).toBe(true)
    expect(analyzeContinuationIntent('◻ run the tests', 'full').shouldNudge).toBe(
      true,
    )
  })

  test('off mode disables all continuation nudges', () => {
    expect(
      analyzeContinuationIntent('Task complete. Please inspect (src/query.ts', 'off'),
    ).toEqual({ shouldNudge: false })
    expect(
      analyzeContinuationIntent(
        'All done.\n\n```sh\ncp ~/.openclaude/history.jsonl',
        'off',
      ),
    ).toEqual({ shouldNudge: false })
    expect(
      analyzeContinuationIntent('Let me continue.', 'off').shouldNudge,
    ).toBe(false)
  })

  test('OPENCLAUDE_CONTINUATION_NUDGE controls the default mode', () => {
    process.env[ENV_KEY] = 'full'
    expect(
      analyzeContinuationIntent('Task 1 is done. Let me update the status.')
        .shouldNudge,
    ).toBe(true)

    process.env[ENV_KEY] = 'off'
    expect(
      analyzeContinuationIntent(
        'Task complete. Please inspect (src/query.ts',
      ).shouldNudge,
    ).toBe(false)

    process.env[ENV_KEY] = 'structural'
    expect(
      analyzeContinuationIntent('Task 1 is done. Let me update the status.')
        .shouldNudge,
    ).toBe(false)
    expect(
      analyzeContinuationIntent(
        'Task complete. Please inspect (src/query.ts',
      ).shouldNudge,
    ).toBe(true)
  })
})
