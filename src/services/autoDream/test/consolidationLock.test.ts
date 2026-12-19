import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from 'fs/promises'
import { tmpdir } from 'os'
import { join, sep } from 'path'
import { getProjectRoot, setProjectRoot } from '../../../bootstrap/state.js'
import { getAutoMemPath } from '../../../memdir/paths.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import {
  getClaudeConfigHomeDirOverrideForTesting,
  setClaudeConfigHomeDirForTesting,
} from '../../../utils/envUtils.js'
import { getProjectDir } from '../../../utils/sessionStorage.js'
import {
  listSessionsTouchedSince,
  readLastConsolidatedAt,
  recordConsolidation,
  rollbackConsolidationLock,
  tryAcquireConsolidationLock,
} from '.././consolidationLock.js'

const MEMORY_OVERRIDE_ENV = 'OPENCLAUDE_COWORK_MEMORY_PATH_OVERRIDE'
const LOCK_FILE = '.consolidate-lock'
const HOUR_MS = 60 * 60 * 1000
// File timestamps round-trip through seconds-as-float; allow a little slack.
const MTIME_TOLERANCE_MS = 5

let tempDir: string
let memoryDir: string
let lockFile: string
let originalOverride: string | undefined
let originalProjectRoot: string
let originalConfigHome: string | undefined
const children: Array<ReturnType<typeof Bun.spawn>> = []

beforeEach(async () => {
  await acquireSharedMutationLock('consolidationLock.test.ts')
  tempDir = await mkdtemp(join(tmpdir(), 'openclaude-consolidation-lock-'))
  // Deliberately not created: the module must create it on demand.
  memoryDir = join(tempDir, 'nested', 'memory')
  lockFile = join(memoryDir, LOCK_FILE)

  originalOverride = process.env[MEMORY_OVERRIDE_ENV]
  originalProjectRoot = getProjectRoot()
  originalConfigHome = getClaudeConfigHomeDirOverrideForTesting()

  // Redirect the memory directory, the config home (transcripts) and the
  // project root into the temp directory. The project root is unique per test,
  // so no memoized path from the real environment can be reused.
  process.env[MEMORY_OVERRIDE_ENV] = memoryDir
  setClaudeConfigHomeDirForTesting(join(tempDir, 'config'))
  setProjectRoot(join(tempDir, 'project'))
  getAutoMemPath.cache?.clear?.()
})

afterEach(async () => {
  try {
    for (const child of children.splice(0)) {
      child.kill()
      await child.exited
    }
    if (originalOverride === undefined) delete process.env[MEMORY_OVERRIDE_ENV]
    else process.env[MEMORY_OVERRIDE_ENV] = originalOverride
    setClaudeConfigHomeDirForTesting(originalConfigHome)
    setProjectRoot(originalProjectRoot)
    getAutoMemPath.cache?.clear?.()
    await rm(tempDir, { recursive: true, force: true })
  } finally {
    releaseSharedMutationLock()
  }
})

/** Whole seconds, so the value survives the filesystem round trip exactly. */
function msAgo(ms: number): number {
  return Math.floor((Date.now() - ms) / 1000) * 1000
}

async function writeLock(body: string, mtimeMs?: number): Promise<void> {
  await mkdir(memoryDir, { recursive: true })
  await writeFile(lockFile, body)
  if (mtimeMs !== undefined) {
    await utimes(lockFile, mtimeMs / 1000, mtimeMs / 1000)
  }
}

async function lockExists(): Promise<boolean> {
  try {
    await stat(lockFile)
    return true
  } catch {
    return false
  }
}

async function lockMtime(): Promise<number> {
  return (await stat(lockFile)).mtimeMs
}

/** A process that stays alive until the test (or afterEach) kills it. */
function spawnLiveProcess(): ReturnType<typeof Bun.spawn> {
  const child = Bun.spawn(
    [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
    { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' },
  )
  children.push(child)
  return child
}

/** The process id of a process that has already exited and been reaped. */
async function deadProcessId(): Promise<number> {
  const child = Bun.spawn([process.execPath, '-e', ''], {
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
  })
  await child.exited
  return child.pid
}

function expectCloseTo(actual: number, expected: number): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(MTIME_TOLERANCE_MS)
}

function expectStampedNow(mtimeMs: number, startedAt: number): void {
  // Coarse bounds: only "now, not the old timestamp" matters.
  expect(mtimeMs).toBeGreaterThan(startedAt - 2000)
  expect(mtimeMs).toBeLessThan(Date.now() + 2000)
}

describe('test fixture', () => {
  test('redirects the memory directory into the temp directory', () => {
    expect(getAutoMemPath()).toBe(memoryDir + sep)
  })
})

describe('readLastConsolidatedAt', () => {
  test('is 0 when the memory directory does not exist', async () => {
    expect(await readLastConsolidatedAt()).toBe(0)
  })

  test('is 0 when the directory exists but holds no lock file', async () => {
    await mkdir(memoryDir, { recursive: true })
    expect(await readLastConsolidatedAt()).toBe(0)
  })

  test('is the mtime of the lock file', async () => {
    const stamped = msAgo(3 * HOUR_MS)
    await writeLock('', stamped)
    expectCloseTo(await readLastConsolidatedAt(), stamped)
  })

  test('does not create the lock file or the directory', async () => {
    await readLastConsolidatedAt()
    expect(await lockExists()).toBe(false)
    expect(await readdir(tempDir)).toEqual([])
  })
})

describe('tryAcquireConsolidationLock', () => {
  test('with no lock: creates the directory, writes this process id, returns 0', async () => {
    const startedAt = Date.now()
    expect(await tryAcquireConsolidationLock()).toBe(0)
    expect(await readFile(lockFile, 'utf8')).toBe(String(process.pid))
    expectStampedNow(await readLastConsolidatedAt(), startedAt)
  })

  test('returns the prior mtime when taking over a released lock', async () => {
    const prior = msAgo(30 * HOUR_MS)
    // Empty body is what rollback leaves behind: timestamp only, no holder.
    await writeLock('', prior)
    const startedAt = Date.now()

    const result = await tryAcquireConsolidationLock()

    expect(result).not.toBeNull()
    expectCloseTo(result as number, prior)
    expect(await readFile(lockFile, 'utf8')).toBe(String(process.pid))
    expectStampedNow(await lockMtime(), startedAt)
  })

  test('returns null while another live process holds a fresh lock', async () => {
    const holder = spawnLiveProcess()
    const heldSince = msAgo(5 * 60 * 1000)
    await writeLock(String(holder.pid), heldSince)

    expect(await tryAcquireConsolidationLock()).toBeNull()

    // The holder's lock is left exactly as it was.
    expect(await readFile(lockFile, 'utf8')).toBe(String(holder.pid))
    expectCloseTo(await lockMtime(), heldSince)
  })

  test('returns null on a second acquire by the same process', async () => {
    expect(await tryAcquireConsolidationLock()).toBe(0)
    expect(await tryAcquireConsolidationLock()).toBeNull()
    expect(await readFile(lockFile, 'utf8')).toBe(String(process.pid))
  })

  test('tolerates whitespace around the holder process id', async () => {
    const holder = spawnLiveProcess()
    await writeLock(`${holder.pid}\n`, msAgo(60 * 1000))
    expect(await tryAcquireConsolidationLock()).toBeNull()
  })

  test('reclaims a fresh lock whose holder process is dead', async () => {
    const deadPid = await deadProcessId()
    const prior = msAgo(5 * 60 * 1000)
    await writeLock(String(deadPid), prior)

    const result = await tryAcquireConsolidationLock()

    expect(result).not.toBeNull()
    expectCloseTo(result as number, prior)
    expect(await readFile(lockFile, 'utf8')).toBe(String(process.pid))
  })

  test('reclaims a fresh lock once its live holder exits', async () => {
    const holder = spawnLiveProcess()
    await writeLock(String(holder.pid), msAgo(60 * 1000))
    expect(await tryAcquireConsolidationLock()).toBeNull()

    holder.kill()
    await holder.exited

    expect(await tryAcquireConsolidationLock()).not.toBeNull()
    expect(await readFile(lockFile, 'utf8')).toBe(String(process.pid))
  })

  test('reclaims a fresh lock whose body is not a process id', async () => {
    for (const body of ['', 'not-a-pid', '0', '1', '-5']) {
      const prior = msAgo(5 * 60 * 1000)
      await writeLock(body, prior)

      const result = await tryAcquireConsolidationLock()

      expect(result).not.toBeNull()
      expectCloseTo(result as number, prior)
      expect(await readFile(lockFile, 'utf8')).toBe(String(process.pid))
    }
  })

  test('reclaims a lock older than the stale window even if its holder is alive', async () => {
    const holder = spawnLiveProcess()
    const prior = msAgo(HOUR_MS + 60 * 1000)
    await writeLock(String(holder.pid), prior)
    const startedAt = Date.now()

    const result = await tryAcquireConsolidationLock()

    expect(result).not.toBeNull()
    expectCloseTo(result as number, prior)
    expect(await readFile(lockFile, 'utf8')).toBe(String(process.pid))
    expectStampedNow(await lockMtime(), startedAt)
  })

  test('does not reclaim a live holder shortly before the stale window ends', async () => {
    const holder = spawnLiveProcess()
    await writeLock(String(holder.pid), msAgo(HOUR_MS - 60 * 1000))
    expect(await tryAcquireConsolidationLock()).toBeNull()
  })
})

describe('rollbackConsolidationLock', () => {
  test('with prior mtime 0 removes the lock file', async () => {
    expect(await tryAcquireConsolidationLock()).toBe(0)

    await rollbackConsolidationLock(0)

    expect(await lockExists()).toBe(false)
    expect(await readLastConsolidatedAt()).toBe(0)
  })

  test('with a prior mtime restores it and clears the holder', async () => {
    const prior = msAgo(30 * HOUR_MS)
    await writeLock('', prior)
    const acquired = await tryAcquireConsolidationLock()
    expect(acquired).not.toBeNull()

    await rollbackConsolidationLock(acquired as number)

    expect(await readFile(lockFile, 'utf8')).toBe('')
    expectCloseTo(await lockMtime(), prior)
    expectCloseTo(await readLastConsolidatedAt(), prior)
  })

  test('leaves the lock free for the next acquire, which sees the restored mtime', async () => {
    const prior = msAgo(30 * HOUR_MS)
    await writeLock('', prior)
    const acquired = await tryAcquireConsolidationLock()
    await rollbackConsolidationLock(acquired as number)

    const again = await tryAcquireConsolidationLock()

    expect(again).not.toBeNull()
    expectCloseTo(again as number, prior)
  })

  test('after a first-ever acquire leaves the lock free again', async () => {
    expect(await tryAcquireConsolidationLock()).toBe(0)
    await rollbackConsolidationLock(0)
    expect(await tryAcquireConsolidationLock()).toBe(0)
  })

  test('does not throw when there is nothing to roll back', async () => {
    await rollbackConsolidationLock(0)
    await rollbackConsolidationLock(msAgo(HOUR_MS))
    expect(await lockExists()).toBe(false)
  })
})

describe('recordConsolidation', () => {
  test('creates the memory directory and stamps the lock with this process id', async () => {
    const startedAt = Date.now()

    await recordConsolidation()

    expect(await readFile(lockFile, 'utf8')).toBe(String(process.pid))
    expectStampedNow(await readLastConsolidatedAt(), startedAt)
  })

  test('moves an old timestamp forward to now', async () => {
    await writeLock('', msAgo(30 * HOUR_MS))
    const startedAt = Date.now()

    await recordConsolidation()

    expectStampedNow(await readLastConsolidatedAt(), startedAt)
  })

  test('does not throw when the memory path cannot be created', async () => {
    // A regular file where the memory directory's parent should be.
    await writeFile(join(tempDir, 'nested'), 'in the way')

    await recordConsolidation()

    expect(await readLastConsolidatedAt()).toBe(0)
  })
})

describe('listSessionsTouchedSince', () => {
  const OLD_SESSION = '11111111-1111-4111-8111-111111111111'
  const NEW_SESSION = '22222222-2222-4222-8222-222222222222'
  const NEWEST_SESSION = '33333333-3333-4333-8333-333333333333'

  async function writeTranscript(name: string, mtimeMs: number): Promise<void> {
    const dir = getProjectDir(getProjectRoot())
    // Guard the isolation itself before touching the filesystem.
    expect(dir.startsWith(join(tempDir, 'config'))).toBe(true)
    await mkdir(dir, { recursive: true })
    const file = join(dir, name)
    await writeFile(file, '{}\n')
    await utimes(file, mtimeMs / 1000, mtimeMs / 1000)
  }

  test('is empty when the project has no transcript directory', async () => {
    expect(await listSessionsTouchedSince(0)).toEqual([])
  })

  test('returns only sessions modified after the given time', async () => {
    const since = msAgo(10 * HOUR_MS)
    await writeTranscript(`${OLD_SESSION}.jsonl`, since - 5 * HOUR_MS)
    await writeTranscript(`${NEW_SESSION}.jsonl`, since + HOUR_MS)
    await writeTranscript(`${NEWEST_SESSION}.jsonl`, since + 2 * HOUR_MS)

    expect((await listSessionsTouchedSince(since)).sort()).toEqual([
      NEW_SESSION,
      NEWEST_SESSION,
    ])
    expect((await listSessionsTouchedSince(0)).sort()).toEqual([
      OLD_SESSION,
      NEW_SESSION,
      NEWEST_SESSION,
    ])
  })

  test('excludes a session modified exactly at the given time', async () => {
    const since = msAgo(10 * HOUR_MS)
    await writeTranscript(`${NEW_SESSION}.jsonl`, since)
    expect(await listSessionsTouchedSince(since)).toEqual([])
  })

  test('ignores files that are not session transcripts', async () => {
    const recent = msAgo(60 * 1000)
    await writeTranscript(`${NEW_SESSION}.jsonl`, recent)
    await writeTranscript('agent-a1b2c3d4.jsonl', recent)
    await writeTranscript(`${OLD_SESSION}.json`, recent)
    await writeTranscript('notes.txt', recent)

    expect(await listSessionsTouchedSince(0)).toEqual([NEW_SESSION])
  })
})
