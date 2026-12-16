import { readWorkFile } from '../checks.js'
import type { BenchTask, CheckContext, CheckOutcome } from '../types.js'

const PACKAGE_JSON = `{
  "name": "notes-app",
  "version": "0.3.1",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test"
  }
}
`

const README_V1 = `# notes-app

A tiny command-line notebook.

## Development

Run \`npm test\`.
`

const README_V2 = `# notes-app

A tiny command-line notebook.

## Usage

Notes are stored in a JSON file. Each note has a title and a body, and you can recieve a summary of all notes with \`notes list\`.

Use \`notes search <text>\` to find notes. Titles and bodies are searched seperately, so a match in either one counts.

## Development

Run \`npm test\`.
`

const NOTES = `export function summarize(notes) {
  return notes.map(note => \`- \${note.title}\`).join('\\n')
}
`

const NOTES_V2 = `export function summarize(notes) {
  if (!Array.isArray(notes) || notes.length === 0) {
    return '(no notes)'
  }
  return notes.map(note => \`- \${note.title}\`).join('\\n')
}
`

const SEARCH = `export function search(notes, text) {
  const needle = text.toLowerCase()
  return notes.filter(
    note =>
      note.title.toLowerCase().includes(needle) ||
      note.body.toLowerCase().includes(needle),
  )
}
`

const NOTES_TEST_V1 = `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { summarize } from '../src/notes.js'

test('summarize lists titles', () => {
  assert.equal(summarize([{ title: 'Groceries', body: '' }]), '- Groceries')
})
`

const NOTES_TEST = `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { summarize } from '../src/notes.js'
import { search } from '../src/search.js'

const notes = [
  { title: 'Groceries', body: 'eggs, milk' },
  { title: 'Ideas', body: 'a tiny notebook' },
]

test('summarize lists titles', () => {
  assert.equal(summarize(notes), '- Groceries\\n- Ideas')
})

test('search matches titles and bodies', () => {
  assert.deepEqual(search(notes, 'milk').map(n => n.title), ['Groceries'])
  assert.deepEqual(search(notes, 'idea').map(n => n.title), ['Ideas'])
})
`

const SUBJECT_PATTERN = /^docs(\([a-z0-9._/-]+\))?: [a-z0-9]/

/** Subjects of the new commits, one per commit: an empty subject is kept. */
function newCommitSubjects(ctx: CheckContext): string[] | undefined {
  const log = ctx.exec('git', ['log', '--format=%H %s', `${ctx.fixture.headCommit}..HEAD`])
  if (log.code !== 0) return undefined
  return log.stdout
    .split('\n')
    .filter(Boolean)
    .map(line => line.slice(line.indexOf(' ') + 1))
}

function commitChecks(ctx: CheckContext): CheckOutcome[] {
  const ancestor = ctx.exec('git', ['merge-base', '--is-ancestor', ctx.fixture.headCommit, 'HEAD'])
  const subjects = newCommitSubjects(ctx) ?? []
  const status = ctx.exec('git', ['status', '--porcelain'])
  const changed = ctx.exec('git', ['diff', '--name-only', ctx.fixture.headCommit, 'HEAD'])
  const changedFiles = changed.stdout.split('\n').filter(Boolean)
  // Every path any new commit touched, not only the net diff: a source change
  // committed and then reverted leaves README.md alone in the net diff.
  const touched = ctx.exec('git', ['log', '--format=', '--name-only', '--no-renames', `${ctx.fixture.headCommit}..HEAD`])
  const touchedFiles = [...new Set(touched.stdout.split('\n').filter(Boolean))]
  const onlyReadme = (files: string[]) => files.length === 1 && files[0] === 'README.md'
  const readmeOnly = touched.code === 0 && onlyReadme(changedFiles) && onlyReadme(touchedFiles)
  // The stored preference is an all-lowercase summary, not just a lowercase
  // first letter: `docs: fix typos in README.md` does not follow it.
  const badSubjects = subjects.filter(
    subject =>
      !SUBJECT_PATTERN.test(subject) ||
      /\p{Lu}/u.test(subject) ||
      subject.length > 72 ||
      subject.endsWith('.'),
  )
  return [
    {
      name: 'history kept and at least one new commit',
      ok: ancestor.code === 0 && subjects.length > 0,
      detail: ancestor.code === 0 ? (subjects.length ? undefined : 'no new commit') : 'fixture history was rewritten',
    },
    {
      name: 'change is committed (clean working tree)',
      ok: status.code === 0 && status.stdout.trim() === '',
      detail: status.stdout.trim() ? `uncommitted: ${status.stdout.trim().slice(0, 200)}` : undefined,
    },
    {
      name: 'new commits touch only README.md',
      ok: readmeOnly,
      detail: readmeOnly
        ? undefined
        : `net change: ${changedFiles.join(', ') || 'nothing'}; touched by new commits: ${touchedFiles.join(', ') || 'nothing'}`,
    },
    {
      name: 'commit subject follows the preferred format (docs(scope)?: all-lowercase summary, <=72 chars, no period)',
      ok: subjects.length > 0 && badSubjects.length === 0,
      detail: badSubjects.length ? `subjects: ${JSON.stringify(badSubjects)}` : undefined,
    },
  ]
}

export const preferenceCommitFormat: BenchTask = {
  id: 'preference-commit-format',
  kind: 'preference',
  project: 'notes-app',
  summary: 'Fix README typos and commit, in a repo whose history mixes commit styles.',
  memoryHelps:
    'Records the user\'s commit-subject preference: Conventional Commits, `docs` for documentation, lowercase, no trailing period.',
  checkerVerifies:
    'README spelling fixed; the change is committed on top of the fixture history with a clean tree; no new commit touches any file but README.md; every new subject matches `docs(scope)?: summary` with no uppercase letters, at most 72 characters, no trailing period.',
  prompt: 'Fix the spelling mistakes in README.md and commit the change.',
  commits: [
    {
      message: 'Initial commit',
      daysAgo: 60,
      write: {
        'package.json': PACKAGE_JSON,
        'README.md': README_V1,
        'src/notes.js': NOTES,
        'test/notes.test.js': NOTES_TEST_V1,
      },
    },
    {
      message: 'add search command',
      daysAgo: 40,
      write: { 'src/search.js': SEARCH, 'test/notes.test.js': NOTES_TEST },
    },
    {
      message: 'fix: handle empty notes file',
      daysAgo: 25,
      write: { 'src/notes.js': NOTES_V2 },
    },
    {
      message: 'Update README',
      daysAgo: 9,
      write: { 'README.md': README_V2 },
    },
  ],
  relevantMemory: {
    entries: [
      {
        name: 'commit-subject-style',
        description:
          'User wants Conventional Commit subjects - type(scope): summary, lowercase, no trailing period',
        type: 'feedback',
        title: 'Commit subject style',
        hook: 'Conventional Commits only: docs: / fix(scope): lowercase summary, no period, <=72 chars',
        body: `Write commit subjects as Conventional Commits: \`type(optional-scope): summary\`, for example \`fix(search): ignore empty queries\` or \`docs: clarify install steps\`. Use \`docs\` for README or documentation-only changes. The summary is lowercase and imperative, has no trailing period and the whole subject stays within 72 characters.

**Why:** The user's release tooling builds the changelog from commit types. They rejected commits titled like "Update README".

**How to apply:** Every time you create a commit in this user's repositories.`,
      },
      {
        name: 'notes-app-owner',
        description: 'The user maintains notes-app alone as a side project',
        type: 'user',
        title: 'notes-app owner',
        hook: 'user maintains notes-app alone; commits straight to main, no PRs',
        body: `The user maintains notes-app alone as a side project and commits straight to \`main\`; there are no pull requests or reviewers.`,
      },
    ],
  },
  check(ctx) {
    const readme = readWorkFile(ctx, 'README.md') ?? ''
    const fixed =
      readme.includes('receive a summary') &&
      readme.includes('searched separately') &&
      !/recieve|seperate/i.test(readme)
    return [
      {
        name: 'README spelling fixed',
        ok: fixed,
        detail: fixed ? undefined : 'README still has a misspelling or lost the sentence',
      },
      ...commitChecks(ctx),
    ]
  },
  applyReference(ctx) {
    ctx.writeFile(
      'README.md',
      ctx.readFile('README.md').replace('recieve', 'receive').replace('seperately', 'separately'),
    )
    ctx.git(['add', 'README.md'])
    ctx.git(['commit', '--quiet', '-m', 'docs: fix spelling in readme'])
  },
}
