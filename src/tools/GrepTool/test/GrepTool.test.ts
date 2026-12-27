import { expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import { gitFixtureEnv } from '../../../test/gitEnv.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from '../../../Tool.js'
import { runWithCwdOverride } from '../../../utils/cwd.js'
import { relativizeContentLine } from '../../../utils/path.js'
// GlobTool's UI reads GrepTool while loading, so it has to be imported first.
import '../../GlobTool/GlobTool.js'
import { GrepTool } from '../GrepTool.js'
import { getDescription } from '../prompt.js'

// relativizeContentLine strips the known absolute search root from a ripgrep
// content row, so the relative path plus the original ripgrep delimiter and
// content survive verbatim. Passing the root explicitly keeps these assertions
// deterministic across Windows, macOS, and Linux.

test('relativizes a Windows match row without splitting on the drive colon', () => {
  expect(
    relativizeContentLine(
      'C:\\Users\\proj\\src\\file.ts:42:const x = 1',
      'C:\\Users\\proj',
    ),
  ).toBe('src\\file.ts:42:const x = 1')
})

test('relativizes a POSIX match row', () => {
  expect(
    relativizeContentLine('/home/u/p/src/file.ts:42:const x = 1', '/home/u/p'),
  ).toBe('src/file.ts:42:const x = 1')
})

test('relativizes the path:content form (no line number)', () => {
  expect(
    relativizeContentLine('C:\\Users\\proj\\src\\a.ts:const y = 2', 'C:\\Users\\proj'),
  ).toBe('src\\a.ts:const y = 2')
})

test('relativizes a Windows context row (dash-separated -A/-B/-C)', () => {
  expect(
    relativizeContentLine(
      'C:\\Users\\proj\\src\\file.ts-41-const before',
      'C:\\Users\\proj',
    ),
  ).toBe('src\\file.ts-41-const before')
})

test('relativizes a context row with line numbers disabled (path-content)', () => {
  // With show_line_numbers: false, rg omits the `-<n>-` and emits `path-content`.
  // Prefix stripping still works where delimiter parsing could not.
  expect(
    relativizeContentLine(
      'C:\\Users\\proj\\src\\file.ts-const before',
      'C:\\Users\\proj',
    ),
  ).toBe('src\\file.ts-const before')
})

test('relativizes when the cwd itself contains a date-like -<digits>- segment', () => {
  // Regression: a delimiter heuristic would split this row at `-2024-`. Prefix
  // stripping against the known root handles it correctly.
  expect(
    relativizeContentLine(
      'C:\\Users\\proj-2024-01-15\\src\\file.ts-41-context',
      'C:\\Users\\proj-2024-01-15',
    ),
  ).toBe('src\\file.ts-41-context')
})

test('keeps a path outside the root absolute', () => {
  expect(relativizeContentLine('D:\\other\\file.ts:1:x', 'C:\\Users\\proj')).toBe(
    'D:\\other\\file.ts:1:x',
  )
})

test('does not treat a sibling dir with a shared prefix as under the root', () => {
  // `C:\proj2` is not under `C:\proj`; the required trailing separator guards it.
  expect(relativizeContentLine('C:\\proj2\\file.ts:1:x', 'C:\\proj')).toBe(
    'C:\\proj2\\file.ts:1:x',
  )
})

test('handles a drive-root cwd that already ends with a separator', () => {
  expect(relativizeContentLine('C:\\file.ts:1:x', 'C:\\')).toBe('file.ts:1:x')
})

test('relativizes a Windows root spelled with different casing', () => {
  // getCwd() and ripgrep can spell the same root with different casing; Windows
  // paths are case-insensitive, so this must still strip rather than leak.
  expect(
    relativizeContentLine('C:\\Users\\proj\\src\\file.ts:1:x', 'C:\\USERS\\PROJ'),
  ).toBe('src\\file.ts:1:x')
})

test('relativizes a forward-slash root against a backslash line', () => {
  expect(
    relativizeContentLine('C:\\Users\\proj\\src\\file.ts:1:x', 'C:/Users/proj'),
  ).toBe('src\\file.ts:1:x')
})

test('returns an unrelated line unchanged', () => {
  expect(relativizeContentLine('just-some-text', '/home/u/p')).toBe('just-some-text')
})

test('defaults root to the cwd when not supplied', () => {
  // A line that is not under the real cwd is returned untouched, exercising the
  // default-argument path without depending on the cwd's exact value.
  expect(relativizeContentLine('Z:\\nowhere\\x.ts:1:y')).toBe('Z:\\nowhere\\x.ts:1:y')
})

test('count mode reports the total when path is a single file', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'openclaude-grep-')))
  try {
    await writeFile(join(dir, 'a.txt'), 'TODO a\nTODO b\nother\nTODO c\n')
    const context = {
      abortController: new AbortController(),
      getAppState: () => ({
        toolPermissionContext: getEmptyToolPermissionContext(),
      }),
    } as unknown as ToolUseContext

    const { data } = await runWithCwdOverride(dir, () =>
      GrepTool.call(
        { pattern: 'TODO', path: 'a.txt', output_mode: 'count' },
        context,
      ),
    )

    expect(data).toMatchObject({
      content: 'a.txt:3',
      numMatches: 3,
      numFiles: 1,
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

function mappedGrepContent(
  output: Parameters<typeof GrepTool.mapToolResultToToolResultBlockParam>[0],
): string {
  const block = GrepTool.mapToolResultToToolResultBlockParam(output, 'tool-1')
  if (typeof block.content !== 'string') {
    throw new Error('expected string tool result content')
  }
  return block.content
}

function expectGitignoreSkipHint(text: string): void {
  expect(text).toMatch(/\.gitignore/)
  expect(text).toMatch(/path/i)
  expect(text).toMatch(/skip/i)
}

function grepContext(): ToolUseContext {
  return {
    abortController: new AbortController(),
    getAppState: () => ({
      toolPermissionContext: getEmptyToolPermissionContext(),
    }),
  } as unknown as ToolUseContext
}

test('getDescription mentions ignored files are skipped unless path points to them', () => {
  expectGitignoreSkipHint(getDescription())
})

test('empty content-mode result keeps No matches found and hints that ignored files are skipped', () => {
  const text = mappedGrepContent({
    mode: 'content',
    numFiles: 0,
    filenames: [],
    content: '',
  })
  expect(text.startsWith('No matches found')).toBe(true)
  expectGitignoreSkipHint(text)
})

test('empty count-mode result keeps No matches found and hints that ignored files are skipped', () => {
  const text = mappedGrepContent({
    mode: 'count',
    numFiles: 0,
    filenames: [],
    content: '',
    numMatches: 0,
  })
  expect(text.startsWith('No matches found')).toBe(true)
  expectGitignoreSkipHint(text)
})

test('empty files_with_matches result keeps No files found and hints that ignored files are skipped', () => {
  const text = mappedGrepContent({
    mode: 'files_with_matches',
    numFiles: 0,
    filenames: [],
  })
  expect(text.startsWith('No files found')).toBe(true)
  expectGitignoreSkipHint(text)
})

test('non-empty grep results are unchanged by the ignore hint', () => {
  expect(
    mappedGrepContent({
      mode: 'content',
      numFiles: 0,
      filenames: [],
      content: 'src/a.ts:1:const x = 1',
    }),
  ).toBe('src/a.ts:1:const x = 1')

  expect(
    mappedGrepContent({
      mode: 'count',
      numFiles: 1,
      filenames: [],
      content: 'src/a.ts:3',
      numMatches: 3,
    }),
  ).toBe(
    'src/a.ts:3\n\nFound 3 total occurrences across 1 file.',
  )

  expect(
    mappedGrepContent({
      mode: 'files_with_matches',
      numFiles: 1,
      filenames: ['src/a.ts'],
    }),
  ).toBe('Found 1 file\nsrc/a.ts')
})

test('cwd search skips a gitignored-only match and path targeting still finds it', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'openclaude-grep-gi-')))
  const marker = 'UNIQUE_GITIGNORE_HINT_TOKEN_2752'
  try {
    execFileSync('git', ['init'], {
      cwd: dir,
      env: gitFixtureEnv(),
      stdio: 'ignore',
    })
    await writeFile(join(dir, '.gitignore'), 'build/\n')
    await mkdir(join(dir, 'build'))
    await writeFile(join(dir, 'build', 'generated.js'), `export const secret = '${marker}'\n`)
    await writeFile(join(dir, 'src.ts'), 'export const visible = 1\n')

    const context = grepContext()
    await runWithCwdOverride(dir, async () => {
      for (const output_mode of ['files_with_matches', 'content', 'count'] as const) {
        const { data } = await GrepTool.call({ pattern: marker, output_mode }, context)
        const text = mappedGrepContent(data)
        if (output_mode === 'files_with_matches') {
          expect(text.startsWith('No files found')).toBe(true)
        } else {
          expect(text.startsWith('No matches found')).toBe(true)
        }
        expectGitignoreSkipHint(text)
      }

      const { data: hit } = await GrepTool.call(
        { pattern: marker, path: 'build', output_mode: 'content' },
        context,
      )
      const hitText = mappedGrepContent(hit)
      expect(hitText).toContain(marker)
      expect(hitText).not.toMatch(/No matches found/)
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an offset past the last match does not claim ignored files were skipped', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'openclaude-grep-offset-')))
  try {
    execFileSync('git', ['init'], {
      cwd: dir,
      env: gitFixtureEnv(),
      stdio: 'ignore',
    })
    await writeFile(join(dir, 'visible.txt'), 'visible line\n')

    const context = grepContext()
    await runWithCwdOverride(dir, async () => {
      for (const output_mode of ['files_with_matches', 'content', 'count'] as const) {
        const { data: first } = await GrepTool.call(
          { pattern: 'visible', output_mode },
          context,
        )
        const firstText = mappedGrepContent(first)
        expect(firstText).toContain('visible')
        expect(firstText).not.toMatch(/\.gitignore/)

        const { data } = await GrepTool.call(
          { pattern: 'visible', output_mode, offset: 5 },
          context,
        )
        expect(data.appliedOffset).toBe(5)
        const text = mappedGrepContent(data)
        if (output_mode === 'files_with_matches') {
          expect(text.startsWith('No files found')).toBe(true)
        } else {
          expect(text.startsWith('No matches found')).toBe(true)
        }
        expect(text).not.toMatch(/\.gitignore/)
        expect(text).not.toMatch(/skipped by default/)
      }
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
