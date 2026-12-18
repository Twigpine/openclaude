import { afterEach, describe, expect, test } from 'bun:test'

import { runPostCompactCleanup } from './postCompactCleanup.js'
import {
  createCachedMCState,
  markToolsSentToAPI,
  registerToolMessage,
  resetCachedMCState,
} from './cachedMicrocompact.js'
import {
  getPinnedCacheEdits,
  pinCacheEdits,
  resetMicrocompactState,
  _test as microCompactTest,
} from './microCompact.js'
import { getSystemPromptSectionCache } from '../../bootstrap/state.js'
import { runWithAgentContext } from '../../utils/agentContext.js'
import { snapshotEnv } from '../../test/envSnapshot.js'

// runPostCompactCleanup resets module-level cached-microcompact state.
// Subagent compacts share that state with the main thread, so only
// main-thread compacts (undefined, repl_main_thread*, sdk) may reset it.
//
// Tests seed the actual microcompact module state (via _test.init + seedPinnedEdits)
// and observe it through the exported accessors (getPinnedCacheEdits).

const SYSTEM_PROMPT_CACHE_KEY = 'OPENCLAUDE_CACHED_MICROCOMPACT'

function snapshotSystemPromptCache(): Map<string, string | null> {
  return new Map(getSystemPromptSectionCache())
}

function restoreSystemPromptCache(saved: Map<string, string | null>): void {
  const cache = getSystemPromptSectionCache()
  cache.clear()
  for (const [k, v] of saved) {
    cache.set(k, v)
  }
}

describe('runPostCompactCleanup cached-microcompact reset', () => {
  // Tests seed shared module state (pinnedEdits); reset it after every
  // test so pins never leak between tests, even when an assertion fails.
  afterEach(() => {
    resetMicrocompactState()
  })
  test('main-thread compact (undefined source) resets cached MC state', async () => {
    // Initialize module state so we can seed nonempty pinnedEdits.
    await microCompactTest.init()
    microCompactTest.seedPinnedEdits(0, {
      type: 'cache_edits',
      edits: [{ type: 'delete', cache_reference: 'tool-a' }],
    })
    // Verify the seed worked.
    expect(getPinnedCacheEdits().length).toBeGreaterThan(0)

    const savedCache = snapshotSystemPromptCache()
    runPostCompactCleanup(undefined)
    expect(getPinnedCacheEdits()).toEqual([])
    restoreSystemPromptCache(savedCache)
  })

  test('output-style main-thread variant also resets', async () => {
    await microCompactTest.init()
    microCompactTest.seedPinnedEdits(0, {
      type: 'cache_edits',
      edits: [{ type: 'delete', cache_reference: 'tool-b' }],
    })
    expect(getPinnedCacheEdits().length).toBeGreaterThan(0)

    const savedCache = snapshotSystemPromptCache()
    runPostCompactCleanup('repl_main_thread:outputStyle:explanatory')
    expect(getPinnedCacheEdits()).toEqual([])
    restoreSystemPromptCache(savedCache)
  })

  test('sdk source resets (owns the conversation)', async () => {
    await microCompactTest.init()
    microCompactTest.seedPinnedEdits(0, {
      type: 'cache_edits',
      edits: [{ type: 'delete', cache_reference: 'tool-c' }],
    })
    expect(getPinnedCacheEdits().length).toBeGreaterThan(0)

    const savedCache = snapshotSystemPromptCache()
    runPostCompactCleanup('sdk')
    expect(getPinnedCacheEdits()).toEqual([])
    restoreSystemPromptCache(savedCache)
  })

  test('subagent compact does not reset cached MC state', async () => {
    // Seed nonempty state, then verify subagent cleanup preserves it.
    await microCompactTest.init()
    microCompactTest.seedPinnedEdits(0, {
      type: 'cache_edits',
      edits: [{ type: 'delete', cache_reference: 'tool-d' }],
    })
    const beforeCleanup = getPinnedCacheEdits().length

    const savedCache = snapshotSystemPromptCache()
    runPostCompactCleanup('agent:Explore')
    // State must be preserved — subagent compacts share module state.
    expect(getPinnedCacheEdits().length).toBe(beforeCleanup)
    expect(getPinnedCacheEdits().length).toBeGreaterThan(0)
    restoreSystemPromptCache(savedCache)
  })

  test('main-thread source inside agent context does not reset cached MC state', async () => {
    // A background main-session query (LocalMainSessionTask) retains the
    // repl_main_thread querySource but runs inside an agent context. Its
    // compaction must not reset the shared cached-MC state, even though the
    // source string looks main-thread — ownership is determined by agent
    // context, not the source alone.
    await microCompactTest.init()
    microCompactTest.seedPinnedEdits(0, {
      type: 'cache_edits',
      edits: [{ type: 'delete', cache_reference: 'tool-foreground' }],
    })
    const beforeCleanup = getPinnedCacheEdits().length
    expect(beforeCleanup).toBeGreaterThan(0)

    const savedCache = snapshotSystemPromptCache()
    runWithAgentContext(
      {
        agentId: 'bg-task-1',
        agentType: 'subagent',
        subagentName: 'main-session',
        isBuiltIn: true,
      },
      () => runPostCompactCleanup('repl_main_thread'),
    )
    expect(getPinnedCacheEdits().length).toBe(beforeCleanup)
    expect(getPinnedCacheEdits().length).toBeGreaterThan(0)
    restoreSystemPromptCache(savedCache)
  })
})
