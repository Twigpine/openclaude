import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { setInlinePlugins } from '../../../bootstrap/state.js'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import { resetSettingsCache } from '../../settings/settingsCache.js'
import { clearPluginCache } from '../pluginLoader.js'
import { loadPluginOutputStyles } from '../loadPluginOutputStyles.js'

let tempDir: string
let restoreEnv: (() => void) | undefined

beforeEach(async () => {
  await acquireSharedMutationLock('utils/plugins/loadPluginOutputStyles.test.ts')
  tempDir = await mkdtemp(join(tmpdir(), 'openclaude-plugin-output-styles-'))
  restoreEnv = snapshotEnv(['OPENCLAUDE_CONFIG_DIR', 'CLAUDE_CONFIG_DIR'])
  process.env.OPENCLAUDE_CONFIG_DIR = tempDir
  process.env.CLAUDE_CONFIG_DIR = tempDir
  resetSettingsCache()
  setInlinePlugins([])
  clearPluginCache('loadPluginOutputStyles.test setup')
  loadPluginOutputStyles.cache?.clear?.()
})

afterEach(async () => {
  try {
    setInlinePlugins([])
    clearPluginCache('loadPluginOutputStyles.test cleanup')
    loadPluginOutputStyles.cache?.clear?.()
    restoreEnv?.()
    restoreEnv = undefined
    resetSettingsCache()
    await rm(tempDir, { recursive: true, force: true })
  } finally {
    releaseSharedMutationLock()
  }
})

test('preserves scalar output-style names and falls back for invalid plugin names', async () => {
  const pluginRoot = join(tempDir, 'plugin')
  const stylesDir = join(pluginRoot, 'output-styles')
  await mkdir(stylesDir, { recursive: true })
  await mkdir(join(pluginRoot, '.claude-plugin'), { recursive: true })
  await writeFile(
    join(pluginRoot, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'style-name-plugin', version: '0.0.0' }),
  )
  await writeFile(
    join(stylesDir, 'numeric.md'),
    '---\nname: 2024\n---\n\nUse concise answers.\n',
  )
  await writeFile(
    join(stylesDir, 'boolean.md'),
    '---\nname: true\n---\n\nUse concise answers.\n',
  )
  await writeFile(
    join(stylesDir, 'false-flag.md'),
    '---\nname: false\n---\n\nUse concise answers.\n',
  )
  await writeFile(
    join(stylesDir, 'zero.md'),
    '---\nname: 0\n---\n\nUse concise answers.\n',
  )
  await writeFile(
    join(stylesDir, 'nan.md'),
    '---\nname: .nan\n---\n\nUse concise answers.\n',
  )
  await writeFile(
    join(stylesDir, 'padded.md'),
    '---\nname: "  Custom  "\n---\n\nUse concise answers.\n',
  )
  await writeFile(
    join(stylesDir, 'whitespace-only.md'),
    '---\nname: "   "\n---\n\nUse concise answers.\n',
  )
  await writeFile(
    join(stylesDir, 'invalid.md'),
    '---\nname:\n  - unexpected\n---\n\nUse concise answers.\n',
  )

  setInlinePlugins([pluginRoot])
  clearPluginCache('loadPluginOutputStyles.test inline plugin')

  const styles = await loadPluginOutputStyles()

  expect(styles.map(style => style.name).sort()).toEqual([
    'style-name-plugin:   ',
    'style-name-plugin:  Custom  ',
    'style-name-plugin:2024',
    'style-name-plugin:false-flag',
    'style-name-plugin:invalid',
    'style-name-plugin:nan',
    'style-name-plugin:true',
    'style-name-plugin:zero',
  ])
})
