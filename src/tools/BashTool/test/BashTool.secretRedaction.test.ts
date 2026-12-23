import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getEmptyToolPermissionContext } from '../../../Tool.js'
import { ShellError } from '../../../utils/errors.js'
import { SHELL_REDACTION_MARKER } from '../../../utils/shellOutputRedaction.js'
import { formatError } from '../../../utils/toolErrors.js'
import { persistPowerShellOutputFile } from '../../PowerShellTool/PowerShellTool.js'
import { BashTool, persistShellOutputFile } from '../BashTool.js'

// Keep these tests independent of the developer's own redactShellSecrets value.
const realSettings = (await import(
  `../../../utils/settings/settings.js?redactionReal=${Date.now()}-${Math.random()}`
)) as typeof import('../../../utils/settings/settings.js')
beforeEach(() => {
  mock.module('../../../utils/settings/settings.js', () => ({
    ...realSettings,
    getSettingsForSource: () => null,
  }))
})
afterEach(() => {
  mock.module('../../../utils/settings/settings.js', () => realSettings)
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
