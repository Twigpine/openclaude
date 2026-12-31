import { createToolFixture } from '../../src/test/toolFixtures.js'
import { z } from 'zod/v4'
import { getDefaultAppState } from '../../src/state/AppStateStore.js'
import { createFileStateCacheWithSizeLimit } from '../../src/utils/fileStateCache.js'
import { describe, test, expect, afterEach } from 'bun:test'
import { unstable_v2_createSession } from '../../src/entrypoints/sdk/index.js'
import { sessionInternals } from './helpers/query-test-doubles.js'
import { QueryEngine } from '../../src/QueryEngine.js'
import type { QueryEngineConfig } from '../../src/QueryEngine.js'
import type { Tools } from '../../src/Tool.js'
import { getToolSchemaCache, clearToolSchemaCache } from '../../src/utils/toolSchemaCache.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTool(name: string) {
  return createToolFixture(z.object({}), { name, call: async () => ({ data: '' }), description: async () => `${name} tool` })
}

function makeConfig(overrides: Partial<QueryEngineConfig> = {}): QueryEngineConfig {
  return {
    cwd: process.cwd(),
    tools: [makeTool('toolA'), makeTool('toolB')],
    commands: [],
    mcpClients: [],
    agents: [],
    canUseTool: async () => ({ behavior: 'allow' as const }),
    getAppState: getDefaultAppState,
    setAppState: () => {},
    readFileCache: createFileStateCacheWithSizeLimit(100),
    ...overrides,
  }
}

test('a fresh session binds its real engine to the store and accepts pre-turn interruption', () => {
  const abortController = new AbortController()
  const session = unstable_v2_createSession({ cwd: process.cwd(), abortController, permissionMode: 'plan' })
  try {
    expect(session.getMessages()).toEqual([])
    // COR-1: read through the real engine before any provider request.
    const state = sessionInternals(session)._engine!.config.getAppState()
    expect(state.toolPermissionContext.mode).toBe('plan')
    session.interrupt()
    expect(abortController.signal.aborted).toBe(true)
  } finally {
    session.close()
  }
})

describe('updateTools transactional safety', () => {
  test('updateTools rolls back on agent validation failure', () => {
    const originalTools: Tools = [makeTool('toolA'), makeTool('toolB')]
    const engine = new QueryEngine(makeConfig({
      tools: [...originalTools],
      agents: [
        { agentType: 'test-agent', tools: ['toolC'] } as QueryEngineConfig['agents'][number],
      ],
    }))

    // updateTools with a set missing toolC → should throw
    expect(() => engine.updateTools([makeTool('toolA')])).toThrow(
      /references tool 'toolC' which is not in the new tool set/,
    )

    // config.tools must remain unchanged — old tool set preserved
    const currentTools = engine['config'].tools as Tools
    expect(currentTools.map(t => t.name)).toEqual(['toolA', 'toolB'])
  })

  test('updateTools commits when all agents are compatible', () => {
    const engine = new QueryEngine(makeConfig({
      tools: [makeTool('toolA'), makeTool('toolB')],
      agents: [
        { agentType: 'test-agent', tools: ['toolA'] } as QueryEngineConfig['agents'][number],
      ],
    }))

    engine.updateTools([makeTool('toolA'), makeTool('toolC')])

    const currentTools = engine['config'].tools as Tools
    expect(currentTools.map(t => t.name)).toEqual(['toolA', 'toolC'])
  })

  test('updateTools accepts wildcard agent without validation', () => {
    const engine = new QueryEngine(makeConfig({
      tools: [makeTool('toolA')],
      agents: [
        { agentType: 'wildcard-agent', tools: ['*'] } as QueryEngineConfig['agents'][number],
      ],
    }))

    // Wildcard '*' means all tools are allowed — should not throw
    expect(() => engine.updateTools([makeTool('toolX')])).not.toThrow()
    expect((engine['config'].tools as Tools).map(t => t.name)).toEqual(['toolX'])
  })

  test('updateTools rejects non-iterable input', () => {
    const engine = new QueryEngine(makeConfig())
    expect(() => engine.updateTools(42 as unknown as Tools)).toThrow(/expected iterable/)
  })

  test('updateTools rejects tool without name', () => {
    const engine = new QueryEngine(makeConfig())
    expect(() => engine.updateTools([{ call: async () => '' }] as unknown as Tools)).toThrow(/name/)
  })

  test('updateTools rejects tool without call', () => {
    const engine = new QueryEngine(makeConfig())
    expect(() => engine.updateTools([{ name: 'bad' }] as unknown as Tools)).toThrow(/call/)
  })
})

// ---------------------------------------------------------------------------
// TEST 3 — Cache Invalidation
// ---------------------------------------------------------------------------

describe('updateTools cache invalidation', () => {
  afterEach(() => {
    clearToolSchemaCache()
  })

  test('toolSchemaCache is cleared after updateTools', () => {
    const cache = getToolSchemaCache()
    cache.set('test_tool', { name: 'test_tool' } as Parameters<typeof cache.set>[1])
    expect(cache.has('test_tool')).toBe(true)

    const engine = new QueryEngine(makeConfig({
      tools: [makeTool('toolA')],
    }))

    engine.updateTools([makeTool('toolB')])

    expect(cache.has('test_tool')).toBe(false)
    expect(cache.size).toBe(0)
  })

  test('toolSchemaCache is NOT cleared when updateTools throws', () => {
    const cache = getToolSchemaCache()
    cache.set('keep_me', { name: 'keep_me' } as Parameters<typeof cache.set>[1])

    const engine = new QueryEngine(makeConfig({
      tools: [makeTool('toolA')],
      agents: [{ agentType: 'a', tools: ['toolA'] } as QueryEngineConfig['agents'][number]],
    }))

    // This should throw — agent references toolA but new set doesn't have it
    expect(() => engine.updateTools([makeTool('toolB')])).toThrow()

    // Cache should NOT have been cleared — rollback scenario
    expect(cache.has('keep_me')).toBe(true)
  })
})
