import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
import { getSessionId } from '../../bootstrap/state.js'
import * as consolidationLockNs from '../../services/autoDream/consolidationLock.js'
import * as hooksConfigSnapshotNs from '../../utils/hooks/hooksConfigSnapshot.js'
import type { AppState } from '../../state/AppState.js'
import type { ToolUseContext } from '../../Tool.js'
import type { Message } from '../../types/message.js'
import {
  getSessionFunctionHooks,
  type FunctionHook,
} from '../../utils/hooks/sessionHooks.js'
import {
  createUserInterruptionMessage,
  createUserMessage,
} from '../../utils/messages.js'

const realConsolidationLock = { ...consolidationLockNs }
const realHooksConfigSnapshot = { ...hooksConfigSnapshotNs }

function createContext() {
  let state = { sessionHooks: new Map() } as unknown as AppState
  const context = {
    setAppState: (updater: (prev: AppState) => AppState) => {
      state = updater(state)
    },
    getAppState: () => state,
  } as unknown as ToolUseContext
  const stopHooks = (): FunctionHook[] =>
    (getSessionFunctionHooks(state, getSessionId(), 'Stop').get('Stop') ?? [])
      .flatMap(matcher => matcher.hooks)
  return { context, stopHooks }
}

async function loadDream(recordConsolidation: ReturnType<typeof mock>) {
  mock.module('../../services/autoDream/consolidationLock.js', () => ({
    ...realConsolidationLock,
    readLastConsolidatedAt: async () => 0,
    listSessionsTouchedSince: async () => [],
    recordConsolidation,
  }))
  return import(`./dream.js?ts=${Date.now()}-${Math.random()}`)
}

async function buildPrompt(
  dream: Awaited<ReturnType<typeof loadDream>>,
  context: ToolUseContext,
): Promise<string> {
  const blocks = await dream.default.getPromptForCommand('', context)
  return blocks[0].text
}

// Shape produced by processSlashCommand: metadata message, then the prompt
// as a meta message, then whatever the turn appended.
function dreamTurn(prompt: string, ...rest: Message[]): Message[] {
  return [
    createUserMessage({ content: '<command-name>/dream</command-name>' }),
    createUserMessage({
      content: [{ type: 'text', text: prompt }],
      isMeta: true,
    }),
    ...rest,
  ]
}

function toolResult(): Message {
  return createUserMessage({
    content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }],
  })
}

describe('/dream consolidation stamp', () => {
  beforeEach(async () => {
    await acquireSharedMutationLock('dream.test.ts')
  })

  afterEach(() => {
    try {
      mock.restore()
      mock.module(
        '../../services/autoDream/consolidationLock.js',
        () => realConsolidationLock,
      )
      mock.module(
        '../../utils/hooks/hooksConfigSnapshot.js',
        () => realHooksConfigSnapshot,
      )
    } finally {
      releaseSharedMutationLock()
    }
  })

  test('building the prompt does not stamp the consolidation clock', async () => {
    const recordConsolidation = mock(async () => {})
    const dream = await loadDream(recordConsolidation)
    const { context, stopHooks } = createContext()

    await buildPrompt(dream, context)

    expect(recordConsolidation).not.toHaveBeenCalled()
    expect(stopHooks()).toHaveLength(1)
  })

  test('stamps at prompt-build time when session hooks cannot run', async () => {
    for (const disabledBy of [
      'shouldDisableAllHooksIncludingManaged',
      'shouldAllowManagedHooksOnly',
    ] as const) {
      mock.module('../../utils/hooks/hooksConfigSnapshot.js', () => ({
        ...realHooksConfigSnapshot,
        [disabledBy]: () => true,
      }))
      const recordConsolidation = mock(async () => {})
      const dream = await loadDream(recordConsolidation)
      const { context, stopHooks } = createContext()

      await buildPrompt(dream, context)

      expect(recordConsolidation).toHaveBeenCalledTimes(1)
      expect(stopHooks()).toHaveLength(0)
    }
  })

  test('stamps once when the dream turn completes, then unregisters', async () => {
    const recordConsolidation = mock(async () => {})
    const dream = await loadDream(recordConsolidation)
    const { context, stopHooks } = createContext()

    const prompt = await buildPrompt(dream, context)
    const passed = await stopHooks()[0]!.callback(
      dreamTurn(prompt, toolResult()),
    )

    expect(passed).toBe(true)
    expect(recordConsolidation).toHaveBeenCalledTimes(1)
    expect(stopHooks()).toHaveLength(0)
  })

  test('the completion stamp is backdated to when sessions were selected', async () => {
    const recordConsolidation = mock(async (_atMs?: number) => {})
    const dream = await loadDream(recordConsolidation)
    const { context, stopHooks } = createContext()

    const before = Date.now()
    const prompt = await buildPrompt(dream, context)
    const after = Date.now()
    // The dream turn runs for a while before it completes.
    await new Promise(resolve => setTimeout(resolve, 25))
    await stopHooks()[0]!.callback(dreamTurn(prompt, toolResult()))

    expect(recordConsolidation).toHaveBeenCalledTimes(1)
    const stampedAt = recordConsolidation.mock.calls[0]![0] as number
    expect(stampedAt).toBeGreaterThanOrEqual(before)
    expect(stampedAt).toBeLessThanOrEqual(after)
  })

  test('a hook left by an aborted run does not stamp a later turn', async () => {
    const recordConsolidation = mock(async () => {})
    const dream = await loadDream(recordConsolidation)
    const { context, stopHooks } = createContext()

    const prompt = await buildPrompt(dream, context)
    // Aborted turns never reach Stop hooks; the hook first fires when the
    // user's next, unrelated turn completes.
    const passed = await stopHooks()[0]!.callback(
      dreamTurn(
        prompt,
        createUserInterruptionMessage({ toolUse: false }),
        createUserMessage({ content: 'fix the login bug' }),
      ),
    )

    expect(passed).toBe(true)
    expect(recordConsolidation).not.toHaveBeenCalled()
    expect(stopHooks()).toHaveLength(0)
  })

  test('re-running /dream keeps a single pending stamp hook', async () => {
    const recordConsolidation = mock(async () => {})
    const dream = await loadDream(recordConsolidation)
    const { context, stopHooks } = createContext()

    await buildPrompt(dream, context)
    await buildPrompt(dream, context)

    expect(stopHooks()).toHaveLength(1)
  })

  test('isDreamTurnCurrent tracks whether the dream prompt is still being answered', async () => {
    const dream = await loadDream(mock(async () => {}))
    const { isDreamTurnCurrent } = dream

    expect(isDreamTurnCurrent(dreamTurn('PROMPT'), 'PROMPT')).toBe(true)
    expect(
      isDreamTurnCurrent(dreamTurn('PROMPT', toolResult()), 'PROMPT'),
    ).toBe(true)
    expect(
      isDreamTurnCurrent(
        dreamTurn('PROMPT', createUserInterruptionMessage({ toolUse: false })),
        'PROMPT',
      ),
    ).toBe(false)
    // Prompt compacted away mid-turn, nothing newer asked.
    expect(
      isDreamTurnCurrent(
        [createUserMessage({ content: 'summary', isCompactSummary: true })],
        'PROMPT',
      ),
    ).toBe(true)
    expect(
      isDreamTurnCurrent(
        [
          createUserMessage({ content: 'summary', isCompactSummary: true }),
          createUserMessage({ content: 'something else' }),
        ],
        'PROMPT',
      ),
    ).toBe(false)
  })
})
