import type { AppState } from '../../src/state/AppStateStore.js'
import type { AssistantMessage, ProgressMessage } from '../../src/types/message.js'
import type { SDKMessage } from '../../src/entrypoints/sdk/shared.js'
import { describe, test, expect, afterEach, beforeAll, afterAll } from 'bun:test'
import { query, unstable_v2_createSession } from '../../src/entrypoints/sdk/index.js'
import {
  buildPermissionContext,
  createDefaultCanUseTool,
  createExternalCanUseTool,
  createPermissionTarget,
} from '../../src/entrypoints/sdk/permissions.js'
import { randomUUID } from 'crypto'
import { rmSync } from 'fs'
import {
  drainQuery,
  withTempDir,
  createSessionJsonl,
  createMinimalConversation,
  createMultiTurnConversation,
  UUID_REGEX,
  isExpectedDrainAbort,
} from './helpers/query-test-doubles.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../src/test/sharedMutationLock.js'
import { clearAgentDefinitionsCache } from '../../src/tools/AgentTool/loadAgentsDir.js'

// Tests that drain fully (no early interrupt) trigger init(), which checks
// for auth credentials. Provide a stub key so init() succeeds without network.
const AUTH_KEY = 'ANTHROPIC_API_KEY'
const DISABLE_BUILTIN_AGENTS_KEY = 'CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS'
let savedApiKey: string | undefined
let savedDisableBuiltinAgents: string | undefined
let hadSavedMacro = false
let savedMacro: unknown

beforeAll(async () => {
  await acquireSharedMutationLock('tests/sdk/query-lifecycle.test.ts')
  savedApiKey = process.env[AUTH_KEY]
  savedDisableBuiltinAgents = process.env[DISABLE_BUILTIN_AGENTS_KEY]
  hadSavedMacro = Object.hasOwn(globalThis, 'MACRO')
  savedMacro = (globalThis as Record<string, unknown>).MACRO
  if (!savedApiKey) {
    process.env[AUTH_KEY] = 'sk-test-lifecycle-stub'
  }
  process.env[DISABLE_BUILTIN_AGENTS_KEY] = '1'
  ;(globalThis as Record<string, unknown>).MACRO = {
    VERSION: '0.0.0-test',
    DISPLAY_VERSION: '0.0.0-test',
    BUILD_TIME: 'test',
    ISSUES_EXPLAINER: 'test',
    PACKAGE_URL: 'test',
    NATIVE_PACKAGE_URL: undefined,
  }
  clearAgentDefinitionsCache()
})

afterAll(() => {
  try {
    if (savedApiKey === undefined) {
      delete process.env[AUTH_KEY]
    } else {
      process.env[AUTH_KEY] = savedApiKey
    }
    if (savedDisableBuiltinAgents === undefined) {
      delete process.env[DISABLE_BUILTIN_AGENTS_KEY]
    } else {
      process.env[DISABLE_BUILTIN_AGENTS_KEY] = savedDisableBuiltinAgents
    }
    if (hadSavedMacro) {
      ;(globalThis as Record<string, unknown>).MACRO = savedMacro
    } else {
      delete (globalThis as Record<string, unknown>).MACRO
    }
    clearAgentDefinitionsCache()
  } finally {
    releaseSharedMutationLock()
  }
})

describe('Query.sessionId accessor (API-1)', () => {
  test('query() returns a Query with sessionId for fresh query', () => {
    const q = query({
      prompt: 'test',
      options: { cwd: process.cwd() },
    })
    expect(q.sessionId).toBeDefined()
    expect(typeof q.sessionId).toBe('string')
    expect(q.sessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    )
    q.interrupt()
  })

  test('query() with sessionId option returns that sessionId', () => {
    const sid = '12345678-1234-1234-1234-123456789012'
    const q = query({
      prompt: 'test',
      options: { cwd: process.cwd(), sessionId: sid },
    })
    expect(q.sessionId).toBe(sid)
    q.interrupt()
  })

  test('query() with continue:true still has a sessionId', () => {
    const q = query({
      prompt: 'test',
      options: { cwd: process.cwd(), continue: true },
    })
    expect(q.sessionId).toBeDefined()
    expect(typeof q.sessionId).toBe('string')
    q.interrupt()
  })

  test('two queries have different sessionIds', () => {
    const q1 = query({ prompt: 'a', options: { cwd: process.cwd() } })
    const q2 = query({ prompt: 'b', options: { cwd: process.cwd() } })
    expect(q1.sessionId).not.toBe(q2.sessionId)
    q1.interrupt()
    q2.interrupt()
  })
})

describe('Engine lazy-init guard (COR-1)', () => {
  test('QueryImpl close() works after construction', () => {
    const q = query({
      prompt: 'test',
      options: { cwd: process.cwd() },
    })
    expect(() => q.close()).not.toThrow()
  })

  test('QueryImpl close() aborts its wrapper controller after an engine override', () => {
    const abortController = new AbortController()
    const q = query({
      prompt: 'test',
      options: { cwd: process.cwd(), abortController },
    })
    ;(q as unknown as {
      setEngine(engine: { interrupt(): void }): void
    }).setEngine({ interrupt() {} })

    q.close()

    expect(abortController.signal.aborted).toBe(true)
  })

  test('SDKSession getMessages() works after construction', async () => {
    const { unstable_v2_createSession } = await import('../../src/entrypoints/sdk/index.js')
    const session = unstable_v2_createSession({
      cwd: process.cwd(),
    })
    expect(session.sessionId).toBeDefined()
    expect(Array.isArray(session.getMessages())).toBe(true)
  })
})

describe('query() construction validation', () => {
  test('query() with no cwd throws immediately', () => {
    expect(() =>
      query({ prompt: 'test', options: {} as Parameters<typeof query>[0]['options'] })
    ).toThrow('query() requires options.cwd')
  })

  test('query() with empty string prompt creates valid Query', () => {
    const q = query({
      prompt: '',
      options: { cwd: process.cwd() },
    })
    expect(q.sessionId).toBeDefined()
    expect(typeof q.sessionId).toBe('string')
    q.interrupt()
  })

  test('query() with async iterable prompt creates valid Query', () => {
    async function* prompts() {
      yield { type: 'user' as const, message: { role: 'user' as const, content: 'hello' } } as import('../../src/entrypoints/sdk/shared.js').SDKUserMessage
    }
    const q = query({
      prompt: prompts(),
      options: { cwd: process.cwd() },
    })
    expect(q.sessionId).toBeDefined()
    q.interrupt()
  })
})

describe('Query interrupt lifecycle', () => {
  test('interrupt() followed by iterator drain does not hang', async () => {
    const q = query({
      prompt: 'test interrupt drain',
      options: { cwd: process.cwd() },
    })
    q.interrupt()
    const messages = await drainQuery(q)
    expect(Array.isArray(messages)).toBe(true)
  }, 10_000)

  test('close() followed by iterator drain does not hang', async () => {
    const q = query({
      prompt: 'test close drain',
      options: { cwd: process.cwd() },
    })
    q.close()
    const messages = await drainQuery(q)
    expect(Array.isArray(messages)).toBe(true)
  }, 10_000)

  test('interrupt() and close() both called — no double-error', async () => {
    const q = query({
      prompt: 'test double abort',
      options: { cwd: process.cwd() },
    })
    q.interrupt()
    q.close()
    const messages = await drainQuery(q)
    expect(Array.isArray(messages)).toBe(true)
  }, 10_000)

  test('interrupt() before iteration starts — completes cleanly', async () => {
    const q = query({
      prompt: 'test early interrupt',
      options: { cwd: process.cwd() },
    })
    q.interrupt()
    const messages = await drainQuery(q)
    expect(Array.isArray(messages)).toBe(true)
  }, 10_000)

  test('interrupt() from external AbortController propagates', async () => {
    const ac = new AbortController()
    const q = query({
      prompt: 'test external abort',
      options: { cwd: process.cwd(), abortController: ac },
    })
    ac.abort()
    const messages = await drainQuery(q)
    expect(Array.isArray(messages)).toBe(true)
  }, 10_000)

  test('interrupt() with reason "interrupt" does not yield synthetic user cancellation message', async () => {
    const ac = new AbortController()
    const q = query({
      prompt: 'test interrupt reason',
      options: { cwd: process.cwd(), abortController: ac },
    })
    ac.abort('interrupt')
    const messages = await drainQuery(q)
    expect(Array.isArray(messages)).toBe(true)
    const userCancelMsg = messages.find((m) =>
      m.type === 'user' && 
      Array.isArray(m.message?.content) && 
      (m.message.content[0] as { text?: string } | undefined)?.text === '[Request interrupted by user]'
    )
    expect(userCancelMsg).toBeUndefined()
  }, 10_000)

  test('Stop hook regression test - aborting with reason interrupt suppresses cancellation message', async () => {
    const { query: queryLoop } = await import('../../src/query.js')
    const { getDefaultAppState } = await import('../../src/state/AppStateStore.js')
    const { asSystemPrompt } = await import('../../src/utils/systemPromptType.js')

    const abortController = new AbortController()
    const appStateRef = {
      current: {
        ...getDefaultAppState(),
      },
    }

    const toolUseContext: import("../../src/Tool.js").ToolUseContext = ({
      options: {
        commands: [],
        debug: false,
        mainLoopModel: 'sonnet',
        tools: [],
        verbose: false,
        thinkingConfig: { type: 'disabled' },
        mcpClients: [],
        mcpResources: {},
        isNonInteractiveSession: true,
        agentDefinitions: { activeAgents: [], allAgents: [], allowedAgentTypes: [] },
      },
      abortController,
      getAppState: () => appStateRef.current,
      setAppState: (updater: (state: AppState) => AppState) => {
        appStateRef.current = updater(appStateRef.current)
      },
    } as unknown as import("../../src/Tool.js").ToolUseContext)

    const mockExecuteStopHooks = async function* () {
      yield ({
        message: {
          type: 'progress' as const,
          toolUseID: 'mock-tool-use-id',
          data: {
            command: 'mock-command',
            promptText: 'mock-prompt',
          },
        },
      } as unknown as { message: ProgressMessage })
      abortController.abort('interrupt')
      yield ({
        message: {
          type: 'progress' as const,
          toolUseID: 'mock-tool-use-id-2',
          data: {
            command: 'mock-command-2',
            promptText: 'mock-prompt-2',
          },
        },
      } as unknown as { message: ProgressMessage })
    }

    const mockCallModel = async function* () {
      yield ({
        type: 'assistant' as const,
        uuid: 'assistant-1',
        message: {
          id: 'assistant-1',
          type: 'message' as const,
          role: 'assistant' as const,
          model: 'test-model',
          stop_reason: 'end_turn' as const,
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
          content: [{ type: 'text' as const, text: 'Hello' }],
        },
      } as unknown as AssistantMessage)
    }

    const q = queryLoop({
      messages: [],
      systemPrompt: asSystemPrompt([]),
      userContext: {},
      systemContext: {},
      canUseTool: async () => ({ behavior: 'allow' }),
      toolUseContext,
      querySource: 'sdk',
      deps: {
        callModel: mockCallModel,
        microcompact: async (messages) => ({ messages }),
        autocompact: async () => ({ wasCompacted: false }),
        uuid: () => 'uuid-1',
        stopHookExecutionDeps: {
          executeStopHooks: mockExecuteStopHooks,
          isTeammate: () => false,
          getStopHookMessage: () => 'stop hook blocked',
        },
      },
    })

    const messages: Array<ReturnType<typeof import("../../src/query.js").query> extends AsyncGenerator<infer Event> ? Event : never> = []
    try {
      for await (const msg of q) {
        messages.push(msg)
      }
    } catch (err) {
      if (!isExpectedDrainAbort(err)) throw err
    }

    const userCancelMsg = messages.find(
      (m) =>
        m.type === 'user' &&
        Array.isArray(m.message?.content) &&
        (m.message.content[0] as { text?: string } | undefined)?.text === '[Request interrupted by user]',
    )
    expect(userCancelMsg).toBeUndefined()
  }, 10_000)

  test('Stop hook regression test - default abort still yields cancellation message', async () => {
    const { query: queryLoop } = await import('../../src/query.js')
    const { getDefaultAppState } = await import('../../src/state/AppStateStore.js')
    const { asSystemPrompt } = await import('../../src/utils/systemPromptType.js')

    const abortController = new AbortController()
    const appStateRef = {
      current: {
        ...getDefaultAppState(),
      },
    }

    const toolUseContext: import("../../src/Tool.js").ToolUseContext = ({
      options: {
        commands: [],
        debug: false,
        mainLoopModel: 'sonnet',
        tools: [],
        verbose: false,
        thinkingConfig: { type: 'disabled' },
        mcpClients: [],
        mcpResources: {},
        isNonInteractiveSession: true,
        agentDefinitions: { activeAgents: [], allAgents: [], allowedAgentTypes: [] },
      },
      abortController,
      getAppState: () => appStateRef.current,
      setAppState: (updater: (state: AppState) => AppState) => {
        appStateRef.current = updater(appStateRef.current)
      },
    } as unknown as import("../../src/Tool.js").ToolUseContext)

    const mockExecuteStopHooks = async function* () {
      yield ({
        message: {
          type: 'progress' as const,
          toolUseID: 'mock-tool-use-id',
          data: {
            command: 'mock-command',
            promptText: 'mock-prompt',
          },
        },
      } as unknown as { message: ProgressMessage })
      abortController.abort()
      yield ({
        message: {
          type: 'progress' as const,
          toolUseID: 'mock-tool-use-id-2',
          data: {
            command: 'mock-command-2',
            promptText: 'mock-prompt-2',
          },
        },
      } as unknown as { message: ProgressMessage })
    }

    const mockCallModel = async function* () {
      yield ({
        type: 'assistant' as const,
        uuid: 'assistant-1',
        message: {
          id: 'assistant-1',
          type: 'message' as const,
          role: 'assistant' as const,
          model: 'test-model',
          stop_reason: 'end_turn' as const,
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
          content: [{ type: 'text' as const, text: 'Hello' }],
        },
      } as unknown as AssistantMessage)
    }

    const q = queryLoop({
      messages: [],
      systemPrompt: asSystemPrompt([]),
      userContext: {},
      systemContext: {},
      canUseTool: async () => ({ behavior: 'allow' }),
      toolUseContext,
      querySource: 'sdk',
      deps: {
        callModel: mockCallModel,
        microcompact: async (messages) => ({ messages }),
        autocompact: async () => ({ wasCompacted: false }),
        uuid: () => 'uuid-1',
        stopHookExecutionDeps: {
          executeStopHooks: mockExecuteStopHooks,
          isTeammate: () => false,
          getStopHookMessage: () => 'stop hook blocked',
        },
      },
    })

    const messages: Array<ReturnType<typeof import("../../src/query.js").query> extends AsyncGenerator<infer Event> ? Event : never> = []
    try {
      for await (const msg of q) {
        messages.push(msg)
      }
    } catch (err) {
      if (!isExpectedDrainAbort(err)) throw err
    }

    const userCancelMsg = messages.find(
      (m) =>
        m.type === 'user' &&
        Array.isArray(m.message?.content) &&
        (m.message.content[0] as { text?: string } | undefined)?.text === '[Request interrupted by user]',
    )
    expect(userCancelMsg).toBeDefined()
  }, 10_000)
})

describe('Query resume lifecycle', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs) {
      try { rmSync(dir, { recursive: true, force: true }) } catch {}
    }
    tempDirs.length = 0
  })

  test('query() with sessionId and existing JSONL — session loads messages', async () => {
    await withTempDir(async (dir) => {
      tempDirs.push(dir)
      const sid = randomUUID()
      const entries = createMinimalConversation(sid)
      createSessionJsonl(dir, sid, entries)

      const q = query({
        prompt: 'continue conversation',
        options: { cwd: dir, sessionId: sid },
      })
      expect(q.sessionId).toBe(sid)
      q.interrupt()
      await drainQuery(q)
    })
  })

  test('query() with continue:true and no prior sessions — creates fresh session', async () => {
    await withTempDir(async (dir) => {
      tempDirs.push(dir)
      const q = query({
        prompt: 'fresh start',
        options: { cwd: dir, continue: true },
      })
      expect(q.sessionId).toBeDefined()
      expect(UUID_REGEX.test(q.sessionId)).toBe(true)
      q.interrupt()
      await drainQuery(q)
    })
  })

  test('query() with fork:true — creates new sessionId', async () => {
    await withTempDir(async (dir) => {
      tempDirs.push(dir)
      const sid = randomUUID()
      const entries = createMinimalConversation(sid)
      createSessionJsonl(dir, sid, entries)

      const q = query({
        prompt: 'forked conversation',
        options: { cwd: dir, sessionId: sid, fork: true },
      })
      // Fork happens lazily during iteration. The first item is enough to
      // trigger session resolution without advancing into the API request.
      const iterator = q[Symbol.asyncIterator]()
      try {
        const first = await iterator.next()
        expect(first.done).toBe(false)
      } finally {
        q.interrupt()
        await iterator.return?.()
      }
      expect(q.sessionId).toBeDefined()
      expect(q.sessionId).not.toBe(sid)
    })
  }, 10_000)

  test('query() with resumeSessionAt — truncates at specified message', async () => {
    await withTempDir(async (dir) => {
      tempDirs.push(dir)
      const sid = randomUUID()
      const entries = createMultiTurnConversation(sid, 3)
      createSessionJsonl(dir, sid, entries)

      const secondAssistantUuid = entries[3].uuid as string

      const q = query({
        prompt: 'resume at message',
        options: { cwd: dir, sessionId: sid, resumeSessionAt: secondAssistantUuid },
      })
      expect(q.sessionId).toBe(sid)
      q.interrupt()
      await drainQuery(q)
    })
  })

  test('query() with resumeSessionAt pointing to invalid UUID — throws', async () => {
    await withTempDir(async (dir) => {
      tempDirs.push(dir)
      const sid = randomUUID()
      const entries = createMinimalConversation(sid)
      createSessionJsonl(dir, sid, entries)

      const fakeUuid = randomUUID()
      const q = query({
        prompt: 'bad resume point',
        options: { cwd: dir, sessionId: sid, resumeSessionAt: fakeUuid },
      })
      let caught = false
      try {
        for await (const _ of q) {
          // drain
        }
      } catch (err: unknown) {
        caught = true
        expect((err as Error).message).toContain('resumeSessionAt')
        expect((err as Error).message).toContain('not found')
      }
      expect(caught).toBe(true)
    })
  })
})
