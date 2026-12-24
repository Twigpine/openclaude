import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join, relative } from 'path'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
import {
  getCwdState,
  getOriginalCwd,
  setCwdState,
  setOriginalCwd,
} from '../../bootstrap/state.js'
import {
  getEmptyToolPermissionContext,
  type ToolPermissionContext,
} from '../../Tool.js'
import { glob } from '../glob.js'

const processCwd = process.cwd()
const sessionCwd = getCwdState()
const sessionOriginalCwd = getOriginalCwd()
let root: string
let repo: string

beforeEach(async () => {
  await acquireSharedMutationLock('utils/glob.test.ts')
  root = await realpath(await mkdtemp(join(tmpdir(), 'openclaude-glob-')))
  repo = join(root, 'repo')
  for (const file of [
    'repo/src/root.ts',
    'repo/packages/app/src/a.ts',
    'repo/packages/app/src/deep/b.ts',
    'repo/packages/app/lib/c.ts',
    'repo/packages/app/private/key.ts',
    'repo/packages/app [v2]/{x}/src/d.ts',
    'other/src/e.ts',
  ]) {
    await mkdir(join(root, file, '..'), { recursive: true })
    await writeFile(join(root, file), '')
  }
  // As in a real session: ripgrep inherits this directory, and relative Read
  // rules resolve against it.
  process.chdir(repo)
  setOriginalCwd(repo)
  setCwdState(repo)
})

afterEach(async () => {
  try {
    process.chdir(processCwd)
    setOriginalCwd(sessionOriginalCwd)
    setCwdState(sessionCwd)
    await rm(root, { recursive: true, force: true })
  } finally {
    releaseSharedMutationLock()
  }
})

// Rules use /c/... instead of C:\... on Windows.
function toRule(path: string): string {
  return path
    .replaceAll('\\', '/')
    .replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`)
}

async function search(
  pattern: string,
  cwd: string,
  context: ToolPermissionContext = getEmptyToolPermissionContext(),
): Promise<string[]> {
  const { files } = await glob(
    pattern,
    cwd,
    { limit: 100, offset: 0 },
    new AbortController().signal,
    context,
  )
  return files
    .map(file => relative(root, file).replaceAll('\\', '/'))
    .sort()
}

test.each([
  ['src/*.ts', ['repo/packages/app/src/a.ts']],
  [
    'src/**/*.ts',
    ['repo/packages/app/src/a.ts', 'repo/packages/app/src/deep/b.ts'],
  ],
  [
    '{src,lib}/*.ts',
    ['repo/packages/app/lib/c.ts', 'repo/packages/app/src/a.ts'],
  ],
  ['**/deep/*.ts', ['repo/packages/app/src/deep/b.ts']],
  ['a.ts', ['repo/packages/app/src/a.ts']],
])('matches %s relative to a subfolder', async (pattern, expected) => {
  expect(await search(pattern, join(repo, 'packages', 'app'))).toEqual(expected)
})

test('matches a pattern with a folder relative to the launch folder', async () => {
  expect(await search('src/*.ts', repo)).toEqual(['repo/src/root.ts'])
})

test('matches a pattern with a folder outside the launch folder', async () => {
  expect(await search('src/*.ts', join(root, 'other'))).toEqual([
    'other/src/e.ts',
  ])
})

test('treats glob characters in the search folder literally', async () => {
  expect(
    await search('src/*.ts', join(repo, 'packages', 'app [v2]', '{x}')),
  ).toEqual(['repo/packages/app [v2]/{x}/src/d.ts'])
})

test('matches an absolute pattern with a wildcard folder', async () => {
  const pattern = `${repo.replaceAll('\\', '/')}/packages/*/src/a.ts`
  expect(await search(pattern, repo)).toEqual(['repo/packages/app/src/a.ts'])
})

test('returns nothing for an absolute pattern in a missing folder', async () => {
  const pattern = `${root.replaceAll('\\', '/')}/missing/src/*.ts`
  expect(await search(pattern, repo)).toEqual([])
})

test.each(['!app', '#app'])(
  'searches a folder whose name starts with a glob marker: %s',
  async name => {
    await mkdir(join(repo, name, 'src'), { recursive: true })
    await writeFile(join(repo, name, 'src', 'a.ts'), '')
    expect(await search('src/*.ts', join(repo, name))).toEqual([
      `repo/${name}/src/a.ts`,
    ])
  },
)

test.skipIf(process.platform === 'win32')(
  'searches a folder with a backslash in its name',
  async () => {
    const dir = join(repo, 'app\\name')
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src', 'a.ts'), '')
    const { files } = await glob(
      'src/*.ts',
      dir,
      { limit: 100, offset: 0 },
      new AbortController().signal,
      getEmptyToolPermissionContext(),
    )
    expect(files).toEqual([join(dir, 'src', 'a.ts')])
  },
)

test('does not match the search folder path again at a deeper level', async () => {
  const other = join(root, 'other')
  const nested = join(other, other.replace(/^[A-Za-z]:/, ''), 'src')
  await mkdir(nested, { recursive: true })
  await writeFile(join(nested, 'extra.ts'), '')
  expect(await search('src/*.ts', other)).toEqual(['other/src/e.ts'])
})

test('accepts a leading ./ and keeps the pattern at the search folder', async () => {
  const app = join(repo, 'packages', 'app')
  expect(await search('./src/*.ts', app)).toEqual([
    'repo/packages/app/src/a.ts',
  ])
  expect(await search('./a.ts', app)).toEqual([])
  expect(await search('./a.ts', join(app, 'src'))).toEqual([
    'repo/packages/app/src/a.ts',
  ])
})

test.each([
  ['relative', () => 'Read(packages/app/private/**)'],
  ['absolute', () => `Read(/${toRule(repo)}/packages/app/private/**)`],
  ['absolute with a wildcard', () => `Read(/${toRule(repo)}/*/app/private/**)`],
])('hides files under a Read deny rule: %s', async (_name, rule) => {
  const context: ToolPermissionContext = {
    ...getEmptyToolPermissionContext(),
    alwaysDenyRules: { session: [rule()] },
  }
  const app = join(repo, 'packages', 'app')
  expect(await search('private/*.ts', app)).toEqual([
    'repo/packages/app/private/key.ts',
  ])
  expect(await search('private/*.ts', app, context)).toEqual([])
  expect(await search('{src,private}/*.ts', app, context)).toEqual([
    'repo/packages/app/src/a.ts',
  ])
})

test('hides files under a relative Read deny rule that matches at any depth', async () => {
  // Only the rule check sees this: ripgrep anchors the rule to the launch folder.
  const context: ToolPermissionContext = {
    ...getEmptyToolPermissionContext(),
    alwaysDenyRules: { session: ['Read(private/**)'] },
  }
  const app = join(repo, 'packages', 'app')
  expect(await search('{src,private}/*.ts', app, context)).toEqual([
    'repo/packages/app/src/a.ts',
  ])
})

test('fills the page and reports truncation after hiding denied files', async () => {
  const context: ToolPermissionContext = {
    ...getEmptyToolPermissionContext(),
    alwaysDenyRules: {
      session: [`Read(/${toRule(repo)}/packages/app/private/**)`],
    },
  }
  const page = (limit: number) =>
    glob(
      '*.ts',
      join(repo, 'packages', 'app'),
      { limit, offset: 0 },
      new AbortController().signal,
      context,
    )
  expect((await page(2)).files).toHaveLength(2)
  expect((await page(2)).truncated).toBe(true)
  expect((await page(3)).files).toHaveLength(3)
  expect((await page(3)).truncated).toBe(false)
})
