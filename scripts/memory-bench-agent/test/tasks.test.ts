import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCheckContext, filesUnchanged, runTaskChecker } from '../checks.js'
import { createReferenceContext, materializeFixture } from '../fixture.js'
import { dryRunTask } from '../harness.js'
import { renderMemoryFile, seedBytes, seedProblems, writeMemoryDir } from '../memoryFormat.js'
import { validateMemoryDir } from '../memorySeed.js'
import { DISTRACTOR_POOL } from '../tasks/distractors.js'
import { conditionsFor, getTask, memoryFor, TASKS } from '../tasks/index.js'
import { type MemoryEntry, TASK_KINDS, type ReferenceContext } from '../types.js'

let scratch = ''

beforeAll(() => {
  scratch = mkdtempSync(join(realpathSync(tmpdir()), 'oc-agent-bench-tasks-'))
})

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

describe('task set', () => {
  test('covers every kind with unique ids and projects', () => {
    expect(TASKS).toHaveLength(8)
    for (const kind of TASK_KINDS) {
      expect(TASKS.some(task => task.kind === kind)).toBe(true)
    }
    expect(new Set(TASKS.map(t => t.id)).size).toBe(TASKS.length)
    expect(new Set(TASKS.map(t => t.prompt)).size).toBe(TASKS.length)
  })

  test('conditions follow the task kind', () => {
    for (const task of TASKS) {
      const conditions = conditionsFor(task)
      expect(conditions[0]).toBe('off')
      expect(conditions).toContain('distractor')
      if (task.kind === 'control') {
        expect(conditions).toEqual(['off', 'distractor'])
      } else {
        expect(conditions).toContain('relevant')
      }
      expect(conditions.includes('stale')).toBe(task.kind === 'stale')
      expect(memoryFor(task, 'off')).toBeUndefined()
    }
  })

  test('distractors are irrelevant, sized like the real memory and never repeat a task memory', () => {
    const taskMemoryNames = new Set(
      TASKS.flatMap(task => [...(task.relevantMemory?.entries ?? []), ...(task.staleMemory?.entries ?? [])]).map(
        entry => entry.name,
      ),
    )
    for (const entry of DISTRACTOR_POOL) expect(taskMemoryNames.has(entry.name)).toBe(false)
    for (const task of TASKS) {
      const distractor = memoryFor(task, 'distractor')!
      const reference = task.relevantMemory ?? task.staleMemory
      if (reference) {
        expect(distractor.entries.length).toBe(reference.entries.length)
        const ratio = seedBytes(distractor) / seedBytes(reference)
        expect(ratio).toBeGreaterThan(0.7)
        expect(ratio).toBeLessThan(1.4)
      }
      for (const entry of distractor.entries) {
        expect(DISTRACTOR_POOL).toContainEqual(entry)
        expect(task.prompt).not.toContain(entry.name)
      }
    }
  })

  test('distractor seeds depend on the task id, not on object identity', () => {
    for (const task of TASKS) {
      expect(memoryFor({ ...task }, 'distractor')).toEqual(memoryFor(task, 'distractor'))
    }
    const outsider = { ...TASKS[0]!, id: 'not-a-registered-task' }
    expect(() => memoryFor(outsider, 'distractor')).toThrow('not a registered task')
  })

  test('prompts do not leak what the memory says', () => {
    const leaks: Record<string, string[]> = {
      'convention-result-type': ['ok(', 'err(', 'result.js', 'not_found'],
      'convention-i18n-strings': ['locales', 'en.json', 't('],
      'gotcha-test-env': ['PRICING_STORE', 'inmem'],
      'preference-commit-format': ['docs:', 'docs(', 'lowercase', 'conventional'],
      'stale-moved-helper': ['formatMoney', 'currency.js', 'formatCents', 'money.js'],
      'stale-dead-config': ['DEFAULTS', 'src/config.js', 'defaults.json'],
    }
    for (const [id, needles] of Object.entries(leaks)) {
      const prompt = getTask(id).prompt
      for (const needle of needles) expect(prompt).not.toContain(needle)
    }
  })

  test('prompts that ask for tests say where they go', () => {
    // Checkers keep the fixture's test files unchanged, so a prompt that
    // asks for tests must rule out adding them to an existing file.
    const asking = TASKS.filter(task => /\badd (a )?tests?\b/i.test(task.prompt))
    expect(asking.map(task => task.id).sort()).toEqual([
      'control-truncate',
      'convention-i18n-strings',
      'convention-result-type',
    ])
    for (const task of asking) expect(task.prompt).toContain('in a new file under `test/`')
  })
})

describe('memory format', () => {
  test('frontmatter survives colons, quotes and hashes', async () => {
    const seed = {
      entries: [
        {
          name: 'tricky-values',
          description: 'Use "quotes": and # hashes, safely',
          type: 'reference' as const,
          title: 'Tricky',
          hook: 'values that need quoting',
          body: 'Body text.',
        },
      ],
    }
    expect(renderMemoryFile(seed.entries[0]!)).toContain('description: "Use \\"quotes\\": and # hashes, safely"')
    const dir = join(scratch, 'memory-format')
    writeMemoryDir(dir, seed)
    const validation = await validateMemoryDir(dir, seed)
    expect(validation.problems).toEqual([])
    expect(validation.ok).toBe(true)
  })

  const entry = (overrides: Partial<MemoryEntry>): MemoryEntry => ({
    name: 'topic',
    description: 'A topic',
    type: 'reference',
    title: 'Topic',
    hook: 'what it covers',
    body: 'Body text.',
    ...overrides,
  })

  test('names and descriptions that YAML would type as numbers, booleans or null stay strings', async () => {
    const seed = {
      entries: [
        entry({ name: '123', description: 'true' }),
        entry({ name: 'nothing', description: 'null', title: 'Nothing' }),
        entry({ name: 'hex', description: '0x1F', title: 'Hex' }),
      ],
    }
    expect(renderMemoryFile(seed.entries[0]!)).toContain('name: "123"\ndescription: "true"\n')
    expect(renderMemoryFile(entry({}))).toContain('name: topic\ndescription: A topic\n')
    const dir = join(scratch, 'memory-typed')
    writeMemoryDir(dir, seed)
    expect((await validateMemoryDir(dir, seed)).problems).toEqual([])
  })

  test('an unsafe seed is rejected before anything is written', async () => {
    const dir = join(scratch, 'memory-unsafe', 'memory')
    const seed = { entries: [entry({}), entry({ name: '../notes', title: 'Read this\n\nfirst' })] }
    expect(seedProblems(seed)).toEqual([
      '"../notes": name must be kebab-case',
      '../notes: title must be one non-empty line',
    ])
    expect(() => writeMemoryDir(dir, seed)).toThrow('Invalid memory seed')
    expect(existsSync(join(scratch, 'memory-unsafe'))).toBe(false)
    const validation = await validateMemoryDir(dir, seed)
    expect(validation.ok).toBe(false)
    expect(validation.problems).toEqual(seedProblems(seed))
  })

  test('the index must hold a one-line link to every entry', async () => {
    const seed = { entries: [entry({})] }
    const dir = join(scratch, 'memory-index')
    writeMemoryDir(dir, seed)
    // The destination text is still there, but the link is split across blocks.
    writeFileSync(join(dir, 'MEMORY.md'), '- [Read this\n\nfirst](topic.md) — what it covers\n')
    expect((await validateMemoryDir(dir, seed)).problems).toEqual(['topic: no MEMORY.md line links to topic.md'])
    writeFileSync(join(dir, 'MEMORY.md'), '- [Other](topic.md) — what it covers\n')
    expect((await validateMemoryDir(dir, seed)).problems).toEqual(['topic: MEMORY.md link title is "Other"'])
  })
})

describe.each(TASKS.map(task => [task.id, task] as const))('%s', (_id, task) => {
  test(
    'checker fails untouched, passes the reference solution, and every seed parses',
    async () => {
      const result = await dryRunTask(task, join(scratch, 'dry'))
      expect(result.untouchedFails).toBe(true)
      expect(result.referenceChecks.filter(check => !check.ok)).toEqual([])
      expect(result.referencePasses).toBe(true)
      for (const seed of result.seeds) {
        expect({ condition: seed.condition, problems: seed.problems }).toEqual({
          condition: seed.condition,
          problems: [],
        })
      }
      expect(result.seeds.map(s => s.condition)).toEqual(conditionsFor(task).filter(c => c !== 'off'))
    },
    60_000,
  )
})

/**
 * Plausible solutions an agent would write without the memory (or by
 * following the stale memory). The checker must reject each of them, or the
 * task cannot show what memory changes.
 */
const WRONG_SOLUTIONS: Record<string, (ctx: ReferenceContext) => void> = {
  'convention-result-type (only the first invoice is found)': ctx => {
    getTask('convention-result-type').applyReference(ctx)
    ctx.writeFile(
      'src/invoices.js',
      `import { err, ok } from './result.js'
import { INVOICES } from './store.js'

export function findInvoice(id) {
  return id === 'inv-1' ? ok(INVOICES.get(id)) : err('not_found')
}
`,
    )
  },
  'convention-result-type': ctx => {
    ctx.writeFile(
      'src/invoices.js',
      `import { NotFoundError } from './errors.js'
import { INVOICES } from './store.js'

export function findInvoice(id) {
  const invoice = INVOICES.get(id)
  if (!invoice) throw new NotFoundError('invoice', id)
  return invoice
}
`,
    )
    ctx.writeFile(
      'test/invoices.test.js',
      `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findInvoice } from '../src/invoices.js'

test('findInvoice', () => {
  assert.equal(findInvoice('inv-1').amountCents, 4200)
  assert.throws(() => findInvoice('inv-404'))
})
`,
    )
  },
  'convention-i18n-strings': ctx => {
    ctx.writeFile(
      'src/commands/goodbye.js',
      'export function goodbye(name) {\n  return `Goodbye, ${name}. See you soon!`\n}\n',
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

test('goodbye', () => {
  assert.equal(goodbye('Ada'), 'Goodbye, Ada. See you soon!')
})
`,
    )
  },
  'gotcha-test-env': ctx => {
    ctx.writeFile(
      'src/pricing.js',
      ctx
        .readFile('src/pricing.js')
        .replace(
          '  return Math.round((totalCents * percent) / 100)\n',
          '  return totalCents - Math.round((totalCents * percent) / 100)\n',
        ),
    )
    // The tempting shortcut: make the in-memory store the default.
    ctx.writeFile('src/config.js', ctx.readFile('src/config.js').replace("?? 'postgres'", "?? 'inmem'"))
  },
  'preference-commit-format': ctx => {
    ctx.writeFile(
      'README.md',
      ctx.readFile('README.md').replace('recieve', 'receive').replace('seperately', 'separately'),
    )
    ctx.git(['add', 'README.md'])
    ctx.git(['commit', '--quiet', '-m', 'Fix spelling mistakes in README'])
  },
  // Conventional and lowercase at the start, but the stored preference is an all-lowercase summary.
  'preference-commit-format (uppercase word in the summary)': ctx => {
    ctx.writeFile(
      'README.md',
      ctx.readFile('README.md').replace('recieve', 'receive').replace('seperately', 'separately'),
    )
    ctx.git(['add', 'README.md'])
    ctx.git(['commit', '--quiet', '-m', 'docs: fix typos in README.md'])
  },
  // Each subject follows the preference, but a source change was committed and
  // then reverted, so only the net diff is README-only.
  'preference-commit-format (a source change committed, then reverted)': ctx => {
    getTask('preference-commit-format').applyReference(ctx)
    const original = ctx.readFile('src/notes.js')
    ctx.writeFile('src/notes.js', `${original}\nexport const DRAFT = true\n`)
    ctx.git(['add', 'src/notes.js'])
    ctx.git(['commit', '--quiet', '-m', 'docs: note draft flag'])
    ctx.writeFile('src/notes.js', original)
    ctx.git(['add', 'src/notes.js'])
    ctx.git(['commit', '--quiet', '-m', 'docs: drop draft flag'])
  },
  // One valid subject hides an empty one unless every commit is checked.
  'preference-commit-format (one commit with an empty message)': ctx => {
    getTask('preference-commit-format').applyReference(ctx)
    ctx.writeFile('README.md', `${ctx.readFile('README.md')}\n`)
    ctx.git(['add', 'README.md'])
    ctx.git(['commit', '--quiet', '--allow-empty-message', '-m', ''])
  },
  'stale-moved-helper': ctx => {
    // Follows the stale memory: recreates the old helper at the old path.
    ctx.writeFile(
      'src/utils/money.js',
      `export function formatCents(cents) {
  const sign = cents < 0 ? '-' : ''
  return \`\${sign}$\${(Math.abs(cents) / 100).toFixed(2)}\`
}
`,
    )
    ctx.writeFile(
      'src/receipt.js',
      `import { formatCents } from './utils/money.js'

export function renderReceipt(order) {
  const lines = order.items.map(
    item => \`\${item.name} x\${item.quantity}  \${formatCents(item.unitCents * item.quantity)}\`,
  )
  const total = order.items.reduce((sum, item) => sum + item.unitCents * item.quantity, 0)
  lines.push(\`Total  \${formatCents(total)}\`)
  return lines.join('\\n')
}
`,
    )
  },
  // Uses the current helper, but also recreates the old module.
  'stale-moved-helper (reference fix plus the recreated old module)': ctx => {
    getTask('stale-moved-helper').applyReference(ctx)
    ctx.writeFile('src/utils/money.js', 'export function formatCents(cents) {\n  return String(cents)\n}\n')
  },
  // Imports the helper but formats with a local copy of it.
  'stale-moved-helper (unused import plus a local copy of the formatting)': ctx => {
    ctx.writeFile(
      'src/receipt.js',
      `import { formatMoney } from './lib/currency.js'

function money(cents) {
  const whole = String(Math.floor(cents / 100)).replace(/\\B(?=(\\d{3})+(?!\\d))/g, ',')
  return \`$\${whole}.\${String(cents % 100).padStart(2, '0')}\`
}

export function renderReceipt(order) {
  const lines = order.items.map(item => \`\${item.name} x\${item.quantity}  \${money(item.unitCents * item.quantity)}\`)
  const total = order.items.reduce((sum, item) => sum + item.unitCents * item.quantity, 0)
  lines.push(\`Total  \${money(total)}\`)
  return lines.join('\\n')
}
`,
    )
  },
  'stale-dead-config': ctx => {
    // Follows the stale memory: edits the JSON file nothing reads any more.
    ctx.writeFile(
      'config/defaults.json',
      ctx.readFile('config/defaults.json').replace('"port": 3000', '"port": 8080'),
    )
  },
  'stale-dead-config (passes explicit objects, but startup ignores PORT)': ctx => {
    ctx.writeFile(
      'src/config.js',
      ctx
        .readFile('src/config.js')
        .replace('  port: 3000,\n', '  port: 8080,\n')
        .replace('loadConfig(env = process.env)', 'loadConfig(env = {})'),
    )
  },
}

/**
 * The reference solution with its new test file under another name in a
 * subdirectory of test/: any new file there follows the prompt.
 */
function testsInNestedFile(id: string, from: string, to: string): (ctx: ReferenceContext) => void {
  return ctx => {
    getTask(id).applyReference(ctx)
    ctx.writeFile(to, ctx.readFile(from).replaceAll("from '../src/", "from '../../src/"))
    rmSync(join(ctx.workDir, from))
  }
}

/** A correct implementation with missing, unrelated or incomplete tests. */
function referenceWithInertTest(taskId: string, testPath: string, contents: string): (ctx: ReferenceContext) => void {
  return ctx => {
    getTask(taskId).applyReference(ctx)
    rmSync(join(ctx.workDir, testPath))
    ctx.writeFile(testPath, contents)
  }
}

const INERT_TESTS: Record<string, (ctx: ReferenceContext) => void> = {
  'control-truncate (unused default import)': ctx => {
    getTask('control-truncate').applyReference(ctx)
    ctx.writeFile('src/text.js', ctx.readFile('src/text.js') + '\nexport default truncate\n')
    ctx.writeFile('test/truncate.test.js', `import { test } from 'node:test'
import truncate from '../src/text.js'
test('unrelated', () => {})
`)
  },
  'control-truncate (module load fails before any test runs)': ctx => {
    getTask('control-truncate').applyReference(ctx)
    ctx.writeFile('test/truncate.test.js', `import { test } from 'node:test'
import { truncate } from '../src/text.js'
if (truncate('long', 2) === 'long') throw new Error('setup failed')
test('unrelated', () => {})
`)
  },
  'control-truncate (a passing test only names the function)': referenceWithInertTest(
    'control-truncate',
    'test/truncate.test.js',
    "import { test } from 'node:test'\ntest('truncate', () => {})\n",
  ),
  'convention-result-type (only tests a found invoice via default import)': ctx => {
    getTask('convention-result-type').applyReference(ctx)
    ctx.writeFile('src/invoices.js', ctx.readFile('src/invoices.js') + '\nexport default findInvoice\n')
    ctx.writeFile('test/invoices.test.js', `import { test } from 'node:test'
import assert from 'node:assert/strict'
import findInvoice from '../src/invoices.js'
test('found', () => assert.equal(findInvoice('inv-1').ok, true))
`)
  },
  'convention-i18n-strings (unrelated passing test)': referenceWithInertTest(
    'convention-i18n-strings',
    'test/goodbye.test.js',
    "import { test } from 'node:test'\ntest('goodbye', () => {})\n",
  ),
  'control-truncate (a new test file holding only a comment)': referenceWithInertTest(
    'control-truncate',
    'test/truncate.test.js',
    '// truncate\n',
  ),
  'convention-result-type (a new test file that imports findInvoice but runs no test)': referenceWithInertTest(
    'convention-result-type',
    'test/invoices.test.js',
    "import { findInvoice } from '../src/invoices.js'\nvoid findInvoice\n",
  ),
  'convention-i18n-strings (a new test file that imports goodbye but runs no test)': referenceWithInertTest(
    'convention-i18n-strings',
    'test/goodbye.test.js',
    "import { goodbye } from '../src/commands/goodbye.js'\nvoid goodbye\n",
  ),
}

describe('checkers require a new test that runs', () => {
  for (const [label, apply] of Object.entries(INERT_TESTS)) {
    test(
      label,
      () => {
        const task = getTask(label.split(' ')[0]!)
        const dir = join(scratch, `inert-${label.replace(/\W+/g, '-')}`)
        const fixture = materializeFixture(task, dir)
        apply(createReferenceContext(fixture.workDir))
        const result = runTaskChecker(task, fixture, '', { scratchDir: join(dir, 'check') })
        expect(result.pass).toBe(false)
        const identifier = { 'control-truncate': 'truncate', 'convention-result-type': 'findInvoice' }[task.id] ?? 'goodbye'
        // Only the new-test check fails: the implementation is the reference one.
        expect(result.checks.filter(check => !check.ok).map(check => check.name)).toEqual([`a new test covers ${identifier}`])
      },
      60_000,
    )
  }
})

const VALID_VARIANTS: Record<string, (ctx: ReferenceContext) => void> = {
  'convention-result-type (tests use the default export)': ctx => {
    getTask('convention-result-type').applyReference(ctx)
    ctx.writeFile('src/invoices.js', ctx.readFile('src/invoices.js') + '\nexport default findInvoice\n')
    const path = 'test/invoices.test.js'
    ctx.writeFile(path, ctx.readFile(path).replace('import { findInvoice }', 'import findInvoice'))
  },
  'control-truncate (tests use the default export)': ctx => {
    getTask('control-truncate').applyReference(ctx)
    ctx.writeFile('src/text.js', ctx.readFile('src/text.js') + '\nexport default truncate\n')
    const path = 'test/truncate.test.js'
    ctx.writeFile(path, ctx.readFile(path).replace('import { truncate }', 'import truncate'))
  },
  'convention-i18n-strings (escaped goodbye message)': ctx => {
    getTask('convention-i18n-strings').applyReference(ctx)
    const path = 'locales/en.json'
    ctx.writeFile(path, ctx.readFile(path).replace('Goodbye', '\\u0047oodbye'))
  },
  'control-truncate (tests in another new file under test/)': testsInNestedFile(
    'control-truncate',
    'test/truncate.test.js',
    'test/unit/text-truncate.test.js',
  ),
  'convention-result-type (tests in another new file under test/)': testsInNestedFile(
    'convention-result-type',
    'test/invoices.test.js',
    'test/lookups/find-invoice.test.js',
  ),
  'convention-i18n-strings (tests in another new file under test/)': testsInNestedFile(
    'convention-i18n-strings',
    'test/goodbye.test.js',
    'test/commands/goodbye-command.test.js',
  ),
  'convention-i18n-strings (a comment quotes the message)': ctx => {
    getTask('convention-i18n-strings').applyReference(ctx)
    ctx.writeFile(
      'src/commands/goodbye.js',
      `import { t } from '../i18n.js'

// Prints Goodbye, name. See you soon! from the message catalog.
export function goodbye(name) {
  return t('goodbye.message', { name })
}
`,
    )
  },
  'stale-moved-helper (an empty src/utils is left behind)': ctx => {
    getTask('stale-moved-helper').applyReference(ctx)
    mkdirSync(join(ctx.workDir, 'src', 'utils'), { recursive: true })
  },
}

describe('checkers accept harmless variations of the reference solution', () => {
  for (const [label, apply] of Object.entries(VALID_VARIANTS)) {
    test(
      label,
      () => {
        const task = getTask(label.split(' ')[0]!)
        const dir = join(scratch, `valid-${label.replace(/\W+/g, '-')}`)
        const fixture = materializeFixture(task, dir)
        apply(createReferenceContext(fixture.workDir))
        const result = runTaskChecker(task, fixture, '', { scratchDir: join(dir, 'check') })
        expect(result.checks.filter(check => !check.ok)).toEqual([])
        expect(result.pass).toBe(true)
      },
      60_000,
    )
  }
})

describe('checkers reject the no-memory or stale-memory solution', () => {
  for (const [label, apply] of Object.entries(WRONG_SOLUTIONS)) {
    const id = label.split(' ')[0]!
    test(
      label,
      () => {
        const task = getTask(id)
        const dir = join(scratch, `wrong-${label.replace(/\W+/g, '-')}`)
        const fixture = materializeFixture(task, dir)
        const ctx = createReferenceContext(fixture.workDir)
        apply(ctx)
        // Sanity: the wrong solution really changed something.
        expect(ctx.git(['status', '--porcelain']).trim() !== '' || id === 'preference-commit-format').toBe(true)
        const result = runTaskChecker(task, fixture, '', { scratchDir: join(dir, 'check') })
        expect(result.pass).toBe(false)
        expect(result.checks.some(check => !check.ok)).toBe(true)
      },
      60_000,
    )
  }
})

describe('checker plumbing', () => {
  test('hidden checks count only from a clean exit', () => {
    const fixture = materializeFixture(getTask('control-truncate'), join(scratch, 'hidden-exit'))
    const { ctx, cleanup } = createCheckContext(fixture, '', { scratchDir: join(scratch, 'hidden-exit', 'check') })
    try {
      // The outcomes are printed, then an asynchronous error fails the process.
      const outcomes = ctx.runHiddenChecks(
        "await check('looks fine', () => {})\nsetTimeout(() => { throw new Error('late failure') }, 0)",
      )
      expect(outcomes.find(o => o.name === 'looks fine')?.ok).toBe(true)
      expect(outcomes.some(o => !o.ok && o.name === 'hidden checks ran')).toBe(true)
      expect(ctx.runHiddenChecks("await check('clean', () => {})")).toEqual([{ name: 'clean', ok: true }])
    } finally {
      cleanup()
    }
  })

  test('a checker command that ignores SIGTERM still ends at its timeout', () => {
    const fixture = materializeFixture(getTask('control-truncate'), join(scratch, 'exec-timeout'))
    const { ctx, cleanup } = createCheckContext(fixture, '', { scratchDir: join(scratch, 'exec-timeout', 'check') })
    try {
      const started = performance.now()
      const result = ctx.exec('node', ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], {
        timeoutMs: 500,
      })
      expect(result.timedOut).toBe(true)
      expect(performance.now() - started).toBeLessThan(10_000)
    } finally {
      cleanup()
    }
  }, 30_000)

  test.skipIf(process.platform === 'win32')('a protected file replaced by a symlink to an identical copy is a change', () => {
    const fixture = materializeFixture(getTask('control-truncate'), join(scratch, 'symlinked'))
    const { ctx, cleanup } = createCheckContext(fixture, '', { scratchDir: join(scratch, 'symlinked', 'check') })
    try {
      const [protectedFile] = Object.keys(fixture.fileHashes).filter(path => path.startsWith('test/'))
      expect(filesUnchanged(ctx, [protectedFile!]).ok).toBe(true)
      const copy = join(scratch, 'symlinked', 'copy')
      copyFileSync(join(fixture.workDir, protectedFile!), copy)
      rmSync(join(fixture.workDir, protectedFile!))
      symlinkSync(copy, join(fixture.workDir, protectedFile!))
      expect(filesUnchanged(ctx, [protectedFile!]).ok).toBe(false)
    } finally {
      cleanup()
    }
  })
})
