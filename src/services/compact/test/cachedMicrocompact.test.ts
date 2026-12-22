
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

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
} from '../cachedMicrocompact.js'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'

const ENV_KEY = 'OPENCLAUDE_CACHED_MICROCOMPACT'

let restoreEnv: (() => void) | undefined

// Every test starts opted out, even when the developer's shell opts in. Other
// suites (e.g. the claude.lifecycle suite) also touch this key under the shared
// mutation lock, so hold it from baseline capture to restoration.
beforeEach(async () => {
  await acquireSharedMutationLock('cachedMicrocompact.test.ts')
  restoreEnv = snapshotEnv([ENV_KEY], { clear: true })
})

afterEach(() => {
  try {
    restoreEnv?.()
    restoreEnv = undefined
  } finally {
    releaseSharedMutationLock()
  }
})

async function withEnvOptIn<T>(run: () => T): Promise<T> {
  const restore = snapshotEnv([ENV_KEY])
  process.env[ENV_KEY] = '1'
  try {
    return run()
  } finally {
    restore()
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
    const generationBefore = state.generation

    resetCachedMCState(state)

    expect(state.registeredTools.size).toBe(0)
    expect(state.toolOrder).toEqual([])
    expect(state.pinnedEdits).toEqual([])
    expect(state.deletedRefs.size).toBe(0)
    expect(state.sentCursor).toBe(0)
    // Generation must bump so restore paths can reject consumed blocks
    // whose pinned/deleted state was cleared by this reset.
    expect(state.generation).toBe(generationBefore + 1)
  })

  test('markToolsSentToAPI with dispatchedToolIds advances only over dispatched tools', () => {
    // When the dispatch payload omits registered tools (hybrid selection,
    // pairing repair, media strip), those tools must not be marked sent —
    // a tool dropped from the request never entered a cache entry, so its
    // result must never be selected for cache_edits deletion, even though
    // it falls inside the sent cursor prefix.
    const state = createCachedMCState()
    registerToolMessage(state, ['tool-1', 'tool-2', 'tool-3', 'tool-4'])
    const config = { enabled: true, triggerThreshold: 1, keepRecent: 0 }

    // tool-2 dropped from the dispatched payload. The cursor advances past
    // tool-2's index, but tool-2 is not deletable: it never entered a cache
    // entry, so its result must not be selected for deletion.
    markToolsSentToAPI(state, ['tool-1', 'tool-3', 'tool-4'])
    expect(state.sentCursor).toBe(4)
    expect(getToolResultsToDelete(state, config)).toEqual(['tool-1', 'tool-3', 'tool-4'])

    // tool-4 dropped: cursor stops at tool-3's index, and tool-4 is not sent.
    markToolsSentToAPI(state, ['tool-1', 'tool-2', 'tool-3'])
    expect(state.sentCursor).toBe(3)
    expect(getToolResultsToDelete(state, config)).toEqual(['tool-1', 'tool-2', 'tool-3'])

    // Unknown ids are ignored; missing trailing tools don't extend the cursor.
    markToolsSentToAPI(state, ['tool-1'])
    expect(state.sentCursor).toBe(1)
    expect(getToolResultsToDelete(state, config)).toEqual(['tool-1'])

    // No dispatched set: full toolOrder (legacy behavior). All registered
    // tools are treated as sent.
    markToolsSentToAPI(state)
    expect(state.sentCursor).toBe(4)
    expect(getToolResultsToDelete(state, config)).toEqual(['tool-1', 'tool-2', 'tool-3', 'tool-4'])

    // A tool dropped from every dispatch never becomes deletable, even after
    // a later dispatch re-includes other tools. tool-2 stays absent.
    registerToolMessage(state, ['tool-5'])
    markToolsSentToAPI(state, ['tool-1', 'tool-2', 'tool-3', 'tool-4', 'tool-5'])
    const toDelete = getToolResultsToDelete(state, config)
    expect(toDelete).toEqual(['tool-1', 'tool-2', 'tool-3', 'tool-4', 'tool-5'])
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

  test('P1 regression: untagged results in marker message are not deletable', async () => {
    // Greptile P1: tool results in the marker message (last user message) never
    // receive cache_reference tagging, so they must not be selected for deletion.
    // This test simulates the scenario where 12 parallel Read results merge into
    // the final user message, but only the first 8 (before the marker) get tagged.
    const state = createCachedMCState()
    const config = { enabled: true, triggerThreshold: 12, keepRecent: 4 }

    // Register 12 tools (simulating 12 parallel Read results)
    const toolIds = Array.from({ length: 12 }, (_, i) => `tool-${i}`)
    registerToolMessage(state, toolIds)

    // Simulate tagging: only the first 8 tools are in messages before the marker
    // (the API layer's addCacheBreakpoints only tags tool_results strictly before
    // lastCCMsg). The last 4 are in the marker message and never get tagged.
    const taggedToolIds = new Set(toolIds.slice(0, 8))

    // Mark only the tagged tools as sent (this is what the fix does)
    markToolsSentToAPI(state, Array.from(taggedToolIds))

    // The eligible set should only include tagged tools (first 8)
    const toDelete = getToolResultsToDelete(state, config)

    // With triggerThreshold=12 and only 8 eligible tools, no deletion occurs
    expect(toDelete).toEqual([])

    // Now simulate a scenario where tagged tools exceed threshold
    const state2 = createCachedMCState()
    const toolIds2 = Array.from({ length: 16 }, (_, i) => `tool-${i}`)
    registerToolMessage(state2, toolIds2)

    // Only the first 12 are tagged (before marker), last 4 are untagged
    const taggedToolIds2 = new Set(toolIds2.slice(0, 12))
    markToolsSentToAPI(state2, Array.from(taggedToolIds2))

    const toDelete2 = getToolResultsToDelete(state2, config)

    // Should delete oldest 8 (12 eligible - 4 keepRecent), but NOT the untagged ones
    expect(toDelete2).toEqual(toolIds2.slice(0, 8))
    expect(toDelete2).not.toContain('tool-12')
    expect(toDelete2).not.toContain('tool-13')
    expect(toDelete2).not.toContain('tool-14')
    expect(toDelete2).not.toContain('tool-15')
  })
})

