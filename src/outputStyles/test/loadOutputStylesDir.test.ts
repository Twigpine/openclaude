import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { getOutputStyleDirStyles } from '../loadOutputStylesDir.js'
import {
  getClaudeConfigHomeDirOverrideForTesting,
  setClaudeConfigHomeDirForTesting,
} from '../../utils/envUtils.js'
import { loadMarkdownFilesForSubdir } from '../../utils/markdownConfigLoader.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'

let tempDir: string
const originalConfigDir = getClaudeConfigHomeDirOverrideForTesting()

beforeEach(async () => {
  await acquireSharedMutationLock('loadOutputStylesDir.test.ts')
  tempDir = await mkdtemp(join(tmpdir(), 'openclaude-output-style-'))
  setClaudeConfigHomeDirForTesting(join(tempDir, 'user-config'))
  getOutputStyleDirStyles.cache.clear?.()
  loadMarkdownFilesForSubdir.cache.clear?.()
})

afterEach(async () => {
  try {
    setClaudeConfigHomeDirForTesting(originalConfigDir)
    getOutputStyleDirStyles.cache.clear?.()
    loadMarkdownFilesForSubdir.cache.clear?.()
    await rm(tempDir, { recursive: true, force: true })
  } finally {
    releaseSharedMutationLock()
  }
})

test('falls back to the file name when output-style name frontmatter is not a string', async () => {
  const projectDir = join(tempDir, 'project')
  const stylesDir = join(projectDir, '.openclaude', 'output-styles')
  await mkdir(stylesDir, { recursive: true })
  await writeFile(
    join(stylesDir, 'custom.md'),
    '---\nname:\n  - unexpected\n---\n\nUse concise answers.\n',
  )

  const styles = await getOutputStyleDirStyles(projectDir)

  expect(styles).toHaveLength(1)
  expect(styles[0]?.name).toBe('custom')
  expect(styles[0]?.prompt).toBe('Use concise answers.')
})

test('preserves scalar output-style names and surrounding whitespace', async () => {
  const projectDir = join(tempDir, 'project')
  const stylesDir = join(projectDir, '.openclaude', 'output-styles')
  await mkdir(stylesDir, { recursive: true })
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

  const styles = await getOutputStyleDirStyles(projectDir)

  expect(styles.map(style => style.name).sort()).toEqual([
    '   ',
    '  Custom  ',
    '2024',
    'false-flag',
    'nan',
    'true',
    'zero',
  ])
})
