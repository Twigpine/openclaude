import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { z } from 'zod/v4'
import { createToolFixture } from '../../../test/toolFixtures.js'
import * as lockfile from '../../../utils/lockfile.js'
import { getAutoMemPath } from '../../../memdir/paths.js'
import { query, type QueryParams } from '../../../query.js'
import {
  readLastConsolidatedAt,
  tryAcquireDreamGuard,
} from '../../../services/autoDream/consolidationLock.js'
import { getDefaultAppState } from '../../../state/AppStateStore.js'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import { asAgentId } from '../../../types/ids.js'
import { createFileStateCacheWithSizeLimit } from '../../../utils/fileStateCache.js'
import {
  createAssistantAPIErrorMessage,
  createAssistantMessage,
  createUserMessage,
} from '../../../utils/messages.js'
import { asSystemPrompt } from '../../../utils/systemPromptType.js'
import dream from '.././dream.js'

let memoryDir: string
let restoreEnv: () => void

beforeEach(async () => {
  await acquireSharedMutationLock('dream.test.ts')
  restoreEnv = snapshotEnv([
    'OPENCLAUDE_COWORK_MEMORY_PATH_OVERRIDE',
    'OPENCLAUDE_SIMPLE',
    'OPENCLAUDE_DISABLE_AUTO_MEMORY',
  ])
  memoryDir = await mkdtemp(join(tmpdir(), 'manual-dream-'))
  process.env.OPENCLAUDE_COWORK_MEMORY_PATH_OVERRIDE = memoryDir
  process.env.OPENCLAUDE_DISABLE_AUTO_MEMORY = '0'
  getAutoMemPath.cache?.clear?.()
})

afterEach(async () => {
  try {
    restoreEnv()
    getAutoMemPath.cache?.clear?.()
    await rm(memoryDir, { recursive: true, force: true })
  } finally {
    releaseSharedMutationLock()
  }
})

async function dreamQuery(
  outcome: 'success' | 'error' | 'abort' | 'skill',
  querySource = 'sdk',
) {
  let state = getDefaultAppState()
  const context: QueryParams['toolUseContext'] = {
    options: {
      commands: [], tools: [], debug: false, verbose: false,
      mainLoopModel: 'sonnet', thinkingConfig: { type: 'disabled' },
      mcpClients: [], mcpResources: {}, isNonInteractiveSession: true,
      agentDefinitions: { activeAgents: [], allAgents: [] },
    },
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(100),
    getAppState: () => state,
    setAppState: update => { state = update(state) },
    setInProgressToolUseIDs: () => {},
    setResponseLength: () => {},
    updateFileHistoryState: () => {},
    updateAttributionState: () => {},
    messages: [],
  }
  // SkillTool can also expand the command partway through a running query.
  const skill = createToolFixture(z.object({}), {
    name: 'ExpandDream',
    async call(_input, toolContext) {
      const content = await dream.getPromptForCommand('', toolContext)
      return { data: 'ok', newMessages: [createUserMessage({ content, isMeta: true })] }
    },
  })
  const viaTool = outcome === 'skill'
  if (viaTool) context.options.tools = [skill]
  const prompt = viaTool ? [] : await dream.getPromptForCommand('', context)
  const stamps: number[] = []
  const events = query({
    messages: viaTool ? [createUserMessage({ content: 'consolidate' })] : [
      createUserMessage({ content: '<command-name>/dream</command-name>' }),
      createUserMessage({ content: prompt, isMeta: true }),
    ],
    systemPrompt: asSystemPrompt([]),
    userContext: {},
    systemContext: {},
    canUseTool: async () => ({ behavior: 'allow' }),
    toolUseContext: {
      ...context,
      agentId: querySource === 'sdk' ? undefined : asAgentId('dream-test'),
    },
    querySource,
    deps: {
      uuid: () => crypto.randomUUID(),
      microcompact: async messages => ({ messages }),
      autocompact: async () => ({ wasCompacted: false }),
      callModel: async function* () {
        stamps.push(await readLastConsolidatedAt())
        if (viaTool && stamps.length === 1) {
          yield createAssistantMessage({
            content: [{ type: 'tool_use', id: 'dream-1', name: skill.name, input: {} }],
          })
          return
        }
        if (stamps.length === 2 && outcome === 'error') {
          yield createAssistantAPIErrorMessage({ content: 'API error' })
          return
        }
        yield createAssistantMessage({ content: 'Done' })
        if (stamps.length === 2 && outcome === 'abort') context.abortController.abort()
      },
      stopHookExecutionDeps: {
        executeStopHooks: async function* () {
          if (stamps.length === 1 && !process.env.OPENCLAUDE_SIMPLE) {
            yield { blockingError: { blockingError: 'continue', command: 'test' } }
          }
        },
        getStopHookMessage: () => 'continue',
        isTeammate: () => false,
      },
    },
  })
  return { events, stamps, parentSignal: context.abortController.signal }
}

test('simple mode records a successful dream at session selection, without hooks', async () => {
  process.env.OPENCLAUDE_SIMPLE = '1'
  const before = Date.now()
  const { events, stamps } = await dreamQuery('success')
  const after = Date.now()
  for await (const _event of events) { /* drain */ }
  expect(stamps).toEqual([0])
  const stamp = await readLastConsolidatedAt()
  expect(stamp).toBeGreaterThanOrEqual(before - 5)
  expect(stamp).toBeLessThanOrEqual(after + 5)
})

for (const outcome of ['success', 'error', 'abort'] as const) {
  test(`a blocking Stop hook defers the stamp through a continuation ending in ${outcome}`, async () => {
    delete process.env.OPENCLAUDE_SIMPLE
    const { events, stamps } = await dreamQuery(outcome)
    for await (const _event of events) { /* drain */ }
    expect(stamps).toEqual([0, 0])
    expect((await readLastConsolidatedAt()) > 0).toBe(outcome === 'success')
  })
}

test('a dream expanded by a tool during the query still records completion', async () => {
  const { events, stamps } = await dreamQuery('skill')
  for await (const _event of events) { /* drain */ }
  expect(stamps).toEqual([0, 0])
  expect(await readLastConsolidatedAt()).toBeGreaterThan(0)
})

test('a subagent can process a dream prompt only after reserving the directory', async () => {
  const source = 'agent:builtin:general-purpose'
  {
    await using guard = await tryAcquireDreamGuard(new AbortController())
    expect(guard).not.toBeNull()
    const blocked = await dreamQuery('skill', source)
    for await (const _event of blocked.events) { /* drain */ }
    expect(blocked.stamps).toEqual([0])
    expect(await readLastConsolidatedAt()).toBe(0)
  }

  const retry = await dreamQuery('skill', source)
  for await (const _event of retry.events) { /* drain */ }
  expect(retry.stamps).toEqual([0, 0])
  expect(await readLastConsolidatedAt()).toBeGreaterThan(0)
})

test('losing a reservation cancels only the dream and leaves the clock alone', async () => {
  const lock = spyOn(lockfile, 'lock').mockResolvedValue(async () => {})
  try {
    const { events, stamps, parentSignal } = await dreamQuery('success')
    for await (const event of events) {
      if (event.type === 'assistant') {
        lock.mock.calls[0]![1]!.onCompromised(new Error('lost reservation'))
      }
    }
    expect(stamps).toEqual([0])
    expect(await readLastConsolidatedAt()).toBe(0)
    expect(parentSignal.aborted).toBe(false)
  } finally {
    lock.mockRestore()
  }
})

test('an active manual dream excludes another run until the query closes', async () => {
  const { events } = await dreamQuery('success')
  try {
    expect((await events.next()).done).toBe(false)
    expect(await tryAcquireDreamGuard(new AbortController())).toBeNull()
    const other = await dreamQuery('success')
    for await (const _event of other.events) { /* drain */ }
    expect(other.stamps).toEqual([])
  } finally {
    await events.return({ reason: 'aborted_streaming' })
  }
  expect(await readLastConsolidatedAt()).toBe(0)
  await using guard = await tryAcquireDreamGuard(new AbortController())
  expect(guard).not.toBeNull()
})
