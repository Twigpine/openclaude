import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { getIsInteractive, setIsInteractive } from '../../bootstrap/state.js'
import * as config from '../config.js'
import { shouldSkipHookDueToTrust } from '../hooks.js'

let originalInteractive: boolean
let trustSpy: ReturnType<typeof spyOn>

beforeEach(() => {
  originalInteractive = getIsInteractive()
  trustSpy = spyOn(config, 'checkHasTrustDialogAccepted').mockReturnValue(false)
})

afterEach(() => {
  trustSpy.mockRestore()
  setIsInteractive(originalInteractive)
})

test('non-interactive untrusted workspace skips hooks', () => {
  setIsInteractive(false)
  trustSpy.mockReturnValue(false)

  expect(shouldSkipHookDueToTrust()).toBe(true)
})

test('non-interactive explicitly trusted workspace allows hooks', () => {
  setIsInteractive(false)
  trustSpy.mockReturnValue(true)

  expect(shouldSkipHookDueToTrust()).toBe(false)
})

test('interactive untrusted workspace skips hooks', () => {
  setIsInteractive(true)
  trustSpy.mockReturnValue(false)

  expect(shouldSkipHookDueToTrust()).toBe(true)
})

test('interactive explicitly trusted workspace allows hooks', () => {
  setIsInteractive(true)
  trustSpy.mockReturnValue(true)

  expect(shouldSkipHookDueToTrust()).toBe(false)
})
