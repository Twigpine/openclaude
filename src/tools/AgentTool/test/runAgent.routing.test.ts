import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import type { ToolUseContext } from '../../../Tool.js'
import { getDefaultAppState, type AppState } from '../../../state/AppStateStore.js'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import { createToolFixture } from '../../../test/toolFixtures.js'
import { asAgentId, asSessionId } from '../../../types/ids.js'
import { z } from 'zod/v4'
import { getSessionId, switchSession } from '../../../bootstrap/state.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import {
  createFileStateCacheWithSizeLimit,
  READ_FILE_STATE_CACHE_SIZE,
} from '../../../utils/fileStateCache.js'
import { createAssistantMessage, createUserMessage } from '../../../utils/messages.js'
import {
  resetSettingsCache,
} from '../../../utils/settings/settingsCache.js'
import * as config from '../../../utils/config.js'
import {
  getMatchingHooks,
  resetWorkspaceTrustDeniedReportCacheForTesting,
} from '../../../utils/hooks.js'
import { resetHooksConfigSnapshot } from '../../../utils/hooks/hooksConfigSnapshot.js'
import { getSessionHooks } from '../../../utils/hooks/sessionHooks.js'
import type { PreToolUseHookInput } from '../../../entrypoints/agentSdkTypes.js'
import { QueryLifecycleOperationTracker } from '../../../utils/queryLifecycle.js'
import type { SettingsJson } from '../../../utils/settings/types.js'
import type { AgentDefinition } from '../loadAgentsDir.js'
import type { runAgent as runAgentFn } from '../runAgent.js'

type ModelAllowlistModule = typeof import('../../../utils/model/modelAllowlist.js')
type SettingsModule = typeof import('../../../utils/settings/settings.js')

let actualModelAllowlistModule: ModelAllowlistModule | undefined
let actualSettingsModule: SettingsModule | undefined
let allowedModelsForTest: string[] | undefined
let settingsForTest: SettingsJson = {}

const routedSettings = {
  agentModels: {
    'deepseek-grunt': {
      base_url: 'https://api.deepseek.com/v1',
      api_key: 'sk-test',
    },
  },
  agentRouting: {
    'general-purpose': 'deepseek-grunt',
  },
}

describe('runAgent provider routing', () => {
  beforeEach(async () => {
    await acquireSharedMutationLock('tools/AgentTool/runAgent.routing.test.ts')
    resetSettingsCache()
    actualSettingsModule ??= {
      ...await import(
        `../../../utils/settings/settings.ts?runAgentRoutingSettingsActual=${Date.now()}-${Math.random()}`
      ),
    }
    settingsForTest = {}
    mock.module('../../../utils/settings/settings.js', () => ({
      ...actualSettingsModule!,
      getInitialSettings: () => settingsForTest,
      getSettings_DEPRECATED: () => settingsForTest,
    }))
    actualModelAllowlistModule ??= await import(
      `../../../utils/model/modelAllowlist.ts?runAgentRoutingActual=${Date.now()}-${Math.random()}`
    )
    allowedModelsForTest = undefined
    mock.module('../../../utils/model/modelAllowlist.js', () => ({
      ...actualModelAllowlistModule!,
      isModelAllowed: (model: string) =>
        allowedModelsForTest === undefined ||
        allowedModelsForTest.includes(model),
    }))
  })

  afterEach(() => {
    try {
      mock.restore()
      resetSettingsCache()
      allowedModelsForTest = undefined
      settingsForTest = {}
      if (actualSettingsModule) {
        mock.module('../../../utils/settings/settings.js', () => actualSettingsModule!)
      }
      if (actualModelAllowlistModule) {
        mock.module('../../../utils/model/modelAllowlist.js', () => actualModelAllowlistModule!)
      }
    } finally {
      releaseSharedMutationLock()
    }
  })

  test('passes configured provider override into the child context', async () => {
    settingsForTest = routedSettings
    const parentContext = createToolUseContext('parent-model')
    const stop = new Error('stop after cache-safe params')
    let capturedContext: ToolUseContext | undefined
    const runAgent = await importRunAgent()

    const generator = runAgent({
      agentDefinition: createAgentDefinition(),
      promptMessages: [createUserMessage({ content: 'inspect this' })],
      toolUseContext: parentContext,
      canUseTool: async () => ({ behavior: 'allow' }),
      isAsync: false,
      querySource: 'agent:builtin:general-purpose',
      availableTools: [],
      onCacheSafeParams: params => {
        capturedContext = params.toolUseContext
        throw stop
      },
    })

    await expect(generator.next()).rejects.toBe(stop)

    expect(capturedContext?.options.mainLoopModel).toBe('deepseek-grunt')
    expect(capturedContext?.options.providerOverride).toEqual({
      model: 'deepseek-grunt',
      baseURL: 'https://api.deepseek.com/v1',
      apiKey: 'sk-test',
    })
    expect(capturedContext?.getAppState().mainLoopModel).toBe('deepseek-grunt')
    expect(capturedContext?.getAppState().mainLoopModelForSession).toBe(
      'deepseek-grunt',
    )
    expect(parentContext.options.mainLoopModel).toBe('parent-model')
    expect(parentContext.options.providerOverride).toBeUndefined()
    expect(parentContext.getAppState().mainLoopModel).toBe('parent-model')
  })

  test.each([false, true])('matches the REPL Agent binding to the direct child grant with wildcard %s', async wildcard => {
    const restoreEnv = snapshotEnv(['OPENCLAUDE_SIMPLE'], { clear: true })
    try {
      const { AgentTool } = await import('../AgentTool.js')
      const { REPLTool } = await import('../../REPLTool/REPLTool.js')
      const runAgent = await importRunAgent()
      const stop = new Error('stop after capturing child context')
      let childContext: ToolUseContext | undefined
      const iterator = runAgent({
        agentDefinition: {
          ...createAgentDefinition(),
          tools: wildcard ? ['*'] : ['REPL', 'Agent'],
        },
        promptMessages: [createUserMessage({ content: 'inspect tool bindings' })],
        toolUseContext: createToolUseContext('parent-model'),
        canUseTool: async () => ({ behavior: 'allow' }),
        isAsync: false,
        querySource: 'agent:builtin:general-purpose',
        availableTools: [AgentTool, REPLTool],
        onCacheSafeParams: params => {
          childContext = params.toolUseContext
          throw stop
        },
      })

      await expect(iterator.next()).rejects.toBe(stop)
      if (!childContext) throw new Error('Expected the resolved child context')
      expect(childContext.options.tools).toContain(REPLTool)
      expect(childContext.options.tools.includes(AgentTool)).toBe(wildcard)
      const result = await REPLTool.call(
        { code: 'return typeof Agent' },
        childContext,
        async () => ({ behavior: 'allow' }),
        createAssistantMessage({ content: [] }),
        undefined,
      )
      expect(result.data).toMatchObject({
        status: 'completed',
        result: wildcard ? 'function' : 'undefined',
      })
    } finally {
      restoreEnv()
    }
  })

  test.each([
    ['direct Read', ['Read'], ['Read'], ['Read'], undefined, true, false],
    ['wildcard', ['*'], ['Read'], ['REPL'], ['Read'], true, false],
    ['empty parent grant', ['*'], [], ['REPL'], [], true, false],
    ['narrower child grant', ['REPL', 'Write'], ['Read'], ['REPL'], [], true, false],
    ['direct Write outside the parent grant', ['Write'], ['Read'], [], undefined, true, false],
    ['nested direct Read', ['Read'], ['Read'], ['Read'], undefined, false, false],
    ['nested direct Write outside the parent grant', ['Write'], ['Read'], [], undefined, false, false],
    ['nested direct Read denied by policy', ['Read'], ['Read'], [], undefined, false, true],
  ] as const)('resolves the foreground fork tool grant for %s', async (
    _name, childGrant, parentGrant, expectedTools, expectedPrimitives,
    hasRefresh, denyRead,
  ) => {
    const { REPLTool } = await import('../../REPLTool/REPLTool.js')
    const { getForkedCommandToolPool } = await import('../runAgent.js')
    const read = createToolFixture(z.object({}), { name: 'Read' })
    const write = createToolFixture(z.object({}), { name: 'Write' })
    const refreshTools = mock(() => ({ tools: [read, write] }))
    const parent = createToolUseContext('parent-model')
    parent.options.tools = [REPLTool]
    if (hasRefresh) parent.options.refreshTools = refreshTools
    parent.options.replPrimitiveToolNames = parentGrant
    if (denyRead) {
      const state = parent.getAppState()
      parent.getAppState = () => ({
        ...state,
        toolPermissionContext: {
          ...state.toolPermissionContext,
          alwaysDenyRules: { session: ['Read'] },
        },
      })
    }
    const agentDefinition = { ...createAgentDefinition(), tools: [...childGrant] }
    const runAgent = await importRunAgent()
    const stop = new Error('stop after capturing child context')
    let childOptions: ToolUseContext['options'] | undefined
    const iterator = runAgent({
      agentDefinition,
      promptMessages: [createUserMessage({ content: 'Inspect the selected tool pool' })],
      toolUseContext: parent,
      canUseTool: async () => ({ behavior: 'allow' }),
      isAsync: false,
      querySource: 'agent:custom',
      ...getForkedCommandToolPool(agentDefinition, parent),
      onCacheSafeParams: params => {
        childOptions = params.toolUseContext.options
        throw stop
      },
    })

    await expect(iterator.next()).rejects.toBe(stop)
    expect(childOptions?.tools.map(tool => tool.name)).toEqual([...expectedTools])
    expect(childOptions?.replPrimitiveToolNames).toEqual(expectedPrimitives)
    if (hasRefresh && expectedTools[0] !== 'REPL') {
      expect(refreshTools).toHaveBeenCalledWith({ forceDirectToolInventory: true })
    } else {
      expect(refreshTools).not.toHaveBeenCalled()
    }
  })

  test('rejects disallowed routed models before building child context', async () => {
    settingsForTest = {
      ...routedSettings,
      availableModels: ['parent-model'],
    }
    allowedModelsForTest = ['parent-model']

    const runAgent = await importRunAgent()
    const generator = runAgent({
      agentDefinition: createAgentDefinition(),
      promptMessages: [createUserMessage({ content: 'inspect this' })],
      toolUseContext: createToolUseContext('parent-model'),
      canUseTool: async () => ({ behavior: 'allow' }),
      isAsync: false,
      querySource: 'agent:builtin:general-purpose',
      availableTools: [],
    })

    await expect(generator.next()).rejects.toThrow(
      "Model 'deepseek-grunt' is not available. Your organization restricts model selection.",
    )
  })

  test('does not recheck non-routed alias resolutions', async () => {
    settingsForTest = {
      ...routedSettings,
      agentRouting: {},
      availableModels: ['haiku'],
    }
    allowedModelsForTest = ['haiku']

    const parentContext = createToolUseContext('parent-model')
    const stop = new Error('stop after cache-safe params')
    let capturedContext: ToolUseContext | undefined
    const runAgent = await importRunAgent()

    const generator = runAgent({
      agentDefinition: createAgentDefinition(),
      promptMessages: [createUserMessage({ content: 'inspect this' })],
      toolUseContext: parentContext,
      canUseTool: async () => ({ behavior: 'allow' }),
      isAsync: false,
      querySource: 'agent:builtin:general-purpose',
      availableTools: [],
      model: 'haiku',
      onCacheSafeParams: params => {
        capturedContext = params.toolUseContext
        throw stop
      },
    })

    await expect(generator.next()).rejects.toBe(stop)
    expect(capturedContext?.options.providerOverride).toBeUndefined()
  })

  test('preserves query lifecycle tracking for synchronous child contexts', async () => {
    const queryLifecycle = new QueryLifecycleOperationTracker()
    const parentContext = createToolUseContext('parent-model', queryLifecycle)
    const stop = new Error('stop after cache-safe params')
    let capturedContext: ToolUseContext | undefined
    const runAgent = await importRunAgent()

    const generator = runAgent({
      agentDefinition: createAgentDefinition(),
      promptMessages: [createUserMessage({ content: 'inspect this' })],
      toolUseContext: parentContext,
      canUseTool: async () => ({ behavior: 'allow' }),
      isAsync: false,
      querySource: 'agent:builtin:general-purpose',
      availableTools: [],
      onCacheSafeParams: params => {
        capturedContext = params.toolUseContext
        throw stop
      },
    })

    await expect(generator.next()).rejects.toBe(stop)

    expect(capturedContext?.queryLifecycle).toBe(queryLifecycle)
    capturedContext?.queryLifecycle?.startToolUse({
      toolUseId: 'child-tool-use',
      toolName: 'Read',
      startedAt: 1,
    })
    expect(queryLifecycle.snapshot().toolUses).toEqual([
      {
        toolUseId: 'child-tool-use',
        toolName: 'Read',
        startedAt: 1,
      },
    ])
  })

  test('keeps query lifecycle tracking out of asynchronous child contexts', async () => {
    const queryLifecycle = new QueryLifecycleOperationTracker()
    const parentContext = createToolUseContext('parent-model', queryLifecycle)
    const stop = new Error('stop after cache-safe params')
    let capturedContext: ToolUseContext | undefined
    const runAgent = await importRunAgent()

    const generator = runAgent({
      agentDefinition: createAgentDefinition(),
      promptMessages: [createUserMessage({ content: 'inspect this' })],
      toolUseContext: parentContext,
      canUseTool: async () => ({ behavior: 'allow' }),
      isAsync: true,
      querySource: 'agent:builtin:general-purpose',
      availableTools: [],
      onCacheSafeParams: params => {
        capturedContext = params.toolUseContext
        throw stop
      },
    })

    await expect(generator.next()).rejects.toBe(stop)

    expect(capturedContext?.queryLifecycle).toBeUndefined()
    expect(queryLifecycle.snapshot()).toEqual({ apiCalls: [], toolUses: [] })
  })

  test('keeps root dontAsk authoritative over an async agent mode', async () => {
    const runAgent = await importRunAgent()
    for (const permissionMode of [
      'acceptEdits',
      'bubble',
      'bypassPermissions',
    ] as const) {
      const parentContext = createToolUseContext('parent-model')
      const parentState = parentContext.getAppState()
      parentContext.getAppState = () => ({
        ...parentState,
        toolPermissionContext: {
          ...parentState.toolPermissionContext,
          mode: 'dontAsk',
        },
      })
      const stop = new Error(`stop after ${permissionMode}`)
      let capturedContext: ToolUseContext | undefined
      const generator = runAgent({
        agentDefinition: {
          ...createAgentDefinition(),
          permissionMode,
        },
        promptMessages: [createUserMessage({ content: 'inspect this' })],
        toolUseContext: parentContext,
        canUseTool: async () => ({ behavior: 'allow' }),
        isAsync: true,
        querySource: 'agent:builtin:general-purpose',
        availableTools: [],
        onCacheSafeParams: params => {
          capturedContext = params.toolUseContext
          throw stop
        },
      })

      await expect(generator.next()).rejects.toBe(stop)
      expect(
        capturedContext?.getAppState().toolPermissionContext
          .shouldAvoidPermissionPrompts,
      ).toBe(true)
      expect(capturedContext?.getAppState().toolPermissionContext.mode).toBe(
        'dontAsk',
      )
    }
  })

  test('keeps root dontAsk authoritative through a nested agent context', async () => {
    const parentContext = createToolUseContext('parent-model')
    const transformedState = parentContext.getAppState()
    const rootState = {
      ...transformedState,
      toolPermissionContext: {
        ...transformedState.toolPermissionContext,
        mode: 'dontAsk' as const,
      },
    }
    parentContext.getRootAppState = () => rootState
    parentContext.options.permissionSessionId = asSessionId('session-a')
    const stop = new Error('stop after cache-safe params')
    let capturedContext: ToolUseContext | undefined
    const runAgent = await importRunAgent()

    const generator = runAgent({
      agentDefinition: {
        ...createAgentDefinition(),
        permissionMode: 'acceptEdits',
      },
      promptMessages: [createUserMessage({ content: 'inspect this' })],
      toolUseContext: parentContext,
      canUseTool: async () => ({ behavior: 'allow' }),
      isAsync: true,
      querySource: 'agent:builtin:general-purpose',
      availableTools: [],
      onCacheSafeParams: params => {
        capturedContext = params.toolUseContext
        throw stop
      },
    })

    await expect(generator.next()).rejects.toBe(stop)
    expect(
      capturedContext?.getAppState().toolPermissionContext
        .shouldAvoidPermissionPrompts,
    ).toBe(true)
    expect(capturedContext?.getAppState().toolPermissionContext.mode).toBe(
      'dontAsk',
    )
    expect(capturedContext?.options.permissionSessionId).toBe(
      asSessionId('session-a'),
    )
  })

  test('keeps the origin permission state after the active session switches', async () => {
    const originSessionId = getSessionId()
    const parentContext = createToolUseContext('parent-model')
    parentContext.options.permissionSessionId = originSessionId
    const initialState = parentContext.getAppState()
    const originState = {
      ...initialState,
      toolPermissionContext: {
        ...initialState.toolPermissionContext,
        mode: 'dontAsk' as const,
      },
    }
    let liveState: AppState = originState
    parentContext.getAppState = () => liveState
    const stop = new Error('stop after cache-safe params')
    let capturedContext: ToolUseContext | undefined
    const runAgent = await importRunAgent()

    try {
      const generator = runAgent({
        agentDefinition: createAgentDefinition(),
        promptMessages: [createUserMessage({ content: 'inspect this' })],
        toolUseContext: parentContext,
        canUseTool: async () => ({ behavior: 'allow' }),
        isAsync: true,
        querySource: 'agent:builtin:general-purpose',
        availableTools: [],
        onCacheSafeParams: params => {
          capturedContext = params.toolUseContext
          throw stop
        },
      })

      await expect(generator.next()).rejects.toBe(stop)
      switchSession(asSessionId('session-b'))
      liveState = {
        ...originState,
        toolPermissionContext: {
          ...originState.toolPermissionContext,
          mode: 'fullAccess',
        },
      }

      expect(capturedContext?.getAppState().toolPermissionContext.mode).toBe(
        'dontAsk',
      )
      expect(
        capturedContext?.getRootAppState?.().toolPermissionContext.mode,
      ).toBe('dontAsk')
    } finally {
      switchSession(originSessionId)
    }
  })

  test('seeds a delayed run from the captured origin permission state', async () => {
    const originSessionId = getSessionId()
    const parentContext = createToolUseContext('parent-model')
    parentContext.options.permissionSessionId = originSessionId
    const baseState = parentContext.getAppState()
    const originAppState: AppState = {
      ...baseState,
      toolPermissionContext: {
        ...baseState.toolPermissionContext,
        mode: 'default',
      },
    }
    const originRootState: AppState = {
      ...originAppState,
      toolPermissionContext: {
        ...originAppState.toolPermissionContext,
        mode: 'dontAsk',
      },
    }
    let liveAppState = originAppState
    let liveRootState = originRootState
    parentContext.getAppState = () => liveAppState
    parentContext.getRootAppState = () => liveRootState
    const permissionSessionState = {
      appState: liveAppState,
      rootAppState: liveRootState,
    }
    const stop = new Error('stop after cache-safe params')
    let capturedContext: ToolUseContext | undefined
    const runAgent = await importRunAgent()

    try {
      const generator = runAgent({
        agentDefinition: createAgentDefinition(),
        promptMessages: [createUserMessage({ content: 'inspect this' })],
        toolUseContext: parentContext,
        canUseTool: async () => ({ behavior: 'allow' }),
        isAsync: true,
        querySource: 'agent:builtin:general-purpose',
        availableTools: [],
        permissionSessionState,
        onCacheSafeParams: params => {
          capturedContext = params.toolUseContext
          throw stop
        },
      })

      switchSession(asSessionId('session-b'))
      liveAppState = {
        ...originAppState,
        toolPermissionContext: {
          ...originAppState.toolPermissionContext,
          mode: 'fullAccess',
        },
      }
      liveRootState = liveAppState

      await expect(generator.next()).rejects.toBe(stop)
      expect(capturedContext?.getAppState().toolPermissionContext.mode).toBe(
        'dontAsk',
      )
      expect(
        capturedContext?.getRootAppState?.().toolPermissionContext.mode,
      ).toBe('dontAsk')

      switchSession(originSessionId)
      liveAppState = {
        ...originAppState,
        toolPermissionContext: {
          ...originAppState.toolPermissionContext,
          mode: 'acceptEdits',
        },
      }
      liveRootState = liveAppState
      expect(capturedContext?.getAppState().toolPermissionContext.mode).toBe(
        'acceptEdits',
      )
      expect(
        capturedContext?.getRootAppState?.().toolPermissionContext.mode,
      ).toBe('acceptEdits')
    } finally {
      switchSession(originSessionId)
    }
  })

  test('repository agent frontmatter hooks carry project source and are trust-gated through runAgent', async () => {
    const trust = spyOn(config, 'checkHasTrustDialogAccepted').mockReturnValue(
      false,
    )
    resetHooksConfigSnapshot()
    resetWorkspaceTrustDeniedReportCacheForTesting()
    const agentId = asAgentId('project-agent-hook-trust')
    const baseContext = createToolUseContext('parent-model')
    let appState: AppState = {
      ...getDefaultAppState(),
      mainLoopModel: 'parent-model',
      mainLoopModelForSession: 'parent-model',
    }
    const setAppState = (updater: (prev: AppState) => AppState) => {
      appState = updater(appState)
    }
    const parentContext = {
      ...baseContext,
      getAppState: () => appState,
      setAppState,
      setAppStateForTasks: setAppState,
    } as ToolUseContext
    const projectAgent = {
      ...createAgentDefinition(),
      agentType: 'project-agent',
      source: 'projectSettings',
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [{ type: 'command', command: 'project-agent-hook' }],
          },
        ],
      },
    } as AgentDefinition
    const input: PreToolUseHookInput = {
      session_id: getSessionId(),
      transcript_path: '',
      cwd: process.cwd(),
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'echo hi' },
      tool_use_id: 'toolu_agent_hook_trust',
    }
    const hookCount = (
      matches: Awaited<ReturnType<typeof getMatchingHooks>>,
    ) =>
      matches.filter(
        match =>
          match.hook.type === 'command' &&
          match.hook.command === 'project-agent-hook',
      ).length
    const stop = new Error('stop after hook registration')
    const runAgent = await importRunAgent()
    try {
      const generator = runAgent({
        agentDefinition: projectAgent,
        promptMessages: [createUserMessage({ content: 'inspect hooks' })],
        toolUseContext: parentContext,
        canUseTool: async () => ({ behavior: 'allow' }),
        isAsync: false,
        querySource: 'agent:builtin:general-purpose',
        availableTools: [],
        override: { agentId },
        onCacheSafeParams: () => {
          throw stop
        },
      })

      await expect(generator.next()).rejects.toBe(stop)
      const registered = getSessionHooks(
        appState,
        agentId,
        'PreToolUse',
      ).get('PreToolUse')
      expect(registered?.some(m => m.source === 'projectSettings')).toBe(true)

      expect(
        hookCount(
          await getMatchingHooks(appState, agentId, 'PreToolUse', input),
        ),
      ).toBe(0)

      trust.mockReturnValue(true)
      expect(
        hookCount(
          await getMatchingHooks(appState, agentId, 'PreToolUse', input),
        ),
      ).toBe(1)
    } finally {
      trust.mockRestore()
      resetHooksConfigSnapshot()
      resetWorkspaceTrustDeniedReportCacheForTesting()
    }
  })
})

function createAgentDefinition(): AgentDefinition {
  return {
    agentType: 'general-purpose',
    color: 'blue',
    source: 'built-in',
    whenToUse: 'general work',
    getSystemPrompt: () => 'You are a subagent.',
  } as unknown as AgentDefinition
}

async function importRunAgent(): Promise<typeof runAgentFn> {
  const stamp = `${Date.now()}-${Math.random()}`
  const module = await import(`../runAgent.ts?runAgentRouting=${stamp}`)
  return module.runAgent
}

function createToolUseContext(
  mainLoopModel: string,
  queryLifecycle?: QueryLifecycleOperationTracker,
): ToolUseContext {
  const appState = {
    mainLoopModel,
    mainLoopModelForSession: mainLoopModel,
    toolPermissionContext: {
      mode: 'default',
      additionalWorkingDirectories: new Map<string, string>(),
      alwaysAllowRules: {},
      alwaysDenyRules: {},
      alwaysAskRules: {},
    },
    mcp: {
      clients: [],
      tools: [],
    },
    todos: {},
  }

  return {
    options: {
      commands: [],
      debug: false,
      mainLoopModel,
      tools: [],
      verbose: false,
      thinkingConfig: { type: 'disabled' },
      mcpClients: [],
      mcpResources: {},
      isNonInteractiveSession: false,
      agentDefinitions: {
        activeAgents: [],
        allAgents: [],
      },
    },
    abortController: new AbortController(),
    ...(queryLifecycle ? { queryLifecycle } : {}),
    readFileState: createFileStateCacheWithSizeLimit(
      READ_FILE_STATE_CACHE_SIZE,
    ),
    messages: [],
    getAppState: () => appState,
    setAppState: () => {},
    setInProgressToolUseIDs: () => {},
    setResponseLength: () => {},
    updateFileHistoryState: () => {},
    updateAttributionState: () => {},
  } as unknown as ToolUseContext
}
