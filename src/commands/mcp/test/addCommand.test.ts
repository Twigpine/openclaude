import { Command } from '@commander-js/extra-typings'
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'

import * as exitModule from '../../../cli/exit.js'
import * as configModule from '../../../services/mcp/config.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import { registerMcpAddCommand } from '../addCommand.js'

const spies: Array<{ mockRestore: () => void }> = []

beforeEach(async () => {
  await acquireSharedMutationLock('commands/mcp/addCommand.test.ts')
})

afterEach(() => {
  try {
    for (const spy of spies.splice(0)) spy.mockRestore()
  } finally {
    releaseSharedMutationLock()
  }
})

/** Runs `mcp add` and returns what it would save, or the error it reports. */
async function add(...args: string[]) {
  let saved: unknown
  const fail = (message?: string) => {
    throw new Error(message)
  }
  spies.push(
    spyOn(configModule, 'addMcpConfig').mockImplementation(
      async (name, config, scope) => {
        saved = { name, scope, ...(config as object) }
      },
    ),
    spyOn(exitModule, 'cliOk').mockImplementation((() => {}) as never),
    spyOn(exitModule, 'cliError').mockImplementation(fail as never),
    spyOn(process.stdout, 'write').mockImplementation(() => true),
  )
  // Positional options as in main.tsx, so that `add` gets every word.
  const program = new Command('openclaude').enablePositionalOptions()
  const mcp = program.command('mcp').enablePositionalOptions()
  registerMcpAddCommand(mcp as unknown as Command)
  for (const command of [program, mcp, ...mcp.commands]) {
    command.exitOverride().configureOutput({ writeErr: () => {} })
  }
  await program.parseAsync(['mcp', 'add', ...args], { from: 'user' })
  return saved
}

const stdio = {
  name: 'my-server',
  scope: 'local',
  type: 'stdio',
  command: 'npx',
  args: ['my-mcp-server'],
}

test.each([
  ['before the name', ['-e', 'A=1', 'my-server', '--', 'npx', 'my-mcp-server']],
  ['after the name', ['my-server', '-e', 'A=1', '--', 'npx', 'my-mcp-server']],
  ['long form', ['--env', 'A=1', 'my-server', '--', 'npx', 'my-mcp-server']],
  ['without --', ['-e', 'A=1', 'my-server', 'npx', 'my-mcp-server']],
])('takes one variable %s', async (_name, args) => {
  expect(await add(...args)).toEqual({ ...stdio, env: { A: '1' } })
})

test.each([
  ['repeated', ['-e', 'A=1', '-e', 'B=x=y z', 'my-server']],
  ['in one list', ['-e', 'A=1', 'B=x=y z', 'my-server']],
  ['in one list after the name', ['my-server', '-e', 'A=1', 'B=x=y z']],
])('takes several variables %s', async (_name, args) => {
  expect(await add(...args, '--', 'npx', 'my-mcp-server')).toEqual({
    ...stdio,
    env: { A: '1', B: 'x=y z' },
  })
})

test('leaves the options of the server command alone', async () => {
  expect(
    await add('my-server', '--', 'npx', '-e', 'A=1', 'x', '-H', 'B: 2', 'y'),
  ).toMatchObject({ args: ['-e', 'A=1', 'x', '-H', 'B: 2', 'y'], env: {} })
})

test('still reports a variable without a value', async () => {
  await expect(
    add('-e', 'WRONG', 'my-server', '--', 'npx', 'my-mcp-server'),
  ).rejects.toThrow('Invalid environment variable format: WRONG')
})

const url = 'https://example.test/mcp'
test.each([
  ['before the name', ['-H', 'X-Key: a b', 'Y: 2', 'web', url]],
  ['between name and URL', ['web', '--header', 'X-Key: a b', 'Y: 2', url]],
  ['after the URL', ['web', url, '-H', 'X-Key: a b', '-H', 'Y: 2']],
])('takes headers %s', async (_name, args) => {
  expect(await add('--transport', 'http', ...args)).toMatchObject({
    name: 'web',
    url,
    headers: { 'X-Key': 'a b', Y: '2' },
  })
})

test.each([
  ['before the name', ['-H', 'A: 1', 'X-Path://share', ' B : 2', 'web', url]],
  ['before the URL', ['web', '-H', 'A: 1', 'X-Path://share', ' B : 2', url]],
  ['after the URL', ['web', url, '-H', 'A: 1', 'X-Path://share', ' B : 2']],
])('takes unusual headers %s', async (_name, args) => {
  expect(await add('--transport', 'http', ...args)).toMatchObject({
    name: 'web',
    url,
    headers: { A: '1', 'X-Path': '//share', B: '2' },
  })
})

test('takes a URL with a query between two lists', async () => {
  const withQuery = `${url}?a=b`
  expect(
    await add('-t', 'http', 'web', '-e', 'A=1', withQuery, '-H', 'B: 2'),
  ).toMatchObject({ url: withQuery, headers: { B: '2' } })
})

test.each([
  ['header', ['--transport', 'http', 'web', url, '-H', 'A: 1', 'WRONG']],
  ['variable', ['my-server', 'npx', '-e', 'A=1', 'WRONG']],
  ['variable after "-"', ['-', 'npx', '-e', 'A=1', 'WRONG']],
  ['variable before --', ['my-server', '-e', 'A=1', 'WRONG', '--', 'npx']],
])('still reports a wrong %s', async (_name, args) => {
  await expect(add(...args)).rejects.toThrow('WRONG')
})

test('leaves the value of another option alone', async () => {
  expect(
    await add('--transport', 'http', '--client-id', '-e', 'web', url),
  ).toMatchObject({ name: 'web', url, oauth: { clientId: '-e' } })
})

test.each([
  ['before the name', ['-e', 'A=1', 'B:C=2', 'D E=3', 'my-server']],
  ['after the name', ['my-server', '-e', 'A=1', 'B:C=2', 'D E=3']],
])('takes unusual variable names %s', async (_name, args) => {
  expect(await add(...args, '--', 'npx', 'my-mcp-server')).toEqual({
    ...stdio,
    env: { A: '1', 'B:C': '2', 'D E': '3' },
  })
})
