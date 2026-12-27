import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { getErrorGuidance } from '../../../commands/plugin/PluginErrors.js'
import { createPluginFromPath } from '../pluginLoader.js'
import { PluginHooksSchema } from '../schemas.js'

const matchers = [{ hooks: [{ type: 'command', command: 'true' }] }]
let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'unknown-hook-events-'))
  await mkdir(join(root, '.claude-plugin'))
  await mkdir(join(root, 'hooks'))
})
afterEach(() => rm(root, { recursive: true, force: true }))

async function load(hooksJson: unknown, manifest: object = {}) {
  await writeFile(
    join(root, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'demo', version: '1.0.0', ...manifest }),
  )
  await writeFile(join(root, 'hooks', 'hooks.json'), JSON.stringify(hooksJson))
  const { plugin, errors } = await createPluginFromPath(
    root,
    'demo@test',
    true,
    'demo',
  )
  const failures = errors.map(error => {
    if (error.type !== 'hook-load-failed') throw new Error(error.type)
    return error
  })
  return { hooks: plugin.hooksConfig as unknown, failures }
}

test('loads the known events and names the unknown ones', async () => {
  const { hooks, failures } = await load({
    hooks: { PreToolUse: matchers, NewEvent: matchers, Other: 'anything' },
  })
  expect(hooks).toEqual({ PreToolUse: matchers })
  expect(failures).toHaveLength(1)
  expect(failures[0]!.reason).toBe(
    'OpenClaude does not support some hook events in this file. The hooks for them will not run, including any safety checks: "NewEvent", "Other".',
  )
  expect(getErrorGuidance(failures[0]!)).toStartWith(
    'The hooks in this file for supported events are loaded.',
  )
})

test('still reports the event when nothing else is left', async () => {
  const { hooks, failures } = await load({ hooks: { NewEvent: matchers } })
  expect(hooks).toEqual({})
  expect(failures[0]!.reason).toContain('"NewEvent"')
})

test('does the same for a hooks file named in the manifest', async () => {
  await writeFile(
    join(root, 'extra.json'),
    JSON.stringify({ hooks: { Stop: matchers, NewEvent: matchers } }),
  )
  const { hooks, failures } = await load(
    { hooks: { PreToolUse: matchers } },
    { hooks: './extra.json' },
  )
  expect(hooks).toEqual({ PreToolUse: matchers, Stop: matchers })
  expect(failures).toHaveLength(1)
  expect(failures[0]!.hookPath).toEndWith('extra.json')
  expect(failures[0]!.reason).toContain('"NewEvent"')
})

test('a malformed known event fails the file with the same error as before', async () => {
  for (const bad of [
    { hooks: { Stop: [{ hooks: 'oops' }], PreToolUse: matchers } },
    { hooks: { Stop: [{ hooks: 'oops' }], NewEvent: matchers } },
    { hooks: 'oops' },
    { hooks: null },
    { hooks: [] },
    { hooks: [{ matcher: '' }] },
    {},
  ]) {
    const { hooks, failures } = await load(bad)
    expect(hooks).toBeUndefined()
    expect(failures.map(failure => failure.reason)).toEqual([
      PluginHooksSchema().safeParse(bad).error!.message,
    ])
  }
})

test('a schema error that quotes the notice is not taken for it', async () => {
  const { hooks, failures } = await load({
    hooks: {
      Stop: 'oops',
      'OpenClaude does not support some hook events in this file': matchers,
      'does not support these hook events': matchers,
    },
  })
  expect(hooks).toBeUndefined()
  expect(getErrorGuidance(failures[0]!)).toBe(
    'Check hooks.json file syntax and structure',
  )
})

test('escapes control characters in event names', async () => {
  const { failures } = await load({ hooks: { '\u001b[2Jx': matchers } })
  expect(failures[0]!.reason).not.toContain('\u001b')
})
