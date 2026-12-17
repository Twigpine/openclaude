import { feature } from 'bun:bundle'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { resolveInteractiveToolPool } from '../../hooks/useMergedTools.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { snapshotEnv } from '../../test/envSnapshot.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
import { createToolFixture } from '../../test/toolFixtures.js'
import { EXPLORE_AGENT } from '../../tools/AgentTool/built-in/exploreAgent.js'
import {
  getReplModeConversationOverride,
  isReplModeEligibleForSession,
  setReplModeEnabledForSession,
  setReplModeForConversation,
} from '../../tools/REPLTool/constants.js'
import { findToolForDisplay } from '../../utils/toolDisplay.js'

let previousEligibility: boolean
let previousOverride: boolean | undefined

beforeEach(async () => {
  await acquireSharedMutationLock('screens/replResumeToolPool.test.ts')
  previousEligibility = isReplModeEligibleForSession()
  previousOverride = getReplModeConversationOverride()
  setReplModeEnabledForSession(true)
})

afterEach(() => {
  setReplModeEnabledForSession(previousEligibility)
  setReplModeForConversation(previousOverride)
  releaseSharedMutationLock()
})

const startupTool = createToolFixture(z.object({}), {
  name: 'mcp__server__startup',
  isMcp: true,
})

describe('interactive tool pool after a Code Mode resume', () => {
  if (feature('COORDINATOR_MODE')) {
    test.each([false, true])('retains the direct worker launcher in coordinator mode with simple mode %s', simple => {
      const restore = snapshotEnv(['OPENCLAUDE_COORDINATOR_MODE', 'OPENCLAUDE_SIMPLE'], { clear: true })
      try {
        process.env.OPENCLAUDE_COORDINATOR_MODE = '1'
        if (simple) process.env.OPENCLAUDE_SIMPLE = '1'
        const context = getDefaultAppState().toolPermissionContext
        const resolve = (permissionContext = context) =>
          resolveInteractiveToolPool([], [], permissionContext).tools.map(tool => tool.name)

        expect(resolve()).toContain('Agent')
        expect(resolve()).not.toContain('REPL')
        expect(resolve({ ...context, alwaysDenyRules: { session: ['Agent'] } })).not.toContain('Agent')
      } finally {
        restore()
      }
    })
  }

  test('rebuilds current built-ins in both directions and preserves startup extras', () => {
    const context = getDefaultAppState().toolPermissionContext
    const names = () => resolveInteractiveToolPool([startupTool], [], context).tools.map(tool => tool.name)

    setReplModeForConversation(false)
    expect(names()).toContain('Read')
    expect(names()).not.toContain('REPL')

    setReplModeForConversation(true)
    expect(names()).toContain('REPL')
    expect(names()).toContain(startupTool.name)
    expect(names()).not.toContain('Read')

    setReplModeForConversation(false)
    expect(names()).toContain('Read')
    expect(names()).toContain(startupTool.name)
    expect(names()).not.toContain('REPL')
  })

  test('keeps allowlisted primitives usable when the main-thread agent cannot invoke REPL', () => {
    const context = getDefaultAppState().toolPermissionContext
    const agent = { ...EXPLORE_AGENT, tools: ['Read', 'Bash', 'Edit'], disallowedTools: ['Bash'] }
    const direct = resolveInteractiveToolPool([], [], {
      ...context,
      alwaysDenyRules: { session: ['Edit'] },
    }, agent)
    expect(direct.tools.map(tool => tool.name)).toEqual(['Read'])

    const wrapped = resolveInteractiveToolPool([], [], context, {
      ...agent,
      tools: ['*'],
    })
    expect(wrapped.tools.map(tool => tool.name)).toContain('REPL')
    expect(wrapped.tools.map(tool => tool.name)).not.toContain('Read')
  })

  test('retains the historical REPL renderer after the wrapper leaves the execution pool', () => {
    const context = getDefaultAppState().toolPermissionContext
    const { tools } = resolveInteractiveToolPool([], [], { ...context, mode: 'dontAsk' })
    expect(tools.some(tool => tool.name === 'REPL')).toBe(false)
    expect(findToolForDisplay(tools, 'REPL')?.renderToolResultMessage).toBeFunction()

    setReplModeForConversation(false)
    expect(findToolForDisplay(tools, 'REPL')?.renderToolUseMessage).toBeFunction()
  })

  test('builds a direct background pool without changing the interactive pool', () => {
    const context = {
      ...getDefaultAppState().toolPermissionContext,
      alwaysDenyRules: { session: ['Bash'] },
    }
    const resolve = (forceDirectToolInventory: boolean) =>
      resolveInteractiveToolPool(
        [startupTool], [], context, undefined, { forceDirectToolInventory },
      ).tools.map(tool => tool.name)

    expect(resolve(true)).toContain('Read')
    expect(resolve(true)).toContain(startupTool.name)
    expect(resolve(true)).not.toContain('Bash')
    expect(resolve(true)).not.toContain('REPL')
    expect(resolve(false)).toContain('REPL')
    expect(resolve(false)).not.toContain('Read')
  })
})
