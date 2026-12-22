import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import * as lockfile from '../../../utils/lockfile.js'
import * as bootstrapStateNs from '../../../bootstrap/state.js'
import * as pathsNs from '../../../memdir/paths.js'
import * as governanceNs from '../../../utils/governancePolicy.js'
import * as debugNs from '../../../utils/debug.js'
import * as forkedAgentNs from '../../../utils/forkedAgent.js'
import * as configNs from '.././config.js'
import * as consolidationLockNs from '.././consolidationLock.js'

const realBootstrapState = { ...bootstrapStateNs }
const realPaths = { ...pathsNs }
const realGovernance = { ...governanceNs }
const realDebug = { ...debugNs }
const realForkedAgent = { ...forkedAgentNs }
const realConfig = { ...configNs }
const realConsolidationLock = { ...consolidationLockNs }

type ForkParams = Parameters<typeof realForkedAgent.runForkedAgent>[0]
type ForkResult = Awaited<ReturnType<typeof realForkedAgent.runForkedAgent>>
type HookContext = Parameters<typeof realForkedAgent.createCacheSafeParams>[0]
type TaskRecord = { status?: string }

let memoryDir: string

const PRIOR_MTIME = 1_700_000_000_000

const EMPTY_USAGE = {
  input_tokens: 0,
  output_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
}

function forkResult(messages: unknown[]): ForkResult {
  return { messages, totalUsage: EMPTY_USAGE } as unknown as ForkResult
}

function createHarness() {
  let state: { tasks: Record<string, TaskRecord> } = { tasks: {} }
  const context = {
    messages: [],
    systemPrompt: [],
    userContext: {},
    systemContext: {},
    toolUseContext: {
      setAppState: (updater: (prev: typeof state) => typeof state) => {
        state = updater(state)
      },
      getAppState: () => state,
    },
  } as unknown as HookContext
  return {
    context,
    taskStatuses: () => Object.values(state.tasks).map(task => task.status),
  }
}

function registerAutoDreamStubs({
  runForkedAgent,
  rollbackConsolidationLock,
  debugLog,
}: {
  runForkedAgent: ReturnType<typeof mock>
  rollbackConsolidationLock: ReturnType<typeof mock>
  debugLog: ReturnType<typeof mock<(message: string) => void>>
}) {
  mock.module('../../../bootstrap/state.js', () => ({
    ...realBootstrapState,
    getIsRemoteMode: () => false,
    getKairosActive: () => false,
  }))
  mock.module('../../../memdir/paths.js', () => ({
    ...realPaths,
    getAutoMemPath: () => memoryDir,
    isAutoMemoryEnabled: () => true,
  }))
  mock.module('../../../utils/governancePolicy.js', () => ({
    ...realGovernance,
    isMemoryWriteApprovalRequired: () => false,
  }))
  mock.module('../../../utils/debug.js', () => ({
    ...realDebug,
    logForDebugging: debugLog,
  }))
  mock.module('../../../utils/forkedAgent.js', () => ({
    ...realForkedAgent,
    createCacheSafeParams: (context: HookContext) => ({
      systemPrompt: context.systemPrompt,
      userContext: context.userContext,
      systemContext: context.systemContext,
      toolUseContext: context.toolUseContext,
      forkContextMessages: context.messages,
    }),
    runForkedAgent,
  }))
  mock.module('.././config.js', () => ({
    ...realConfig,
    isAutoDreamEnabled: () => true,
  }))
  mock.module('.././consolidationLock.js', () => ({
    ...realConsolidationLock,
    readLastConsolidatedAt: async () => 0,
    listSessionsTouchedSince: async () => ['s1', 's2', 's3', 's4', 's5'],
    tryAcquireConsolidationLock: async () => PRIOR_MTIME,
    rollbackConsolidationLock,
  }))
}

async function loadAutoDream() {
  const { AUTO_DREAM_MAX_TURNS, executeAutoDream, initAutoDream } =
    await import(`.././autoDream.js?ts=${Date.now()}-${Math.random()}`)
  initAutoDream()
  return { AUTO_DREAM_MAX_TURNS, executeAutoDream }
}

describe('autoDream turn cap', () => {
  beforeEach(async () => {
    await acquireSharedMutationLock('autoDream.test.ts')
    memoryDir = await mkdtemp(join(tmpdir(), 'auto-dream-'))
  })

  afterEach(async () => {
    try {
      mock.restore()
      mock.module('../../../bootstrap/state.js', () => realBootstrapState)
      mock.module('../../../memdir/paths.js', () => realPaths)
      mock.module('../../../utils/governancePolicy.js', () => realGovernance)
      mock.module('../../../utils/debug.js', () => realDebug)
      mock.module('../../../utils/forkedAgent.js', () => realForkedAgent)
      mock.module('.././config.js', () => realConfig)
      mock.module('.././consolidationLock.js', () => realConsolidationLock)
      await rm(memoryDir, { recursive: true, force: true })
    } finally {
      releaseSharedMutationLock()
    }
  })

  test('skips the fork while a manual dream holds the memory directory', async () => {
    const runForkedAgent = mock(async () => forkResult([]))
    registerAutoDreamStubs({
      runForkedAgent,
      rollbackConsolidationLock: mock(async () => {}),
      debugLog: mock((_message: string) => {}),
    })
    const { executeAutoDream } = await loadAutoDream()
    await using guard = await realConsolidationLock.tryAcquireDreamGuard(new AbortController())
    expect(guard).not.toBeNull()
    await executeAutoDream(createHarness().context)
    expect(runForkedAgent).not.toHaveBeenCalled()
  })

  test('loss of the guard cancels the fork without rewinding a new owner’s clock', async () => {
    const lock = spyOn(lockfile, 'lock').mockResolvedValue(async () => {})
    const rollbackConsolidationLock = mock(async () => {})
    const runForkedAgent = mock(async (_params: ForkParams) => {
      lock.mock.calls[0]![1]!.onCompromised(new Error('lost reservation'))
      // The query can return normally after an abort.
      return forkResult([])
    })
    registerAutoDreamStubs({
      runForkedAgent,
      rollbackConsolidationLock,
      debugLog: mock((_message: string) => {}),
    })
    const { executeAutoDream } = await loadAutoDream()
    const harness = createHarness()
    await executeAutoDream(harness.context)
    expect(runForkedAgent.mock.calls[0]?.[0].overrides?.abortController?.signal.aborted).toBe(true)
    expect(harness.taskStatuses()).toEqual(['failed'])
    expect(rollbackConsolidationLock).not.toHaveBeenCalled()
  })

  test('caps the background fork at AUTO_DREAM_MAX_TURNS', async () => {
    const forkParams: ForkParams[] = []
    const runForkedAgent = mock((params: ForkParams) => {
      forkParams.push(params)
      return Promise.resolve(forkResult([]))
    })
    const rollbackConsolidationLock = mock(async (_priorMtime: number) => {})
    const debugLog = mock((_message: string) => {})
    registerAutoDreamStubs({
      runForkedAgent,
      rollbackConsolidationLock,
      debugLog,
    })

    const { AUTO_DREAM_MAX_TURNS, executeAutoDream } = await loadAutoDream()
    const harness = createHarness()
    await executeAutoDream(harness.context)

    expect(AUTO_DREAM_MAX_TURNS).toBe(30)
    expect(runForkedAgent).toHaveBeenCalledTimes(1)
    expect(forkParams[0]?.maxTurns).toBe(30)
    expect(forkParams[0]?.querySource).toBe('auto_dream')
  })

  test('hitting the cap completes the task and keeps the lock stamp', async () => {
    const runForkedAgent = mock((_params: ForkParams) =>
      Promise.resolve(
        forkResult([
          {
            type: 'attachment',
            attachment: {
              type: 'max_turns_reached',
              maxTurns: 30,
              turnCount: 31,
            },
          },
        ]),
      ),
    )
    const rollbackConsolidationLock = mock(async (_priorMtime: number) => {})
    const debugLog = mock((_message: string) => {})
    registerAutoDreamStubs({
      runForkedAgent,
      rollbackConsolidationLock,
      debugLog,
    })

    const { executeAutoDream } = await loadAutoDream()
    const harness = createHarness()
    await executeAutoDream(harness.context)

    expect(harness.taskStatuses()).toEqual(['completed'])
    expect(rollbackConsolidationLock).not.toHaveBeenCalled()
    expect(
      debugLog.mock.calls.some(([message]) =>
        String(message).includes('30-turn cap'),
      ),
    ).toBe(true)
  })

  test('a failed fork still fails the task and rolls the lock back', async () => {
    const runForkedAgent = mock((_params: ForkParams) =>
      Promise.reject(new Error('provider unavailable')),
    )
    const rollbackConsolidationLock = mock(async (_priorMtime: number) => {})
    const debugLog = mock((_message: string) => {})
    registerAutoDreamStubs({
      runForkedAgent,
      rollbackConsolidationLock,
      debugLog,
    })

    const { executeAutoDream } = await loadAutoDream()
    const harness = createHarness()
    await executeAutoDream(harness.context)

    expect(harness.taskStatuses()).toEqual(['failed'])
    expect(rollbackConsolidationLock).toHaveBeenCalledTimes(1)
    expect(rollbackConsolidationLock.mock.calls[0]?.[0]).toBe(PRIOR_MTIME)
  })
})
