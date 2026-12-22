import { afterEach, expect, test } from 'bun:test'

import {
  isValidMaxMessagesCompactionThreshold,
  normalizeMaxMessagesCompactionThreshold,
} from '../config.js'
import {
  getMaxActiveMessagesHardCap,
  getMaxMessagesCompactionThresholdPicker,
  getMessageCountCompactionTrigger,
  isAboveMaxActiveMessagesLimit,
  resolveMaxActiveMessagesLimit,
  resolveMessageCountCompactionLimit,
  shouldCompactActiveMessageHistory,
} from '../maxActiveMessages.js'

const SAVED_ENV = {
  OPENCLAUDE_MAX_ACTIVE_MESSAGES_HARD_CAP:
    process.env.OPENCLAUDE_MAX_ACTIVE_MESSAGES_HARD_CAP,
}

afterEach(() => {
  for (const [key, value] of Object.entries(SAVED_ENV)) {
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
})

test('invalid hard cap override falls back to the default safety cap', () => {
  process.env.OPENCLAUDE_MAX_ACTIVE_MESSAGES_HARD_CAP = '100O'

  expect(getMaxActiveMessagesHardCap()).toBe(1000)
  expect(isAboveMaxActiveMessagesLimit(1001)).toBe(true)
})

test('explicit zero hard cap disables only the hard cap', () => {
  process.env.OPENCLAUDE_MAX_ACTIVE_MESSAGES_HARD_CAP = '0'

  expect(getMaxActiveMessagesHardCap()).toBe(0)
  expect(isAboveMaxActiveMessagesLimit(1001)).toBe(false)
  expect(resolveMaxActiveMessagesLimit('100', undefined)).toBe(100)
  expect(resolveMaxActiveMessagesLimit('off', '5')).toBe(5)
  expect(resolveMaxActiveMessagesLimit(undefined, '5')).toBe(5)
})

test('configured and hard cap combine by choosing the tighter positive limit', () => {
  process.env.OPENCLAUDE_MAX_ACTIVE_MESSAGES_HARD_CAP = '500'

  expect(resolveMaxActiveMessagesLimit('1000', undefined)).toBe(500)
  expect(resolveMaxActiveMessagesLimit('100', undefined)).toBe(100)
  expect(isAboveMaxActiveMessagesLimit(501)).toBe(true)
  expect(isAboveMaxActiveMessagesLimit(500)).toBe(false)
})

test('teammate transcript compaction triggers on message count before token pressure', () => {
  expect(
    shouldCompactActiveMessageHistory({
      messageCount: 1001,
      tokenCount: 10,
      tokenThreshold: 100_000,
      activeMessageLimit: 1000,
    }),
  ).toBe(true)

  expect(
    shouldCompactActiveMessageHistory({
      messageCount: 1000,
      tokenCount: 10,
      tokenThreshold: 100_000,
      activeMessageLimit: 1000,
    }),
  ).toBe(false)
})

test('message-count compaction trigger follows the query-loop setting semantics', () => {
  delete process.env.OPENCLAUDE_MAX_ACTIVE_MESSAGES_HARD_CAP
  const trigger = (
    setting: string | undefined,
    legacyEnv: string | undefined,
    autoCompactEnabled: boolean,
  ) =>
    getMessageCountCompactionTrigger(
      resolveMessageCountCompactionLimit(setting, legacyEnv),
      autoCompactEnabled,
    )

  // Unset setting uses the 200-message default; the legacy env var wins.
  expect(trigger(undefined, undefined, true)).toBe(200)
  expect(trigger(undefined, '50', true)).toBe(50)
  // An explicit setting beats the legacy env var and survives auto-compact off.
  expect(trigger('500', '50', true)).toBe(500)
  expect(trigger('100', undefined, false)).toBe(100)
  // Without an explicit limit, auto-compact off leaves only the hard cap.
  expect(trigger(undefined, undefined, false)).toBe(1000)
  expect(trigger('off', undefined, true)).toBe(1000)
  expect(trigger('off', '50', false)).toBe(50)
  // Invalid persisted values normalize to the default without counting as explicit.
  expect(trigger('7', undefined, true)).toBe(200)
  expect(trigger('7', undefined, false)).toBe(1000)

  process.env.OPENCLAUDE_MAX_ACTIVE_MESSAGES_HARD_CAP = '0'
  expect(trigger(undefined, undefined, false)).toBe(0)
  expect(trigger('off', undefined, true)).toBe(0)
  expect(trigger('100', undefined, false)).toBe(100)
})

test('custom message-count thresholds accept only safe integer strings of at least 100', () => {
  for (const value of [
    'off',
    '100',
    '200',
    '500',
    '1000',
    '101',
    '350',
    '5000',
  ] as const) {
    expect(isValidMaxMessagesCompactionThreshold(value)).toBe(true)
    expect(normalizeMaxMessagesCompactionThreshold(value)).toBe(value)
  }
  expect(
    isValidMaxMessagesCompactionThreshold(String(Number.MAX_SAFE_INTEGER)),
  ).toBe(true)

  for (const value of [
    '1',
    '2',
    '99',
    '0',
    '-5',
    '-0',
    '2.5',
    '350.0',
    '1e3',
    '0350',
    ' 350',
    '350 ',
    '+350',
    '0x10',
    '35O',
    '',
    'Infinity',
    'NaN',
    '9007199254740992',
    '9007199254740993',
    '99999999999999999999',
    350,
    null,
    undefined,
  ]) {
    expect(isValidMaxMessagesCompactionThreshold(value)).toBe(false)
    expect(normalizeMaxMessagesCompactionThreshold(value)).toBe('200')
  }
})

test('custom message-count threshold resolves, clamps to the hard cap, and keeps env precedence', () => {
  delete process.env.OPENCLAUDE_MAX_ACTIVE_MESSAGES_HARD_CAP
  const resolve = (setting: unknown, legacyEnv: string | undefined) =>
    resolveMessageCountCompactionLimit(setting, legacyEnv)

  expect(resolve('350', undefined)).toEqual({
    activeMessageLimit: 350,
    hasActiveMessageLimitOverride: true,
  })
  // An explicit custom setting beats the legacy env var, like a preset.
  expect(resolve('350', '50').activeMessageLimit).toBe(350)
  // Above the default hard cap, the effective limit is the cap.
  expect(resolve('5000', undefined).activeMessageLimit).toBe(1000)
  // Invalid custom values keep the default fallback and are not explicit.
  for (const invalid of ['1', '99', '0', '-5', '2.5', 'abc', '9007199254740993']) {
    expect(resolve(invalid, undefined)).toEqual({
      activeMessageLimit: 200,
      hasActiveMessageLimitOverride: false,
    })
  }
  // 'off' and unset still defer to the legacy env var.
  expect(resolve('off', '50').activeMessageLimit).toBe(50)
  expect(resolve(undefined, '50').activeMessageLimit).toBe(50)

  // A configured hard cap bounds custom values; disabling it leaves them as-is.
  process.env.OPENCLAUDE_MAX_ACTIVE_MESSAGES_HARD_CAP = '300'
  expect(resolve('350', undefined).activeMessageLimit).toBe(300)
  expect(resolve('250', undefined).activeMessageLimit).toBe(250)
  process.env.OPENCLAUDE_MAX_ACTIVE_MESSAGES_HARD_CAP = '0'
  expect(resolve('5000', undefined).activeMessageLimit).toBe(5000)
})

test('/config threshold picker keeps a custom value selectable alongside the presets', () => {
  const presets = ['off', '100', '200', '500', '1000']

  const custom = getMaxMessagesCompactionThresholdPicker('350', 1000)
  expect(custom.value).toBe('350')
  expect(custom.options).toEqual([...presets, '350'])
  expect(custom.parseOption('350')).toBe('350')
  expect(custom.parseOption('off')).toBe('off')
  expect(custom.parseOption('500')).toBe('500')

  // A clamped custom value shows the effective cap but persists unchanged.
  const clamped = getMaxMessagesCompactionThresholdPicker('5000', 1000)
  expect(clamped.value).toBe('5000 (capped at 1000)')
  expect(clamped.options).toEqual([...presets, '5000 (capped at 1000)'])
  expect(clamped.parseOption(clamped.value)).toBe('5000')
  expect(getMaxMessagesCompactionThresholdPicker('5000', 0).value).toBe('5000')

  // Presets, the default, and invalid values keep the original preset list.
  for (const [setting, value] of [
    ['500', '500'],
    ['off', 'off'],
    [undefined, '200'],
    ['2.5', '200'],
    ['1000', '1000'],
  ] as const) {
    const picker = getMaxMessagesCompactionThresholdPicker(setting, 300)
    expect(picker.value).toBe(value)
    expect(picker.options).toEqual(presets)
  }
})
