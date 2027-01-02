import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { z } from 'zod/v4'
import type { ToolPermissionContext, ToolUseContext } from '../../../Tool.js'
import type { AgentId } from '../../../types/ids.js'
import { createToolFixture } from '../../../test/toolFixtures.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import type { SettingsJson } from '../../settings/types.js'
import type { PermissionRequestResult } from '../../../types/hooks.js'

let realSettings: Record<string, unknown> | undefined
let realHooks: Record<string, unknown> | undefined
let denyInsteadOfPrompting = false
let hookDecision: PermissionRequestResult | undefined
let hookInvocations = 0
let hasPermissionsToUseTool: typeof import('../permissions.js').hasPermissionsToUseTool

const emptyInputSchema = z.object({})
const assistantMessage = {} as Parameters<typeof import('../permissions.js').hasPermissionsToUseTool>[3]

const askTool = createToolFixture(emptyInputSchema, {
  name: 'PromptingTool',
  async checkPermissions() {
    return {
      behavior: 'ask',
      message: 'Requires approval',
    }
  },
})

const allowTool = createToolFixture(emptyInputSchema, {
  name: 'AlwaysAllowedTool',
  async checkPermissions() {
    return {
      behavior: 'allow',
      updatedInput: {},
    }
  },
})

const hookGatedReadTool = createToolFixture(emptyInputSchema, {
  name: 'HookGatedReadTool',
  isReadOnly: () => true,
})

const hookRewriteAskTool = createToolFixture(
  z.object({ target: z.enum(['review', 'sensitive']) }),
  {
    name: 'HookRewriteAskTool',
    isReadOnly: () => true,
    async checkPermissions(input) {
      return {
        behavior: 'ask' as const,
        message: `Approval required for ${input.target}`,
        decisionReason: {
          type: 'rule' as const,
          rule: {
            source: 'localSettings' as const,
            ruleBehavior: 'ask' as const,
            ruleValue: {
              toolName: 'HookRewriteAskTool',
              ruleContent: input.target,
            },
          },
        },
      }
    },
  },
)

function contextFor(
  mode: ToolPermissionContext['mode'],
  overrides: Partial<ToolPermissionContext> = {},
  contextOverrides: Partial<ToolUseContext> = {},
): ToolUseContext {
  const toolPermissionContext = {
    mode,
    additionalWorkingDirectories: new Map(),
    alwaysAllowRules: {},
    alwaysDenyRules: {},
    alwaysAskRules: {},
    isBypassPermissionsModeAvailable:
      mode === 'bypassPermissions' || mode === 'fullAccess',
    ...overrides,
  } satisfies ToolPermissionContext

  return {
    abortController: new AbortController(),
    getAppState: () => ({ toolPermissionContext }),
    setAppState: () => {},
    options: {
      agentDefinitions: {
        activeAgents: [],
        allAgents: [],
      },
    },
    ...contextOverrides,
  } as unknown as ToolUseContext
}

describe('permissions.denyInsteadOfPrompting', () => {
  beforeAll(async () => {
    await acquireSharedMutationLock(
      'utils/permissions/permissions.denyInsteadOfPrompting.test.ts',
    )
    const suffix = `${Date.now()}-${Math.random()}`
    realSettings = {
      ...(await import(`../../settings/settings.js?denyInsteadOfPromptingActual=${suffix}`)),
    }
    mock.module('../../settings/settings.js', () => ({
      ...realSettings,
      getInitialSettings: (): SettingsJson => ({
        permissions: { denyInsteadOfPrompting },
      }),
    }))
    realHooks = {
      ...(await import(`../../hooks.js?denyInsteadOfPromptingHooksActual=${suffix}`)),
    }
    mock.module('../../hooks.js', () => ({
      ...realHooks,
      async *executePermissionRequestHooks() {
        hookInvocations += 1
        if (hookDecision) {
          yield { permissionRequestResult: hookDecision }
        }
      },
    }))
    ;({ hasPermissionsToUseTool } = await import(
      `../permissions.js?denyInsteadOfPrompting=${suffix}`
    ))
  })

  afterAll(() => {
    try {
      denyInsteadOfPrompting = false
      hookDecision = undefined
      mock.restore()
      if (realSettings) {
        const s = realSettings
        mock.module('../../settings/settings.js', () => s)
      }
      if (realHooks) {
        const h = realHooks
        mock.module('../../hooks.js', () => h)
      }
    } finally {
      releaseSharedMutationLock()
    }
  })

  test('denies a call that would prompt, and the turn continues', async () => {
    denyInsteadOfPrompting = true
    const result = await hasPermissionsToUseTool(
      askTool,
      {},
      contextFor('default'),
      assistantMessage,
      'tool-use-1',
    )
    if (result.behavior !== 'deny') {
      throw new Error(`expected deny, got ${result.behavior}`)
    }
    expect(result.message).toContain('denyInsteadOfPrompting')
  })

  test('leaves allow decisions untouched', async () => {
    denyInsteadOfPrompting = true
    const result = await hasPermissionsToUseTool(
      allowTool,
      {},
      contextFor('default'),
      assistantMessage,
      'tool-use-2',
    )
    expect(result.behavior).toBe('allow')
  })

  test('applies inside a subagent context', async () => {
    denyInsteadOfPrompting = true
    const result = await hasPermissionsToUseTool(
      askTool,
      {},
      contextFor('default', {}, { agentId: 'subagent-1' as AgentId }),
      assistantMessage,
      'tool-use-3',
    )
    expect(result.behavior).toBe('deny')
  })

  test('is inert under bypassPermissions', async () => {
    denyInsteadOfPrompting = true
    const result = await hasPermissionsToUseTool(
      askTool,
      {},
      contextFor('bypassPermissions'),
      assistantMessage,
      'tool-use-4',
    )
    expect(result.behavior).not.toBe('deny')
  })

  test('converts a whole-tool ask rule into a deny', async () => {
    denyInsteadOfPrompting = true
    const result = await hasPermissionsToUseTool(
      askTool,
      {},
      contextFor('default', {
        alwaysAskRules: { localSettings: ['PromptingTool'] },
      }),
      assistantMessage,
      'tool-use-6',
    )
    expect(result.behavior).toBe('deny')
  })

  test('an allowing PermissionRequest hook still runs for a whole-tool ask rule in headless plan mode', async () => {
    denyInsteadOfPrompting = true
    hookInvocations = 0
    hookDecision = { behavior: 'allow' }
    const result = await hasPermissionsToUseTool(
      hookGatedReadTool,
      {},
      contextFor('plan', {
        alwaysAskRules: { localSettings: ['HookGatedReadTool'] },
        shouldAvoidPermissionPrompts: true,
      }),
      assistantMessage,
      'tool-use-hook-allow',
    )
    expect(hookInvocations).toBeGreaterThan(0)
    expect(result).toMatchObject({
      behavior: 'allow',
      decisionReason: { type: 'hook', hookName: 'PermissionRequest' },
    })
  })

  test('denies a hook-approved input that introduces a new ask constraint', async () => {
    denyInsteadOfPrompting = true
    hookInvocations = 0
    hookDecision = {
      behavior: 'allow',
      updatedInput: { target: 'sensitive' },
    }
    const result = await hasPermissionsToUseTool(
      hookRewriteAskTool,
      { target: 'review' },
      contextFor('plan', { shouldAvoidPermissionPrompts: true }),
      assistantMessage,
      'tool-use-hook-rewrite-ask',
    )
    expect(hookInvocations).toBeGreaterThan(0)
    if (result.behavior !== 'deny') {
      throw new Error(`expected deny, got ${result.behavior}`)
    }
    expect(result.message).toContain('denyInsteadOfPrompting')
  })

  test('prompts as usual when the setting is off', async () => {
    denyInsteadOfPrompting = false
    const result = await hasPermissionsToUseTool(
      askTool,
      {},
      contextFor('default'),
      assistantMessage,
      'tool-use-5',
    )
    expect(result.behavior).toBe('ask')
  })
})
