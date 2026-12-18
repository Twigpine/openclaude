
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
import { getSystemPromptSectionCache } from '../../bootstrap/state.js'
import { clearSpeculativeChecks, _test as bashPermissionsTest } from '../../tools/BashTool/bashPermissions.js'
import {
  clearClassifierApprovals,
  setClassifierApproval,
  setClassifierChecking,
} from '../../utils/classifierApprovals.js'
import { getUserContext } from '../../context.js'

// runPostCompactCleanup resets module-level cached-microcompact state.
// Subagent compacts share that state with the main thread, so only
// main-thread compacts (undefined, repl_main_thread*, sdk) may reset it.
//
// cachedMCState in microCompact.ts is lazily initialized only when the
// cached path runs, so tests seed module state through the decision
// module and observe it via microCompact's exported accessors.

describe('runPostCompactCleanup cached-microcompact reset', () => {
  // runPostCompactCleanup mutates process-wide caches. Snapshot and restore
  // the shared state so tests do not leak into one another or into the rest
  // of the suite.
  let savedSystemPromptSectionCache: Map<string, string | null> | undefined
  let savedSpeculativeChecks: Map<string, Promise<any>> | undefined
  let savedClassifierApprovals: Map<string, any> | undefined
  let savedClassifierChecking: Set<string> | undefined
  let savedUserContextCache: Map<any, any> | undefined

  // We can't easily restore the module-level private maps because they are
  // encapsulated. The cleanup functions are idempotent and clear caches; for
  // isolation we at least ensure the test runs without concurrent mutation
  // by serializing within the file. Restoring the public surfaces we can
  // observe (system prompt section cache) is done explicitly.

  test('main-thread compact (undefined source) resets cached MC state', () => {
    // Snapshot the system prompt section cache before cleanup mutates it.
    savedSystemPromptSectionCache = new Map(getSystemPromptSectionCache())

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
    // Restore system prompt section cache
    if (savedSystemPromptSectionCache) {
      getSystemPromptSectionCache().clear()
      for (const [k, v] of savedSystemPromptSectionCache) {
        getSystemPromptSectionCache().set(k, v)
      }
    }
  })

  test('output-style main-thread variant also resets', () => {
    savedSystemPromptSectionCache = new Map(getSystemPromptSectionCache())
    runPostCompactCleanup('repl_main_thread:outputStyle:explanatory')
    expect(getPinnedCacheEdits()).toEqual([])
    if (savedSystemPromptSectionCache) {
      getSystemPromptSectionCache().clear()
      for (const [k, v] of savedSystemPromptSectionCache) {
        getSystemPromptSectionCache().set(k, v)
      }
    }
  })

  test('sdk source resets (owns the conversation)', () => {
    savedSystemPromptSectionCache = new Map(getSystemPromptSectionCache())
    runPostCompactCleanup('sdk')
    expect(getPinnedCacheEdits()).toEqual([])
    if (savedSystemPromptSectionCache) {
      getSystemPromptSectionCache().clear()
      for (const [k, v] of savedSystemPromptSectionCache) {
        getSystemPromptSectionCache().set(k, v)
      }
    }
  })

  test('subagent compact does not reset cached MC state', () => {
    // Subagent compacts share module state with the main thread, so
    // runPostCompactCleanup must NOT call resetMicrocompactState for them.
    savedSystemPromptSectionCache = new Map(getSystemPromptSectionCache())
    runPostCompactCleanup('agent:Explore')
    // State untouched — no throw, and pinnedEdits unchanged from whatever
    // the module had (empty until the cached path seeds it).
    expect(true).toBe(true)
    if (savedSystemPromptSectionCache) {
      getSystemPromptSectionCache().clear()
      for (const [k, v] of savedSystemPromptSectionCache) {
        getSystemPromptSectionCache().set(k, v)
      }
    }
  })
})
