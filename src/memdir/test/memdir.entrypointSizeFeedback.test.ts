import { describe, expect, test } from 'bun:test'
import {
  ENTRYPOINT_SIZE_REMINDER_RATIO,
  getEntrypointSizeFeedback,
  MAX_ENTRYPOINT_BYTES,
  MAX_ENTRYPOINT_LINES,
} from '.././memdir.js'

const REMINDER_LINES = MAX_ENTRYPOINT_LINES * ENTRYPOINT_SIZE_REMINDER_RATIO
const REMINDER_BYTES = MAX_ENTRYPOINT_BYTES * ENTRYPOINT_SIZE_REMINDER_RATIO

function lines(count: number, line = '- [Topic](topic.md) — hook'): string {
  return Array.from({ length: count }, () => line).join('\n')
}

describe('getEntrypointSizeFeedback', () => {
  test('returns null while under 80% of both caps', () => {
    expect(getEntrypointSizeFeedback('')).toBeNull()
    expect(getEntrypointSizeFeedback(lines(10))).toBeNull()
    expect(getEntrypointSizeFeedback(lines(REMINDER_LINES - 1))).toBeNull()
    // One line, one byte short of the byte reminder threshold.
    expect(
      getEntrypointSizeFeedback('a'.repeat(REMINDER_BYTES - 1)),
    ).toBeNull()
  })

  test('reminds at 80% of the line cap', () => {
    const feedback = getEntrypointSizeFeedback(lines(REMINDER_LINES))
    expect(feedback).toStartWith('Reminder: MEMORY.md is now')
    expect(feedback).toContain(
      `${REMINDER_LINES} lines (cap: ${MAX_ENTRYPOINT_LINES})`,
    )
    expect(feedback).toContain('one short line each')
    expect(feedback).toContain('topic files')
    expect(feedback).not.toContain('WARNING')
    // Bytes are nowhere near their cap, so only lines are reported.
    expect(feedback).not.toContain('KB')
  })

  test('reminds at 80% of the byte cap', () => {
    const feedback = getEntrypointSizeFeedback('a'.repeat(REMINDER_BYTES))
    expect(feedback).toStartWith('Reminder: MEMORY.md is now')
    expect(feedback).toContain('19.5KB (cap: 24.4KB)')
    expect(feedback).not.toContain('WARNING')
    expect(feedback).not.toContain('lines (cap')
  })

  test('the line cap itself is still only a reminder (nothing is dropped yet)', () => {
    const feedback = getEntrypointSizeFeedback(lines(MAX_ENTRYPOINT_LINES))
    expect(feedback).toStartWith('Reminder:')
  })

  test('warns when over the line cap, stating by how much', () => {
    const feedback = getEntrypointSizeFeedback(
      lines(MAX_ENTRYPOINT_LINES + 12, '- x'),
    )
    expect(feedback).toStartWith('WARNING: MEMORY.md is now')
    expect(feedback).toContain(
      `${MAX_ENTRYPOINT_LINES + 12} lines (cap: ${MAX_ENTRYPOINT_LINES}, over by 12)`,
    )
    expect(feedback).toContain('will NOT be loaded in future sessions')
    expect(feedback).toContain('Shorten the index now')
    // Short lines: the byte cap is not exceeded, so it is not mentioned.
    expect(feedback).not.toContain('KB')
  })

  test('warns when over the byte cap, stating by how much', () => {
    const feedback = getEntrypointSizeFeedback(
      'a'.repeat(MAX_ENTRYPOINT_BYTES + 2048),
    )
    expect(feedback).toStartWith('WARNING: MEMORY.md is now')
    expect(feedback).toContain('26.4KB (cap: 24.4KB, over by 2KB)')
    expect(feedback).toContain('will NOT be loaded in future sessions')
    expect(feedback).not.toContain('lines (cap')
  })

  test('reports both caps when both are exceeded', () => {
    const feedback = getEntrypointSizeFeedback(
      lines(MAX_ENTRYPOINT_LINES + 50, 'a'.repeat(199)),
    )
    expect(feedback).toContain(
      `${MAX_ENTRYPOINT_LINES + 50} lines (cap: ${MAX_ENTRYPOINT_LINES}, over by 50) and `,
    )
    expect(feedback).toContain('over by')
    expect(feedback).toContain('KB (cap: 24.4KB')
  })

  test('measures multibyte content in UTF-8 bytes, not string length', () => {
    // 3 bytes per CJK char: string length is far below even the reminder
    // threshold, but the real byte size is over the cap.
    const raw = '記'.repeat(Math.ceil(MAX_ENTRYPOINT_BYTES / 3) + 1)
    expect(raw.length).toBeLessThan(REMINDER_BYTES)
    expect(Buffer.byteLength(raw)).toBeGreaterThan(MAX_ENTRYPOINT_BYTES)

    const feedback = getEntrypointSizeFeedback(raw)
    expect(feedback).toStartWith('WARNING: MEMORY.md is now')
    expect(feedback).toContain('over by')

    // Same char count in ASCII stays silent.
    expect(getEntrypointSizeFeedback('a'.repeat(raw.length))).toBeNull()
  })
})
