import { expect, test } from 'bun:test'
import wrapAnsi from 'wrap-ansi'

test('Node wrapping preserves tabs so Cursor can locate the line in the input', () => {
  // The CLI uses the npm package on Node. Bun would use its native wrapper.
  const input = 'foo\tbar'
  expect(wrapAnsi(input, 80, { hard: true, trim: false })).toBe(input)
})
