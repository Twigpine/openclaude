import { describe, expect, spyOn, test } from 'bun:test'
import {
  getIsInteractive,
  getSessionId,
  setIsInteractive,
} from '../../../bootstrap/state.js'
import { getDefaultAppState } from '../../../state/AppStateStore.js'
import type { Command } from '../../../types/command.js'
import type { PreToolUseHookInput } from '../../../entrypoints/agentSdkTypes.js'
import * as config from '../../config.js'
import {
  getMatchingHooks,
  resetWorkspaceTrustDeniedReportCacheForTesting,
} from '../../hooks.js'
import { resetHooksConfigSnapshot } from '../../hooks/hooksConfigSnapshot.js'
import { getSessionHooks } from '../../hooks/sessionHooks.js'
import {
  attachmentScanInputForCommand,
  processSlashCommand,
  resolveSlashCommand,
} from '../processSlashCommand.js'

describe('attachmentScanInputForCommand', () => {
  // A remote skill:// body must never have its @-mentions / MCP-resource refs
  // auto-read into the conversation (e.g. `@~/.ssh/config`, `@.env`) — same
  // threat class as the stripped hooks/allowed-tools. Scanning is skipped for
  // loadedFrom === 'mcp'; the body itself still reaches the model verbatim.
  test('returns null for MCP skills so body @-mentions are never read', () => {
    expect(
      attachmentScanInputForCommand({ loadedFrom: 'mcp' }, 'read @~/.ssh/config now'),
    ).toBeNull()
  })

  test('returns the text for local skills (attachment scanning preserved)', () => {
    expect(attachmentScanInputForCommand({ loadedFrom: 'skills' }, '@notes.md')).toBe(
      '@notes.md',
    )
  })

  test('returns the text for plugin skills', () => {
    expect(attachmentScanInputForCommand({ loadedFrom: 'plugin' }, '@a.md')).toBe('@a.md')
  })

  test('returns the text when loadedFrom is undefined', () => {
    expect(attachmentScanInputForCommand({}, 'hi @x')).toBe('hi @x')
  })
})

describe('resolveSlashCommand', () => {
  function promptCommand(source: 'builtin' | 'projectSettings'): Command {
    return {
      type: 'prompt',
      name: 'review',
      source,
      description: `${source} review`,
      progressMessage: 'running',
      contentLength: 0,
      getPromptForCommand: async () => [],
    } as Command
  }

  test('uses the selected duplicate command override when it matches the slash name', () => {
    const builtinReview = promptCommand('builtin')
    const projectReview = promptCommand('projectSettings')

    expect(
      resolveSlashCommand('review', [builtinReview, projectReview], projectReview),
    ).toBe(projectReview)
  })

  test('falls back to the normal command lookup when the override does not match', () => {
    const builtinReview = promptCommand('builtin')
    const projectReview = promptCommand('projectSettings')
    const statusCommand = {
      ...builtinReview,
      name: 'status',
      description: 'Status',
    } as Command

    expect(
      resolveSlashCommand('status', [statusCommand], projectReview),
    ).toBe(statusCommand)
  })
})

describe('local notices written instead of a prompt', () => {
  const context = {
    options: { commands: [], isNonInteractiveSession: false },
    getAppState: () => getDefaultAppState(),
    setAppState: () => {},
    messages: [],
  } as unknown as Parameters<typeof processSlashCommand>[4]

  const withCommand = (command: Command) =>
    ({ ...context, options: { ...context.options, commands: [command] } }) as typeof context
  const skill = (extra: Partial<Command>) =>
    ({
      type: 'prompt',
      name: 'skilly',
      source: 'projectSettings',
      description: 'skilly',
      progressMessage: 'running',
      contentLength: 0,
      getPromptForCommand: async () => [],
      ...extra,
    }) as Command

  test('a model-only skill typed by the user gets a notice marked as local', async () => {
    const result = await processSlashCommand(
      '/skilly',
      [],
      [],
      [],
      withCommand(skill({ userInvocable: false })),
      () => {},
    )
    expect(result.shouldQuery).toBe(false)
    const users = result.messages.filter(m => m.type === 'user' && !m.isMeta)
    expect(users.map(m => m.isLocalNotice === true)).toEqual([false, true])
  })

  for (const input of ['/nosuchskill', '/']) {
    test(`${input} returns a notice marked as local, not a prompt`, async () => {
      const result = await processSlashCommand(input, [], [], [], context, () => {})
      expect(result.shouldQuery).toBe(false)
      const notices = result.messages.filter(m => m.type === 'user' && !m.isMeta)
      expect(notices).toHaveLength(1)
      expect(notices[0]!.isLocalNotice).toBe(true)
    })
  }
})

describe('skill frontmatter hook source propagation', () => {
  test('repository skill hooks carry project source and are gated through processSlashCommand', async () => {
    const trust = spyOn(config, 'checkHasTrustDialogAccepted').mockReturnValue(
      false,
    )
    const originalInteractive = getIsInteractive()
    setIsInteractive(false)
    resetHooksConfigSnapshot()
    resetWorkspaceTrustDeniedReportCacheForTesting()
    let appState = getDefaultAppState()
    const skill = {
      type: 'prompt',
      name: 'skilly',
      source: 'projectSettings',
      description: 'skilly',
      progressMessage: 'running',
      contentLength: 0,
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [{ type: 'command', command: 'project-skill-hook' }],
          },
        ],
      },
      getPromptForCommand: async () => [{ type: 'text', text: 'body' }],
    } as Command
    const context = {
      options: {
        commands: [skill],
        isNonInteractiveSession: true,
        debug: false,
        verbose: false,
        mainLoopModel: 'test-model',
        tools: [],
        mcpClients: [],
        mcpResources: {},
      },
      getAppState: () => appState,
      setAppState: (updater: (prev: typeof appState) => typeof appState) => {
        appState = updater(appState)
      },
      messages: [],
      abortController: new AbortController(),
      setResponseLength: () => {},
    } as unknown as Parameters<typeof processSlashCommand>[4]
    const input: PreToolUseHookInput = {
      session_id: getSessionId(),
      transcript_path: '',
      cwd: process.cwd(),
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'echo hi' },
      tool_use_id: 'toolu_skill_hook_trust',
    }
    const hookCommands = (
      matches: Awaited<ReturnType<typeof getMatchingHooks>>,
    ) =>
      matches
        .filter(
          match =>
            match.hook.type === 'command' &&
            match.hook.command === 'project-skill-hook',
        )
        .length

    try {
      await processSlashCommand('/skilly', [], [], [], context, () => {})
      const registered = getSessionHooks(
        appState,
        getSessionId(),
        'PreToolUse',
      ).get('PreToolUse')
      expect(registered?.some(m => m.source === 'projectSettings')).toBe(true)

      expect(
        hookCommands(
          await getMatchingHooks(
            appState,
            getSessionId(),
            'PreToolUse',
            input,
          ),
        ),
      ).toBe(0)

      trust.mockReturnValue(true)
      expect(
        hookCommands(
          await getMatchingHooks(
            appState,
            getSessionId(),
            'PreToolUse',
            input,
          ),
        ),
      ).toBe(1)
    } finally {
      trust.mockRestore()
      resetHooksConfigSnapshot()
      resetWorkspaceTrustDeniedReportCacheForTesting()
      setIsInteractive(originalInteractive)
    }
  })
})
