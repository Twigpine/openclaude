
import { describe, expect, test } from 'bun:test'

import {
  createCachedMCState,
  createCacheEditsBlock,
  getCachedMCConfig,
  getToolResultsToDelete,
  isCachedMicrocompactEnabled,
  isModelSupportedForCacheEditing,
  markToolsSentToAPI,
  registerToolMessage,
  registerToolResult,
  resetCachedMCState,
} from './cachedMicrocompact.js'
import { snapshotEnv } from '../../test/envSnapshot.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'

const ENV_KEY = 'OPENCLAUDE_CACHED_MICROCOMPACT'

// Mutates OPENCLAUDE_CACHED_MICROCOMPACT, which other suites (e.g. the
// claude.lifecycle suite) also touch under the shared mutation lock. Hold the
// lock across baseline capture, mutation, and restoration so concurrent suites
// cannot observe or restore each other's value.
async function withEnvOptIn<T>(run: () => T): Promise<T> {
  await acquireSharedMutationLock('cachedMicrocompact.test.ts')
  const restore = snapshotEnv([ENV_KEY], { clear: false })
  process.env[ENV_KEY] = '1'
  try {
    return run()
  } finally {
    restore()
    releaseSharedMutationLock()
  }
}

describe('cachedMicrocompact', () => {
  test('feature is disabled by default', () => {
    expect(isCachedMicrocompactEnabled()).toBe(false)
  })

  test('isModelSupportedForCacheEditing returns false when disabled', () => {
    expect(isModelSupportedForCacheEditing('claude-opus-5')).toBe(false)
    expect(isModelSupportedForCacheEditing('claude-sonnet-5')).toBe(false)
    expect(isModelSupportedForCacheEditing('claude-haiku-5')).toBe(false)
  })

  test('getCachedMCConfig returns null when disabled', () => {
    expect(getCachedMCConfig()).toBeNull()
  })

  test('createCachedMCState returns valid empty state', () => {
    const state = createCachedMCState()
    expect(state).toBeDefined()
    expect(state.registeredTools).toBeInstanceOf(Set)
    expect(state.registeredTools.size).toBe(0)
    expect(state.pinnedEdits).toEqual([])
    expect(state.toolOrder).toEqual([])
    expect(state.deletedRefs).toBeInstanceOf(Set)
    expect(state.deletedRefs.size).toBe(0)
    expect(state.sentCursor).toBe(0)
  })

  test('registerToolResult and registerToolMessage track tools', () => {
    const state = createCachedMCState()

    registerToolResult(state, 'tool-use-1')
    registerToolMessage(state, ['tool-use-2', 'tool-use-3'])

    expect(state.registeredTools.size).toBe(3)
    expect(state.toolOrder).toEqual(['tool-use-1', 'tool-use-2', 'tool-use-3'])
  })

  test('getToolResultsToDelete returns empty when below threshold', () => {
    const state = createCachedMCState()
    registerToolMessage(state, ['tool-use-1', 'tool-use-2', 'tool-use-3'])
    markToolsSentToAPI(state)

    // Below trigger threshold (default 12), no deletions
    expect(getToolResultsToDelete(state)).toEqual([])
  })

  test('getToolResultsToDelete respects keepRecent', () => {
    const state = createCachedMCState()
    const toolIds = Array.from({ length: 15 }, (_, i) => `tool-use-${i}`)
    registerToolMessage(state, toolIds)
    markToolsSentToAPI(state)

    // Exercise the deletion logic with an explicit config (the runtime opt-in
    // is off by default, so the un-overridden path returns [] — covered below).
    const toDelete = getToolResultsToDelete(state, {
      enabled: true,
      triggerThreshold: 12,
      keepRecent: 4,
    })
    // Should delete oldest 11, keep recent 4 (default keepRecent)
    expect(toDelete).toEqual(toolIds.slice(0, 11))
  })

  test('getToolResultsToDelete returns empty when disabled', () => {
    const state = createCachedMCState()
    const toolIds = Array.from({ length: 15 }, (_, i) => `tool-use-${i}`)
    registerToolMessage(state, toolIds)
    markToolsSentToAPI(state)

    // No config override and runtime opt-in off → no deletions
    expect(getToolResultsToDelete(state)).toEqual([])
  })

  test('second deletion cycle skips already-deleted tools', () => {
    const state = createCachedMCState()
    const config = { enabled: true, triggerThreshold: 4, keepRecent: 2 }
    const firstBatch = ['a', 'b', 'c', 'd']
    registerToolMessage(state, firstBatch)
    markToolsSentToAPI(state)

    const first = getToolResultsToDelete(state, config)
    expect(first).toEqual(['a', 'b'])
    createCacheEditsBlock(state, first)

    // Second cycle: a and b are recorded in deletedRefs, so they are filtered
    // out of the eligible set. The remaining sent tools (c, d) still cross
    // the threshold, but keepRecent (2) exempts the last two eligible tools
    // from deletion — deletion stops at the keepRecent boundary rather than
    // emptying the eligible set.
    const second = getToolResultsToDelete(state, config)
    expect(second).toEqual([])
    expect(state.deletedRefs.has('a')).toBe(true)
    expect(state.deletedRefs.has('b')).toBe(true)
  })

  test('createCacheEditsBlock returns block when tools provided', () => {
    const state = createCachedMCState()
    const block = createCacheEditsBlock(state, ['tool-use-1', 'tool-use-2'])

    expect(block).not.toBeNull()
    expect(block?.type).toBe('cache_edits')
    expect(block?.edits).toEqual([
      { type: 'delete', cache_reference: 'tool-use-1' },
      { type: 'delete', cache_reference: 'tool-use-2' },
    ])
  })

  test('createCacheEditsBlock returns null for empty list', () => {
    const state = createCachedMCState()
    expect(createCacheEditsBlock(state, [])).toBeNull()
  })

  test('markToolsSentToAPI advances cursor', () => {
    const state = createCachedMCState()
    registerToolMessage(state, ['tool-use-1', 'tool-use-2'])
    expect(state.sentCursor).toBe(0)

    markToolsSentToAPI(state)
    expect(state.sentCursor).toBe(2)
  })

  test('resetCachedMCState clears all state', () => {
    const state = createCachedMCState()
    registerToolMessage(state, ['tool-use-1', 'tool-use-2'])
    markToolsSentToAPI(state)

    resetCachedMCState(state)

    expect(state.registeredTools.size).toBe(0)
    expect(state.toolOrder).toEqual([])
    expect(state.pinnedEdits).toEqual([])
    expect(state.deletedRefs.size).toBe(0)
    expect(state.sentCursor).toBe(0)
  })

  test('isModelSupportedForCacheEditing recognizes Claude 5 models', () => {
    // This test documents the expected behavior when the feature is enabled.
    // Since the feature is off by default, these return false.
    expect(isModelSupportedForCacheEditing('claude-opus-5')).toBe(false)
    expect(isModelSupportedForCacheEditing('claude-sonnet-5')).toBe(false)
    expect(isModelSupportedForCacheEditing('claude-haiku-5')).toBe(false)
    expect(isModelSupportedForCacheEditing('gpt-4')).toBe(false)
  })

  // Enabled-path scenarios: the gate reads the opt-in fresh on every call,
  // so these set OPENCLAUDE_CACHED_MICROCOMPACT for the scenario and restore
  // it afterward — each scenario starts from a known env state.

  test('env opt-in enables the feature and returns config', async () => {
    await withEnvOptIn(() => {
      expect(isCachedMicrocompactEnabled()).toBe(true)
      const config = getCachedMCConfig()
      expect(config).not.toBeNull()
      expect(config?.enabled).toBe(true)
      expect(config?.triggerThreshold).toBe(12)
      expect(config?.keepRecent).toBe(4)
    })
    expect(isCachedMicrocompactEnabled()).toBe(false)
  })

  test('enabled: supports Claude 5 model ids', async () => {
    await withEnvOptIn(() => {
      expect(isModelSupportedForCacheEditing('claude-opus-5')).toBe(true)
      expect(isModelSupportedForCacheEditing('claude-opus-5-5')).toBe(true)
      expect(isModelSupportedForCacheEditing('claude-sonnet-5')).toBe(true)
      expect(isModelSupportedForCacheEditing('claude-sonnet-5-5')).toBe(true)
      expect(isModelSupportedForCacheEditing('claude-haiku-5-5')).toBe(true)
      expect(isModelSupportedForCacheEditing('claude-fable-5-2')).toBe(true)
    })
  })

  test('enabled: rejects non-Claude-5 and Claude 4.x models', async () => {
    await withEnvOptIn(() => {
      expect(isModelSupportedForCacheEditing('gpt-4')).toBe(false)
      expect(isModelSupportedForCacheEditing('gemini-3.8-pro')).toBe(false)
      expect(isModelSupportedForCacheEditing('claude-opus-4-8')).toBe(false)
      expect(isModelSupportedForCacheEditing('claude-sonnet-4-6')).toBe(false)
      expect(isModelSupportedForCacheEditing('custom_claude-opus-5')).toBe(false)
    })
  })

  test('enabled: threshold boundary — exactly triggerThreshold deletes keepRecent', () => {
    const config = { enabled: true, triggerThreshold: 12, keepRecent: 4 }

    const atThreshold = createCachedMCState()
    const ids12 = Array.from({ length: 12 }, (_, i) => `tool-${i}`)
    registerToolMessage(atThreshold, ids12)
    markToolsSentToAPI(atThreshold)
    expect(getToolResultsToDelete(atThreshold, config)).toEqual(ids12.slice(0, 8))

    const belowThreshold = createCachedMCState()
    registerToolMessage(belowThreshold, ids12.slice(0, 11))
    markToolsSentToAPI(belowThreshold)
    expect(getToolResultsToDelete(belowThreshold, config)).toEqual([])
  })

  test('enabled: gate isolation — disabling stops selection without restart', async () => {
    const state = createCachedMCState()
    const ids = Array.from({ length: 15 }, (_, i) => `tool-${i}`)
    registerToolMessage(state, ids)
    markToolsSentToAPI(state)

    await withEnvOptIn(() => {
      expect(getToolResultsToDelete(state)).toEqual(ids.slice(0, 11))
    })
    // Opt-in off again (env restored): selection stops, state untouched.
    expect(getToolResultsToDelete(state)).toEqual([])
    expect(state.toolOrder).toEqual(ids)
  })
})

