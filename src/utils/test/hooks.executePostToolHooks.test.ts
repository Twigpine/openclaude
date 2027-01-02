import { describe, expect, test } from 'bun:test'

import { getSessionId } from '../../bootstrap/state.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import {
  getEmptyToolPermissionContext,
  type ToolUseContext,
} from '../../Tool.js'
import {
  checkForAsyncHookResponses,
  getPendingAsyncHooks,
} from '../hooks/AsyncHookRegistry.js'
import {
  executePreToolHooks,
  executePostToolHooks,
  type AggregatedHookResult,
} from '../hooks.js'

function createHookTestContext(
  sessionHooks: Map<string, unknown>,
): ToolUseContext {
  const appState = getDefaultAppState()
  return {
    options: {
      commands: [],
      debug: false,
      mainLoopModel: 'test-model',
      tools: [],
      verbose: false,
      thinkingConfig: {},
      mcpClients: [],
      mcpResources: {},
      isNonInteractiveSession: true,
      agentDefinitions: { agents: [], errors: [] },
    },
    abortController: new AbortController(),
    readFileState: {},
    getAppState: () => ({
      ...appState,
      sessionHooks,
      toolPermissionContext: getEmptyToolPermissionContext(),
    }),
    setAppState: () => {},
    setInProgressToolUseIDs: () => {},
    setResponseLength: () => {},
    updateFileHistoryState: () => {},
    updateAttributionState: () => {},
    messages: [],
  } as unknown as ToolUseContext
}

function postToolOutputHookSession(
  hookSpecificOutput: Record<string, unknown>,
  command?: string,
): Map<string, unknown> {
  const hookOutputJson = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      ...hookSpecificOutput,
    },
  })
  return new Map([
    [
      getSessionId(),
      {
        hooks: {
          PostToolUse: [
            {
              matcher: 'HookedTool',
              hooks: [
                {
                  hook: {
                    type: 'command',
                    command: command ?? `printf '%s' '${hookOutputJson}'`,
                  },
                },
              ],
            },
          ],
        },
      },
    ],
  ])
}

async function collectReplacementResults(
  hookSpecificOutput: Record<string, unknown>,
  toolResponse = 'original-output',
) {
  const context = createHookTestContext(
    postToolOutputHookSession(hookSpecificOutput),
  )
  const results: AggregatedHookResult[] = []
  for await (const result of executePostToolHooks(
    'HookedTool',
    'toolu_hooked',
    {},
    toolResponse,
    context,
  )) {
    results.push(result)
  }
  return results.filter(
    result =>
      result.updatedToolOutput !== undefined ||
      result.updatedMCPToolOutput !== undefined,
  )
}

async function collectHookResults(
  command: string,
  toolResponse: string,
  timeoutMs = 1_000,
): Promise<AggregatedHookResult[]> {
  const context = createHookTestContext(postToolOutputHookSession({}, command))
  const results: AggregatedHookResult[] = []
  for await (const result of executePostToolHooks(
    'HookedTool',
    'toolu_hooked',
    {},
    toolResponse,
    context,
    undefined,
    undefined,
    timeoutMs,
  )) {
    results.push(result)
  }
  return results
}

async function collectPreToolResults(
  command: string,
  toolInput: unknown,
  timeoutMs = 1_000,
): Promise<AggregatedHookResult[]> {
  const context = createHookTestContext(
    new Map([
      [
        getSessionId(),
        {
          hooks: {
            PreToolUse: [
              {
                matcher: 'HookedTool',
                hooks: [{ hook: { type: 'command', command } }],
              },
            ],
          },
        },
      ],
    ]),
  )
  const results: AggregatedHookResult[] = []
  for await (const result of executePreToolHooks(
    'HookedTool',
    'toolu_hooked',
    toolInput,
    context,
    undefined,
    undefined,
    timeoutMs,
  )) {
    results.push(result)
  }
  return results
}

describe('executePostToolHooks output replacement precedence', () => {
  test('updatedToolOutput suppresses the legacy MCP replacement when both are returned', async () => {
    const results = await collectReplacementResults({
      updatedToolOutput: 'generic-replacement',
      updatedMCPToolOutput: 'legacy-mcp-replacement',
    })

    expect(results).toEqual([
      { updatedToolOutput: 'generic-replacement' },
    ])
  })

  test('legacy MCP replacement is still yielded when it is the only replacement', async () => {
    const results = await collectReplacementResults({
      updatedMCPToolOutput: 'legacy-mcp-replacement',
    })

    expect(results).toEqual([
      { updatedMCPToolOutput: 'legacy-mcp-replacement' },
    ])
  })
})

describe('executePostToolHooks command stdin errors', () => {
  test(
    'preserves a replacement from a hook that does not read large stdin',
    async () => {
      const results = await collectReplacementResults(
        { updatedToolOutput: 'hook-replacement' },
        'x'.repeat(1024 * 1024),
      )

      expect(results).toEqual([{ updatedToolOutput: 'hook-replacement' }])
    },
    10_000,
  )

  test('preserves a successful quiet hook when stdin closes early', async () => {
    const results = await collectHookResults(
      'sleep 0.1; exec 0<&-; sleep 0.1',
      'x'.repeat(1024 * 1024),
    )

    expect(
      results.some(
        result =>
          result.message?.type === 'attachment' &&
          result.message.attachment.type === 'hook_success',
      ),
    ).toBe(true)
    expect(
      results.some(
        result =>
          result.message?.type === 'attachment' &&
          result.message.attachment.type === 'hook_non_blocking_error',
      ),
    ).toBe(false)
  })

  test('keeps timeout handling active after a hook closes stdin', async () => {
    const startedAt = performance.now()
    const results = await collectHookResults(
      'sleep 0.05; exec 0<&-; exec sleep 10',
      'x'.repeat(1024 * 1024),
      200,
    )

    expect(performance.now() - startedAt).toBeLessThan(1_000)
    expect(
      results.some(
        result =>
          result.message?.type === 'attachment' &&
          result.message.attachment.type === 'hook_cancelled',
      ),
    ).toBe(true)
  })

  test('does not wait for a backgrounded async hook to consume large stdin', async () => {
    const asyncResponse = JSON.stringify({ async: true })
    const command = `printf '%s\\n' '${asyncResponse}'; sleep 1`
    const startedAt = performance.now()
    const results = await collectHookResults(
      command,
      'x'.repeat(1024 * 1024),
      2_000,
    )
    const pendingHook = getPendingAsyncHooks().find(
      hook => hook.command === command,
    )

    try {
      expect(performance.now() - startedAt).toBeLessThan(500)
      expect(
        results.some(
          result =>
            result.message?.type === 'attachment' &&
            result.message.attachment.type === 'hook_cancelled',
        ),
      ).toBe(false)
      expect(
        results.some(
          result =>
            result.message?.type === 'attachment' &&
            result.message.attachment.type === 'hook_non_blocking_error',
        ),
      ).toBe(false)
      expect(pendingHook).toBeDefined()
    } finally {
      if (pendingHook?.shellCommand) {
        await pendingHook.shellCommand.kill()
        await checkForAsyncHookResponses()
      }
    }
  })
})

describe('executePreToolHooks with unread large stdin', () => {
  test('preserves an exit-code denial when stdin cannot be fully written', async () => {
    const results = await collectPreToolResults(
      `printf '%s' 'blocked by hook' >&2; exit 2`,
      { content: 'x'.repeat(1024 * 1024) },
    )

    expect(
      results.some(
        result =>
          result.blockingError?.blockingError.includes('blocked by hook'),
      ),
    ).toBe(true)
  })

  test('preserves a JSON denial when stdin cannot be fully written', async () => {
    const output = JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'blocked by JSON hook',
      },
    })
    const results = await collectPreToolResults(
      `printf '%s' '${output}'`,
      { content: 'x'.repeat(1024 * 1024) },
    )

    expect(
      results.some(
        result =>
          result.permissionBehavior === 'deny' &&
          result.hookPermissionDecisionReason === 'blocked by JSON hook',
      ),
    ).toBe(true)
  })
})
