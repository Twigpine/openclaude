import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { type UUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
import {
  getSessionId,
  isSessionPersistenceDisabled,
  setSessionPersistenceDisabled,
  switchSession,
} from '../../bootstrap/state.js'
import { createGoalState } from '../../services/goal/state.js'
import {
  getClaudeConfigHomeDirOverrideForTesting,
  setClaudeConfigHomeDirForTesting,
} from '../envUtils.js'
import { deleteSessionFiles } from '../sessionDeletion.js'
import * as sessionStorage from '../sessionStorage.js'
import {
  finishDeletedSession,
  flushSessionStorage,
  forgetDeletedSession,
  getProjectDir,
  getSessionFileForTesting,
  getTranscriptPath,
  getTranscriptPathForSession,
  recordGoalState,
  resetProjectForTesting,
  resetSessionFilePointer,
  saveAiGeneratedTitle,
  saveCustomTitle,
  saveTaskSummary,
} from '../sessionStorage.js'

const DELETED = '00000000-0000-4000-8000-00000000d001' as UUID
const ACTIVE = '00000000-0000-4000-8000-00000000d002' as UUID
const tempDirs: string[] = []
let savedEnv: Record<string, string | undefined>
let originalConfigOverride: string | undefined
let originalSessionId: string
let originalPersistenceDisabled: boolean

beforeEach(async () => {
  await acquireSharedMutationLock('utils/sessionStorage.deletedSession.test.ts')
  savedEnv = {
    NODE_ENV: process.env.NODE_ENV,
    TEST_ENABLE_SESSION_PERSISTENCE: process.env.TEST_ENABLE_SESSION_PERSISTENCE,
    ENABLE_SESSION_PERSISTENCE: process.env.ENABLE_SESSION_PERSISTENCE,
  }
  originalConfigOverride = getClaudeConfigHomeDirOverrideForTesting()
  originalSessionId = getSessionId()
  originalPersistenceDisabled = isSessionPersistenceDisabled()
  process.env.NODE_ENV = 'development'
  process.env.TEST_ENABLE_SESSION_PERSISTENCE = 'true'
  process.env.ENABLE_SESSION_PERSISTENCE = 'true'
  setSessionPersistenceDisabled(false)
  const configDir = await mkdtemp(join(tmpdir(), 'openclaude-deleted-session-'))
  tempDirs.push(configDir)
  setClaudeConfigHomeDirForTesting(configDir)
  getProjectDir.cache.clear()
  resetProjectForTesting()
})

afterEach(async () => {
  try {
    await flushSessionStorage()
  } finally {
    try {
      mock.restore()
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      setSessionPersistenceDisabled(originalPersistenceDisabled)
      switchSession(originalSessionId as never)
      resetProjectForTesting()
      setClaudeConfigHomeDirForTesting(originalConfigOverride)
      getProjectDir.cache.clear()
      await Promise.all(
        tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })),
      )
    } finally {
      releaseSharedMutationLock()
    }
  }
})

/** A saved conversation that this process has already written to. */
async function writtenOtherSession(): Promise<string> {
  const transcript = getTranscriptPathForSession(DELETED)
  await mkdir(dirname(transcript), { recursive: true })
  await writeFile(
    transcript,
    `${JSON.stringify({ type: 'user', sessionId: DELETED, message: { role: 'user', content: 'hi' } })}\n`,
  )
  switchSession(ACTIVE as never)
  await resetSessionFilePointer()
  // Warms the "file exists" cache used for queued writes to other sessions.
  await recordGoalState(createGoalState('before delete'), DELETED)
  await flushSessionStorage()
  return transcript
}

test('a deletion marked while the existence check is in flight does not cache the deleted pointer', async () => {
  // CodeRabbit on #2489: appendEntry checks the deletion mark, then awaits
  // transcriptExists; a deletion marking the path during that await left
  // the success branch caching a pointer to a deleted transcript, so later
  // appends in that context skipped the buffer and were dropped by the
  // write layer. Drive it step-by-step: start the append (it parks on the
  // stat inside transcriptExists), mark the deletion synchronously, then
  // let the existence check resolve.
  switchSession(ACTIVE as never)
  await resetSessionFilePointer()
  const transcript = getTranscriptPath()
  await mkdir(dirname(transcript), { recursive: true })
  await writeFile(
    transcript,
    `${JSON.stringify({ type: 'user', sessionId: ACTIVE, message: { role: 'user', content: 'hi' } })}\n`,
  )

  // recordGoalState runs synchronously up to the awaited stat, so the
  // forget below lands while the existence check is still in flight.
  const appendPromise = recordGoalState(createGoalState('racing goal'), ACTIVE)
  const forgetPromise = forgetDeletedSession(ACTIVE as never, transcript)
  await appendPromise
  await forgetPromise
  finishDeletedSession(transcript)
  await flushSessionStorage()

  // The pointer must not be resurrected for a deleted transcript.
  expect(getSessionFileForTesting()).toBeNull()
  // The racing entry is dropped, not written through to the deleted file.
  expect(await readFile(transcript, 'utf8')).not.toContain('racing goal')
})

test('late metadata writes do not resurrect a deleted session transcript', async () => {
  const transcript = await writtenOtherSession()

  const result = await deleteSessionFiles({
    sessionId: DELETED,
    transcriptPath: transcript,
    currentSessionId: ACTIVE,
  })
  expect(result.ok).toBe(true)

  // Writers that finish after the delete: async AI title, periodic task
  // summary, and a title write through the cached file path.
  saveAiGeneratedTitle(DELETED, 'late ai title')
  saveTaskSummary(DELETED, 'late summary')
  await saveCustomTitle(DELETED, 'late title', transcript)
  await recordGoalState(createGoalState('late goal'), DELETED)
  await flushSessionStorage()

  expect(existsSync(transcript)).toBe(false)
})

test('writes queued before the delete are dropped, not flushed after it', async () => {
  const transcript = await writtenOtherSession()

  // Queued but not yet drained when the user confirms the delete.
  void recordGoalState(createGoalState('queued goal'), DELETED)
  const result = await deleteSessionFiles({
    sessionId: DELETED,
    transcriptPath: transcript,
    currentSessionId: ACTIVE,
  })
  expect(result.ok).toBe(true)
  await flushSessionStorage()

  expect(existsSync(transcript)).toBe(false)
})

test('a transcript that could not be removed keeps receiving writes', async () => {
  const transcript = await writtenOtherSession()
  const realRm = fsPromises.rm
  spyOn(fsPromises, 'rm').mockImplementation(async (path, options) => {
    if (path === transcript) {
      throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' })
    }
    return realRm(path, options)
  })

  await expect(
    deleteSessionFiles({
      sessionId: DELETED,
      transcriptPath: transcript,
      currentSessionId: ACTIVE,
    }),
  ).rejects.toThrow('resource busy or locked')
  mock.restore()

  await recordGoalState(createGoalState('after failed delete'), DELETED)
  await flushSessionStorage()

  expect(await readFile(transcript, 'utf8')).toContain('after failed delete')
})

test('a sidecar failing first does not restore writes while the transcript is removed', async () => {
  const transcript = await writtenOtherSession()
  const realRm = fsPromises.rm
  spyOn(fsPromises, 'rm').mockImplementation(async (path, options) => {
    if (path === transcript) {
      // Still removing when the sidecar below has already failed.
      await new Promise(resolve => setTimeout(resolve, 20))
    } else if (String(path).endsWith('.cast')) {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
    }
    return realRm(path, options)
  })

  const result = await deleteSessionFiles({
    sessionId: DELETED,
    transcriptPath: transcript,
    currentSessionId: ACTIVE,
  })
  mock.restore()
  expect(result.ok).toBe(true)

  await recordGoalState(createGoalState('late goal'), DELETED)
  await flushSessionStorage()

  expect(existsSync(transcript)).toBe(false)
})

test('a failed deletion barrier keeps the transcript writable', async () => {
  const transcript = await writtenOtherSession()
  const realForget = sessionStorage.forgetDeletedSession
  // Marks the path, then fails like a flush whose pending write errored.
  spyOn(sessionStorage, 'forgetDeletedSession').mockImplementation(
    async (sessionId, path) => {
      await realForget(sessionId, path)
      throw new Error('pending write failed')
    },
  )

  await expect(
    deleteSessionFiles({
      sessionId: DELETED,
      transcriptPath: transcript,
      currentSessionId: ACTIVE,
    }),
  ).rejects.toThrow('pending write failed')
  mock.restore()

  await recordGoalState(createGoalState('after failed barrier'), DELETED)
  await flushSessionStorage()

  expect(await readFile(transcript, 'utf8')).toContain('after failed barrier')
})
