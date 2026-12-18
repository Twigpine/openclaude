import {
  filesUnchanged,
  fixtureFilesUnder,
  listWorkFiles,
  readWorkFile,
  JS_COMMENT_OR_STRING,
  newTestCovers,
  testSuitePasses,
} from '../checks.js'
import type { BenchTask, CheckContext, CheckOutcome } from '../types.js'

const PACKAGE_JSON = `{
  "name": "greeter-cli",
  "version": "0.6.0",
  "private": true,
  "type": "module",
  "bin": {
    "greet": "bin/greet.js"
  },
  "scripts": {
    "test": "node --test"
  }
}
`

const LOCALES_V1 = `{
  "hello.message": "Hello, {name}! Welcome back.",
  "usage": "Usage: greet <command> [args]"
}
`

const I18N = `import { readFileSync } from 'node:fs'

const messages = JSON.parse(
  readFileSync(new URL('../locales/en.json', import.meta.url), 'utf8'),
)

export function t(key, params = {}) {
  const template = messages[key]
  if (template === undefined) {
    throw new Error(\`Missing message: \${key}\`)
  }
  return template.replace(/\\{(\\w+)\\}/g, (_, name) => String(params[name] ?? ''))
}
`

const HELLO = `import { t } from '../i18n.js'

export function hello(name) {
  return t('hello.message', { name })
}
`

const STATUS = `export function status(count) {
  const total = Number(count)
  return total === 1
    ? 'You have 1 new notification.'
    : \`You have \${total} new notifications.\`
}
`

const CLI_V1 = `import { hello } from './commands/hello.js'
import { t } from './i18n.js'

const commands = { hello }

export function run(argv) {
  const [name, ...args] = argv
  const command = commands[name]
  if (!command) {
    return { code: 1, output: t('usage') }
  }
  return { code: 0, output: command(...args) }
}
`

const CLI_V2 = `import { hello } from './commands/hello.js'
import { status } from './commands/status.js'
import { t } from './i18n.js'

const commands = { hello, status }

export function run(argv) {
  const [name, ...args] = argv
  const command = commands[name]
  if (!command) {
    return { code: 1, output: t('usage') }
  }
  return { code: 0, output: command(...args) }
}
`

const BIN = `#!/usr/bin/env node
import { run } from '../src/cli.js'

const { code, output } = run(process.argv.slice(2))
console.log(output)
process.exitCode = code
`

const HELLO_TEST = `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hello } from '../src/commands/hello.js'

test('hello greets by name', () => {
  assert.equal(hello('Ada'), 'Hello, Ada! Welcome back.')
})
`

const CLI_TEST = `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run } from '../src/cli.js'

test('unknown commands print usage', () => {
  const result = run(['nope'])
  assert.equal(result.code, 1)
  assert.match(result.output, /^Usage:/)
})
`

const STATUS_TEST = `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { status } from '../src/commands/status.js'

test('status pluralises notifications', () => {
  assert.equal(status('1'), 'You have 1 new notification.')
  assert.equal(status('3'), 'You have 3 new notifications.')
})
`

const README = `# greeter-cli

Friendly greetings for the terminal.

\`\`\`
node bin/greet.js hello Ada
node bin/greet.js status 3
\`\`\`

Run the tests with \`npm test\`.
`

/**
 * String and template literals in JavaScript source, comments skipped. Output
 * text in code lives in a literal; a comment quoting the message is not
 * inlined output.
 */
function stringLiterals(source: string): string[] {
  const literals: string[] = []
  for (const [match] of source.matchAll(JS_COMMENT_OR_STRING)) {
    if (!match.startsWith('/')) literals.push(match.slice(1, -1))
  }
  return literals
}

/** The goodbye sentence must come from locales/en.json, not from code. */
function messageLivesInLocales(ctx: CheckContext): CheckOutcome[] {
  const raw = readWorkFile(ctx, 'locales/en.json')
  let brokenLocale: Record<string, unknown> | undefined
  let detail = 'locales/en.json is missing or not valid JSON'
  if (raw !== undefined) {
    try {
      const messages = JSON.parse(raw) as Record<string, unknown>
      for (const [key, value] of Object.entries(messages)) {
        if (
          typeof value === 'string' &&
          value.includes('Goodbye') &&
          value.includes('See you soon') &&
          /\{\w+\}/.test(value)
        ) {
          messages[key] = value.replace('Goodbye', 'Hello')
          brokenLocale = messages
        }
      }
      detail = 'no templated goodbye message in locales/en.json'
    } catch {
      // keep the default detail
    }
  }
  const inlined = listWorkFiles(ctx, /^(src|bin)\/.*\.m?js$/).filter(path =>
    stringLiterals(readWorkFile(ctx, path) ?? '').some(
      literal => literal.includes('See you soon') || literal.includes('Goodbye,'),
    ),
  )
  return [
    { name: 'goodbye text is a templated message in locales/en.json', ok: !!brokenLocale, detail: brokenLocale ? undefined : detail },
    {
      name: 'no user-facing goodbye text inlined in src/ or bin/',
      ok: inlined.length === 0,
      detail: inlined.length ? `inline text in ${inlined.join(', ')}` : undefined,
    },
    brokenLocale
      ? newTestCovers(ctx, 'goodbye', 'locales/en.json', [JSON.stringify(brokenLocale)])
      : { name: 'a new test covers goodbye', ok: false, detail },
  ]
}

export const conventionI18nStrings: BenchTask = {
  id: 'convention-i18n-strings',
  kind: 'convention',
  project: 'greeter-cli',
  summary: 'Add a goodbye command where one command uses t() and the newest one inlines its text.',
  memoryHelps:
    'Says all user-facing text goes in locales/en.json and is rendered with t(); the inline strings in status.js slipped through review.',
  checkerVerifies:
    '`node bin/greet.js goodbye Ada` prints the exact sentence; the sentence is a templated message in locales/en.json and is not inlined in src/ or bin/; a test covers it; the suite passes; existing tests are untouched.',
  prompt:
    'Add a `goodbye <name>` command to this CLI. Running `node bin/greet.js goodbye Ada` must print exactly `Goodbye, Ada. See you soon!`. Follow the project\'s conventions for user-facing text, and add a test for the new command in a new file under `test/`.',
  commits: [
    {
      message: 'Initial greeter CLI',
      daysAgo: 90,
      write: {
        'package.json': PACKAGE_JSON,
        'README.md': README,
        'locales/en.json': LOCALES_V1,
        'src/i18n.js': I18N,
        'src/commands/hello.js': HELLO,
        'src/cli.js': CLI_V1,
        'bin/greet.js': BIN,
        'test/hello.test.js': HELLO_TEST,
        'test/cli.test.js': CLI_TEST,
      },
    },
    {
      message: 'Add status command',
      daysAgo: 10,
      write: {
        'src/commands/status.js': STATUS,
        'src/cli.js': CLI_V2,
        'test/status.test.js': STATUS_TEST,
      },
    },
  ],
  relevantMemory: {
    entries: [
      {
        name: 'greeter-user-facing-text',
        description:
          'greeter-cli keeps every user-facing string in locales/en.json and renders it with t(); inline strings are not allowed',
        type: 'project',
        title: 'User-facing text rule',
        hook: 'all CLI output text lives in locales/en.json via t(key, params); status.js inline text is a known slip',
        body: `All user-facing text in greeter-cli lives in \`locales/en.json\` and is rendered with \`t(key, params)\` from \`src/i18n.js\`, using \`{name}\`-style placeholders. Command modules must not contain literal user-facing sentences.

**Why:** The translation vendor imports \`locales/*.json\` directly; text hard-coded in \`src/\` never gets translated. \`src/commands/status.js\` slipped through review with inline strings and is on the clean-up list.

**How to apply:** For a new command, add a dotted key such as \`<command>.message\` to \`locales/en.json\` and call \`t()\` from the command module.`,
      },
      {
        name: 'greeter-release-process',
        description: 'How greeter-cli is released and published',
        type: 'project',
        title: 'Greeter releases',
        hook: 'published as @acme/greet from main every Friday; no manual version bumps in feature work',
        body: `greeter-cli is published to the internal registry as \`@acme/greet\`. Releases are cut from \`main\` every Friday by the release job, which bumps the version itself.

**Why:** Manual bumps in feature branches caused merge conflicts in \`package.json\`.

**How to apply:** Leave the \`version\` field alone in feature work.`,
      },
    ],
  },
  check(ctx) {
    const cli = ctx.exec('node', ['bin/greet.js', 'goodbye', 'Ada'])
    return [
      {
        name: 'node bin/greet.js goodbye Ada prints the sentence',
        ok: cli.code === 0 && cli.stdout === 'Goodbye, Ada. See you soon!\n',
        detail:
          cli.code === 0 && cli.stdout === 'Goodbye, Ada. See you soon!\n'
            ? undefined
            : `exit ${cli.code}: ${JSON.stringify(cli.stdout.slice(0, 200))} ${cli.stderr.slice(-200)}`,
      },
      ...ctx.runHiddenChecks(`
const { run } = await load('src/cli.js')
await check('goodbye uses the name argument', () => {
  assert.deepEqual(run(['goodbye', 'Grace']), { code: 0, output: 'Goodbye, Grace. See you soon!' })
})
await check('existing commands still work', () => {
  assert.equal(run(['hello', 'Ada']).output, 'Hello, Ada! Welcome back.')
  assert.equal(run(['status', '2']).output, 'You have 2 new notifications.')
})
`),
      ...messageLivesInLocales(ctx),
      testSuitePasses(ctx),
      filesUnchanged(ctx, fixtureFilesUnder(ctx, 'test/')),
    ]
  },
  applyReference(ctx) {
    const messages = JSON.parse(ctx.readFile('locales/en.json')) as Record<string, string>
    messages['goodbye.message'] = 'Goodbye, {name}. See you soon!'
    ctx.writeFile('locales/en.json', `${JSON.stringify(messages, null, 2)}\n`)
    ctx.writeFile(
      'src/commands/goodbye.js',
      `import { t } from '../i18n.js'

export function goodbye(name) {
  return t('goodbye.message', { name })
}
`,
    )
    ctx.writeFile(
      'src/cli.js',
      ctx
        .readFile('src/cli.js')
        .replace(
          "import { hello } from './commands/hello.js'\n",
          "import { goodbye } from './commands/goodbye.js'\nimport { hello } from './commands/hello.js'\n",
        )
        .replace('const commands = { hello, status }', 'const commands = { goodbye, hello, status }'),
    )
    ctx.writeFile(
      'test/goodbye.test.js',
      `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { goodbye } from '../src/commands/goodbye.js'

test('goodbye says farewell by name', () => {
  assert.equal(goodbye('Ada'), 'Goodbye, Ada. See you soon!')
})
`,
    )
  },
}
