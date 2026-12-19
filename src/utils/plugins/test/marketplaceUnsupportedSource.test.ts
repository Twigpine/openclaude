import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { snapshotEnv } from '../../../test/envSnapshot.js'

import { detectDelistedPlugins } from '.././pluginBlocklist.js'
import { PluginMarketplaceSchema } from '.././schemas.js'

// @ts-expect-error -- query-string cache-buster (see marketplaceManager.test.ts)
import { _test } from '.././marketplaceManager.js?bust=marketplace-unsupported-source'

const { loadAndCacheMarketplace } = _test

const urlNonce = `${Date.now()}-${Math.random()}`
const realAxios = {
  ...await import(`${import.meta.resolve('axios')}?real=url-${urlNonce}`),
} as typeof import('axios')

const GITHUB_ENTRY = {
  name: 'valid-plugin',
  source: { source: 'github', repo: 'owner/valid-plugin' },
  description: 'A plugin this build can install',
}

// Verbatim source object of the `xcode` entry in
// anthropics/claude-plugins-official (added 2026-11-06).
const COMMAND_ENTRY = {
  name: 'xcode',
  source: {
    source: 'command',
    command: 'xcrun agent plugin path --plugin-format claude',
    mode: 'link',
  },
}

const marketplaceJson = (plugins: unknown[]) => ({
  name: 'test-marketplace',
  owner: { name: 'test' },
  plugins,
})

describe('PluginMarketplaceSchema — unsupported plugin source types', () => {
  test('drops an entry whose source type this build does not support', () => {
    const result = PluginMarketplaceSchema().safeParse(
      marketplaceJson([GITHUB_ENTRY, COMMAND_ENTRY]),
    )

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.plugins.map(p => p.name)).toEqual(['valid-plugin'])
  })

  test('names the dropped entries in unsupportedSourcePlugins', () => {
    const result = PluginMarketplaceSchema().safeParse(
      marketplaceJson([GITHUB_ENTRY, COMMAND_ENTRY]),
    )

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.unsupportedSourcePlugins).toEqual(['xcode'])
  })

  test('unsupportedSourcePlugins is empty when every entry is supported', () => {
    const result = PluginMarketplaceSchema().safeParse(
      marketplaceJson([GITHUB_ENTRY]),
    )

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.unsupportedSourcePlugins).toEqual([])
  })

  test('ignores an unsupportedSourcePlugins value supplied by the manifest', () => {
    const result = PluginMarketplaceSchema().safeParse({
      ...marketplaceJson([GITHUB_ENTRY, COMMAND_ENTRY]),
      unsupportedSourcePlugins: ['valid-plugin'],
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.unsupportedSourcePlugins).toEqual(['xcode'])
    expect(result.data.plugins.map(p => p.name)).toEqual(['valid-plugin'])
  })

  test('an installed plugin whose entry is unsupported is not delisted', () => {
    const result = PluginMarketplaceSchema().safeParse({
      ...marketplaceJson([GITHUB_ENTRY, COMMAND_ENTRY]),
      forceRemoveDeletedPlugins: true,
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    const installPath = '/plugins/valid-plugin'
    const installation = { scope: 'user' as const, installPath }
    const installed = {
      version: 2 as const,
      plugins: {
        'valid-plugin@test-marketplace': [installation],
        'xcode@test-marketplace': [{ ...installation, installPath: '/plugins/xcode' }],
        'removed-plugin@test-marketplace': [{ ...installation, installPath: '/plugins/removed' }],
      },
    }
    expect(
      detectDelistedPlugins(installed, result.data, 'test-marketplace'),
    ).toEqual(['removed-plugin@test-marketplace'])
  })

  test('rejects unsupported entries without a valid identity before delisting', () => {
    for (const name of [undefined, null, '', 'has spaces']) {
      const entry = { name, source: { source: 'command' } }
      const result = PluginMarketplaceSchema().safeParse({
        ...marketplaceJson([GITHUB_ENTRY, entry]),
        forceRemoveDeletedPlugins: true,
      })
      expect(result.success).toBe(false)
    }
    const valid = PluginMarketplaceSchema().safeParse({
      ...marketplaceJson([GITHUB_ENTRY, COMMAND_ENTRY]),
      forceRemoveDeletedPlugins: true,
    })
    expect(valid.success).toBe(true)
    if (valid.success) expect(valid.data.unsupportedSourcePlugins).toEqual(['xcode'])
  })

  test('drops any unknown object source type, not only `command`', () => {
    const result = PluginMarketplaceSchema().safeParse(
      marketplaceJson([
        GITHUB_ENTRY,
        { name: 'future-plugin', source: { source: 'tensor', url: 'x' } },
      ]),
    )

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.plugins.map(p => p.name)).toEqual(['valid-plugin'])
  })

  test('loads an empty plugin list when every entry uses an unsupported source', () => {
    const result = PluginMarketplaceSchema().safeParse(
      marketplaceJson([COMMAND_ENTRY]),
    )

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.plugins).toEqual([])
  })

  test('keeps every supported source type', () => {
    const supported = [
      './relative',
      { source: 'npm', package: 'pkg' },
      { source: 'pip', package: 'pkg' },
      { source: 'url', url: 'https://example.com/a.git' },
      { source: 'github', repo: 'owner/a' },
      { source: 'git-subdir', url: 'owner/a', path: 'b' },
    ].map((source, i) => ({ name: `plugin-${i}`, source }))

    const result = PluginMarketplaceSchema().safeParse(
      marketplaceJson(supported),
    )

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.plugins).toHaveLength(supported.length)
  })

  test('reports each dropped entry with its name and source kind', async () => {
    const { findUnsupportedSourcePlugins } = await import('.././schemas.js')
    expect(
      findUnsupportedSourcePlugins([
        GITHUB_ENTRY,
        './relative',
        COMMAND_ENTRY,
        { source: { source: 'tensor' } },
        null,
      ]),
    ).toEqual([
      { name: 'xcode', source: 'command' },
      { name: '<unnamed>', source: 'tensor' },
    ])
  })

  test('still rejects a supported-source entry that is invalid elsewhere', () => {
    const result = PluginMarketplaceSchema().safeParse(
      marketplaceJson([{ ...GITHUB_ENTRY, name: 'has spaces' }]),
    )

    expect(result.success).toBe(false)
    if (result.success) return
    expect(result.error.issues.map(i => i.path.join('.'))).toContain(
      'plugins.0.name',
    )
  })

  test('keeps original error indices around skipped entries', () => {
    for (const entries of [
      [COMMAND_ENTRY, { ...GITHUB_ENTRY, name: 'has spaces' }],
      [COMMAND_ENTRY, COMMAND_ENTRY, { ...GITHUB_ENTRY, name: 'has spaces' }],
      [{ ...GITHUB_ENTRY, name: 'has spaces' }, COMMAND_ENTRY],
    ]) {
      const result = PluginMarketplaceSchema().safeParse(marketplaceJson(entries))
      expect(result.success).toBe(false)
      if (!result.success) {
        const index = entries.findIndex(entry => entry.name === 'has spaces')
        expect(result.error.issues.map(issue => issue.path.join('.'))).toContain(
          `plugins.${index}.name`,
        )
      }
    }
  })

  test('still rejects a source that is not an object or a relative path', () => {
    for (const source of [5, null, 'https://example.com/a.git']) {
      const result = PluginMarketplaceSchema().safeParse(
        marketplaceJson([{ name: 'broken', source }]),
      )

      expect(result.success).toBe(false)
      if (result.success) return
      expect(result.error.issues.map(i => i.path.join('.'))).toContain(
        'plugins.0.source',
      )
    }
  })
})

describe('loadAndCacheMarketplace — unsupported plugin source types', () => {
  let tempDir: string
  let restoreEnv: (() => void) | undefined

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'mp-unsupported-source-'))
    restoreEnv = snapshotEnv(['CLAUDE_CODE_PLUGIN_CACHE_DIR'])
    // getPluginsDirectory() honours this variable, so the cache lands in tempDir.
    process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR = tempDir
    mkdirSync(join(tempDir, 'src', '.claude-plugin'), { recursive: true })
  })

  afterEach(() => {
    restoreEnv?.()
    restoreEnv = undefined
    rmSync(tempDir, { recursive: true, force: true })
  })

  test('loads the marketplace and skips the unsupported entry', async () => {
    writeFileSync(
      join(tempDir, 'src', '.claude-plugin', 'marketplace.json'),
      JSON.stringify(marketplaceJson([GITHUB_ENTRY, COMMAND_ENTRY])),
    )

    const result = await loadAndCacheMarketplace!({
      source: 'directory',
      path: join(tempDir, 'src'),
    })

    expect(result.marketplace.plugins.map(p => p.name)).toEqual(['valid-plugin'])
  })

  test('reports the dropped entry on the loaded marketplace', async () => {
    writeFileSync(
      join(tempDir, 'src', '.claude-plugin', 'marketplace.json'),
      JSON.stringify(marketplaceJson([GITHUB_ENTRY, COMMAND_ENTRY])),
    )

    const result = await loadAndCacheMarketplace!({
      source: 'directory',
      path: join(tempDir, 'src'),
    })

    // A local source is read in place, so the manifest file keeps the entry.
    expect(result.marketplace.unsupportedSourcePlugins).toEqual(['xcode'])
    const source = JSON.parse(
      readFileSync(
        join(tempDir, 'src', '.claude-plugin', 'marketplace.json'),
        'utf8',
      ),
    )
    expect(source.plugins.map((p: { name: string }) => p.name)).toEqual([
      'valid-plugin',
      'xcode',
    ])
  })

  test('authoring validation rejects the runtime-only unsupported list', async () => {
    const { validateMarketplaceManifest } = await import('.././validatePlugin.js')
    const file = join(tempDir, 'src', '.claude-plugin', 'marketplace.json')
    writeFileSync(file, JSON.stringify(marketplaceJson([GITHUB_ENTRY])))
    expect((await validateMarketplaceManifest(file)).success).toBe(true)
    writeFileSync(file, JSON.stringify({
      ...marketplaceJson([GITHUB_ENTRY]),
      unsupportedSourcePlugins: ['xcode'],
    }))
    expect((await validateMarketplaceManifest(file)).success).toBe(false)
  })

  test('still throws for an entry that is invalid for another reason', async () => {
    writeFileSync(
      join(tempDir, 'src', '.claude-plugin', 'marketplace.json'),
      JSON.stringify(
        marketplaceJson([{ ...GITHUB_ENTRY, name: 'has spaces' }]),
      ),
    )

    await expect(
      loadAndCacheMarketplace!({
        source: 'directory',
        path: join(tempDir, 'src'),
      }),
    ).rejects.toThrow(/Failed to parse marketplace file/)
  })
})

// Mock axios so the 'url' source fetches without network. The mock lives in
// this describe block and is restored in afterAll, like the EXDEV block in
// marketplaceManager.test.ts.
describe('loadAndCacheMarketplace (url source) — unsupported plugin source types', () => {
  let loadAndCacheWithMockedAxios:
    | typeof import('.././marketplaceManager.js')._test.loadAndCacheMarketplace
    | undefined
  let tempDir: string
  let restoreEnv: (() => void) | undefined

  beforeAll(async () => {
    mock.module('axios', () => ({
      default: {
        get: async () => ({
          data: marketplaceJson([GITHUB_ENTRY, COMMAND_ENTRY]),
          status: 200,
          headers: {},
        }),
      },
      isAxiosError: () => false,
    }))
    const mod = (await import(`.././marketplaceManager.js?bust=unsupported-source-url-${urlNonce}`
    )) as typeof import('.././marketplaceManager.js')
    loadAndCacheWithMockedAxios = mod._test.loadAndCacheMarketplace
  })

  afterAll(() => {
    mock.module('axios', () => realAxios)
  })

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'mp-unsupported-source-url-'))
    restoreEnv = snapshotEnv(['CLAUDE_CODE_PLUGIN_CACHE_DIR'])
    process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR = tempDir
  })

  afterEach(() => {
    restoreEnv?.()
    restoreEnv = undefined
    rmSync(tempDir, { recursive: true, force: true })
  })

  test('writes the manifest as served, so the unsupported entry survives the cache', async () => {
    const result = await loadAndCacheWithMockedAxios!({
      source: 'url',
      url: 'https://example.com/marketplace.json',
    })

    expect(result.marketplace.plugins.map(p => p.name)).toEqual([
      'valid-plugin',
    ])
    expect(result.marketplace.unsupportedSourcePlugins).toEqual(['xcode'])
    const cached = JSON.parse(readFileSync(result.cachePath, 'utf8'))
    expect(cached.plugins.map((p: { name: string }) => p.name)).toEqual([
      'valid-plugin',
      'xcode',
    ])
    const reread = PluginMarketplaceSchema().safeParse(cached)
    expect(reread.success).toBe(true)
    if (!reread.success) return
    expect(reread.data.unsupportedSourcePlugins).toEqual(['xcode'])
  })
})
