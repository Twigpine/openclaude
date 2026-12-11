import { afterAll, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'events'
import { PassThrough } from 'stream'

// Decoding a chunk of ripgrep stdout on its own corrupts a multi-byte UTF-8
// character split across two pipe chunks. These tests feed exactly that split
// through the real spawn paths in ripgrep.ts.

type FakeChild = EventEmitter & {
  stdout: PassThrough
  stderr: PassThrough
  kill: () => boolean
}

let nextChunks: Uint8Array[] = []

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = () => true
  setTimeout(() => {
    for (const chunk of nextChunks) child.stdout.write(chunk)
    child.stdout.end()
    child.emit('close', 0, null)
  }, 0)
  return child
}

// Keep the real implementations so afterAll can put them back: mock.module()
// overrides persist for the whole test process, and mock.restore() alone does
// not restore module exports.
const realChildProcess = require('node:child_process')
const realBundledMode = await import(`./bundledMode.js?real=${Date.now()}`)
const spawnCalls: { command: string; args: readonly string[] }[] = []

mock.module('child_process', () => ({
  ...realChildProcess,
  spawn: (command: string, args: readonly string[]) => {
    spawnCalls.push({ command, args })
    return makeFakeChild()
  },
}))

// Force the embedded (argv0) spawn branch, which is the one that reads stdout
// through child.stdout 'data' events rather than execFile.
mock.module('./bundledMode.js', () => ({
  isInBundledMode: () => true,
  isRunningWithBun: () => true,
}))

const { ripGrep, ripGrepStream } = await import('./ripgrep.js')

afterAll(() => {
  mock.restore()
  mock.module('child_process', () => realChildProcess)
  mock.module('./bundledMode.js', () => realBundledMode)
})

test('ripGrepStream keeps a multi-byte UTF-8 character split across chunks', async () => {
  const bytes = Buffer.from('ñ€x\n', 'utf8')
  // Split inside "ñ" (0xC3 0xB1).
  nextChunks = [bytes.subarray(0, 1), bytes.subarray(1)]

  const lines: string[] = []
  await ripGrepStream(
    ['--vimgrep', 'x'],
    process.cwd(),
    new AbortController().signal,
    chunk => lines.push(...chunk),
  )

  expect(lines).toEqual(['ñ€x'])
})

test('ripGrep keeps a multi-byte UTF-8 character split across chunks', async () => {
  const bytes = Buffer.from('ñ€x\n', 'utf8')
  // Split inside "€" (0xE2 0x82 0xAC): the first chunk ends mid-character.
  nextChunks = [bytes.subarray(0, 4), bytes.subarray(4)]

  const lines = await ripGrep(
    ['--vimgrep', 'x'],
    process.cwd(),
    new AbortController().signal,
  )

  expect(lines).toEqual(['ñ€x'])
  expect(spawnCalls.length).toBeGreaterThan(0)
})

test('ripGrepStream still decodes plain ASCII split across chunks', async () => {
  nextChunks = [Buffer.from('abc'), Buffer.from('def\n')]

  const lines: string[] = []
  await ripGrepStream(
    ['--vimgrep', 'x'],
    process.cwd(),
    new AbortController().signal,
    chunk => lines.push(...chunk),
  )

  expect(lines).toEqual(['abcdef'])
})
