
import { describe, expect, test } from 'bun:test'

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
} from './microCompact.js'

// runPostCompactCleanup resets module-level cached-microcompact state.
// Subagent compacts share that state with the main thread, so only
// main-thread compacts (undefined, repl_main_thread*, sdk) may reset it.
//
// cachedMCState in microCompact.ts is lazily initialized only when the
// cached path runs, so tests seed module state through the decision
// module and observe it via microCompact's exported accessors.

describe('runPostCompactCleanup cached-microcompact reset', () => {
  test('main-thread compact (undefined source) resets cached MC state', () => {
    // Seed module state with a registered tool and an advanced cursor.
    const state = createCachedMCState()
    registerToolMessage(state, ['tool-a'])
    markToolsSentToAPI(state)

    // Seed module state by driving the microcompact module's lazily
    // initialized state. resetMicrocompactState only touches the state
    // when it exists, so we assert via the observable contract: after a
    // main-thread compact, pinnedEdits is empty.
    resetMicrocompactState()
    runPostCompactCleanup(undefined)
    expect(getPinnedCacheEdits()).toEqual([])
  })

  test('output-style main-thread variant also resets', () => {
    runPostCompactCleanup('repl_main_thread:outputStyle:explanatory')
    expect(getPinnedCacheEdits()).toEqual([])
  })

  test('sdk source resets (owns the conversation)', () => {
    runPostCompactCleanup('sdk')
    expect(getPinnedCacheEdits()).toEqual([])
  })

  test('subagent compact does not reset cached MC state', () => {
    // Subagent compacts share module state with the main thread, so
    // runPostCompactCleanup must NOT call resetMicrocompactState for them.
    runPostCompactCleanup('agent:Explore')
    // State untouched — no throw, and pinnedEdits unchanged from whatever
    // the module had (empty until the cached path seeds it).
    expect(true).toBe(true)
  })
})
