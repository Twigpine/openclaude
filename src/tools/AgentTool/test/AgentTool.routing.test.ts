import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { ToolUseContext } from '../../../Tool.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import {
  createFileStateCacheWithSizeLimit,
  READ_FILE_STATE_CACHE_SIZE,
} from '../../../utils/fileStateCache.js'
import {
  resetSettingsCache,
} from '../../../utils/settings/settingsCache.js'
import type { SettingsJson } from '../../../utils/settings/types.js'
import {
  getReplModeConversationOverride,
  isReplModeEligibleForSession,
  setReplModeEnabledForSession,
  setReplModeForConversation,
} from '../../REPLTool/constants.js'
import type { AgentDefinition } from '.././loadAgentsDir.js'

type PromptsModule = typeof import('../../../constants/prompts.js')
type RunAgentModule = typeof import('.././runAgent.js')
type AgentToolModule = typeof import('.././AgentTool.js')
type SettingsModule = typeof import('../../../utils/settings/settings.js')

let actualPromptsModule: PromptsModule | undefined
let actualRunAgentModule: RunAgentModule | undefined
let actualSettingsModule: SettingsModule | undefined
let settingsForTest: SettingsJson = {}

beforeEach(async () => {
  await acquireSharedMutationLock('tools/AgentTool/AgentTool.routing.test.ts')
  resetSettingsCache()
  actualSettingsModule ??= await import(
    `../../../utils/settings/settings.ts?agentToolRoutingSettingsActual=${Date.now()}-${Math.random()}`
  )
  settingsForTest = {}
  mock.module('../../../utils/settings/settings.js', () => ({
    ...actualSettingsModule!,
    getInitialSettings: () => settingsForTest,
    getSettings_DEPRECATED: () => settingsForTest,
  }))
})

afterEach(() => {
  try {
    mock.restore()
    if (actualPromptsModule) {
      mock.module('../../../constants/prompts.js', () => actualPromptsModule!)
    }
    if (actualRunAgentModule) {
      mock.module('.././runAgent.js', () => actualRunAgentModule!)
    }
    if (actualSettingsModule) {
      mock.module('../../../utils/settings/settings.js', () => actualSettingsModule!)
    }
    resetSettingsCache()
    settingsForTest = {}
  } finally {
    releaseSharedMutationLock()
  }
})

test('normal subagent prompt metadata uses routed effective model', async () => {
  settingsForTest = {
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

  const { AgentTool, promptModels, getRunAgentParams } =
    await importAgentToolWithRoutingMocks()

  await AgentTool.call(
    {
      description: 'Inspect implementation',
      prompt: 'Find the bug',
    },
    createToolUseContext('parent-model', [createAgentDefinition()]),
    mock(async () => ({ behavior: 'allow' })) as never,
    { requestId: 'req-1' } as never,
  )

  expect(promptModels).toContain('deepseek-grunt')
  expect(getRunAgentParams()?.override?.systemPrompt).toContain(
    'enhanced-for:deepseek-grunt',
  )
})

test('a print-mode worker can list templates from an SDK-only resource server', async () => {
  const { AgentTool, getRunAgentParams } = await importAgentToolWithRoutingMocks()
  const { resolveAgentTools } = await import('.././agentToolUtils.js')
  const agent = createAgentDefinition()
  const context = createToolUseContext('parent-model', [agent])
  const name = 'sdk-templates'
  const template = { name: 'Docs', uriTemplate: 'test:///{id}' }
  const request = mock(async () => ({ resourceTemplates: [template] }))
  // Print passes SDK clients to the query separately from AppState's tools.
  context.options.isNonInteractiveSession = true
  context.options.mcpClients = [{
    name,
    type: 'connected',
    config: { type: 'sdk', name, scope: 'dynamic' },
    capabilities: { resources: {} },
    client: { request } as unknown as Client,
    cleanup: async () => {},
  }]
  await AgentTool.call(
    {
      description: 'List templates',
      prompt: 'Find the docs template',
      subagent_type: 'general-purpose',
    },
    context,
    mock(async () => ({ behavior: 'allow' })) as never,
    { requestId: 'req-templates' } as never,
  )
  const params = getRunAgentParams()!
  const { resolvedTools } = resolveAgentTools(agent, params.availableTools, params.isAsync)
  const tool = resolvedTools.find(t => t.name === 'ListMcpResourceTemplatesTool')
  expect(tool).toBeDefined()
  expect(request).not.toHaveBeenCalled()
  const result = await tool!.call({}, context, params.canUseTool, {} as never)
  expect(result.data).toEqual([{ ...template, server: name }])
})

test('plan-mode one-shot agents cannot be forced into background execution', async () => {
  const { AgentTool } = await importAgentToolWithRoutingMocks()
  const exploreAgent = {
    ...createAgentDefinition(),
    agentType: 'Explore',
    background: true,
  }

  const result = await AgentTool.call(
    {
      description: 'Inspect implementation',
      prompt: 'Find the bug',
      subagent_type: 'Explore',
    },
    createToolUseContext('parent-model', [exploreAgent], 'plan'),
    mock(async () => ({ behavior: 'allow' })) as never,
    { requestId: 'req-plan' } as never,
  )

  expect(result.data.status).toBe('completed')
})

test('subagent_type matching ignores case and surrounding whitespace', async () => {
  const { AgentTool } = await importAgentToolWithRoutingMocks()
  const agent = {
    ...createAgentDefinition(),
    agentType: 'verification',
  }

  const result = await AgentTool.call(
    {
      description: 'verify work',
      prompt: 'do it',
      subagent_type: '  Verification  ',
    },
    createToolUseContext('parent-model', [agent], 'default'),
    mock(async () => ({ behavior: 'allow' })) as never,
    { requestId: 'req-case' } as never,
  )

  expect(result.data.status).toBe('completed')
})

test('unknown subagent_type suggests the nearest registered agent', async () => {
  const { AgentTool } = await importAgentToolWithRoutingMocks()
  const agent = {
    ...createAgentDefinition(),
    agentType: 'verification',
  }

  await expect(
    AgentTool.call(
      {
        description: 'verify work',
        prompt: 'do it',
        subagent_type: 'verifcation',
      },
      createToolUseContext('parent-model', [agent], 'default'),
      mock(async () => ({ behavior: 'allow' })) as never,
      { requestId: 'req-suggest' } as never,
    ),
  ).rejects.toThrow(/Did you mean 'verification'/)
})

test('agent invocation entering plan mode during MCP wait stays synchronous', async () => {
  const { AgentTool } = await importAgentToolWithRoutingMocks()
  const agent = {
    ...createAgentDefinition(),
    background: true,
    requiredMcpServers: ['demo'],
  }

  const result = await AgentTool.call(
    {
      description: 'Inspect implementation',
      prompt: 'Find the bug',
    },
    createToolUseContext('parent-model', [agent], 'default', 'plan'),
    mock(async () => ({ behavior: 'allow' })) as never,
    { requestId: 'req-plan-transition' } as never,
  )

  expect(result.data.status).toBe('completed')
})

test('agent invocation leaving plan mode during MCP wait stays synchronous', async () => {
  const { AgentTool } = await importAgentToolWithRoutingMocks()
  const exploreAgent = {
    ...createAgentDefinition(),
    agentType: 'Explore',
    background: true,
    requiredMcpServers: ['demo'],
  }

  const result = await AgentTool.call(
    {
      description: 'Inspect implementation',
      prompt: 'Find the bug',
      subagent_type: 'Explore',
    },
    createToolUseContext('parent-model', [exploreAgent], 'plan', 'default'),
    mock(async () => ({ behavior: 'allow' })) as never,
    { requestId: 'req-plan-exit-transition' } as never,
  )

  expect(result.data.status).toBe('completed')
})


test('REPL inner execution rejects agents that require background execution', async () => {
  const { AgentTool, getRunAgentParams } = await importAgentToolWithRoutingMocks()
  const backgroundAgent = {
    ...createAgentDefinition(),
    background: true,
  }

  await expect(AgentTool.call(
    {
      description: 'Inspect implementation',
      prompt: 'Find the bug',
    },
    createToolUseContext('parent-model', [backgroundAgent], 'default', undefined, true),
    mock(async () => ({ behavior: 'allow' })) as never,
    { requestId: 'req-repl-inner' } as never,
  )).rejects.toThrow('requires background execution')

  expect(getRunAgentParams()).toBeUndefined()
})

test('REPL inner execution keeps ordinary agents synchronous', async () => {
  const { AgentTool, getRunAgentParams } = await importAgentToolWithRoutingMocks()

  const result = await AgentTool.call(
    {
      description: 'Inspect implementation',
      prompt: 'Find the bug',
    },
    createToolUseContext('parent-model', [createAgentDefinition()], 'default', undefined, true),
    mock(async () => ({ behavior: 'allow' })) as never,
    { requestId: 'req-repl-sync' } as never,
  )

  expect(result.data.status).toBe('completed')
  expect(getRunAgentParams()).toBeDefined()
})

test('a background agent in Code Mode receives the direct worker inventory', async () => {
  const { AgentTool, getRunAgentParams } = await importAgentToolWithRoutingMocks()
  const priorEligibility = isReplModeEligibleForSession()
  const priorOverride = getReplModeConversationOverride()
  setReplModeEnabledForSession(true)
  try {
    const result = await AgentTool.call(
      {
        description: 'Inspect implementation',
        prompt: 'Find the relevant source',
        subagent_type: 'general-purpose',
        run_in_background: true,
      },
      createToolUseContext('parent-model', [createAgentDefinition()], 'dontAsk'),
      mock(async () => ({ behavior: 'allow' })) as never,
      { requestId: 'req-background' } as never,
    )
    expect(result.data.status).toBe('async_launched')
    const names = getRunAgentParams()?.availableTools.map(tool => tool.name)
    expect(names).toContain('Read')
    expect(names).not.toContain('REPL')
  } finally {
    setReplModeEnabledForSession(priorEligibility)
    setReplModeForConversation(priorOverride)
  }
})

test('a synchronous Code Mode worker without REPL keeps its allowed direct tool', async () => {
  const { AgentTool, getRunAgentParams } = await importAgentToolWithRoutingMocks()
  const { resolveAgentTools } = await import('.././agentToolUtils.js')
  const priorEligibility = isReplModeEligibleForSession()
  const priorOverride = getReplModeConversationOverride()
  setReplModeEnabledForSession(true)
  try {
    const agent = { ...createAgentDefinition(), tools: ['Read'] }
    const result = await AgentTool.call(
      {
        description: 'Inspect implementation',
        prompt: 'Find the relevant source',
        subagent_type: 'general-purpose',
      },
      createToolUseContext('parent-model', [agent]),
      mock(async () => ({ behavior: 'allow' })) as never,
      { requestId: 'req-restricted-sync' } as never,
    )
    expect(result.data.status).toBe('completed')
    const params = getRunAgentParams()
    expect(params).toBeDefined()
    if (!params) throw new Error('Expected worker invocation')
    expect(
      resolveAgentTools(agent, params.availableTools).resolvedTools.map(tool => tool.name),
    ).toEqual(['Read'])
  } finally {
    setReplModeEnabledForSession(priorEligibility)
    setReplModeForConversation(priorOverride)
  }
})

test('sync agents forward long-running tool progress to the parent tool call', async () => {
  const mcpProgress = {
    type: 'progress' as const,
    uuid: 'progress-1',
    timestamp: new Date().toISOString(),
    toolUseID: 'toolu_child_mcp',
    parentToolUseID: 'toolu_agent',
    data: {
      type: 'mcp_progress',
      status: 'progress',
      serverName: 'demo',
      toolName: 'slow-tool',
    },
  }
  const taskOutputProgress = {
    type: 'progress' as const,
    uuid: 'progress-2',
    timestamp: new Date().toISOString(),
    toolUseID: 'toolu_child_task_output',
    parentToolUseID: 'toolu_agent',
    data: {
      type: 'waiting_for_task',
      taskDescription: 'long-running task',
      taskType: 'local_bash',
    },
  }
  const { AgentTool } = await importAgentToolWithRoutingMocks([
    mcpProgress,
    taskOutputProgress,
  ])
  const onProgress = mock(() => {})

  await AgentTool.call(
    {
      description: 'Inspect implementation',
      prompt: 'Find the bug',
    },
    createToolUseContext('parent-model', [createAgentDefinition()]),
    mock(async () => ({ behavior: 'allow' })) as never,
    { message: { id: 'parent-message' } } as never,
    onProgress as never,
  )

  expect(onProgress).toHaveBeenCalledWith({
    toolUseID: 'toolu_child_mcp',
    data: mcpProgress.data,
  })
  expect(onProgress).toHaveBeenCalledWith({
    toolUseID: 'toolu_child_task_output',
    data: taskOutputProgress.data,
  })
})

test('a throwing parent progress consumer does not change the subagent outcome', async () => {
  const mcpProgress = {
    type: 'progress' as const,
    uuid: 'progress-throw-1',
    timestamp: new Date().toISOString(),
    toolUseID: 'toolu_child_mcp',
    parentToolUseID: 'toolu_agent',
    data: {
      type: 'mcp_progress',
      status: 'progress',
      serverName: 'demo',
      toolName: 'slow-tool',
    },
  }
  const { AgentTool } = await importAgentToolWithRoutingMocks([mcpProgress])
  const onProgress = mock(({ data }: { data: { type: string } }) => {
    if (data.type === 'mcp_progress' || data.type === 'waiting_for_task') {
      throw new Error('progress consumer failure')
    }
  })

  const result = await AgentTool.call(
    {
      description: 'Inspect implementation',
      prompt: 'Find the bug',
    },
    createToolUseContext('parent-model', [createAgentDefinition()]),
    mock(async () => ({ behavior: 'allow' })) as never,
    { message: { id: 'parent-message' } } as never,
    onProgress as never,
  )

  expect(onProgress).toHaveBeenCalledWith({
    toolUseID: 'toolu_child_mcp',
    data: mcpProgress.data,
  })
  expect(result.data.status).toBe('completed')
})

async function importAgentToolWithRoutingMocks(
  messages?: Array<Record<string, unknown>>,
): Promise<{
  AgentTool: AgentToolModule['AgentTool']
  promptModels: string[]
  getRunAgentParams: () => Parameters<RunAgentModule['runAgent']>[0] | undefined
}> {
  actualPromptsModule ??= await import(
    `../../../constants/prompts.ts?agentToolRoutingActual=${Date.now()}-${Math.random()}`
  )
  actualRunAgentModule ??= await import(
    `.././runAgent.ts?agentToolRoutingActual=${Date.now()}-${Math.random()}`
  )

  const promptModels: string[] = []
  let runAgentParams: Parameters<RunAgentModule['runAgent']>[0] | undefined

  mock.module('../../../constants/prompts.js', () => ({
    ...actualPromptsModule!,
    enhanceSystemPromptWithEnvDetails: mock(
      async (prompts: string[], model: string) => {
        promptModels.push(model)
        return [...prompts, `enhanced-for:${model}`]
      },
    ),
  }))

  mock.module('.././runAgent.js', () => ({
    ...actualRunAgentModule!,
    runAgent: mock(async function* (
      params: Parameters<RunAgentModule['runAgent']>[0],
    ) {
      runAgentParams = params
      for (const message of messages ?? []) {
        yield message as never
      }
      yield {
        type: 'assistant',
        uuid: 'assistant-1',
        message: {
          id: 'msg-1',
          content: [{ type: 'text', text: 'done' }],
          usage: {
            input_tokens: 0,
            output_tokens: 0,
          },
        },
      }
    }),
  }))

  const { AgentTool } = await import(
    `.././AgentTool.js?agentToolRouting=${Date.now()}-${Math.random()}`
  )
  return {
    AgentTool,
    promptModels,
    getRunAgentParams: () => runAgentParams,
  }
}

function createAgentDefinition(): AgentDefinition {
  return {
    agentType: 'general-purpose',
    color: 'blue',
    source: 'built-in',
    whenToUse: 'general work',
    getSystemPrompt: () => 'You are a subagent.',
  } as unknown as AgentDefinition
}

function createToolUseContext(
  mainLoopModel: string,
  activeAgents: AgentDefinition[],
  mode = 'default',
  modeAfterMcpWait?: string,
  replInnerExecution = false,
  alwaysDenyRules?: Record<string, string[]>,
): ToolUseContext {
  const appState = {
    toolPermissionContext: {
      mode,
      additionalWorkingDirectories: new Map<string, string>(),
      alwaysAllowRules: {},
      alwaysDenyRules: alwaysDenyRules ?? {},
      alwaysAskRules: {},
    },
    mcp: {
      clients: modeAfterMcpWait
        ? [{ type: 'pending', name: 'demo' }]
        : [],
      tools: [] as Array<{ name: string }>,
    },
    todos: {},
  }
  let appStateReads = 0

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
        activeAgents,
        allAgents: activeAgents,
      },
    },
    abortController: new AbortController(),
    replInnerExecution,
    readFileState: createFileStateCacheWithSizeLimit(
      READ_FILE_STATE_CACHE_SIZE,
    ),
    messages: [],
    getAppState: () => {
      appStateReads += 1
      if (modeAfterMcpWait && appStateReads > 1) {
        appState.toolPermissionContext.mode = modeAfterMcpWait
        appState.mcp.clients = []
        appState.mcp.tools = [{ name: 'mcp__demo__inspect' }]
      }
      return appState
    },
    setAppState: () => {},
    setInProgressToolUseIDs: () => {},
    setResponseLength: () => {},
    updateFileHistoryState: () => {},
    updateAttributionState: () => {},
  } as unknown as ToolUseContext
}

test('exact agent match excluded by allowedAgentTypes rejects instead of falling back to case-insensitive match', async () => {
  const { AgentTool } = await importAgentToolWithRoutingMocks()
  const reviewAgent = {
    ...createAgentDefinition(),
    agentType: 'Review',
  }
  const reviewAgentLower = {
    ...createAgentDefinition(),
    agentType: 'review',
  }

  // Register both 'Review' and 'review', but allowedAgentTypes only allows 'review'.
  // Requesting 'Review' (exact match) must reject, not fall back to 'review'.
  const context = createToolUseContext('parent-model', [reviewAgent, reviewAgentLower], 'default')
  // Override allowedAgentTypes to only allow 'review'
  context.options.agentDefinitions.allowedAgentTypes = ['review']

  await expect(
    AgentTool.call(
      {
        description: 'review code',
        prompt: 'do it',
        subagent_type: 'Review',
      },
      context,
      mock(async () => ({ behavior: 'allow' })) as never,
      { requestId: 'req-exact-excluded' } as never,
    ),
  ).rejects.toThrow(/not in the allowed agent types/)
})

test('case-insensitive agent match excluded by allowedAgentTypes reports allowed-types error, not deny rule', async () => {
  const { AgentTool } = await importAgentToolWithRoutingMocks()
  const exploreAgent = {
    ...createAgentDefinition(),
    agentType: 'Explore',
  }

  // Register 'Explore', but allowedAgentTypes only allows 'general-purpose'.
  // Requesting 'explore' (case-insensitive match) must report an allowed-types error.
  const context = createToolUseContext('parent-model', [exploreAgent], 'default')
  context.options.agentDefinitions.allowedAgentTypes = ['general-purpose']

  await expect(
    AgentTool.call(
      {
        description: 'explore code',
        prompt: 'do it',
        subagent_type: 'explore',
      },
      context,
      mock(async () => ({ behavior: 'allow' })) as never,
      { requestId: 'req-case-excluded' } as never,
    ),
  ).rejects.toThrow(/not in the allowed agent types/)
})

test('deny rule on exact agent name rejects instead of falling back to case-insensitive match', async () => {
  const { AgentTool } = await importAgentToolWithRoutingMocks()
  const reviewAgent = {
    ...createAgentDefinition(),
    agentType: 'Review',
  }
  const reviewAgentLower = {
    ...createAgentDefinition(),
    agentType: 'review',
  }

  // Register both 'Review' and 'review', but deny rule Agent(Review) blocks 'Review'.
  // Requesting 'Review' (exact match) must reject, not fall back to 'review'.
  const context = createToolUseContext('parent-model', [reviewAgent, reviewAgentLower], 'default', undefined, false, {
    projectSettings: ['Agent(Review)'],
  })

  await expect(
    AgentTool.call(
      {
        description: 'review code',
        prompt: 'do it',
        subagent_type: 'Review',
      },
      context,
      mock(async () => ({ behavior: 'allow' })) as never,
      { requestId: 'req-exact-denied' } as never,
    ),
  ).rejects.toThrow(/denied by permission rule/)
})

test('deny rule case-insensitive match rejects instead of routing around the deny', async () => {
  const { AgentTool } = await importAgentToolWithRoutingMocks()
  const exploreAgent = {
    ...createAgentDefinition(),
    agentType: 'Explore',
  }

  // Register 'Explore', but deny rule Agent(Explore) blocks it.
  // Requesting 'explore' (case-insensitive match) must reject, not fall back.
  const context = createToolUseContext('parent-model', [exploreAgent], 'default', undefined, false, {
    projectSettings: ['Agent(Explore)'],
  })

  await expect(
    AgentTool.call(
      {
        description: 'explore code',
        prompt: 'do it',
        subagent_type: 'explore',
      },
      context,
      mock(async () => ({ behavior: 'allow' })) as never,
      { requestId: 'req-case-denied' } as never,
    ),
  ).rejects.toThrow(/denied by permission rule/)
})
