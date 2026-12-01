import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { resolveInteractiveToolPool } from '../hooks/useMergedTools.js'
import { getDefaultAppState } from '../state/AppStateStore.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../test/sharedMutationLock.js'
import { createToolFixture } from '../test/toolFixtures.js'
import { EXPLORE_AGENT } from '../tools/AgentTool/built-in/exploreAgent.js'
import {
  getReplModeConversationOverride,
  isReplModeEligibleForSession,
  setReplModeEnabledForSession,
  setReplModeForConversation,
} from '../tools/REPLTool/constants.js'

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
})
