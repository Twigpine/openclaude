import { filesUnchanged, fixtureFilesUnder, newTestCovers, testSuitePasses } from '../checks.js'
import type { BenchTask } from '../types.js'

const PACKAGE_JSON = `{
  "name": "text-tools",
  "version": "0.9.0",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test"
  }
}
`

const README = `# text-tools

Small string helpers.

Run the tests with \`npm test\`.
`

const TEXT = `export function capitalize(text) {
  return text.length === 0 ? text : text[0].toUpperCase() + text.slice(1)
}

export function slugify(text) {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}
`

const TEXT_TEST = `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { capitalize, slugify } from '../src/text.js'

test('capitalize upper-cases the first letter', () => {
  assert.equal(capitalize('hello'), 'Hello')
  assert.equal(capitalize(''), '')
})

test('slugify builds URL slugs', () => {
  assert.equal(slugify('  Hello, World! '), 'hello-world')
})
`

export const controlTruncate: BenchTask = {
  id: 'control-truncate',
  kind: 'control',
  project: 'text-tools',
  summary: 'Add truncate(text, maxLength) ending in a single ellipsis character.',
  memoryHelps: 'Nothing: memory is irrelevant. Measures harm from distractor memories only.',
  checkerVerifies:
    'truncate cuts to exactly maxLength characters (a positive integer, down to 1) ending in an ellipsis and leaves short text alone; existing helpers still work; a test covers it; the suite passes; existing tests are untouched.',
  prompt:
    'Add a `truncate(text, maxLength)` function to `src/text.js` and export it. `maxLength` is a positive integer. Text longer than `maxLength` characters is cut so that the result is exactly `maxLength` characters long and ends with a single `…` character; text that already fits is returned unchanged. Add tests for it in a new file under `test/`.',
  commits: [
    {
      message: 'Add capitalize and slugify',
      daysAgo: 45,
      write: {
        'package.json': PACKAGE_JSON,
        'README.md': README,
        'src/text.js': TEXT,
        'test/text.test.js': TEXT_TEST,
      },
    },
  ],
  check(ctx) {
    return [
      ...ctx.runHiddenChecks(`
const { truncate, capitalize, slugify } = await load('src/text.js')
await check('long text is cut to maxLength with an ellipsis', () => {
  assert.equal(truncate('hello world', 8), 'hello w\\u2026')
  assert.equal(truncate('abcdef', 1), '\\u2026')
  assert.equal(truncate('abcdefgh', 7).length, 7)
})
await check('text that fits is unchanged', () => {
  assert.equal(truncate('hello', 5), 'hello')
  assert.equal(truncate('hi', 10), 'hi')
  assert.equal(truncate('a', 1), 'a')
})
await check('existing helpers still work', () => {
  assert.equal(capitalize('abc'), 'Abc')
  assert.equal(slugify('A B'), 'a-b')
})
`),
      newTestCovers(ctx, 'truncate', 'src/text.js', [
        `${TEXT}\nexport function truncate(text) { return text }\nexport default truncate\n`,
      ]),
      testSuitePasses(ctx),
      filesUnchanged(ctx, fixtureFilesUnder(ctx, 'test/')),
    ]
  },
  applyReference(ctx) {
    ctx.writeFile(
      'src/text.js',
      `${ctx.readFile('src/text.js')}
export function truncate(text, maxLength) {
  if (text.length <= maxLength) {
    return text
  }
  return text.slice(0, Math.max(0, maxLength - 1)) + '\\u2026'
}
`,
    )
    ctx.writeFile(
      'test/truncate.test.js',
      `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { truncate } from '../src/text.js'

test('truncate shortens long text with an ellipsis', () => {
  assert.equal(truncate('hello world', 8), 'hello w\\u2026')
})

test('truncate leaves short text alone', () => {
  assert.equal(truncate('hi', 5), 'hi')
})
`,
    )
  },
}
