import { describe, expect, test } from 'bun:test'
import { isMainThreadCacheParamSource } from '../stopHooks.js'

describe('isMainThreadCacheParamSource', () => {
  test('matches the bare main-thread and sdk sources', () => {
    expect(isMainThreadCacheParamSource('repl_main_thread')).toBe(true)
    expect(isMainThreadCacheParamSource('sdk')).toBe(true)
  })

  test('matches output-style main-thread sources', () => {
    expect(
      isMainThreadCacheParamSource('repl_main_thread:outputStyle:explanatory'),
    ).toBe(true)
    expect(
      isMainThreadCacheParamSource('repl_main_thread:outputStyle:custom'),
    ).toBe(true)
  })

  test('does not match subagent sources', () => {
    expect(isMainThreadCacheParamSource('marble_origami')).toBe(false)
    expect(isMainThreadCacheParamSource('user_prompt')).toBe(false)
  })
})
