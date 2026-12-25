import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { stripVTControlCharacters } from 'node:util'
import React from 'react'
import { getCwdState, setCwdState } from '../../../../bootstrap/state.js'
import { createRoot } from '../../../../ink.js'
import { KeybindingSetup } from '../../../../keybindings/KeybindingProviderSetup.js'
import { AppStateProvider, getDefaultAppState } from '../../../../state/AppState.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../../test/sharedMutationLock.js'
import type { ToolUseContext } from '../../../../Tool.js'
import { BashTool, type BashToolInput } from '../../../../tools/BashTool/BashTool.js'
import { parseSedEditCommand } from '../../../../tools/BashTool/sedEditParser.js'
import type { AssistantMessage } from '../../../../types/message.js'
import { runWithCwdOverride } from '../../../../utils/cwd.js'
import { createFileStateCacheWithSizeLimit } from '../../../../utils/fileStateCache.js'
import type { ToolUseConfirm } from '../../PermissionRequest.js'
import { SedEditPermissionRequest } from '../SedEditPermissionRequest.js'

// The dialog previews the edited file and the tool then writes that preview, so
// both have to be about the same file in the same state (#2743).

const COMMAND = "sed -i 's/red/blue/' notes.txt"
const assistantMessage = {
  uuid: 'parent',
  message: { id: 'msg', content: [] },
} as unknown as AssistantMessage
const context = {
  options: { tools: [], mcpClients: [] },
  readFileState: createFileStateCacheWithSizeLimit(10),
  updateFileHistoryState: () => {},
  getAppState: getDefaultAppState,
} as unknown as ToolUseContext

let dir: string
let file: string
let originalCwd: string

beforeEach(async () => {
  await acquireSharedMutationLock('SedEditPermissionRequest.test.tsx')
  originalCwd = getCwdState()
  dir = await realpath(await mkdtemp(join(tmpdir(), 'sed-edit-')))
  file = join(dir, 'notes.txt')
  // The shell has moved here; the process itself never changes directory.
  setCwdState(dir)
})

afterEach(async () => {
  try {
    setCwdState(originalCwd)
    await rm(dir, { recursive: true, force: true })
  } finally {
    releaseSharedMutationLock()
  }
})

/** Shows the dialog for COMMAND, answers "Yes" and returns the approved input. */
async function approve(cwd?: string): Promise<{ screen: string; input: BashToolInput }> {
  let screen = ''
  const stdout = new PassThrough()
  stdout.on('data', chunk => {
    screen += stripVTControlCharacters(chunk.toString())
  })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => {},
    ref: () => {},
    unref: () => {},
  })
  Object.assign(stdout, { columns: 120 })
  const root = await createRoot({
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  let poll: ReturnType<typeof setInterval> | undefined
  try {
    const input = await new Promise<unknown>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`No approval:\n${screen}`)), 5000)
      const toolUseConfirm = {
        assistantMessage,
        tool: BashTool,
        description: 'edit',
        input: { command: COMMAND },
        toolUseContext: context,
        toolUseID: 'toolu_sed',
        cwd,
        permissionResult: { behavior: 'ask', message: 'Permission required' },
        permissionPromptStartTimeMs: Date.now(),
        onUserInteraction: () => {},
        onAbort: () => {},
        onReject: () => {},
        recheckPermission: async () => {},
        onAllow: resolve,
      } as unknown as ToolUseConfirm
      root.render(
        <AppStateProvider initialState={getDefaultAppState()}>
          <KeybindingSetup>
            <SedEditPermissionRequest
              sedInfo={parseSedEditCommand(COMMAND)!}
              toolUseConfirm={toolUseConfirm}
              toolUseContext={context}
              onDone={() => {}}
              onReject={() => {}}
              verbose={false}
              workerBadge={undefined}
            />
          </KeybindingSetup>
        </AppStateProvider>,
      )
      poll = setInterval(() => {
        if (!screen.includes('Do you want to make this edit')) return
        clearInterval(poll)
        stdin.write('\r')
      }, 10)
    })
    return { screen, input: input as BashToolInput }
  } finally {
    clearTimeout(timer)
    clearInterval(poll)
    root.unmount()
    stdin.end()
    stdout.end()
  }
}

const run = (input: BashToolInput) =>
  BashTool.call(input, context, undefined, assistantMessage)

test('previews and edits the file in the current shell directory', async () => {
  await writeFile(file, 'color = red\nkeep me\n')

  const { screen, input } = await approve()
  await run(input)

  expect(screen).not.toContain('File does not exist')
  expect(await readFile(file, 'utf8')).toBe('color = blue\nkeep me\n')
})

test('keeps CRLF line endings', async () => {
  await writeFile(file, 'color = red\r\nkeep me\r\n')

  await run((await approve()).input)

  expect(await readFile(file, 'utf8')).toBe('color = blue\r\nkeep me\r\n')
})

test('refuses the edit when the file changed after the preview', async () => {
  await writeFile(file, 'color = red\n')
  const { input } = await approve()
  await writeFile(file, 'color = red\nadded meanwhile\n')

  await expect(run(input)).rejects.toThrow('unexpectedly modified')

  expect(await readFile(file, 'utf8')).toBe('color = red\nadded meanwhile\n')
})

test('refuses the edit when the file was created after the preview', async () => {
  const { screen, input } = await approve()
  await writeFile(file, 'color = red\n')

  await expect(run(input)).rejects.toThrow('unexpectedly modified')

  expect(screen).toContain('File does not exist')
  expect(await readFile(file, 'utf8')).toBe('color = red\n')
})

test("previews and edits the agent's file when it has its own directory", async () => {
  await writeFile(file, 'main = red\n')
  const agentDir = join(dir, 'agent')
  await mkdir(agentDir)
  await writeFile(join(agentDir, 'notes.txt'), 'agent = red\n')

  const { screen, input } = await approve(agentDir)
  await runWithCwdOverride(agentDir, () => run(input))

  expect(screen).toContain(join('agent', 'notes.txt'))
  expect(await readFile(file, 'utf8')).toBe('main = red\n')
  expect(await readFile(join(agentDir, 'notes.txt'), 'utf8')).toBe('agent = blue\n')
})

test('an agent whose directory is not known never gets the previewed content', async () => {
  await writeFile(file, 'color = red\n')
  const agentDir = join(dir, 'agent')
  await mkdir(agentDir)
  await writeFile(join(agentDir, 'notes.txt'), 'other = red\n')
  const { input } = await approve()

  await expect(runWithCwdOverride(agentDir, () => run(input))).rejects.toThrow(
    'unexpectedly modified',
  )

  expect(await readFile(file, 'utf8')).toBe('color = red\n')
  expect(await readFile(join(agentDir, 'notes.txt'), 'utf8')).toBe('other = red\n')
})
