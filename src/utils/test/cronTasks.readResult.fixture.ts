import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spyOn } from 'bun:test'
import * as fsOperations from '../fsOperations.js'
import {
  getCronFilePath, markCronTasksFired, readCronTasks, readCronTasksResult,
  removeCronTasks, writeCronTasks,
} from '../cronTasks.js'
import { setClaudeConfigHomeDirForTesting } from '../envUtils.js'

const mode = process.argv[2]
const root = await mkdtemp(join(tmpdir(), 'openclaude-cron-read-'))
setClaudeConfigHomeDirForTesting(join(root, 'config'))
const task = { id: 'task-1', cron: '* * * * *', prompt: 'test prompt', createdAt: 1000, recurring: true }
let restoreFs = () => {}
try {
  const file = getCronFilePath(root)
  if (mode !== 'missing') await mkdir(join(root, '.openclaude'), { recursive: true })
  if (mode === 'empty') await writeFile(file, '{"tasks":[]}')
  if (mode === 'partial') await writeFile(file, '{"tasks":[')
  if (mode === 'shape') await writeFile(file, '{"tasks":{}}')
  if (mode === 'blank') await writeFile(file, '')
  if (mode === 'mixed') {
    await writeFile(file, JSON.stringify({ tasks: [null, { ...task, cron: 'invalid' }, task] }))
  }
  if (mode === 'io-error' || mode === 'permissions') {
    const implementation = fsOperations.getFsImplementation()
    const spy = spyOn(fsOperations, 'getFsImplementation').mockReturnValue({
      ...implementation,
      readFile: async () => { throw Object.assign(new Error('injected read error'), { code: mode === 'io-error' ? 'EIO' : 'EACCES' }) },
    })
    restoreFs = () => { spy.mockRestore() }
  }
  if (mode === 'mutations') {
    await writeCronTasks([task], root)
    assert.deepEqual(await readCronTasksResult(root), { ok: true, tasks: [task] })
    await markCronTasksFired(['task-1'], 5000, root)
    assert.deepEqual(await readCronTasks(root), [{ ...task, lastFiredAt: 5000 }])
    await removeCronTasks(['task-1'], root)
    assert.deepEqual(await readCronTasksResult(root), { ok: true, tasks: [] })
  } else {
    const success = ['missing', 'empty', 'mixed'].includes(mode ?? '')
    const expected = mode === 'mixed' ? [task] : []
    assert.deepEqual(await readCronTasksResult(root), success ? { ok: true, tasks: expected } : { ok: false })
    assert.deepEqual(await readCronTasks(root), expected, 'the existing lenient reader contract must remain unchanged')
  }
  console.log('ok')
} finally {
  restoreFs()
  await rm(root, { recursive: true, force: true })
}
