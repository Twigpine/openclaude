import { describe, expect, test } from 'bun:test'
import { feature } from 'bun:bundle'

import type { Message } from '../../../types/message.js'
import { createAssistantMessage, createUserMessage } from '../../../utils/messages.js'

// We test the exported collectCompactableToolIds behavior indirectly via
// the public microcompactMessages + time-based path. But first we need to
// verify the core predicate: MCP tools (prefixed 'mcp__') should be
// compactable alongside the built-in tool set.

/**
 * Helper: build a minimal assistant message with a tool_use block.
 */
function assistantWithToolUse(toolName: string, toolId: string): Message {
  return createAssistantMessage({
    content: [
      {
        type: 'tool_use' as const,
        id: toolId,
        name: toolName,
        input: {},
      },
    ],
  })
}

/**
 * Helper: build a user message with a tool_result block.
 */
function userWithToolResult(toolId: string, output: string): Message {
  return createUserMessage({
    content: [
      {
        type: 'tool_result' as const,
        tool_use_id: toolId,
        content: output,
      },
    ],
  })
}

describe('microCompact MCP tool compaction', () => {
  // We can't easily unit-test the private isCompactableTool directly,
  // but we can test the full time-based microcompact path which exercises
  // collectCompactableToolIds → isCompactableTool under the hood.
  // The time-based path is the simplest to trigger: it content-clears
  // old tool results when the gap since last assistant message exceeds
  // the threshold.

  // However, evaluateTimeBasedTrigger depends on config (GrowthBook).
  // So instead, let's test the observable behavior by importing the
  // microcompactMessages function and checking that MCP tool_use blocks
  // are collected.

  // Since collectCompactableToolIds is not exported, we test the predicate
  // behavior by verifying that the module loads without error and that
  // built-in and MCP tools are treated consistently.

  test('module exports load correctly', async () => {
    const mod = await import('../microCompact.js')
    expect(mod.microcompactMessages).toBeFunction()
    expect(mod.estimateMessageTokens).toBeFunction()
    expect(mod.evaluateTimeBasedTrigger).toBeFunction()
  })

  test('estimateMessageTokens counts MCP tool_use blocks', async () => {
    const { estimateMessageTokens } = await import('../microCompact.js')

    const builtinMessages: Message[] = [
      assistantWithToolUse('Read', 'tool-builtin-1'),
      userWithToolResult('tool-builtin-1', 'file contents here'),
    ]

    const mcpMessages: Message[] = [
      assistantWithToolUse('mcp__github__get_file_contents', 'tool-mcp-1'),
      userWithToolResult('tool-mcp-1', 'file contents here'),
    ]

    const builtinTokens = estimateMessageTokens(builtinMessages)
    const mcpTokens = estimateMessageTokens(mcpMessages)

    // Both should produce non-zero estimates
    expect(builtinTokens).toBeGreaterThan(0)
    expect(mcpTokens).toBeGreaterThan(0)

    // The tool_result content is identical, so token estimates should be
    // similar (tool_use name differs slightly, so not exactly equal)
    expect(Math.abs(builtinTokens - mcpTokens)).toBeLessThan(50)
  })

  test('microcompactMessages processes MCP tools without error', async () => {
    const { microcompactMessages } = await import('../microCompact.js')

    const messages: Message[] = [
      assistantWithToolUse('mcp__slack__send_message', 'tool-mcp-2'),
      userWithToolResult('tool-mcp-2', 'Message sent successfully'),
      assistantWithToolUse('mcp__github__create_pull_request', 'tool-mcp-3'),
      userWithToolResult('tool-mcp-3', JSON.stringify({ number: 42, url: 'https://github.com/org/repo/pull/42' })),
    ]

    // Should not throw — MCP tools should be handled gracefully
    const result = await microcompactMessages(messages)
    expect(result).toBeDefined()
    expect(result.messages).toBeDefined()
    expect(result.messages.length).toBe(messages.length)
  })

  test('microcompactMessages processes mixed built-in and MCP tools', async () => {
    const { microcompactMessages } = await import('../microCompact.js')

    const messages: Message[] = [
      assistantWithToolUse('Read', 'tool-read-1'),
      userWithToolResult('tool-read-1', 'some file content'),
      assistantWithToolUse('mcp__playwright__screenshot', 'tool-mcp-4'),
      userWithToolResult('tool-mcp-4', 'base64-encoded-screenshot-data'.repeat(100)),
      assistantWithToolUse('Bash', 'tool-bash-1'),
      userWithToolResult('tool-bash-1', 'command output'),
    ]

    const result = await microcompactMessages(messages)
    expect(result).toBeDefined()
    expect(result.messages.length).toBe(messages.length)
  })

  test('time-based microcompact clears native toolUseResult for old compacted results', async () => {
    const { maybeTimeBasedMicrocompact, TIME_BASED_MC_CLEARED_MESSAGE } =
      await import('../microCompact.js')
    const oldAssistant = {
      ...assistantWithToolUse('Read', 'tool-read-old'),
      timestamp: new Date(Date.now() - 120 * 60_000).toISOString(),
    }
    const oldResult = createUserMessage({
      content: [
        {
          type: 'tool_result' as const,
          tool_use_id: 'tool-read-old',
          content: 'old file content',
        },
      ],
      toolUseResult: { content: 'old file content' },
    })
    const recentAssistant = {
      ...assistantWithToolUse('Read', 'tool-read-recent'),
      timestamp: new Date(Date.now() - 120 * 60_000).toISOString(),
    }
    const recentResult = createUserMessage({
      content: [
        {
          type: 'tool_result' as const,
          tool_use_id: 'tool-read-recent',
          content: 'recent file content',
        },
      ],
      toolUseResult: { content: 'recent file content' },
    })

    const result = maybeTimeBasedMicrocompact(
      [oldAssistant, oldResult, recentAssistant, recentResult],
      'repl_main_thread',
      { enabled: true, gapThresholdMinutes: 60, keepRecent: 1 },
    )

    expect(result).not.toBeNull()
    const compactedOld = result!.messages[1]!
    const keptRecent = result!.messages[3]!
    expect(
      (compactedOld.message.content as Array<{ content: string }>)[0]!.content,
    ).toBe(TIME_BASED_MC_CLEARED_MESSAGE)
    expect(compactedOld.toolUseResult).toBeUndefined()
    expect(keptRecent.toolUseResult).toEqual({
      content: 'recent file content',
    })
  })
})

describe('estimateMessageTokens coverage', () => {
  test('counts tokens from string content user messages', async () => {
    const { estimateMessageTokens } = await import('../microCompact.js')

    // Real user messages from the session can have string content (plain user prompt)
    const content =
      'Hello world this is a long user prompt that needs compression because it is over the threshold'
    const messages: Message[] = [createUserMessage({ content })]

    const total = estimateMessageTokens(messages)
    // The string-content user message should be counted on its own; the old
    // implementation returned 0 because it skipped non-array content.
    expect(total).toBe(Math.ceil(Math.round(content.length / 4) * (4 / 3)))
  })

  test('counts tokens across all block types including tool_result and tool_use', async () => {
    const { estimateMessageTokens } = await import('../microCompact.js')

    const msg = createUserMessage({
      content: [
        { type: 'tool_result' as const, tool_use_id: 't1', content: 'A'.repeat(5000) },
      ],
    })
    const msgWithText = createUserMessage({
      content: [
        { type: 'text' as const, text: 'User query here' },
      ],
    })
    const asstTool = createAssistantMessage({
      content: [
        {
          type: 'tool_use' as const,
          id: 't1',
          name: 'Bash',
          input: { command: 'ls -la' },
        },
      ],
    })
    const msgWithResultAndText = createUserMessage({
      content: [
        { type: 'tool_result' as const, tool_use_id: 't1', content: 'file output data' },
        { type: 'text' as const, text: 'based on that output I think the answer is yes' },
      ],
    })

    const messages: Message[] = [msg, msgWithText, asstTool, msgWithResultAndText]

    const total = estimateMessageTokens(messages)

    // Must be significantly > 0 (all blocks counted)
    expect(total).toBeGreaterThan(100)

    // Must be larger than the old reducer's estimate (only string+text blocks)
    // Old reducer would only see text blocks: 'User query here' + 'based on that output...'
    // It would miss 5000-chars tool_result, tool_use name+input
    const oldReducerEstimate = Math.ceil(
      (13 + 46) * (4 / 3), // 'User query here' (13) + 'based on that...' (~46)
    )
    expect(total).toBeGreaterThan(oldReducerEstimate * 2)
  })
})

describe('cached-MC shared-state guards', () => {
  test('time-based reset is guarded when an agent context is present', async () => {
    // Background sessions (agent contexts, including LocalMainSessionTask's
    // 'main-session' subagent) share module-level cached-MC state with the
    // foreground main thread. A background time-based compact must not erase
    // the foreground's registered tools, pending edits, or pinned edits —
    // but it must still content-clear its own conversation's messages.
    const {
      maybeTimeBasedMicrocompact,
      TIME_BASED_MC_CLEARED_MESSAGE,
    } = await import('../microCompact.js')
    const { runWithAgentContext } = await import('../../../utils/agentContext.js')
    const {
      getPinnedCacheEdits,
      _test: microCompactTest,
    } = await import('../microCompact.js')

    await microCompactTest.init()
    microCompactTest.seedPinnedEdits(0, {
      type: 'cache_edits',
      edits: [{ type: 'delete', cache_reference: 'tool-guard' }],
    })
    microCompactTest.setPendingEdits({
      type: 'cache_edits',
      edits: [{ type: 'delete', cache_reference: 'tool-pending' }],
    })
    const pinnedBefore = getPinnedCacheEdits().length
    expect(pinnedBefore).toBeGreaterThan(0)

    const oldAssistant = {
      ...assistantWithToolUse('Read', 'tool-bg-old'),
      timestamp: new Date(Date.now() - 120 * 60_000).toISOString(),
    }
    const oldResult = createUserMessage({
      content: [
        {
          type: 'tool_result' as const,
          tool_use_id: 'tool-bg-old',
          content: 'background old file content',
        },
      ],
      toolUseResult: { content: 'background old file content' },
    })
    const recentAssistant = {
      ...assistantWithToolUse('Read', 'tool-bg-recent'),
      timestamp: new Date(Date.now() - 120 * 60_000).toISOString(),
    }
    const recentResult = createUserMessage({
      content: [
        {
          type: 'tool_result' as const,
          tool_use_id: 'tool-bg-recent',
          content: 'background recent file content',
        },
      ],
      toolUseResult: { content: 'background recent file content' },
    })

    const result = runWithAgentContext(
      {
        agentId: 'bg-task-1',
        agentType: 'subagent',
        subagentName: 'main-session',
        isBuiltIn: true,
      },
      () =>
        maybeTimeBasedMicrocompact(
          [oldAssistant, oldResult, recentAssistant, recentResult],
          'repl_main_thread',
          { enabled: true, gapThresholdMinutes: 60, keepRecent: 1 },
        ),
    )

    // The background conversation still content-clears its own messages.
    expect(result).not.toBeNull()
    const compactedOld = result!.messages[1]!
    expect(
      (compactedOld.message.content as Array<{ content: string }>)[0]!.content,
    ).toBe(TIME_BASED_MC_CLEARED_MESSAGE)

    // Shared foreground state must be preserved.
    expect(getPinnedCacheEdits().length).toBe(pinnedBefore)
    expect(microCompactTest.getPendingEdits()).not.toBeNull()
  })

  test('a later selection merges into unconsumed pending edits', async () => {
    // If the runtime opt-in flips off between selection and consumption and
    // back on, the first block stays queued but unconsumed. A later selection
    // must merge with it instead of replacing it — both sets of references
    // are already in deletedRefs, so a replace would strand the older refs
    // (never sent, never re-selectable until the next reset).
    const { _test: microCompactTest, resetMicrocompactState } =
      await import('../microCompact.js')
    await microCompactTest.init()

    microCompactTest.setPendingEdits({
      type: 'cache_edits',
      edits: [{ type: 'delete', cache_reference: 'tool-old-1' }],
    })
    microCompactTest.queueCacheEdits({
      type: 'cache_edits',
      edits: [
        { type: 'delete', cache_reference: 'tool-new-1' },
        { type: 'delete', cache_reference: 'tool-new-2' },
      ],
    })

    const queued = microCompactTest.getPendingEdits()
    expect(queued).not.toBeNull()
    const refs = queued!.edits.map(e => e.cache_reference)
    expect(refs).toContain('tool-old-1')
    expect(refs).toContain('tool-new-1')
    expect(refs).toContain('tool-new-2')
    expect(refs).toHaveLength(3)

    // Merging an identical reference is a no-op (dedup keeps it idempotent).
    microCompactTest.queueCacheEdits({
      type: 'cache_edits',
      edits: [{ type: 'delete', cache_reference: 'tool-new-1' }],
    })
    expect(microCompactTest.getPendingEdits()!.edits).toHaveLength(3)

    microCompactTest.setPendingEdits(null)
    resetMicrocompactState()
  })

  test('rejected-dispatch merge preserves newer queued edits', async () => {
    // The rejected-dispatch restore merges into the pending queue rather than
    // only filling an empty slot, so edits queued by a later compaction cycle
    // are never lost when the merge fires.
    const {
      _test: microCompactTest,
      consumePendingCacheEdits,
      mergePendingCacheEdits,
      resetMicrocompactState,
    } = await import('../microCompact.js')
    await microCompactTest.init()

    microCompactTest.setPendingEdits({
      type: 'cache_edits',
      edits: [{ type: 'delete', cache_reference: 'tool-consumed' }],
    })
    // Consume as the dispatch path does — the pending slot is now empty.
    const consumed = consumePendingCacheEdits()
    expect(consumed).not.toBeNull()

    // A later compaction queues newer edits before the merge fires.
    microCompactTest.queueCacheEdits({
      type: 'cache_edits',
      edits: [{ type: 'delete', cache_reference: 'tool-newer' }],
    })
    mergePendingCacheEdits(consumed)

    const refs = microCompactTest.getPendingEdits()!.edits.map(
      e => e.cache_reference,
    )
    expect(refs).toContain('tool-consumed')
    expect(refs).toContain('tool-newer')

    microCompactTest.setPendingEdits(null)
    resetMicrocompactState()
  })

  test('pending block is deep-copied so a merge never mutates a pinned block', async () => {
    // Regression (CodeRabbit): a rejected-dispatch restore adopted the
    // consumed block by reference. If the same block had already been pinned
    // for replay, a later merge into pending state would push into the
    // pinned block's edits array — mutating a block that future requests
    // replay verbatim. mergePendingCacheEdits must deep-copy the block and
    // its edits on adoption and merge.
    const {
      _test: microCompactTest,
      consumePendingCacheEdits,
      mergePendingCacheEdits,
      getPinnedCacheEdits,
      resetMicrocompactState,
    } = await import('../microCompact.js')
    await microCompactTest.init()

    const block = {
      type: 'cache_edits' as const,
      edits: [{ type: 'delete' as const, cache_reference: 'tool-shared' }],
    }
    // The streaming attempt pinned the block, then dispatch was rejected and
    // the same block instance is restored into pending state.
    microCompactTest.seedPinnedEdits(0, block)
    microCompactTest.setPendingEdits(block)
    const consumed = consumePendingCacheEdits()
    expect(consumed).not.toBeNull()

    // Restore the consumed block into pending state (the production path).
    mergePendingCacheEdits(consumed)

    // A later selection merges into the restored pending block.
    microCompactTest.queueCacheEdits({
      type: 'cache_edits',
      edits: [{ type: 'delete', cache_reference: 'tool-merge-target' }],
    })

    // Pending state contains both references; the pinned block still contains
    // only its original edits and is not the pending object.
    const pending = microCompactTest.getPendingEdits()
    expect(pending).not.toBeNull()
    expect(pending!.edits.map(e => e.cache_reference)).toEqual(['tool-shared', 'tool-merge-target'])

    const pinned = getPinnedCacheEdits()
    expect(pinned.length).toBeGreaterThan(0)
    const pinnedBlock = pinned[0]!.block
    expect(pinnedBlock.edits.map(e => e.cache_reference)).toEqual(['tool-shared'])
    expect(pinnedBlock).not.toBe(pending)

    microCompactTest.setPendingEdits(null)
    resetMicrocompactState()
  })

  test('restore of a consumed block is rejected after a reset bumps the generation', async () => {
    // Regression (CodeRabbit): the restore path must not resurrect consumed
    // deletions whose pinned/deleted state was cleared by a reset. The block
    // carries the generation it was consumed in; after resetCachedMCState
    // bumps the state generation, mergePendingCacheEdits rejects the restore.
    // Fresh selections (current generation) are never rejected.
    const {
      _test: microCompactTest,
      consumePendingCacheEdits,
      mergePendingCacheEdits,
      resetMicrocompactState,
    } = await import('../microCompact.js')
    await microCompactTest.init()

    // Consume a block in the current generation, then reset. The consumed
    // generation is captured the way the dispatch path captures it (via the
    // pending wrapper), so the restore below validates it explicitly.
    microCompactTest.setPendingEdits({
      type: 'cache_edits',
      edits: [{ type: 'delete', cache_reference: 'tool-stale' }],
    })
    const consumed = consumePendingCacheEdits()
    expect(consumed).not.toBeNull()
    const consumedGeneration = microCompactTest.getCurrentGeneration()
    resetMicrocompactState()

    // The stale restore must be rejected: pending stays empty.
    mergePendingCacheEdits(consumed, consumedGeneration)
    expect(microCompactTest.getPendingEdits()).toBeNull()

    // A fresh selection in the new generation is always queued.
    microCompactTest.queueCacheEdits({
      type: 'cache_edits',
      edits: [{ type: 'delete', cache_reference: 'tool-fresh' }],
    })
    expect(microCompactTest.getPendingEdits()?.edits.map(e => e.cache_reference)).toEqual([
      'tool-fresh',
    ])

    microCompactTest.setPendingEdits(null)
    resetMicrocompactState()
  })

  test('analysis-only call without querySource does not queue cached-MC deletions', async () => {
    // Regression (PR review): read-only /context and analyzeContext callers
    // invoke microcompactMessages(messages) with no querySource. The cached
    // path must fail closed on a missing source (like evaluateTimeBasedTrigger
    // does) instead of treating undefined as main-thread and queuing real
    // deletions into shared module state outside the query.ts -> API pipeline.
    //
    // The test exercises the guard as the SOLE discriminator by:
    // 1. Passing toolUseContext with options.mainLoopModel 'claude-opus-5'
    //    (gate reads toolUseContext?.options.mainLoopModel ?? getMainLoopModel())
    // 2. Clearing env vars that block transport/caching gates
    // 3. Registering tools via a first call with 'repl_main_thread', then
    //    advancing sentCursor via markToolsSentToAPIState() so that a second
    //    call with the same messages would fire deletions if the guard is absent.
    //    Without the querySource guard, the second call (no querySource) would
    //    enter cachedMicrocompactPath, see sentCursor > 0, and queue deletions.
    //    With the guard, the second call is blocked and no deletions are queued.
    if (!feature('CACHED_MICROCOMPACT')) {
      throw new Error(
        'CACHED_MICROCOMPACT feature gate is off; run with --feature=CACHED_MICROCOMPACT',
      )
    }

    const { snapshotEnv } = await import('../../../test/envSnapshot.js')
    const {
      acquireSharedMutationLock,
      releaseSharedMutationLock,
    } = await import('../../../test/sharedMutationLock.js')

    await acquireSharedMutationLock('microCompact.test.ts')
    let restoreEnv: (() => void) | undefined
    let microCompactTest: (typeof import('../microCompact.js'))['_test'] | undefined
    let resetMicrocompactState: (() => void) | undefined
    try {
      // Clear all env vars that could block the transport/caching gates.
      restoreEnv = snapshotEnv(
        [
          'OPENCLAUDE_USE_GEMINI_VERTEX',
          'OPENCLAUDE_USE_FOUNDRY',
          'OPENCLAUDE_USE_GEMINI',
          'OPENCLAUDE_USE_MISTRAL',
          'OPENCLAUDE_USE_GITHUB',
          'OPENCLAUDE_USE_BEDROCK',
          'OPENCLAUDE_USE_VERTEX',
          'OPENCLAUDE_USE_OPENAI',
          'ANTHROPIC_BASE_URL',
          'DISABLE_PROMPT_CACHING',
          'DISABLE_PROMPT_CACHING_HAIKU',
          'DISABLE_PROMPT_CACHING_SONNET',
          'DISABLE_PROMPT_CACHING_OPUS',
          'NVIDIA_NIM',
          'OPENCLAUDE_CACHED_MICROCOMPACT',
        ],
        { clear: true },
      )

      const mod = await import('../microCompact.js')
      microCompactTest = mod._test
      resetMicrocompactState = mod.resetMicrocompactState
      await microCompactTest.init()

      process.env.OPENCLAUDE_CACHED_MICROCOMPACT = '1'

      const { microcompactMessages, markToolsSentToAPIState } = mod
      // Build a ToolUseContext stub that satisfies the model gate.
      const toolUseContext = {
        options: { mainLoopModel: 'claude-opus-5' },
      } as never

      // Build 13 assistant+tool_result message pairs. The trigger threshold
      // (12) would fire if the cached path were reached with sentCursor > 0.
      const messages: Message[] = []
      for (let i = 0; i < 13; i++) {
        const toolId = `tool-analysis-${i}`
        messages.push(assistantWithToolUse('Read', toolId))
        messages.push(userWithToolResult(toolId, `content ${i}`))
      }

      // Phase 1: Register tools via a call with 'repl_main_thread' querySource.
      // This enters the cached path, registers 13 tools, but sentCursor stays
      // at 0 so no deletions fire yet (getToolResultsToDelete returns []).
      await microcompactMessages(messages, toolUseContext, 'repl_main_thread')

      // Phase 2: Advance sentCursor so registered tools become eligible for
      // deletion. Now getToolResultsToDelete would return 9 tools
      // (13 - keepRecent 4) if the cached path is entered.
      markToolsSentToAPIState()

      // Phase 3: Call with no querySource — analysis-only caller.
      // If the querySource guard is absent, the cached path would enter,
      // see sentCursor > 0, and queue deletions. With the guard, the path
      // is blocked and no deletions are queued.
      const resultNoSource = await microcompactMessages(messages, toolUseContext)

      // Messages pass through unchanged; no compactionInfo (path not entered).
      expect(resultNoSource.messages).toEqual(messages)
      expect(resultNoSource.compactionInfo).toBeUndefined()

      // Shared pending state must be untouched — no new edits queued.
      const pendingAfterNoSource = microCompactTest.getPendingEdits()
      expect(pendingAfterNoSource).toBeNull()

      // Positive control: same state, explicit 'repl_main_thread' querySource.
      // The cached path enters, sees sentCursor > 0, and queues deletions.
      // This proves the test environment can reach the deletion path and
      // that the querySource guard — not an incidental gate — is the sole
      // discriminator.
      const resultPositive = await microcompactMessages(
        messages,
        toolUseContext,
        'repl_main_thread',
      )
      expect(resultPositive.compactionInfo).toBeDefined()
      expect(resultPositive.compactionInfo!.pendingCacheEdits).toBeDefined()
      expect(resultPositive.compactionInfo!.pendingCacheEdits!.deletedToolIds.length).toBeGreaterThan(0)
    } finally {
      restoreEnv?.()
      microCompactTest?.setPendingEdits(null)
      resetMicrocompactState?.()
      releaseSharedMutationLock()
    }
  })
})
