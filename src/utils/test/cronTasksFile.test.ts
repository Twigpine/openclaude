import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { access, chmod, constants, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { getProjectRoot, setProjectRoot } from '../../bootstrap/state.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
// Load the registry first: the tools import each other in a cycle.
import '../../tools.js'
import { CronDeleteTool } from '../../tools/ScheduleCronTool/CronDeleteTool.js'
import {
  resetAtomicReplaceFaultInjectorForTesting,
  setAtomicReplaceFaultInjectorForTesting,
} from '../atomicReplace.js'
import {
  addCronTask,
  getCronFilePath,
  markCronTasksFired,
  readCronTasks,
  removeCronTasks,
} from '../cronTasks.js'
import * as lockfile from '../lockfile.js'

const task = (id: string, extra = {}) => ({
  id, cron: '0 9 1 1 *', prompt: `prompt ${id}`, createdAt: 1000, recurring: true, ...extra,
})
const good = JSON.stringify({ tasks: [task('a'), task('b')] })
let savedRoot: string
let root: string
let file: string

beforeEach(async () => {
  await acquireSharedMutationLock('utils/cronTasksFile.test.ts')
  savedRoot = getProjectRoot()
  root = await realpath(await mkdtemp(join(tmpdir(), 'cron-tasks-')))
  setProjectRoot(root)
  file = getCronFilePath()
  await mkdir(dirname(file))
})

afterEach(async () => {
  try {
    resetAtomicReplaceFaultInjectorForTesting()
    setProjectRoot(savedRoot)
    await rm(root, { recursive: true, force: true })
  } finally {
    releaseSharedMutationLock()
  }
})

const add = () => addCronTask('0 10 1 1 *', 'new', true, true)
const stored = async () => JSON.parse(await readFile(file, 'utf8')).tasks

for (const [name, content] of [
  ['truncated', good.slice(0, 60)],
  ['empty', ''],
  ['an array', '[1,2]'],
  ['without a task list', '{"jobs":[]}'],
] as const) {
  test(`a file that is ${name} is reported and left alone`, async () => {
    await writeFile(file, content)
    const message = 'Could not read .openclaude/scheduled_tasks.json'
    await expect(add()).rejects.toThrow(message)
    await expect(removeCronTasks(['a'])).rejects.toThrow(message)
    await expect(markCronTasksFired(['a'], 2000)).rejects.toThrow(message)
    expect(await readFile(file, 'utf8')).toBe(content)

    const validation = await CronDeleteTool.validateInput!({ id: 'a' })
    expect(validation).toMatchObject({ result: false, message: expect.stringContaining(message) })
    // The scheduler keeps its lenient reader.
    expect(await readCronTasks()).toEqual([])
  })
}

test('a path that cannot be read as a file is reported', async () => {
  await mkdir(file)
  await expect(add()).rejects.toThrow('Could not read .openclaude/scheduled_tasks.json')
})

test('a missing file means no tasks', async () => {
  await rm(dirname(file), { recursive: true })
  await removeCronTasks(['a'])
  await markCronTasksFired(['a'], 2000)
  expect(await readdir(root)).toEqual([])
  await add()
  expect(await stored()).toMatchObject([{ prompt: 'new' }])
  if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
})

const operations = [
  ['add', add],
  ['mark fired', () => markCronTasksFired(['a'], 2000)],
  ['remove', () => removeCronTasks(['a'])],
] as const

/** Root may write to every file, so chmod alone does not prove anything. */
async function canWrite(path: string): Promise<boolean> {
  return access(path, constants.W_OK).then(() => true, () => false)
}

test.each(operations)('a read-only schedule is refused and left alone: %s', async (_name, change) => {
  await writeFile(file, good)
  await chmod(file, 0o444)
  try {
    if (await canWrite(file)) {
      // Only root gets here. Anyone else would be testing nothing.
      expect(process.getuid?.()).toBe(0)
      return
    }
    await expect(change()).rejects.toMatchObject({
      code: expect.stringMatching(/^(EACCES|EPERM)$/),
    })
    expect(await readFile(file)).toEqual(Buffer.from(good))
    expect(await readdir(dirname(file))).toEqual(['scheduled_tasks.json'])
  } finally {
    // Windows cannot delete a read-only file.
    await chmod(file, 0o644)
  }
})

test.each(operations)('a writable schedule is changed: %s', async (name, change) => {
  await writeFile(file, good)
  await chmod(file, 0o640)
  await change()
  const tasks = await stored()
  if (name === 'add') expect(tasks).toMatchObject([task('a'), task('b'), { prompt: 'new' }])
  if (name === 'mark fired') expect(tasks).toEqual([task('a', { lastFiredAt: 2000 }), task('b')])
  if (name === 'remove') expect(tasks).toEqual([task('b')])
  if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o640)
})

test('no permission is needed when nothing changes', async () => {
  await writeFile(file, good)
  await chmod(file, 0o444)
  try {
    await markCronTasksFired(['unknown'], 2000)
    await removeCronTasks(['unknown'])
    expect(await readFile(file, 'utf8')).toBe(good)
  } finally {
    await chmod(file, 0o644)
  }
})

test('entries that cannot be scheduled survive add, fire and remove', async () => {
  const kept = [task('bad-cron', { cron: 'nope' }), task('extra', { note: 'mine' }), null]
  await writeFile(file, JSON.stringify({ tasks: [...kept, task('a')] }))
  await add()
  await markCronTasksFired(['a'], 2000)
  expect((await stored())[3]).toMatchObject({ id: 'a', lastFiredAt: 2000 })
  await removeCronTasks(['a'])
  const after = await stored()
  expect(after.slice(0, 3)).toEqual(kept)
  expect(after.slice(3)).toMatchObject([{ prompt: 'new' }])
})

test('a write that fails half-way keeps the old file', async () => {
  await writeFile(file, good)
  setAtomicReplaceFaultInjectorForTesting(stage => {
    if (stage === 'data-flush') throw new Error('disk full')
  })
  await expect(add()).rejects.toThrow('disk full')
  expect(await readFile(file, 'utf8')).toBe(good)
  expect(await readdir(dirname(file))).toEqual(['scheduled_tasks.json'])
})

test('a session that lost the lock does not overwrite the newer file', async () => {
  await writeFile(file, good)
  const newer = JSON.stringify({ tasks: [task('a'), task('b'), task('c')] })
  const compromised = Promise.withResolvers<void>()
  const { lock } = lockfile
  // The lock notices a takeover at its next update. Make that one second, not five.
  const spy = spyOn(lockfile, 'lock').mockImplementation((path, options) =>
    lock(path, {
      ...options, stale: 2000, update: 1000,
      onCompromised(error) {
        options?.onCompromised?.(error)
        compromised.resolve()
      },
    }),
  )
  setAtomicReplaceFaultInjectorForTesting(async stage => {
    if (stage !== 'data-flush') return
    await rm(`${file}.lock`, { recursive: true })
    await writeFile(file, newer)
    await compromised.promise
  })
  try {
    await expect(add()).rejects.toThrow('Lost the lock')
  } finally {
    spy.mockRestore()
  }
  expect(await readFile(file, 'utf8')).toBe(newer)
  expect(await readdir(dirname(file))).toEqual(['scheduled_tasks.json'])
})

test.each(['one project', 'projects that link to the same file'])('processes adding at the same time keep every task: %s', async kind => {
  await writeFile(file, good)
  const roots = [root]
  if (kind !== 'one project') {
    if (process.platform === 'win32') return
    const other = join(root, 'other')
    await mkdir(join(other, '.openclaude'), { recursive: true })
    await symlink(file, getCronFilePath(other))
    roots.push(other)
  }
  const children = Array.from({ length: 4 }, (_, i) =>
    Bun.spawn({
      cmd: [process.execPath, join(import.meta.dir, 'cronTasksAdd.fixture.ts'), roots[i % roots.length]!, `p${i}`, '5'],
      stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', timeout: 30_000,
    }),
  )
  try {
    for (const child of children) {
      const stderr = await new Response(child.stderr).text()
      expect(await child.exited, stderr).toBe(0)
    }
  } finally {
    for (const child of children) {
      if (child.exitCode === null) child.kill('SIGKILL')
    }
  }
  expect(await stored()).toHaveLength(2 + 4 * 5)
}, 35_000)
