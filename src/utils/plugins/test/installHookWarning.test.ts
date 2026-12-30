import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  installPluginOp,
  updatePluginOp,
} from '../../../services/plugins/pluginOperations.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import { resetSettingsCache } from '../../settings/settingsCache.js'
import { clearAllCaches } from '../cacheUtils.js'
import {
  addMarketplaceSource,
  clearMarketplacesCache,
} from '../marketplaceManager.js'
import { installPluginFromMarketplace } from '../pluginInstallationHelpers.js'

const savedConfigDir = process.env.OPENCLAUDE_CONFIG_DIR
const savedZipCache = process.env.OPENCLAUDE_PLUGIN_USE_ZIP_CACHE
let root: string

function resetCaches() {
  resetSettingsCache()
  clearMarketplacesCache()
  clearAllCaches()
}

async function writeJson(path: string, value: unknown) {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, JSON.stringify(value))
}

beforeEach(async () => {
  await acquireSharedMutationLock('plugins/installHookWarning.test.ts')
  root = await realpath(await mkdtemp(join(tmpdir(), 'install-hooks-')))
  process.env.OPENCLAUDE_CONFIG_DIR = join(root, 'config')
  delete process.env.OPENCLAUDE_PLUGIN_USE_ZIP_CACHE
  resetCaches()

  const hooks = { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] }
  const market = join(root, 'market')
  for (const [name, hooksJson] of [
    ['modules', { modules: ['./register.tsx'] }],
    ['ordinary', { hooks }],
    ['unknown-event', { hooks: { ...hooks, NoSuchEvent: [] } }],
    [
      'many-events',
      {
        hooks: Object.fromEntries(
          Array.from({ length: 60 }, (_, i) => [`FutureSafetyEvent${i}`, []]),
        ),
      },
    ],
    ['malformed', { hooks: { ...hooks, PreToolUse: 'x' } }],
  ] as const) {
    await writeJson(join(market, name, '.claude-plugin', 'plugin.json'), {
      name,
      version: '1.0.0',
    })
    await writeJson(join(market, name, 'hooks', 'hooks.json'), hooksJson)
  }
  const unknownEvent = { hooks: { ...hooks, NoSuchEvent: [] } }
  const malformed = { hooks: { Stop: 'bad' } }
  for (const [name, standard, extra] of [
    ['unknown-first', unknownEvent, malformed],
    ['malformed-first', malformed, unknownEvent],
  ] as const) {
    await writeJson(join(market, name, '.claude-plugin', 'plugin.json'), {
      name,
      version: '1.0.0',
      hooks: './extra.json',
    })
    await writeJson(join(market, name, 'hooks', 'hooks.json'), standard)
    await writeJson(join(market, name, 'extra.json'), extra)
  }
  await writeJson(join(market, 'missing', '.claude-plugin', 'plugin.json'), {
    name: 'missing',
    version: '1.0.0',
    hooks: './hooks/gone.json',
  })
  await writeJson(join(market, 'odd-path', '.claude-plugin', 'plugin.json'), {
    name: 'odd-path',
    version: '1.0.0',
    hooks: './hooks/\u001b[31mgone\u0001<b>.json',
  })
  await writeJson(join(market, '.claude-plugin', 'marketplace.json'), {
    name: 'hook-market',
    owner: { name: 'test' },
    plugins: [
      { name: 'modules', source: './modules' },
      { name: 'ordinary', source: './ordinary' },
      { name: 'unknown-event', source: './unknown-event' },
      { name: 'many-events', source: './many-events' },
      { name: 'malformed', source: './malformed' },
      { name: 'unknown-first', source: './unknown-first' },
      { name: 'malformed-first', source: './malformed-first' },
      { name: 'missing', source: './missing' },
      { name: 'odd-path', source: './odd-path' },
      { name: 'parent', source: './ordinary', dependencies: ['modules'] },
    ],
  })
  await addMarketplaceSource({ source: 'directory', path: market })
})

afterEach(async () => {
  try {
    if (savedConfigDir === undefined) delete process.env.OPENCLAUDE_CONFIG_DIR
    else process.env.OPENCLAUDE_CONFIG_DIR = savedConfigDir
    if (savedZipCache !== undefined)
      process.env.OPENCLAUDE_PLUGIN_USE_ZIP_CACHE = savedZipCache
    resetCaches()
    await rm(root, { recursive: true, force: true })
  } finally {
    releaseSharedMutationLock()
  }
})

test('plugin install says when the hooks cannot be loaded (#2636)', async () => {
  const result = await installPluginOp('modules@hook-market')
  expect(result.success).toBe(true)
  expect(result.message).toContain('Successfully installed plugin')
  expect(result.message).toContain('OpenClaude does not support')
})

test('/plugin says the same', async () => {
  const result = await installPluginFromMarketplace({
    pluginId: 'modules@hook-market',
    entry: { name: 'modules', source: './modules' } as never,
    marketplaceName: 'hook-market',
  })
  if (!result.success) throw new Error(result.error)
  expect(result.message).toContain('OpenClaude does not support')
})

test('ordinary hooks install without a warning', async () => {
  const result = await installPluginOp('ordinary@hook-market')
  expect(result.message).toBe(
    'Successfully installed plugin: ordinary@hook-market (scope: user)',
  )
})

test('names the hook events that are not supported', async () => {
  const result = await installPluginOp('unknown-event@hook-market')
  expect(result.message.split('\n')[1]).toStartWith(
    'Warning: some hooks of unknown-event could not be loaded. OpenClaude does not support some hook events in this file. The hooks for them will not run, including any safety checks: "NoSuchEvent".',
  )
})

test('a long list of events does not push out the safety warning', async () => {
  const result = await installPluginOp('many-events@hook-market')
  const warning = result.message.split('\n')[1]!
  expect(warning).toContain('including any safety checks')
  expect(warning).toContain('"FutureSafetyEvent0"')
  expect(warning).toEndWith('… Run "openclaude plugin list" for details.')
  expect(warning.length).toBeLessThan(1200)
})

test('long schema errors are left to plugin list', async () => {
  const result = await installPluginOp('malformed@hook-market')
  expect(result.message.split('\n')[1]).toBe(
    'Warning: some hooks of malformed could not be loaded. Run "openclaude plugin list" for details.',
  )
})

test.each(['unknown-first', 'malformed-first'])(
  'keeps the unsupported events when another hooks file is malformed: %s',
  async name => {
    const result = await installPluginOp(`${name}@hook-market`)
    expect(result.message.split('\n')[1]).toBe(
      `Warning: some hooks of ${name} could not be loaded. OpenClaude does not support some hook events in this file. The hooks for them will not run, including any safety checks: "NoSuchEvent". Run "openclaude plugin list" for details.`,
    )
  },
)

test('says when the hooks file named in the manifest is missing', async () => {
  const result = await installPluginOp('missing@hook-market')
  expect(result.hookWarning).toBe(result.message.split('\n')[1])
  expect(result.message.split('\n')[1]).toBe(
    `Warning: some hooks of missing could not be loaded. Hooks file not found: ${join('hooks', 'gone.json')}.`,
  )
})

test('shows an odd hooks path as plain text', async () => {
  const warning = `Hooks file not found: ${join('hooks', 'gone??b?.json')}.`
  const fromCommand = await installPluginOp('odd-path@hook-market')
  expect(fromCommand.hookWarning).toEndWith(warning)

  const fromPluginMenu = await installPluginFromMarketplace({
    pluginId: 'odd-path@hook-market',
    entry: { name: 'odd-path', source: './odd-path' } as never,
    marketplaceName: 'hook-market',
  })
  expect(fromPluginMenu.success && fromPluginMenu.message).toEndWith(warning)
})

test('names a dependency whose hooks cannot be loaded', async () => {
  const result = await installPluginOp('parent@hook-market')
  expect(result.message).toContain('Warning: some hooks of modules could')
  expect(result.message).not.toContain('some hooks of parent')
})

test('plugin update says when the new version has hooks that cannot be loaded', async () => {
  const plugin = join(root, 'market', 'ordinary')
  const release = async (version: string, hooksJson: unknown) => {
    await writeJson(join(plugin, '.claude-plugin', 'plugin.json'), {
      name: 'ordinary',
      version,
    })
    await writeJson(join(plugin, 'hooks', 'hooks.json'), hooksJson)
    return updatePluginOp('ordinary@hook-market', 'user')
  }
  await installPluginOp('ordinary@hook-market')

  const broken = await release('1.1.0', { modules: ['./register.tsx'] })
  expect(broken.success).toBe(true)
  expect(broken.message).toStartWith(
    'Plugin "ordinary" updated from 1.0.0 to 1.1.0 for scope user. Restart to apply changes.\nWarning: some hooks of ordinary could not be loaded.',
  )

  const fixed = await release('1.2.0', { hooks: {} })
  expect(fixed.message).toBe(
    'Plugin "ordinary" updated from 1.1.0 to 1.2.0 for scope user. Restart to apply changes.',
  )
})
