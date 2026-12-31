import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { getEmptyToolPermissionContext } from '../../../Tool.js'
import { ShellError } from '../../../utils/errors.js'
import { SHELL_REDACTION_MARKER } from '../../../utils/shellOutputRedaction.js'
import { getTaskOutputPath } from '../../../utils/task/diskOutput.js'
import { TaskOutput } from '../../../utils/task/TaskOutput.js'
import { formatError } from '../../../utils/toolErrors.js'
import { persistPowerShellOutputFile } from '../../PowerShellTool/PowerShellTool.js'
import { TaskOutputTool } from '../../TaskOutputTool/TaskOutputTool.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import { BashTool, persistShellOutputFile } from '../BashTool.js'

// Keep these tests independent of the developer's own redactShellSecrets value.
const realSettings = (await import(
  `../../../utils/settings/settings.js?redactionReal=${Date.now()}-${Math.random()}`
)) as typeof import('../../../utils/settings/settings.js')
beforeEach(async () => {
  await acquireSharedMutationLock('tools/BashTool/BashTool.secretRedaction.test.ts')
  mock.module('../../../utils/settings/settings.js', () => ({
    ...realSettings,
    getSettingsForSource: () => null,
  }))
})
afterEach(() => {
  try {
    mock.module('../../../utils/settings/settings.js', () => realSettings)
  } finally {
    releaseSharedMutationLock()
  }
})

const SECRET = 'hunter2hunter2'
const LINE = `DB_PASSWORD=${SECRET}`
let dir: string
let envFile: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bash-redaction-'))
  envFile = join(dir, '.env')
  writeFileSync(envFile, `PORT=3000\n${LINE}\n`)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function run(command: string) {
  const toolPermissionContext = getEmptyToolPermissionContext()
  return BashTool.call(
    { command, description: 'r' } as never,
    {
      abortController: new AbortController(),
      options: { isNonInteractiveSession: false },
      getAppState: () => ({ toolPermissionContext }) as never,
      setAppState: () => undefined,
      setToolJSX: undefined,
      toolUseId: 'test-bash-redaction',
    } as never,
  )
}

test('redacts secrets printed by a successful command (#2704)', async () => {
  const { data } = await run(`cat '${envFile}'`)
  expect(data.stdout).toContain('PORT=3000')
  expect(data.stdout).toContain(`DB_PASSWORD=${SHELL_REDACTION_MARKER}`)
  expect(JSON.stringify(data)).not.toContain(SECRET)
})

test('redacts image-like output that is not a valid image', async () => {
  const { data } = await run(
    `echo 'data:image/png;base64,AAAA'; cat '${envFile}'`,
  )
  expect(data.isImage).toBe(false)
  expect(data.stdout).toContain(SHELL_REDACTION_MARKER)
  expect(JSON.stringify(data)).not.toContain(SECRET)
})

test('redacts secrets printed by a failing command (#2704)', async () => {
  const error = await run(`cat '${envFile}'; exit 3`).then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(ShellError)
  const text = formatError(error)
  expect(text).toContain('Exit code 3')
  expect(text).toContain(SHELL_REDACTION_MARKER)
  expect(text).not.toContain(SECRET)
})

test.each([
  ['Bash', persistShellOutputFile],
  ['PowerShell', persistPowerShellOutputFile],
])('redacts the saved copy of large %s output', async (name, persist) => {
  const source = join(dir, 'output')
  const body = `${LINE}\n${'routine output\n'.repeat(4_000)}`
  writeFileSync(source, body)
  const saved = await persist(source, `redaction-${name}-${process.pid}`)
  if (!saved) throw new Error('expected a saved copy')
  try {
    expect(readFileSync(saved.path, 'utf8')).toBe(body.replace(SECRET, SHELL_REDACTION_MARKER))
    expect(saved.preview).toContain(SHELL_REDACTION_MARKER)
    expect(readFileSync(source, 'utf8')).toBe(body)
  } finally {
    rmSync(saved.path, { force: true })
  }
})

test.each([
  ['Bash', persistShellOutputFile],
  ['PowerShell', persistPowerShellOutputFile],
])('redacts a capped %s preview whose cut hides the secret name', async (name, persist) => {
  const source = join(dir, 'output')
  const longSecret = 'abcdef123456'.repeat(400)
  writeFileSync(source, `${'x\n'.repeat(50_000)}API_KEY=${longSecret}\n`)
  const saved = await persist(source, `redaction-capped-${name}-${process.pid}`, 100)
  if (!saved) throw new Error('expected a saved copy')
  rmSync(saved.path, { force: true })
  expect(saved.truncated).toBe(true)
  expect(saved.preview).toContain(`API_KEY=${SHELL_REDACTION_MARKER}`)
  expect(saved.preview).not.toContain('abcdef')
})

// Assembled at runtime so secret scanners do not flag this file.
const TOKEN = ['ghp', 'a1B2c3D4e5F6'.repeat(3)].join('_')

test.each([
  ['Bash', persistShellOutputFile],
  ['PowerShell', persistPowerShellOutputFile],
])('drops a token split by the cap of saved %s output', async (name, persist) => {
  const source = join(dir, 'output')
  const routine = 'routine output\n'.repeat(20)
  writeFileSync(source, `${routine}${TOKEN}\n${'more output\n'.repeat(9_000)}`)
  const saved = await persist(source, `redaction-split-${name}-${process.pid}`, routine.length + 20)
  if (!saved) throw new Error('expected a saved copy')
  try {
    expect(saved.truncated).toBe(true)
    expect(readFileSync(saved.path, 'utf8')).toBe(routine)
  } finally {
    rmSync(saved.path, { force: true })
  }
})

test.each([
  ['Bash', persistShellOutputFile],
  ['PowerShell', persistPowerShellOutputFile],
])('shows short redacted %s output once in the preview', async (name, persist) => {
  const source = join(dir, 'output')
  writeFileSync(source, `before\nAPI_KEY=${'abcdef123456'.repeat(300)}\ndone\n`)
  const saved = await persist(source, `redaction-once-${name}-${process.pid}`, 100)
  if (!saved) throw new Error('expected a saved copy')
  rmSync(saved.path, { force: true })
  expect(saved.preview).toBe(`before\nAPI_KEY=${SHELL_REDACTION_MARKER}\ndone\n`)
})

test('drops a token split by the 64 KiB preview window', async () => {
  const source = join(dir, 'output')
  // Redacting the long value shrinks the window, which would bring its first
  // line, half of the token, into the preview.
  const end = `\nAPI_KEY=${'abcdef123456'.repeat(5_300)}\ndone\n`
  const partial = 'y'.repeat(64 * 1024 - end.length)
  writeFileSync(source, `${'x\n'.repeat(60_000)}SPLIT_TOKEN=${'z'.repeat(50)}${partial}${end}`)
  const saved = await persistShellOutputFile(source, `redaction-window-${process.pid}`, 100)
  if (!saved) throw new Error('expected a saved copy')
  rmSync(saved.path, { force: true })
  expect(saved.preview).toContain(`API_KEY=${SHELL_REDACTION_MARKER}`)
  expect(saved.preview).not.toContain('yyyy')
})

async function readTask(id: string, taskOutput?: TaskOutput) {
  const task = {
    id,
    type: 'local_bash',
    status: 'completed',
    description: 'd',
    shellCommand: taskOutput && { taskOutput },
  }
  const { data } = await TaskOutputTool.call(
    { task_id: id, block: false, timeout: 0 } as never,
    {
      abortController: new AbortController(),
      getAppState: () => ({ tasks: { [id]: task } }) as never,
      setAppState: () => undefined,
    } as never,
    undefined as never,
    undefined as never,
  )
  return data.task?.output ?? ''
}

test('drops secrets split by the TaskOutput read limits', async () => {
  const previousLimit = process.env.BASH_MAX_OUTPUT_LENGTH
  delete process.env.BASH_MAX_OUTPUT_LENGTH
  const id = `b${process.pid}redact`
  const path = getTaskOutputPath(id)
  mkdirSync(dirname(path), { recursive: true })
  try {
    // A running task returns the first 30,000 bytes.
    const routine = 'routine output\n'.repeat(1_999)
    writeFileSync(path, `${routine}${TOKEN}\n${'more output\n'.repeat(900)}`)
    const running = await readTask(id, new TaskOutput(id, null, true))
    expect(running).toContain('routine output')
    expect(running).not.toContain('ghp_')

    // A finished task returns the last 8 MB.
    const tail = `\n${'t'.repeat(99)}`.repeat(83_886).slice(0, 8 * 1024 * 1024 - SECRET.length)
    writeFileSync(path, `${LINE}${tail}`)
    const finished = await readTask(id)
    expect(finished).toContain('of earlier output omitted]')
    expect(finished).toContain('tttt')
    expect(finished).not.toContain(SECRET)
  } finally {
    if (previousLimit !== undefined) process.env.BASH_MAX_OUTPUT_LENGTH = previousLimit
    rmSync(path, { force: true })
  }
})
