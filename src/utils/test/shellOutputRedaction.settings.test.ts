import { afterEach, beforeEach, expect, mock, test } from 'bun:test'

const realSettings = (await import(
  `../settings/settings.js?redactionTestReal=${Date.now()}-${Math.random()}`
)) as typeof import('../settings/settings.js')

let settings: Record<string, { redactShellSecrets?: boolean }> = {}

beforeEach(() => {
  settings = {}
  mock.module('../settings/settings.js', () => ({
    ...realSettings,
    getSettingsForSource: (source: string) => settings[source] ?? null,
  }))
})
afterEach(() => {
  mock.module('../settings/settings.js', () => realSettings)
})

const off = { redactShellSecrets: false }
const on = { redactShellSecrets: true }

test.each([
  ['nothing is set', {}, true],
  ['user settings turn it off', { userSettings: off }, false],
  ['--settings turns it off', { flagSettings: off }, false],
  ['project settings try to turn it off', { projectSettings: off }, true],
  ['local settings try to turn it off', { localSettings: off }, true],
  ['managed settings override --settings', { policySettings: on, flagSettings: off }, true],
  ['managed settings force it on', { policySettings: on, userSettings: off }, true],
])('when %s', async (_name, configured, expected) => {
  settings = configured
  const { isShellSecretRedactionEnabled, redactShellOutput } = await import(
    '../shellOutputRedaction.js'
  )
  expect(isShellSecretRedactionEnabled()).toBe(expected)
  expect(redactShellOutput('API_KEY=abcdef123456').includes('abcdef')).toBe(
    !expected,
  )
  // With redaction off, output next to a cut is kept as before.
  expect(redactShellOutput('one\ntwo\nthr', 'end').endsWith('thr')).toBe(!expected)
})
