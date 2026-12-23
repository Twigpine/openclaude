import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { getErrorGuidance } from '../../../commands/plugin/PluginErrors.js'
import { createPluginFromPath } from '../pluginLoader.js'
import { validatePluginContents } from '../validatePlugin.js'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'module-hooks-'))
  await mkdir(join(root, '.claude-plugin'))
  await mkdir(join(root, 'hooks'))
  await writeFile(
    join(root, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'module-hooks', version: '1.0.0' }),
  )
})
afterEach(() => rm(root, { recursive: true, force: true }))

async function load(hooksJson: unknown) {
  await writeFile(join(root, 'hooks', 'hooks.json'), JSON.stringify(hooksJson))
  return createPluginFromPath(root, 'module-hooks@test', true, 'module-hooks')
}

test('explains that module-based hooks are unsupported (#2636)', async () => {
  const { errors } = await load({ modules: ['./register.tsx'] })
  expect(errors).toHaveLength(1)
  const error = errors[0]!
  if (error.type !== 'hook-load-failed') throw new Error(error.type)
  expect(error.reason).toContain('does not support')
  expect(getErrorGuidance(error)).toContain('plugin author')
})

test('only describes the module file when the plugin has other hooks', async () => {
  const hooks = { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] }
  await writeFile(
    join(root, '.claude-plugin', 'plugin.json'),
    JSON.stringify({
      name: 'module-hooks',
      version: '1.0.0',
      hooks: './extra-hooks.json',
    }),
  )
  await writeFile(join(root, 'extra-hooks.json'), JSON.stringify({ hooks }))

  const { plugin, errors } = await load({ modules: ['./register.tsx'] })
  expect(plugin.hooksConfig).toEqual(hooks as never)
  expect(errors).toHaveLength(1)
  const error = errors[0]!
  if (error.type !== 'hook-load-failed') throw new Error(error.type)
  expect(error.hookPath).toEndWith(join('hooks', 'hooks.json'))
  expect(error.reason).toBe(
    'This hooks file registers hooks through script modules ("modules"), which OpenClaude does not support. The modules in this file will not run.',
  )
})

test('plugin validation reports the same problem', async () => {
  await load({ modules: ['./register.tsx'] })
  const results = await validatePluginContents(root)
  const messages = results.flatMap(r => r.errors.map(e => e.message))
  expect(messages.join('\n')).toContain('does not support')
})

test('still loads ordinary hooks and reports ordinary mistakes', async () => {
  const hooks = { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] }
  const valid = await load({ hooks, modules: ['./register.tsx'] })
  expect(valid.errors).toEqual([])
  expect(valid.plugin.hooksConfig).toEqual(hooks as never)

  const { errors } = await load({ hook: {} })
  const error = errors[0]!
  if (error.type !== 'hook-load-failed') throw new Error(error.type)
  expect(error.reason).not.toContain('does not support')
  expect(getErrorGuidance(error)).toContain('syntax and structure')
})
