import { PassThrough } from 'node:stream'

import { afterAll, expect, mock, test } from 'bun:test'
import React from 'react'
import { stripVTControlCharacters as stripAnsi } from 'node:util'

import { createRoot, Text } from '../../ink.js'
import { KeybindingSetup } from '../../keybindings/KeybindingProviderSetup.js'
import { AppStateProvider } from '../../state/AppState.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
import { ThemeProvider } from '.././design-system/ThemeProvider.js'

const SYNC_START = '\x1B[?2026h'
const SYNC_END = '\x1B[?2026l'

// The bundler normally injects MACRO; the OAuth step's header reads it.
// Shards run without --isolate, so save the prior value and restore it in
// afterAll; otherwise this global leaks into later test files in the shard.
const savedMacro = (globalThis as Record<string, unknown>).MACRO
;(globalThis as Record<string, unknown>).MACRO = {
  ...((globalThis as Record<string, unknown>).MACRO as object | undefined),
  VERSION: 'test-version',
  DISPLAY_VERSION: 'test-version',
}

const actualNonce = `${Date.now()}-${Math.random()}`
const actualGracefulShutdown = {
  ...(await import(`../../utils/gracefulShutdown.js?onboarding-actual=${actualNonce}`)),
} as typeof import('../../utils/gracefulShutdown.js')
const actualAuth = {
  ...(await import(`../../utils/auth.js?onboarding-actual=${actualNonce}`)),
} as typeof import('../../utils/auth.js')
const actualPreflight = {
  ...(await import(`../../utils/preflightChecks.js?onboarding-actual=${actualNonce}`)),
} as typeof import('../../utils/preflightChecks.js')
const actualTerminalSetup = {
  ...(await import(`../../commands/terminalSetup/terminalSetup.js?onboarding-actual=${actualNonce}`)),
} as typeof import('../../commands/terminalSetup/terminalSetup.js')

const gracefulShutdownSync = mock((_code?: number) => {})
let anthropicAuthEnabled = true

mock.module('../../utils/gracefulShutdown.js', () => ({
  ...actualGracefulShutdown,
  gracefulShutdownSync,
}))
mock.module('../../utils/auth.js', () => ({
  ...actualAuth,
  isAnthropicAuthEnabled: () => anthropicAuthEnabled,
}))
mock.module('../../utils/preflightChecks.js', () => ({
  ...actualPreflight,
  PreflightStep: function PreflightStep(props: {
    onSuccess: () => void
  }): React.ReactNode {
    React.useEffect(() => props.onSuccess(), [props.onSuccess])
    return <Text>Checking endpoints…</Text>
  },
}))
mock.module('../../commands/terminalSetup/terminalSetup.js', () => ({
  ...actualTerminalSetup,
  shouldOfferTerminalSetup: () => false,
}))

await acquireSharedMutationLock('components/Onboarding.test.tsx')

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

  return lastFrame ?? output
}

function createTestStreams(): {
  stdout: PassThrough
  stdin: PassThrough & {
    isTTY: boolean
    setRawMode: (mode: boolean) => void
    ref: () => void
    unref: () => void
  }
  getOutput: () => string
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

  return { stdout, stdin, getOutput: () => output }
}

async function waitForFrame(
  getOutput: () => string,
  predicate: (frame: string) => boolean,
  timeoutMs = 3000,
): Promise<string> {
  const startedAt = Date.now()
  let frame = ''
  while (Date.now() - startedAt < timeoutMs) {
    frame = stripAnsi(extractLastFrame(getOutput()))
    if (predicate(frame)) {
      // Let the input effect register before the caller types.
      await Bun.sleep(25)
      return frame
    }
    await Bun.sleep(10)
  }
  throw new Error('Timed out waiting for Onboarding frame')
}

async function mountOnboarding(onDone = () => {}): Promise<{
  stdin: PassThrough
  getOutput: () => string
  dispose: () => Promise<void>
}> {
  const { Onboarding } = await import(
    `.././Onboarding.js?onboarding-${Date.now()}-${Math.random()}`
  )
  const { stdout, stdin, getOutput } = createTestStreams()
  const root = await createRoot({
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })

  root.render(
    <ThemeProvider initialState="dark" onThemeSave={() => {}}>
      <AppStateProvider>
        <KeybindingSetup>
          <Onboarding onDone={onDone} />
        </KeybindingSetup>
      </AppStateProvider>
    </ThemeProvider>,
  )

  return {
    stdin,
    getOutput,
    dispose: async () => {
      root.unmount()
      stdin.end()
      stdout.end()
      await Bun.sleep(0)
    },
  }
}

afterAll(() => {
  try {
    mock.restore()
  } finally {
    ;(globalThis as Record<string, unknown>).MACRO = savedMacro
    releaseSharedMutationLock()
  }
})

test('agreement step advances to the theme step on Continue', async () => {
  anthropicAuthEnabled = false
  gracefulShutdownSync.mockClear()
  const mounted = await mountOnboarding()
  try {
    await waitForFrame(mounted.getOutput, frame =>
      frame.includes('Warnings and User Agreements'),
    )

    // The first option, "I agree and continue", is focused by default.
    mounted.stdin.write('\r')

    await waitForFrame(mounted.getOutput, frame =>
      frame.includes('Congrats & Welcome to OpenClaude family.'),
    )
    expect(gracefulShutdownSync).not.toHaveBeenCalled()
  } finally {
    await mounted.dispose()
  }
})

test('agreement step exits without advancing when Exit is selected', async () => {
  anthropicAuthEnabled = false
  gracefulShutdownSync.mockClear()
  const onDone = mock(() => {})
  const mounted = await mountOnboarding(onDone)
  try {
    await waitForFrame(mounted.getOutput, frame =>
      frame.includes('Warnings and User Agreements'),
    )

    // Move to "Exit OpenClaude" and confirm.
    mounted.stdin.write('j')
    await Bun.sleep(25)
    mounted.stdin.write('\r')

    await waitForFrame(mounted.getOutput, () => gracefulShutdownSync.mock.calls.length > 0)
    expect(gracefulShutdownSync).toHaveBeenCalledWith(0)
    expect(onDone).not.toHaveBeenCalled()
    expect(stripAnsi(extractLastFrame(mounted.getOutput()))).not.toContain(
      'Congrats & Welcome to OpenClaude family.',
    )
  } finally {
    await mounted.dispose()
  }
})

test('Escape on the agreement step requests a graceful exit', async () => {
  anthropicAuthEnabled = false
  gracefulShutdownSync.mockClear()
  const onDone = mock(() => {})
  const mounted = await mountOnboarding(onDone)
  try {
    await waitForFrame(mounted.getOutput, frame =>
      frame.includes('Warnings and User Agreements'),
    )

    mounted.stdin.write('\x1b')

    await waitForFrame(mounted.getOutput, () => gracefulShutdownSync.mock.calls.length > 0)
    expect(gracefulShutdownSync).toHaveBeenCalledWith(0)
    expect(onDone).not.toHaveBeenCalled()
  } finally {
    await mounted.dispose()
  }
})

test('theme selection advances past the preflight step when OAuth is enabled', async () => {
  anthropicAuthEnabled = true
  gracefulShutdownSync.mockClear()
  const mounted = await mountOnboarding()
  try {
    await waitForFrame(mounted.getOutput, frame =>
      frame.includes('Warnings and User Agreements'),
    )
    mounted.stdin.write('\r')

    await waitForFrame(mounted.getOutput, frame =>
      frame.includes('Congrats & Welcome to OpenClaude family.'),
    )
    // Select the focused theme.
    mounted.stdin.write('\r')

    // Preflight is mocked to succeed immediately, then the OAuth step opens
    // with its provider-neutral prompt.
    await waitForFrame(mounted.getOutput, frame =>
      frame.includes('Please select a brain for your Assistant:'),
    )
    expect(gracefulShutdownSync).not.toHaveBeenCalled()
  } finally {
    await mounted.dispose()
  }
})

test('theme selection ends onboarding without the OAuth step when OAuth is disabled', async () => {
  anthropicAuthEnabled = false
  gracefulShutdownSync.mockClear()
  const onDone = mock(() => {})
  const mounted = await mountOnboarding(onDone)
  try {
    await waitForFrame(mounted.getOutput, frame =>
      frame.includes('Warnings and User Agreements'),
    )
    mounted.stdin.write('\r')

    await waitForFrame(mounted.getOutput, frame =>
      frame.includes('Congrats & Welcome to OpenClaude family.'),
    )
    mounted.stdin.write('\r')

    // With OAuth disabled there is no oauth step, so the flow finishes and
    // no provider prompt appears.
    await waitForFrame(mounted.getOutput, () => onDone.mock.calls.length > 0)
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(stripAnsi(extractLastFrame(mounted.getOutput()))).not.toContain(
      'Please select a brain for your Assistant:',
    )
    expect(gracefulShutdownSync).not.toHaveBeenCalled()
  } finally {
    await mounted.dispose()
  }
})
