import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import {
  redactShellSecrets,
  SHELL_REDACTION_MARKER as MARK,
} from '../shellOutputRedaction.js'

// Keep these tests independent of the developer's own redactShellSecrets value.
const realSettings = (await import(
  `../settings/settings.js?redactionJson=${Date.now()}-${Math.random()}`
)) as typeof import('../settings/settings.js')
beforeEach(() => {
  mock.module('../settings/settings.js', () => ({
    ...realSettings,
    getSettingsForSource: () => null,
  }))
})
afterEach(() => {
  mock.module('../settings/settings.js', () => realSettings)
})

const pem = (word: string) => `-----${word} OPENSSH PRIVATE KEY-----`
// "/" and "+" so that JSON-escaped forms change the key text.
const KEY_LINE = 'b3BlbnNzaC1rZXktZ/+A1B2C3+/'
const KEY = [pem('BEGIN'), KEY_LINE, KEY_LINE, 'AAEC', pem('END')].join('\n')
const jsonKey = (escape: (line: string) => string) =>
  `{"k":"${escape(KEY.replaceAll('\n', '\\n'))}"}`

test.each([
  [
    'escaped slashes',
    jsonKey(line => line.replaceAll('/', '\\/')),
    `{"k":"${MARK}"}`,
  ],
  [
    'lower-case unicode escapes',
    jsonKey(line =>
      line.replaceAll('/', '\\u002f').replaceAll('+', '\\u002b'),
    ),
    `{"k":"${MARK}"}`,
  ],
  [
    'upper-case unicode escapes',
    jsonKey(line =>
      line.replaceAll('/', '\\u002F').replaceAll('+', '\\u002B'),
    ),
    `{"k":"${MARK}"}`,
  ],
  [
    'end of key with escaped slashes',
    KEY.split('\n').slice(1).join('\\n').replaceAll('/', '\\/'),
    MARK,
  ],
])('redacts a JSON key with %s', (_name, input, expected) => {
  expect(redactShellSecrets(input)).toBe(expected)
})

test('counts an escape as one character of key text', () => {
  // 5 characters of text, but 20 characters wide when escaped.
  const text = `{"k":"${pem('BEGIN')}\\n\\u002f\\u002f\\u002fab"}`
  expect(redactShellSecrets(text)).toBe(text)
})
