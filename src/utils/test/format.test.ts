import { expect, test } from 'bun:test'
import { formatDuration, formatFileSize } from '../format.js'

test('formats sub-second durations with one decimal place', () => {
  // Regression: the < 1s branch was guarded by `ms < 1` (1 millisecond), so
  // real sub-second durations rendered as "0s" instead of the documented
  // single-decimal form.
  expect(formatDuration(500)).toBe('0.5s')
  expect(formatDuration(100)).toBe('0.1s')
  expect(formatDuration(900)).toBe('0.9s')
  // 0.999s rounds to one decimal place.
  expect(formatDuration(999)).toBe('1.0s')
  // Halfway cases must round in integer milliseconds, not on the raw fraction:
  // `(950 / 1000).toFixed(1)` yields "0.9" because 0.95 isn't representable in
  // binary floating point, so the decimal is computed from rounded ms instead.
  expect(formatDuration(950)).toBe('1.0s')
  expect(formatDuration(850)).toBe('0.9s')
})

test('rolls KB over to MB when the rounded value reaches 1024', () => {
  // 1048575 bytes is 1023.999...KB, which rounds up to 1024.0 — must
  // promote to "1MB" rather than render the impossible "1024KB".
  expect(formatFileSize(1048575)).toBe('1MB')
  expect(formatFileSize(1048576)).toBe('1MB')
})

test('rolls MB over to GB when the rounded value reaches 1024', () => {
  // 1073741823 bytes is 1023.999...MB, which rounds up to 1024.0 — must
  // promote to "1GB" rather than render the impossible "1024MB".
  expect(formatFileSize(1073741823)).toBe('1GB')
  expect(formatFileSize(1073741824)).toBe('1GB')
})
