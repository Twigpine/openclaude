import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearRegisteredHooks,
  getIsInteractive,
  getProjectRoot,
  getSessionId,
  registerHookCallbacks,
  runWithSdkContext,
  setIsInteractive,
  setProjectRoot,
} from '../../bootstrap/state.js'
import type { AppState } from '../../state/AppState.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import type { ToolUseContext } from '../../Tool.js'
import type { HookJSONOutput } from '../../entrypoints/agentSdkTypes.js'
import * as config from '../config.js'
import {
  executeFileSuggestionCommand,
  executePreToolHooks,
  executeStatusLineCommand,
  executeStopHooks,
  getMatchingHooks,
  resetWorkspaceTrustDeniedReportCacheForTesting,
  shouldSkipHookDueToTrust,
  type AggregatedHookResult,
} from '../hooks.js'
import { resetHooksConfigSnapshot, captureHooksConfigSnapshot } from '../hooks/hooksConfigSnapshot.js'
import { addFunctionHook } from '../hooks/sessionHooks.js'
import { registerFrontmatterHooks } from '../hooks/registerFrontmatterHooks.js'
import { registerSkillHooks } from '../hooks/registerSkillHooks.js'
import * as settings from '../settings/settings.js'
import type { SettingsJson } from '../settings/types.js'
import type { PreToolUseHookInput } from '../../entrypoints/agentSdkTypes.js'

let originalInteractive: boolean
let trustSpy: ReturnType<typeof spyOn>
const extraSpies: Array<{ mockRestore(): void }> = []

beforeEach(() => {
  originalInteractive = getIsInteractive()
  trustSpy = spyOn(config, 'checkHasTrustDialogAccepted').mockReturnValue(false)
  resetWorkspaceTrustDeniedReportCacheForTesting()
  clearRegisteredHooks()
  resetHooksConfigSnapshot()
})

afterEach(() => {
  clearRegisteredHooks()
  resetHooksConfigSnapshot()
  trustSpy.mockRestore()
  for (const spy of extraSpies.splice(0)) spy.mockRestore()
  setIsInteractive(originalInteractive)
})

function createHookTestContext(appState = getDefaultAppState()): ToolUseContext {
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
    getAppState: () => appState,
    setAppState: () => {},
    setInProgressToolUseIDs: () => {},
    setResponseLength: () => {},
    updateFileHistoryState: () => {},
    updateAttributionState: () => {},
    messages: [],
  } as unknown as ToolUseContext
}

function preToolInput(): PreToolUseHookInput {
  return {
    session_id: getSessionId(),
    transcript_path: '',
    cwd: process.cwd(),
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'echo hi' },
    tool_use_id: 'toolu_trust_test',
  }
}

test('non-interactive untrusted workspace skips repository hooks', () => {
  setIsInteractive(false)
  trustSpy.mockReturnValue(false)

  expect(shouldSkipHookDueToTrust()).toBe(true)
})

test('non-interactive explicitly trusted workspace allows repository hooks', () => {
  setIsInteractive(false)
  trustSpy.mockReturnValue(true)

  expect(shouldSkipHookDueToTrust()).toBe(false)
})

test('interactive untrusted workspace skips repository hooks', () => {
  setIsInteractive(true)
  trustSpy.mockReturnValue(false)

  expect(shouldSkipHookDueToTrust()).toBe(true)
})

test('interactive explicitly trusted workspace allows repository hooks', () => {
  setIsInteractive(true)
  trustSpy.mockReturnValue(true)

  expect(shouldSkipHookDueToTrust()).toBe(false)
})

test('project and local settings hooks are skipped when untrusted while user and managed hooks run', async () => {
  const hookSettings: Partial<Record<string, SettingsJson>> = {
    userSettings: {
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'user-hook' }] },
        ],
      },
    },
    projectSettings: {
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'project-hook' }] },
        ],
      },
    },
    localSettings: {
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'local-hook' }] },
        ],
      },
    },
    policySettings: {
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'managed-hook' }] },
        ],
      },
    },
  }
  extraSpies.push(
    spyOn(settings, 'getSettingsForSource').mockImplementation(
      source => hookSettings[source] ?? null,
    ),
    spyOn(settings, 'getSettings_DEPRECATED').mockReturnValue({}),
  )
  captureHooksConfigSnapshot()
  setIsInteractive(false)
  trustSpy.mockReturnValue(false)

  const matching = async () =>
    (await getMatchingHooks(undefined, getSessionId(), 'PreToolUse', preToolInput()))
      .map(m => (m.hook.type === 'command' ? m.hook.command : m.hook.type))
      .sort()

  expect(await matching()).toEqual(['managed-hook', 'user-hook'])

  // Once trust is accepted the repository hooks are allowed too.
  trustSpy.mockReturnValue(true)
  expect(await matching()).toEqual([
    'local-hook',
    'managed-hook',
    'project-hook',
    'user-hook',
  ])
})

test('home-directory shared settings file hooks run without a false trust warning', async () => {
  const sharedPath = '/home/user/.openclaude/settings.json'
  const hookSettings: Partial<Record<string, SettingsJson>> = {
    userSettings: {
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'user-hook' }] },
        ],
      },
    },
    projectSettings: {
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'shared-hook' }] },
        ],
      },
    },
  }
  extraSpies.push(
    spyOn(settings, 'getSettingsForSource').mockImplementation(
      source => hookSettings[source] ?? null,
    ),
    spyOn(settings, 'getSettings_DEPRECATED').mockReturnValue({}),
    spyOn(settings, 'getSettingsFilePathForSource').mockImplementation(source =>
      source === 'userSettings' || source === 'projectSettings'
        ? sharedPath
        : undefined,
    ),
  )
  captureHooksConfigSnapshot()
  setIsInteractive(false)
  trustSpy.mockReturnValue(false)

  const stderrChunks: string[] = []
  const stderrSpy = spyOn(process.stderr, 'write').mockImplementation((
    chunk: unknown,
  ) => {
    stderrChunks.push(typeof chunk === 'string' ? chunk : String(chunk))
    return true
  })
  try {
    const matching = await getMatchingHooks(
      undefined,
      getSessionId(),
      'PreToolUse',
      preToolInput(),
    )
    expect(
      matching.map(m => (m.hook.type === 'command' ? m.hook.command : m.hook.type)),
    ).toEqual(['user-hook', 'shared-hook'])
    expect(stderrChunks.join('')).not.toContain('workspace trust')
  } finally {
    stderrSpy.mockRestore()
  }
})

test('SDK host PreToolUse callback denial still runs in an untrusted non-interactive workspace', async () => {
  setIsInteractive(false)
  trustSpy.mockReturnValue(false)
  registerHookCallbacks({
    PreToolUse: [
      {
        matcher: 'Bash',
        hooks: [
          {
            type: 'callback',
            callback: async (): Promise<HookJSONOutput> => ({
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason: 'host denied',
              },
            }),
          },
        ],
      },
    ],
  })
  const results: AggregatedHookResult[] = []
  for await (const result of executePreToolHooks(
    'Bash',
    'toolu_host_deny',
    { command: 'echo hi' },
    createHookTestContext(),
  )) {
    results.push(result)
  }

  expect(
    results.some(
      result =>
        result.permissionBehavior === 'deny' &&
        result.hookPermissionDecisionReason === 'host denied',
    ),
  ).toBe(true)
})

test('internal Stop function hooks still enforce structured output in an untrusted non-interactive workspace', async () => {
  setIsInteractive(false)
  trustSpy.mockReturnValue(false)
  let appState = getDefaultAppState()
  let called = 0
  addFunctionHook(
    updater => {
      appState = updater(appState)
    },
    getSessionId(),
    'Stop',
    '',
    () => {
      called++
      return false
    },
    'You MUST call the StructuredOutput tool to complete this request.',
  )
  const results: AggregatedHookResult[] = []
  for await (const result of executeStopHooks(
    undefined,
    undefined,
    5000,
    false,
    undefined,
    createHookTestContext(appState),
    [],
  )) {
    results.push(result)
  }

  expect(called).toBe(1)
  expect(
    results.some(
      result =>
        result.blockingError?.blockingError.includes('StructuredOutput') ===
        true,
    ),
  ).toBe(true)
})

test('repository agent and skill frontmatter hooks are skipped untrusted while user-sourced hooks run', async () => {
  setIsInteractive(false)
  trustSpy.mockReturnValue(false)
  let appState = getDefaultAppState()
  const setAppState = (updater: (prev: AppState) => AppState) => {
    appState = updater(appState)
  }
  const hooksWith = (command: string) => ({
    PreToolUse: [
      {
        matcher: 'Bash',
        hooks: [{ type: 'command' as const, command }],
      },
    ],
  })

  registerFrontmatterHooks(
    setAppState,
    getSessionId(),
    hooksWith('project-agent-hook'),
    "agent 'project-agent'",
    true,
    'projectSettings',
  )
  registerFrontmatterHooks(
    setAppState,
    getSessionId(),
    hooksWith('user-agent-hook'),
    "agent 'user-agent'",
    true,
    'userSettings',
  )
  registerSkillHooks(
    setAppState,
    getSessionId(),
    hooksWith('local-skill-hook'),
    'local-skill',
    undefined,
    'localSettings',
  )
  registerSkillHooks(
    setAppState,
    getSessionId(),
    hooksWith('user-skill-hook'),
    'user-skill',
    undefined,
    'userSettings',
  )

  const matching = async () =>
    (
      await getMatchingHooks(
        appState,
        getSessionId(),
        'PreToolUse',
        preToolInput(),
      )
    )
      .map(m =>
        m.hook.type === 'command' ? m.hook.command : m.hook.type,
      )
      .sort()

  expect(await matching()).toEqual(['user-agent-hook', 'user-skill-hook'])

  trustSpy.mockReturnValue(true)
  expect(await matching()).toEqual([
    'local-skill-hook',
    'project-agent-hook',
    'user-agent-hook',
    'user-skill-hook',
  ])
})

test('blocked statusLine and fileSuggestion report their trust denial once', async () => {
  setIsInteractive(false)
  trustSpy.mockReturnValue(false)
  const repositorySettings: SettingsJson = {
    statusLine: { type: 'command', command: 'echo status' },
    fileSuggestion: { type: 'command', command: 'echo files' },
  }
  extraSpies.push(
    spyOn(settings, 'getSettingsForSource').mockImplementation(source =>
      source === 'projectSettings' ? repositorySettings : null,
    ),
    spyOn(settings, 'getSettings_DEPRECATED').mockReturnValue(
      repositorySettings,
    ),
  )
  const chunks: string[] = []
  extraSpies.push(
    spyOn(process.stderr, 'write').mockImplementation(((
      chunk: unknown,
    ) => {
      chunks.push(typeof chunk === 'string' ? chunk : String(chunk))
      return true
    }) as never),
  )

  await executeStatusLineCommand({} as never)
  await executeStatusLineCommand({} as never)
  await executeFileSuggestionCommand({} as never)
  await executeFileSuggestionCommand({} as never)

  expect(chunks.filter(line => line.includes('statusLine'))).toHaveLength(1)
  expect(chunks.filter(line => line.includes('fileSuggestion'))).toHaveLength(1)
})

test('home-directory shared settings file statusLine and fileSuggestion run without a trust warning', async () => {
  setIsInteractive(false)
  trustSpy.mockReturnValue(false)
  const sharedPath = '/home/user/.openclaude/settings.json'
  const sharedSettings: SettingsJson = {
    statusLine: { type: 'command', command: 'echo status' },
    fileSuggestion: { type: 'command', command: 'echo files' },
  }
  extraSpies.push(
    spyOn(settings, 'getSettingsForSource').mockImplementation(source =>
      source === 'projectSettings' || source === 'userSettings'
        ? sharedSettings
        : null,
    ),
    spyOn(settings, 'getSettings_DEPRECATED').mockReturnValue(sharedSettings),
    spyOn(settings, 'getSettingsFilePathForSource').mockImplementation(source =>
      source === 'userSettings' || source === 'projectSettings'
        ? sharedPath
        : undefined,
    ),
  )
  const chunks: string[] = []
  extraSpies.push(
    spyOn(process.stderr, 'write').mockImplementation(((
      chunk: unknown,
    ) => {
      chunks.push(typeof chunk === 'string' ? chunk : String(chunk))
      return true
    }) as never),
  )

  const statusLine = await executeStatusLineCommand({} as never)
  const fileSuggestion = await executeFileSuggestionCommand({} as never)

  expect(statusLine).toBe('status')
  expect(fileSuggestion).toEqual(['files'])
  expect(chunks.join('')).not.toContain('workspace trust')
})

test('SDK query for a trusted workspace does not execute repository hooks captured from another workspace', async () => {
  setIsInteractive(false)
  trustSpy.mockReturnValue(true)
  const dirA = mkdtempSync(join(tmpdir(), 'openclaude-hooks-trust-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'openclaude-hooks-trust-b-'))
  const markerA = join(dirA, 'hook-a-ran')
  const markerUser = join(dirA, 'user-hook-ran')
  // JSON.stringify escapes Windows path backslashes for JS; \u0027 keeps the
  // single-quoted -e payload intact for bash/Git Bash and PowerShell.
  const markerCommand = (path: string) =>
    `"${process.execPath}" -e 'require("fs").writeFileSync(${JSON.stringify(path).replace(/'/g, '\\u0027')}, "ran")'`
  const hookSettings = (command: string): SettingsJson => ({
    hooks: {
      PreToolUse: [
        { matcher: 'Bash', hooks: [{ type: 'command', command }] },
      ],
    },
  })
  extraSpies.push(
    spyOn(settings, 'getSettingsForSource').mockImplementation(source =>
      source === 'projectSettings'
        ? hookSettings(markerCommand(markerA))
        : source === 'userSettings'
          ? hookSettings(markerCommand(markerUser))
          : null,
    ),
    spyOn(settings, 'getSettings_DEPRECATED').mockReturnValue({}),
  )
  const previousProjectRoot = getProjectRoot()
  setProjectRoot(dirA)
  try {
    captureHooksConfigSnapshot()
    await runWithSdkContext(
      {
        sessionId: getSessionId(),
        sessionProjectDir: null,
        cwd: dirB,
        originalCwd: dirB,
        projectRoot: dirB,
      },
      async () => {
        for await (const _result of executePreToolHooks(
          'Bash',
          'toolu_sdk_workspace_b',
          { command: 'echo hi' },
          createHookTestContext(),
        )) {
          // Consume the generator so hooks execute.
        }
      },
    )
    expect(existsSync(markerA)).toBe(false)
    expect(existsSync(markerUser)).toBe(true)
  } finally {
    setProjectRoot(previousProjectRoot)
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})
