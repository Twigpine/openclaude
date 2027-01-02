import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'

import {
  getFlagSettingsInline,
  getMainLoopModelOverride,
  getMainThreadAgentType,
  setFlagSettingsInline,
  setMainLoopModelOverride,
  setMainThreadAgentType,
} from '../../bootstrap/state.js'
import * as queryEngineModule from '../../QueryEngine.js'
import { getDefaultAppState, type AppState } from '../../state/AppStateStore.js'
import { snapshotEnv } from '../../test/envSnapshot.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
import * as shutdownModule from '../../utils/gracefulShutdown.js'
import { getDefaultMainLoopModel } from '../../utils/model/model.js'
import * as processModule from '../../utils/process.js'
import { settingsChangeDetector } from '../../utils/settings/changeDetector.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { runHeadless } from '../print.js'

const START_MODEL = 'claude-sonnet-4-5'
const NEXT_MODEL = 'claude-opus-4-5'

let restoreEnv: () => void
let previousOverride: ReturnType<typeof getMainLoopModelOverride>
let previousFlagSettings: ReturnType<typeof getFlagSettingsInline>
let previousAgentType: ReturnType<typeof getMainThreadAgentType>

beforeEach(async () => {
  await acquireSharedMutationLock('cli/print.setModel.test.ts')
  restoreEnv = snapshotEnv(['OPENCLAUDE_SIMPLE'])
  process.env.OPENCLAUDE_SIMPLE = '1'
  previousOverride = getMainLoopModelOverride()
  previousFlagSettings = getFlagSettingsInline()
  previousAgentType = getMainThreadAgentType()
})

afterEach(() => {
  try {
    setMainLoopModelOverride(previousOverride)
    setFlagSettingsInline(previousFlagSettings)
    setMainThreadAgentType(previousAgentType)
    resetSettingsCache()
    restoreEnv()
  } finally {
    releaseSharedMutationLock()
  }
})

/** Runs one turn, the control requests, then a second turn. Returns the model
 * fields of the app state that each turn's query loop would read. */
async function modelsPerTurn(
  requests: Array<Record<string, unknown>>,
  { agent, first = [] }: { agent?: string; first?: typeof requests } = {},
) {
  setMainLoopModelOverride(START_MODEL)
  let state: AppState = {
    ...getDefaultAppState(),
    mainLoopModel: START_MODEL,
    mainLoopModelForSession: null,
  }
  const turns: Array<{ persisted: unknown; session: unknown }> = []
  const firstTurn = Promise.withResolvers<void>()

  const unsubscribes: Array<() => void> = []
  const sigintListeners = process.listeners('SIGINT')
  const realSubscribe = settingsChangeDetector.subscribe
  const spies = [
    spyOn(settingsChangeDetector, 'subscribe').mockImplementation(listener => {
      const unsubscribe = realSubscribe(listener)
      unsubscribes.push(unsubscribe)
      return unsubscribe
    }),
    spyOn(shutdownModule, 'gracefulShutdownSync').mockImplementation(() => {}),
    spyOn(processModule, 'writeToStdout').mockImplementation(() => {}),
    spyOn(queryEngineModule, 'ask').mockImplementation(async function* () {
      turns.push({
        persisted: state.mainLoopModel,
        session: state.mainLoopModelForSession,
      })
      firstTurn.resolve()
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'ok',
      } as never
    }),
  ]

  const user = (content: string) =>
    JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n'
  const control = (request: Record<string, unknown>) =>
    JSON.stringify({
      type: 'control_request',
      request_id: crypto.randomUUID(),
      request,
    }) + '\n'
  async function* input() {
    for (const request of first) yield control(request)
    yield user('one')
    await firstTurn.promise
    for (const request of requests) yield control(request)
    yield user('two')
  }

  try {
    await runHeadless(
      input(),
      () => state,
      update => {
        state = update(state)
      },
      [],
      [],
      {},
      [],
      {
        continue: undefined,
        resume: undefined,
        fromPr: undefined,
        resumeSessionAt: undefined,
        verbose: true,
        outputFormat: 'stream-json',
        jsonSchema: undefined,
        permissionPromptToolName: undefined,
        allowedTools: undefined,
        thinkingConfig: { type: 'disabled' },
        maxTurns: undefined,
        maxBudgetUsd: undefined,
        taskBudget: undefined,
        systemPrompt: undefined,
        appendSystemPrompt: undefined,
        userSpecifiedModel: agent ? undefined : START_MODEL,
        fallbackModel: undefined,
        teleport: undefined,
        sdkUrl: undefined,
        replayUserMessages: undefined,
        includePartialMessages: undefined,
        forkSession: undefined,
        rewindFiles: undefined,
        enableAuthStatus: undefined,
        agent,
        workload: undefined,
      },
    )
  } finally {
    for (const unsubscribe of unsubscribes) unsubscribe()
    for (const listener of process.listeners('SIGINT')) {
      if (!sigintListeners.includes(listener)) process.off('SIGINT', listener)
    }
    for (const spy of spies) spy.mockRestore()
  }
  return turns
}

// The query loop reads the model from the app state, and only
// mainLoopModelForSession changes it without saving it to the user settings.
test('set_model changes the model of the next turn for this session only', async () => {
  expect(
    await modelsPerTurn([{ subtype: 'set_model', model: NEXT_MODEL }]),
  ).toEqual([
    { persisted: START_MODEL, session: null },
    { persisted: START_MODEL, session: NEXT_MODEL },
  ])
})

test('set_model default goes back to the default model', async () => {
  const turns = await modelsPerTurn([
    { subtype: 'set_model', model: NEXT_MODEL },
    { subtype: 'set_model', model: 'default' },
  ])
  expect(turns[1]).toEqual({
    persisted: START_MODEL,
    session: getDefaultMainLoopModel(),
  })
})

test('apply_flag_settings with a model changes the model of the next turn', async () => {
  const turns = await modelsPerTurn([
    { subtype: 'apply_flag_settings', settings: { model: NEXT_MODEL } },
  ])
  expect(turns[1]).toEqual({ persisted: START_MODEL, session: NEXT_MODEL })
})

test('apply_flag_settings without a model keeps the chosen model', async () => {
  const turns = await modelsPerTurn([
    { subtype: 'set_model', model: NEXT_MODEL },
    { subtype: 'apply_flag_settings', settings: { effortLevel: 'low' } },
  ])
  expect(turns[1]).toEqual({ persisted: START_MODEL, session: NEXT_MODEL })
})

const setModel = { subtype: 'set_model', model: NEXT_MODEL }
const restrictModels = {
  subtype: 'apply_flag_settings',
  settings: { availableModels: [START_MODEL] },
}
test.each([
  ['before', [restrictModels, setModel]],
  ['after', [setModel, restrictModels]],
])('a model excluded by availableModels %s it is chosen is not used', async (_, requests) => {
  const turns = await modelsPerTurn(requests)
  expect(turns).toHaveLength(2)
  expect(turns[1]?.session).not.toBeNull()
  expect(turns[1]?.session).not.toBe(NEXT_MODEL)
})

test('apply_flag_settings with a null model drops the chosen model', async () => {
  const turns = await modelsPerTurn([
    { subtype: 'set_model', model: NEXT_MODEL },
    { subtype: 'apply_flag_settings', settings: { model: null } },
  ])
  expect(turns[1]?.persisted).toBe(START_MODEL)
  expect(turns[1]?.session).not.toBeNull()
  expect(turns[1]?.session).not.toBe(NEXT_MODEL)
})

test('the model of an --agent defined in initialize is used from the first turn', async () => {
  const turns = await modelsPerTurn([], {
    agent: 'helper',
    first: [
      {
        subtype: 'initialize',
        agents: {
          helper: { description: 'Helper', prompt: 'Help.', model: NEXT_MODEL },
        },
      },
    ],
  })
  expect(turns[0]).toEqual({ persisted: START_MODEL, session: NEXT_MODEL })
})
