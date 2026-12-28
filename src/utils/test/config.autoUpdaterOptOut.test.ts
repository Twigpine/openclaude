import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  getAutoUpdaterDisabledReason,
  getAutoUpdaterOptOutReason,
  getGlobalConfig,
  saveGlobalConfig,
} from '../config.js'

const ENV_KEYS = [
  'NODE_ENV',
  'DISABLE_AUTOUPDATER',
  'OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC',
] as const
const savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
const savedAutoUpdates = getGlobalConfig().autoUpdates

function setAutoUpdates(autoUpdates: boolean | undefined) {
  saveGlobalConfig(current => ({ ...current, autoUpdates }))
}

beforeEach(() => {
  delete process.env.DISABLE_AUTOUPDATER
  delete process.env.OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC
  setAutoUpdates(true)
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  setAutoUpdates(savedAutoUpdates)
})

test('a development build does not hide the user opt-out', () => {
  process.env.DISABLE_AUTOUPDATER = '1'
  Object.assign(process.env, { NODE_ENV: 'development' })
  expect(getAutoUpdaterDisabledReason()).toEqual({ type: 'development' })
  expect(getAutoUpdaterOptOutReason()).toEqual({
    type: 'env',
    envVar: 'DISABLE_AUTOUPDATER',
  })
})

test('no opt-out by default', () => {
  expect(getAutoUpdaterOptOutReason()).toBeNull()
})

test.each(['DISABLE_AUTOUPDATER', 'OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC'])(
  '%s opts out',
  envVar => {
    process.env[envVar] = '1'
    expect(getAutoUpdaterOptOutReason()).toEqual({ type: 'env', envVar })
  },
)

test('autoUpdates: false opts out', () => {
  setAutoUpdates(false)
  expect(getAutoUpdaterOptOutReason()).toEqual({ type: 'config' })
})
