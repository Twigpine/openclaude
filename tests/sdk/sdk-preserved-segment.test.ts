import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'crypto'
import { query, unstable_v2_resumeSession } from '../../src/entrypoints/sdk/index.js'
import { MockQueryEngine } from './helpers/mock-engine.js'
import {
  collectMessages,
  createMultiTurnConversation,
  createSessionJsonl,
  queryInternals,
  withTempDir,
} from './helpers/query-test-doubles.js'
import {
  getCwdState,
  getOriginalCwd,
  getSessionId,
  getSessionProjectDir,
  setCwdState,
  setOriginalCwd,
  switchSession,
} from '../../src/bootstrap/state.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../src/test/sharedMutationLock.js'
import type { SessionId } from '../../src/entrypoints/agentSdkTypes.js'

let originalSessionId: SessionId
let originalSessionProjectDir: string | null
let originalCwd: string
let originalOriginalCwd: string

beforeEach(async () => {
  await acquireSharedMutationLock('sdk-preserved-segment')
  originalSessionId = getSessionId()
  originalSessionProjectDir = getSessionProjectDir()
  originalCwd = getCwdState()
  originalOriginalCwd = getOriginalCwd()
})

afterEach(() => {
  try {
    switchSession(originalSessionId, originalSessionProjectDir)
    setCwdState(originalCwd)
    setOriginalCwd(originalOriginalCwd)
  } finally {
    releaseSharedMutationLock()
  }
})

type Anchor = 'assistant' | 'boundary' | 'missing'

function writeCompactedSession(dir: string, anchor: Anchor) {
  const sessionId = randomUUID()
  const entries = createMultiTurnConversation(sessionId, 5)
  const stale = entries.splice(0, 2)
  const preserved = entries.splice(0, anchor === 'missing' ? 2 : 4)
  const post = entries.slice(0, { assistant: 4, boundary: 2, missing: 1 }[anchor])
  const boundaryId = randomUUID()
  const anchorUuid = {
    assistant: stale[1]!.uuid,
    boundary: boundaryId,
    missing: randomUUID(),
  }[anchor]
  const boundary = {
    type: 'system',
    subtype: 'compact_boundary',
    uuid: boundaryId,
    sessionId,
    isSidechain: false,
    compactMetadata: {
      trigger: 'manual',
      preTokens: 10000,
      preservedSegment: {
        headUuid: preserved[0]!.uuid,
        tailUuid: preserved.at(-1)!.uuid,
        anchorUuid,
      },
    },
  }
  // Siblings of the preserved head must be reattached after the tail.
  if (anchor === 'assistant') post[0]!.parentUuid = anchorUuid
  createSessionJsonl(dir, sessionId, [...stale, ...preserved, boundary, ...post])

  // A missing anchor drops the segment. A system anchor links the chain
  // but must never appear in the messages sent to the model.
  const expected = anchor === 'missing' ? post : [
    ...(anchor === 'assistant' ? [stale[1]!] : []),
    ...preserved,
    ...post,
  ]
  return {
    sessionId,
    expected: expected.map(({ type, uuid, message }) => ({ type, uuid, message })),
  }
}

describe('Compact preserved segment regression', () => {
  test('query injects preserved history followed by post-boundary turns', async () => {
    await withTempDir(async dir => {
      const { sessionId, expected } = writeCompactedSession(dir, 'assistant')
      const q = query({ prompt: 'continue', options: { cwd: dir, sessionId } })
      const engine = new MockQueryEngine()
      queryInternals(q).setEngine(engine)
      try {
        await collectMessages(q)
        expect(q.sessionId).toBe(sessionId)
        expect(engine.getMessages()).toHaveLength(expected.length)
        expect(engine.getMessages()).toMatchObject(expected)
      } finally {
        q.close()
      }
    })
  })

  test.each(['assistant', 'boundary', 'missing'] as const)(
    'v2 resume restores only the compacted chain for anchor type %s',
    async anchor => {
      await withTempDir(async dir => {
        const { sessionId, expected } = writeCompactedSession(dir, anchor)
        const session = await unstable_v2_resumeSession(sessionId, { cwd: dir })
        try {
          const messages = session.getMessages()
          expect(messages).toHaveLength(expected.length)
          expect(messages).toMatchObject(expected)
        } finally {
          session.close()
        }
      })
    },
  )
})
