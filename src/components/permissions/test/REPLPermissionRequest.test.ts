import { PassThrough } from 'node:stream'
import { stripVTControlCharacters as stripAnsi } from 'node:util'

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import React from 'react'

import { createRoot } from '../../../ink.js'
import { AppStateProvider } from '../../../state/AppState.js'
import { getDefaultAppState } from '../../../state/AppStateStore.js'
import { REPLTool } from '../../../tools/REPLTool/REPLTool.js'
import { acquireSharedMutationLock, releaseSharedMutationLock } from '../../../test/sharedMutationLock.js'
import * as dangerousModePrompt from '../../../utils/permissions/dangerousModePromptRuntime.js'
import * as permissionsLoader from '../../../utils/permissions/permissionsLoader.js'
import type { ToolUseConfirm } from '../PermissionRequest.js'
import {
  formatReplPermissionPreview,
  REPLPermissionRequest,
} from '../REPLPermissionRequest.js'


const SYNC_START = '\x1B[?2026h'
const SYNC_END = '\x1B[?2026l'

function extractLastFrame(output: string): string {
  let lastFrame: string | null = null
  let cursor = 0
  while (cursor < output.length) {
    const start = output.indexOf(SYNC_START, cursor)
    if (start === -1) break
    const contentStart = start + SYNC_START.length
    const end = output.indexOf(SYNC_END, contentStart)
    if (end === -1) break
    const frame = output.slice(contentStart, end)
    if (frame.trim().length > 0) lastFrame = frame
    cursor = end + SYNC_END.length
  }
  return stripAnsi(lastFrame ?? output)
}

describe('formatReplPermissionPreview', () => {
  test('bounds large scripts while preserving head and tail evidence', () => {
    const code = `HEAD_START\n${'middle-'.repeat(3_000)}\nTAIL_END`
    const preview = formatReplPermissionPreview(code)

    expect(preview.omittedCharacters).toBeGreaterThan(0)
    expect(preview.text.length).toBeLessThan(8_200)
    expect(preview.text).toStartWith('HEAD_START')
    expect(preview.text).toEndWith('TAIL_END')
    expect(preview.text).toContain('omitted')
    expect(preview.characterCount).toBe(code.length)
  })

  test('fullText retains the complete sanitized script while the truncated preview omits middle content', () => {
    const middleMarker = 'CONST_MIDDLE_PAYLOAD = 42'
    const code = `${'a'.repeat(7_000)}\n${middleMarker}\n${'b'.repeat(3_000)}`
    const preview = formatReplPermissionPreview(code)

    expect(preview.omittedCharacters).toBeGreaterThan(0)
    expect(preview.text).not.toContain(middleMarker)
    expect(preview.text).toContain('[omitted')
    expect(preview.fullText).toBe(code)
    expect(preview.fullText).toContain(middleMarker)
    expect(preview.fullText).not.toContain('[omitted')
  })

  test('fullText equals the preview text when the script fits the budget', () => {
    const preview = formatReplPermissionPreview('return 1 + 1')

    expect(preview.omittedCharacters).toBe(0)
    expect(preview.fullText).toBe(preview.text)
  })

  test('replaces terminal controls without dropping printable characters', () => {
    const code = '\u001b[31mred\u001b[0m\u0007 plain\u0085'
    const preview = formatReplPermissionPreview(code)

    expect(preview.text).toBe('�[31mred�[0m� plain�')
    expect(preview.fullText).toBe(preview.text)
    expect(preview.characterCount).toBe(code.length)
  })

  test('renders all source line endings as visible newlines', () => {
    const preview = formatReplPermissionPreview('\tfirst\rsecond\r\nthird\u2028fourth\u2029fifth\nsixth')

    expect(preview.text).toBe('\tfirst\nsecond\nthird\nfourth\nfifth\nsixth')
    expect(preview.fullText).toBe(preview.text)
    expect(preview.lineCount).toBe(6)
  })

  test('visibly replaces bidi controls without moving source text', () => {
    expect(formatReplPermissionPreview('first\u202e second\u2069').fullText).toBe('first� second�')
  })

  test('fullText preserves the sanitized script including control character replacement', () => {
    const preview = formatReplPermissionPreview('\u0007hidden\u0007plain')

    expect(preview.fullText).toContain('plain')
    expect(preview.fullText).not.toContain('\u0007')
  })
})

function createTestStreams(): {
  stdout: PassThrough
  stdin: PassThrough & {
    isTTY: boolean
    setRawMode: (mode: boolean) => void
    ref: () => void
    unref: () => void
  }
  getOutput: () => string
  getFrame: () => string
} {
  let output = ''
  const stdout = new PassThrough()
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean
    setRawMode: (mode: boolean) => void
    ref: () => void
    unref: () => void
  }

  stdin.isTTY = true
  stdin.setRawMode = () => {}
  stdin.ref = () => {}
  stdin.unref = () => {}
  ;(stdout as unknown as { columns: number }).columns = 120
  stdout.on('data', chunk => {
    output += chunk.toString()
  })

  return {
    stdout,
    stdin,
    getOutput: () => output,
    getFrame: () => extractLastFrame(output),
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const startedAt = Date.now()

  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return
    await Bun.sleep(10)
  }

  throw new Error('Timed out waiting for REPL permission test condition')
}

function flattenOutput(raw: string): string {
  return stripAnsi(raw).replace(/\s+/g, '')
}

function createToolUseConfirm(
  overrides: Partial<ToolUseConfirm> = {},
): ToolUseConfirm {
  return {
    assistantMessage: {
      type: 'assistant',
      uuid: 'assistant-uuid',
      message: {
        id: 'msg_123',
        type: 'message',
        role: 'assistant',
        content: [],
        model: 'test-model',
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 0,
          output_tokens: 0,
        },
      },
    } as unknown as ToolUseConfirm['assistantMessage'],
    tool: REPLTool as unknown as ToolUseConfirm['tool'],
    description: 'run a script',
    input: {
      code: 'return 1',
    },
    toolUseContext: {} as ToolUseConfirm['toolUseContext'],
    toolUseID: 'toolu_repl',
    permissionResult: {
      behavior: 'ask',
      message: 'Permission required',
    },
    permissionPromptStartTimeMs: Date.now(),
    onUserInteraction: mock(() => {}),
    onAbort: mock(() => {}),
    onAllow: mock(() => {}),
    onReject: mock(() => {}),
    recheckPermission: mock(async () => {}),
    ...overrides,
  } as ToolUseConfirm
}

async function renderReplPermission(
  toolUseConfirm: ToolUseConfirm,
  callbacks: {
    onDone?: () => void
    onReject?: () => void
    fullAccessAvailable?: boolean
  } = {},
): Promise<{
  stdin: ReturnType<typeof createTestStreams>['stdin']
  getOutput: () => string
  getFrame: () => string
  cleanup: () => void
}> {
  const { stdout, stdin, getOutput, getFrame } = createTestStreams()
  const root = await createRoot({
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })

  const baseState = getDefaultAppState()
  const initialState = {
    ...baseState,
    toolPermissionContext: {
      ...baseState.toolPermissionContext,
      isBypassPermissionsModeAvailable: callbacks.fullAccessAvailable ?? false,
    },
  }

  root.render(
    React.createElement(AppStateProvider, {
      initialState,
      children: React.createElement(REPLPermissionRequest, {
        toolUseConfirm,
        toolUseContext: toolUseConfirm.toolUseContext,
        onDone: callbacks.onDone ?? (() => {}),
        onReject: callbacks.onReject ?? (() => {}),
        verbose: false,
        workerBadge: undefined,
      }),
    }),
  )

  await waitFor(() =>
    stripAnsi(getOutput()).includes('Do you want to proceed?'),
  )

  return {
    stdin,
    getOutput,
    getFrame,
    cleanup: () => {
      root.unmount()
      stdin.end()
      stdout.end()
    },
  }
}

describe('REPLPermissionRequest', () => {
  let restoreAlwaysAllow: (() => void) | undefined
  beforeEach(async () => {
    await acquireSharedMutationLock('components/permissions/REPLPermissionRequest.test.ts')
    const alwaysAllow = spyOn(permissionsLoader, 'shouldShowAlwaysAllowOptions').mockReturnValue(true)
    restoreAlwaysAllow = () => alwaysAllow.mockRestore()
  })
  afterEach(() => {
    try {
      restoreAlwaysAllow?.()
    } finally {
      releaseSharedMutationLock()
    }
  })

  test('persistent approval discloses and stores the blanket local rule', async () => {
    const onAllow = mock(() => {})
    const toolUseConfirm = createToolUseConfirm({ onAllow })
    const mounted = await renderReplPermission(toolUseConfirm)

    try {
      const flat = flattenOutput(mounted.getOutput())

      expect(flat).toContain('allfutureREPLscripts')
      mounted.stdin.write('2')
      await waitFor(() => onAllow.mock.calls.length > 0)
      expect(toolUseConfirm.onAllow).toHaveBeenCalledWith(toolUseConfirm.input, [{
        type: 'addRules',
        rules: [{ toolName: 'REPL' }],
        behavior: 'allow',
        destination: 'localSettings',
      }], undefined)
    } finally {
      mounted.cleanup()
    }
  })

  test('full access changes the session permission mode', async () => {
    const prompt = spyOn(dangerousModePrompt, 'getStartupDangerousPermissionPromptState')
      .mockReturnValue({ shouldShow: false, mode: 'fullAccess' })
    const onAllow = mock(() => {})
    const toolUseConfirm = createToolUseConfirm({ onAllow })
    const mounted = await renderReplPermission(toolUseConfirm, { fullAccessAvailable: true })
    try {
      mounted.stdin.write('3')
      await waitFor(() => onAllow.mock.calls.length > 0)
      expect(toolUseConfirm.onAllow).toHaveBeenCalledWith(toolUseConfirm.input, [{
        type: 'setMode', mode: 'fullAccess', destination: 'session',
      }], undefined)
    } finally {
      mounted.cleanup()
      prompt.mockRestore()
    }
  })

  test('show full script toggle reveals omitted middle content without deciding the permission', async () => {
    const middleMarker = 'MIDDLE_SECRET_MARKER'
    const code = `${'a'.repeat(7_000)}\n${middleMarker}\n${'b'.repeat(3_000)}`
    const onDone = mock(() => {})
    const onReject = mock(() => {})
    const toolUseConfirm = createToolUseConfirm({ input: { code } })
    const mounted = await renderReplPermission(toolUseConfirm, {
      onDone,
      onReject,
    })

    try {
      expect(flattenOutput(mounted.getOutput())).not.toContain(middleMarker)
      expect(flattenOutput(mounted.getOutput())).toContain('Showfullscript')

      mounted.stdin.write('4')

      await waitFor(() =>
        flattenOutput(mounted.getOutput()).includes(middleMarker),
      )

      expect(onDone).not.toHaveBeenCalled()
      expect(onReject).not.toHaveBeenCalled()
      expect(toolUseConfirm.onAllow).not.toHaveBeenCalled()
      expect(toolUseConfirm.onReject).not.toHaveBeenCalled()
      expect(flattenOutput(mounted.getOutput())).toContain(
        'Showtruncatedpreview',
      )
    } finally {
      mounted.cleanup()
    }
  })

  test('toggling back hides the omitted middle content again without deciding the permission', async () => {
    const middleMarker = 'MIDDLE_SECRET_MARKER'
    const code = `${'a'.repeat(7_000)}\n${middleMarker}\n${'b'.repeat(3_000)}`
    const onDone = mock(() => {})
    const toolUseConfirm = createToolUseConfirm({ input: { code } })
    const mounted = await renderReplPermission(toolUseConfirm, { onDone })

    try {
      mounted.stdin.write('4')
      await waitFor(() =>
        flattenOutput(mounted.getOutput()).includes(middleMarker),
      )

      mounted.stdin.write('4')
      await waitFor(() =>
        !flattenOutput(mounted.getFrame()).includes(middleMarker) &&
        flattenOutput(mounted.getFrame()).includes('Showfullscript'),
      )

      expect(flattenOutput(mounted.getFrame())).not.toContain(middleMarker)
      expect(onDone).not.toHaveBeenCalled()
      expect(toolUseConfirm.onAllow).not.toHaveBeenCalled()
      expect(toolUseConfirm.onReject).not.toHaveBeenCalled()
    } finally {
      mounted.cleanup()
    }
  })
})
