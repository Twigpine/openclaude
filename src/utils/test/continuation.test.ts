import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { snapshotEnv } from '../../test/envSnapshot.js'
import {
  analyzeContinuationIntent,
  DEFAULT_CONTINUATION_NUDGE_MODE,
  getContinuationNudgeMode,
} from '../continuation.js'

const ENV_KEY = 'OPENCLAUDE_CONTINUATION_NUDGE'

let restoreEnv: () => void

beforeEach(() => {
  restoreEnv = snapshotEnv([ENV_KEY], { clear: true })
})

afterEach(() => {
  restoreEnv()
})

describe('getContinuationNudgeMode', () => {
  test('defaults to full', () => {
    expect(DEFAULT_CONTINUATION_NUDGE_MODE).toBe('full')
    expect(getContinuationNudgeMode()).toBe('full')
    expect(getContinuationNudgeMode({})).toBe('full')
  })

  test('parses off, structural, and full case-insensitively', () => {
    expect(getContinuationNudgeMode({ [ENV_KEY]: 'off' })).toBe('off')
    expect(getContinuationNudgeMode({ [ENV_KEY]: ' OFF ' })).toBe('off')
    expect(getContinuationNudgeMode({ [ENV_KEY]: 'structural' })).toBe(
      'structural',
    )
    expect(getContinuationNudgeMode({ [ENV_KEY]: 'FULL' })).toBe('full')
  })

  test('falls back to full for empty or invalid values', () => {
    expect(getContinuationNudgeMode({ [ENV_KEY]: '' })).toBe('full')
    expect(getContinuationNudgeMode({ [ENV_KEY]: 'aggressive' })).toBe(
      'full',
    )
  })
})

describe('analyzeContinuationIntent modes', () => {
  test('default full mode nudges on prose-intent signals', () => {
    expect(
      analyzeContinuationIntent('So now I will start task 2').shouldNudge,
    ).toBe(true)
    expect(
      analyzeContinuationIntent('Task 1 is done. Let me update the status.')
        .shouldNudge,
    ).toBe(true)
    expect(
      analyzeContinuationIntent('Next step is to add tests.').shouldNudge,
    ).toBe(true)
    expect(
      analyzeContinuationIntent('The plan is as follows:').shouldNudge,
    ).toBe(true)
    expect(analyzeContinuationIntent('◻ run the tests').shouldNudge).toBe(true)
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

  test('inline code span containing a fence is not an unclosed fence', () => {
    const text = '```hello``` is inline code.\n\nAll done.'
    expect(analyzeContinuationIntent(text, 'full')).toEqual({
      shouldNudge: false,
    })
  })

  test('quoted and list delimiters inside a fenced example are literal', () => {
    const example = 'All done.\n\n```markdown\n> ```sh\n> echo hello\n> ```'
    expect(analyzeContinuationIntent(example + '\n```\n\nAll set.')).toEqual({
      shouldNudge: false,
    })
    for (const text of [example, '```markdown\n- ```', '```markdown\n1. ```']) {
      expect(analyzeContinuationIntent(text, 'structural')).toEqual({
        shouldNudge: true,
        reason: 'possible_truncation',
      })
    }
  })

  test('a quoted fence closes at its original quote depth', () => {
    const example = '> ```markdown\n> > ```sh\n> > echo hello\n> > ```'
    expect(analyzeContinuationIntent(example, 'structural').shouldNudge).toBe(true)
    expect(analyzeContinuationIntent(example + '\n>```', 'structural')).toEqual({
      shouldNudge: false,
    })
  })

  test('fenced code blocks in lists and blockquotes', () => {
    // Closed block in a list is complete, not truncation.
    expect(
      analyzeContinuationIntent(
        'All done:\n\n- ```sh\n  echo hello\n  ```',
        'structural',
      ),
    ).toEqual({ shouldNudge: false })

    // Cut-off blocks in lists and quotes are still detected.
    for (const text of [
      'Example:\n\n- ```sh\n  echo hello',
      'Example:\n\n1. Run:\n\n    ```sh\n    echo hello',
      'Example:\n\n> ```sh\n> echo hello',
    ]) {
      expect(analyzeContinuationIntent(text, 'structural')).toEqual({
        shouldNudge: true,
        reason: 'possible_truncation',
      })
    }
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

  test('only an explicitly resolved mode applies the environment override', () => {
    const prose = 'Task 1 is done. Let me update the status.'
    const truncated = 'Task complete. Please inspect (src/query.ts'

    process.env[ENV_KEY] = 'off'
    expect(analyzeContinuationIntent(truncated).shouldNudge).toBe(true)
    expect(
      analyzeContinuationIntent(truncated, getContinuationNudgeMode()).shouldNudge,
    ).toBe(false)

    process.env[ENV_KEY] = 'structural'
    const mode = getContinuationNudgeMode()
    expect(analyzeContinuationIntent(prose).shouldNudge).toBe(true)
    expect(analyzeContinuationIntent(prose, mode).shouldNudge).toBe(false)
    expect(analyzeContinuationIntent(truncated, mode).shouldNudge).toBe(true)
  })
})
