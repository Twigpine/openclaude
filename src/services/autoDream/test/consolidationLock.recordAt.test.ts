import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, stat } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { getAutoMemPath } from '../../../memdir/paths.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import {
  readLastConsolidatedAt,
  recordConsolidation,
} from '.././consolidationLock.js'

const MEMORY_OVERRIDE_ENV = 'OPENCLAUDE_COWORK_MEMORY_PATH_OVERRIDE'
// File timestamps round-trip through seconds-as-float; allow a little slack.
const MTIME_TOLERANCE_MS = 5

let tempDir: string
let memoryDir: string
let originalOverride: string | undefined

beforeEach(async () => {
  await acquireSharedMutationLock('consolidationLock.recordAt.test.ts')
  tempDir = await mkdtemp(join(tmpdir(), 'openclaude-record-at-'))
  memoryDir = join(tempDir, 'memory')
  originalOverride = process.env[MEMORY_OVERRIDE_ENV]
  process.env[MEMORY_OVERRIDE_ENV] = memoryDir
  getAutoMemPath.cache?.clear?.()
})

afterEach(async () => {
  try {
    if (originalOverride === undefined) delete process.env[MEMORY_OVERRIDE_ENV]
    else process.env[MEMORY_OVERRIDE_ENV] = originalOverride
    getAutoMemPath.cache?.clear?.()
    await rm(tempDir, { recursive: true, force: true })
  } finally {
    releaseSharedMutationLock()
  }
})

describe('recordConsolidation', () => {
  test('stamps the current time when no time is given', async () => {
    const before = Date.now()
    await recordConsolidation()
    const stamped = await readLastConsolidatedAt()

    expect(stamped).toBeGreaterThanOrEqual(before - MTIME_TOLERANCE_MS)
    expect(stamped).toBeLessThanOrEqual(Date.now() + MTIME_TOLERANCE_MS)
    expect(await readFile(join(memoryDir, '.consolidate-lock'), 'utf8')).toBe(
      String(process.pid),
    )
  })

  test('backdates the stamp so sessions touched after it stay eligible', async () => {
    // A dream selected its sessions ten minutes ago and completes now; a
    // session touched five minutes ago was not part of that selection.
    const selectedAt = Date.now() - 10 * 60 * 1000
    const sessionTouchedAt = Date.now() - 5 * 60 * 1000

    await recordConsolidation(selectedAt)
    const stamped = await readLastConsolidatedAt()

    expect(Math.abs(stamped - selectedAt)).toBeLessThanOrEqual(
      MTIME_TOLERANCE_MS,
    )
    // listSessionsTouchedSince keeps sessions with mtime > the stamp.
    expect(sessionTouchedAt).toBeGreaterThan(stamped)
    expect((await stat(memoryDir)).isDirectory()).toBe(true)
  })
})
