import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join, relative } from 'path'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
import {
  getEmptyToolPermissionContext,
  type ToolPermissionContext,
} from '../../Tool.js'
import { glob } from '../glob.js'

const originalCwd = process.cwd()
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
  // ripgrep inherits this directory, as it does in a real session.
  process.chdir(repo)
})

afterEach(async () => {
  try {
    process.chdir(originalCwd)
    await rm(root, { recursive: true, force: true })
  } finally {
    releaseSharedMutationLock()
  }
})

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

test('still hides files under a Read deny rule', async () => {
  const context: ToolPermissionContext = {
    ...getEmptyToolPermissionContext(),
    alwaysDenyRules: { session: ['Read(packages/app/private/**)'] },
  }
  const app = join(repo, 'packages', 'app')
  expect(await search('private/*.ts', app)).toEqual([
    'repo/packages/app/private/key.ts',
  ])
  expect(await search('private/*.ts', app, context)).toEqual([])
})
