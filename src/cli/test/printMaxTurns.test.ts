import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'

import { snapshotEnv } from '../../test/envSnapshot.js'
import type { TaskState } from '../../tasks/types.js'
import { enqueue } from '../../utils/messageQueueManager.js'
import * as sleepModule from '../../utils/sleep.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
import { settingsChangeDetector } from '../../utils/settings/changeDetector.js'
import type { Command } from '../../commands.js'
import type { SDKMessage } from '../../entrypoints/agentSdkTypes.js'
import * as queryEngineModule from '../../QueryEngine.js'
import * as queryModule from '../../query.js'
import { type QueryParams } from '../../query.js'
import type { QueryDeps } from '../../query/deps.js'
import { getDefaultAppState, type AppState } from '../../state/AppStateStore.js'
import type { Tools } from '../../Tool.js'
import {
  createAssistantMessage,
  createUserMessage,
} from '../../utils/messages.js'
import * as processModule from '../../utils/process.js'
import * as shutdownModule from '../../utils/gracefulShutdown.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import { parseMaxTurnsCli, resolveReplMaxTurns } from '../../utils/replMaxTurns.js'
import {
  clearAllAsyncHooks,
  registerPendingAsyncHook,
} from '../../utils/hooks/AsyncHookRegistry.js'
import { TaskOutput } from '../../utils/task/TaskOutput.js'
import { runHeadless } from '.././print.js'

function makeHeadlessQueryParams(maxTurns: number | undefined): QueryParams {
  return {
    messages: [createUserMessage({ content: 'headless prompt' })],
    systemPrompt: asSystemPrompt([]),
    userContext: {},
    systemContext: {},
    canUseTool: async () => ({ behavior: 'allow' }),
    maxTurns,
    querySource: 'sdk',
    toolUseContext: {
      abortController: new AbortController(),
      agentId: 'agent-test',
      getAppState: () => ({
        fastMode: false,
        mcp: { tools: [], clients: [] },
        toolPermissionContext: {
          mode: 'default',
          additionalWorkingDirectories: new Map(),
          alwaysAllowRules: {},
          alwaysDenyRules: {},
          alwaysAskRules: {},
          isBypassPermissionsModeAvailable: false,
        },
        sessionHooks: new Map(),
        mainLoopModel: 'gpt-4o',
        effortValue: undefined,
        advisorModel: undefined,
      }),
      options: {
        commands: [],
        debug: false,
        thinkingConfig: { type: 'disabled' },
        tools: [],
        verbose: false,
        mcpClients: [],
        mcpResources: {},
        isNonInteractiveSession: true,
        agentDefinitions: { activeAgents: [], allAgents: [] },
        appendSystemPrompt: undefined,
        providerOverride: undefined,
        mainLoopModel: 'gpt-4o',
      },
      addNotification: () => {},
      messages: [],
      setInProgressToolUseIDs: () => {},
      setResponseLength: () => {},
      updateAttributionState: () => {},
    } as unknown as QueryParams['toolUseContext'],
    deps: {
      callModel: async function* () {
        yield createAssistantMessage({ content: 'done' })
      },
      microcompact: async messages => ({ messages }),
      autocompact: async () => ({
        compactionResult: null,
        consecutiveFailures: undefined,
      }),
      uuid: () => '00000000-0000-4000-8000-000000000000',
    } as unknown as QueryDeps,
  }
}

function createHeadlessSuccessResult(): SDKMessage {
  return {
    type: 'result',
    subtype: 'success',
    duration_ms: 0,
    duration_api_ms: 0,
    is_error: false,
    num_turns: 1,
    result: 'done',
    stop_reason: 'end_turn',
    total_cost_usd: 0,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
    modelUsage: {},
    permission_denials: [],
    uuid: '00000000-0000-4000-8000-000000000001',
    session_id: 'test-session',
  }
}

function createHeadlessRunOptions(maxTurns: number | undefined) {
  return {
    continue: undefined,
    resume: undefined,
    fromPr: undefined,
    resumeSessionAt: undefined,
    verbose: false,
    outputFormat: 'text',
    jsonSchema: undefined,
    permissionPromptToolName: undefined,
    allowedTools: undefined,
    thinkingConfig: { type: 'disabled' as const },
    maxTurns,
    maxBudgetUsd: undefined,
    taskBudget: undefined,
    systemPrompt: undefined,
    appendSystemPrompt: undefined,
    userSpecifiedModel: undefined,
    fallbackModel: undefined,
    teleport: undefined,
    sdkUrl: undefined,
    replayUserMessages: undefined,
    includePartialMessages: undefined,
    forkSession: undefined,
    rewindFiles: undefined,
    enableAuthStatus: undefined,
    agent: undefined,
    workload: undefined,
  }
}

describe('headless --print max-turns', () => {
  const savedSimple = process.env.OPENCLAUDE_SIMPLE

  afterEach(() => {
    if (savedSimple === undefined) {
      delete process.env.OPENCLAUDE_SIMPLE
    } else {
      process.env.OPENCLAUDE_SIMPLE = savedSimple
    }
  })

  test('forwards parsed --max-turns 0 into query params without interactive resolution', async () => {
    const headlessMaxTurns = parseMaxTurnsCli('0')
    expect(headlessMaxTurns).toBe(0)
    expect(resolveReplMaxTurns(headlessMaxTurns)).toBeUndefined()

    const querySpy = spyOn(queryModule, 'query')
    const params = makeHeadlessQueryParams(headlessMaxTurns)

    const generator = queryModule.query(params)
    let terminal
    while (true) {
      const next = await generator.next()
      if (next.done) {
        terminal = next.value
        break
      }
    }

    expect(querySpy.mock.calls[0]?.[0]?.maxTurns).toBe(0)
    expect(terminal?.reason).toBe('completed')
    querySpy.mockRestore()
  })

  test('forwards maxTurns 0 through runHeadless into ask()', async () => {
    await acquireSharedMutationLock('cli/printMaxTurns.test.ts')
    try {
      const unsubscribes: Array<() => void> = []
      const realSubscribe = settingsChangeDetector.subscribe
      const subscribeSpy = spyOn(settingsChangeDetector, 'subscribe').mockImplementation(
        listener => {
          const unsubscribe = realSubscribe(listener)
          unsubscribes.push(unsubscribe)
          return unsubscribe
        },
      )
      process.env.OPENCLAUDE_SIMPLE = '1'

      const shutdownSpy = spyOn(shutdownModule, 'gracefulShutdownSync').mockImplementation(() => {})
      const stdoutSpy = spyOn(processModule, 'writeToStdout').mockImplementation(
        () => {},
      )
      const askSpy = spyOn(queryEngineModule, 'ask').mockImplementation(
        async function* () {
          yield createHeadlessSuccessResult()
        },
      )

      let state = getDefaultAppState()
      const getAppState = () => state
      const setAppState = (update: (previous: AppState) => AppState) => {
        state = update(state)
      }

      let runPromise: Promise<void> | undefined
      try {
        runPromise = runHeadless(
          'headless prompt',
          getAppState,
          setAppState,
          [] as Command[],
          [] as Tools,
          {},
          [],
          createHeadlessRunOptions(0),
        )

        await runPromise
        expect(askSpy.mock.calls[0]?.[0]?.maxTurns).toBe(0)
        expect(shutdownSpy).toHaveBeenCalledWith(0)
      } finally {
        await runPromise?.catch(() => {})
        for (const unsubscribe of unsubscribes) unsubscribe()
        subscribeSpy.mockRestore()
        askSpy.mockRestore()
        stdoutSpy.mockRestore()
        shutdownSpy.mockRestore()
      }
    } finally {
      releaseSharedMutationLock()
    }
  })
})

test.each([
  ['open input', 3],
  ['local_agent', 3],
  ['in_process_teammate', 3],
  ['task-notification', 2],
  ['quiet monitor', 1],
] as const)(
  'runHeadless waits for shell grace and settlement (%s)',
  async (scenario, expectedPolls) => {
    await acquireSharedMutationLock('cli/printMaxTurns.test.ts')
    const restoreEnv = snapshotEnv(['OPENCLAUDE_SIMPLE', 'OPENCLAUDE_PRINT_BACKGROUND_SHELL_WAIT_MS'])
    process.env.OPENCLAUDE_SIMPLE = '1'
    process.env.OPENCLAUDE_PRINT_BACKGROUND_SHELL_WAIT_MS = '1000'
    const input = Promise.withResolvers<void>()
    async function* stream() {
      yield JSON.stringify({ type: 'user', message: { role: 'user', content: 'start' } }) + '\n'
      await input.promise
    }

    const events: string[] = []
    let polls = 0
    const shell = {
      id: 'shell', type: 'local_bash', status: 'running', isBackgrounded: true,
      kind: scenario === 'quiet monitor' ? 'monitor' : 'bash',
      shellCommand: {
        // killTask awaits this promise before resolving, so the mock moves
        // the settle work (which the print loop awaits) into kill().
        async kill() {
          events.push('kill')
          await new Promise<void>(resolve => setImmediate(resolve))
          events.push('settle')
          input.resolve()
          state = { ...state, tasks: {} }
        },
        cleanup() {},
      },
    } as unknown as TaskState
    const tasks: Record<string, TaskState> = { shell }
    if (scenario === 'local_agent' || scenario === 'in_process_teammate') {
      tasks.worker = { id: 'worker', type: scenario, status: 'running', isIdle: false } as TaskState
    }
    let state: AppState = { ...getDefaultAppState(), tasks }
    const subscribe = spyOn(settingsChangeDetector, 'subscribe').mockReturnValue(() => {})
    const shutdown = spyOn(shutdownModule, 'gracefulShutdownSync').mockImplementation(() => {
      events.push('shutdown')
    })
    const stdout = spyOn(processModule, 'writeToStdout').mockImplementation(() => {})
    const ask = spyOn(queryEngineModule, 'ask').mockImplementation(async function* () {
      yield createHeadlessSuccessResult()
    })
    const sleep = spyOn(sleepModule, 'sleep').mockImplementation(async ms => {
      // The settlement timeout must not win before the asynchronous callback.
      if (ms === 3000) return new Promise<void>(() => {})
      if (ms !== 100) return
      // Each poll simulates a full grace period. Keep the blocker for two
      // polls, or drain a notification between the first two shell-only polls.
      polls++
      setSystemTime(Date.now() + 1000)
      if (polls === 1 && scenario === 'task-notification') {
        enqueue({ mode: 'task-notification', value: 'build finished' })
      }
      if (polls === 2) {
        input.resolve()
        const worker = state.tasks.worker
        state = {
          ...state,
          tasks: worker?.type === 'in_process_teammate'
            ? { shell, worker: { ...worker, isIdle: true } }
            : { shell },
        }
        await new Promise<void>(resolve => setImmediate(resolve))
      }
      if (polls > 4) state = { ...state, tasks: {} }
    })
    try {
      if (scenario === 'open input') {
        registerPendingAsyncHook({
          processId: 'pending-hook',
          hookId: 'pending-hook',
          hookName: 'pending-hook',
          hookEvent: 'Stop',
          command: 'pending-hook',
          asyncResponse: { async: true },
          shellCommand: {
            taskOutput: new TaskOutput('pending-hook', null),
            background: () => false,
            result: Promise.resolve({ code: 137, stdout: '', stderr: '', interrupted: true }),
            status: 'backgrounded',
            async kill() {
              await new Promise<void>(resolve => setImmediate(resolve))
              events.push('hook settled')
            },
            cleanup() { events.push('hook cleanup') },
          },
        })
      }
      await runHeadless(
        scenario === 'open input' ? stream() : 'start',
        () => state,
        update => { state = update(state) },
        [], [], {}, [], createHeadlessRunOptions(undefined),
      )
      expect(ask).toHaveBeenCalledTimes(scenario === 'task-notification' ? 2 : 1)
      expect(polls).toBe(expectedPolls)
      expect(events).toEqual([
        'kill', 'settle',
        ...(scenario === 'open input' ? ['hook settled', 'hook cleanup'] : []),
        'shutdown',
      ])
      expect(shutdown).toHaveBeenCalledWith(0)
    } finally {
      input.resolve()
      if (scenario === 'open input') clearAllAsyncHooks()
      sleep.mockRestore()
      ask.mockRestore()
      stdout.mockRestore()
      shutdown.mockRestore()
      subscribe.mockRestore()
      setSystemTime()
      restoreEnv()
      releaseSharedMutationLock()
    }
  },
)
