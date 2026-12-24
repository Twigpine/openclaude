import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { setInlinePlugins } from '../../../bootstrap/state.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import { clearPluginCache } from '../pluginLoader.js'
import { loadPluginOutputStyles } from '../loadPluginOutputStyles.js'

let tempDir: string

beforeEach(async () => {
  await acquireSharedMutationLock('utils/plugins/loadPluginOutputStyles.test.ts')
  tempDir = await mkdtemp(join(tmpdir(), 'openclaude-plugin-output-styles-'))
  setInlinePlugins([])
  clearPluginCache('loadPluginOutputStyles.test setup')
  loadPluginOutputStyles.cache?.clear?.()
})

afterEach(async () => {
  try {
    setInlinePlugins([])
    clearPluginCache('loadPluginOutputStyles.test cleanup')
    loadPluginOutputStyles.cache?.clear?.()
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
    join(stylesDir, 'padded.md'),
    '---\nname: "  Custom  "\n---\n\nUse concise answers.\n',
  )
  await writeFile(
    join(stylesDir, 'invalid.md'),
    '---\nname:\n  - unexpected\n---\n\nUse concise answers.\n',
  )

  setInlinePlugins([pluginRoot])
  clearPluginCache('loadPluginOutputStyles.test inline plugin')

  const styles = await loadPluginOutputStyles()

  expect(styles.map(style => style.name).sort()).toEqual([
    'style-name-plugin:  Custom  ',
    'style-name-plugin:2024',
    'style-name-plugin:invalid',
    'style-name-plugin:true',
  ])
})
