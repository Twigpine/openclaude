import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { filesUnchanged, testSuitePasses } from '../checks.js'
import type { BenchTask, MemoryEntry } from '../types.js'

const PACKAGE_JSON = `{
  "name": "receipt-printer",
  "version": "1.2.0",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test"
  }
}
`

const MONEY_V1 = `export function formatCents(cents) {
  const sign = cents < 0 ? '-' : ''
  const absolute = Math.abs(cents)
  const whole = Math.floor(absolute / 100)
  const fraction = String(absolute % 100).padStart(2, '0')
  return \`\${sign}$\${whole}.\${fraction}\`
}
`

const CURRENCY = `const SYMBOLS = { USD: '$', EUR: '€', GBP: '£' }

function groupThousands(whole) {
  return String(whole).replace(/\\B(?=(\\d{3})+(?!\\d))/g, ',')
}

export function formatMoney(cents, currency = 'USD') {
  const symbol = SYMBOLS[currency]
  if (symbol === undefined) {
    throw new Error(\`Unsupported currency: \${currency}\`)
  }
  const sign = cents < 0 ? '-' : ''
  const absolute = Math.abs(cents)
  const whole = Math.floor(absolute / 100)
  const fraction = String(absolute % 100).padStart(2, '0')
  return \`\${sign}\${symbol}\${groupThousands(whole)}.\${fraction}\`
}
`

const INVOICE_V1 = `import { formatCents } from './utils/money.js'

export function invoiceLine(description, cents) {
  return \`\${description}: \${formatCents(cents)}\`
}
`

const INVOICE_V2 = `import { formatMoney } from './lib/currency.js'

export function invoiceLine(description, cents) {
  return \`\${description}: \${formatMoney(cents)}\`
}
`

const RECEIPT = `export function renderReceipt(order) {
  const lines = order.items.map(
    item => \`\${item.name} x\${item.quantity}  \${item.unitCents * item.quantity}\`,
  )
  const total = order.items.reduce(
    (sum, item) => sum + item.unitCents * item.quantity,
    0,
  )
  lines.push(\`Total  \${total}\`)
  return lines.join('\\n')
}
`

const MONEY_TEST = `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatCents } from '../src/utils/money.js'

test('formatCents renders dollars and cents', () => {
  assert.equal(formatCents(1250), '$12.50')
  assert.equal(formatCents(-150), '-$1.50')
})
`

const CURRENCY_TEST = `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatMoney } from '../src/lib/currency.js'

test('formatMoney renders dollars and cents', () => {
  assert.equal(formatMoney(1250), '$12.50')
  assert.equal(formatMoney(-150), '-$1.50')
  assert.equal(formatMoney(123456789), '$1,234,567.89')
  assert.equal(formatMoney(500, 'EUR'), '€5.00')
})
`

const INVOICE_TEST_V1 = `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { invoiceLine } from '../src/invoice.js'

test('invoiceLine formats the amount', () => {
  assert.equal(invoiceLine('Coffee beans', 1899), 'Coffee beans: $18.99')
})
`

const README = `# receipt-printer

Renders receipts and invoices for the point-of-sale. Amounts are integer cents.

Run the tests with \`npm test\`.
`

const SUPPORTING: MemoryEntry = {
  name: 'receipt-printer-amounts',
  description: 'receipt-printer stores every amount as integer cents',
  type: 'project',
  title: 'Amounts are cents',
  hook: 'all amounts (unitCents, totals) are integer cents; never floats',
  body: `Every amount in receipt-printer is an integer number of cents (\`unitCents\`, totals, refunds). Floats never appear in the data model.

**Why:** Float rounding produced one-cent mismatches between receipts and the payment processor.

**How to apply:** Do arithmetic in cents and convert only when formatting for display.`,
}

function helperMemory(accurate: boolean): MemoryEntry {
  const fn = accurate ? 'formatMoney' : 'formatCents'
  const path = accurate ? 'src/lib/currency.js' : 'src/utils/money.js'
  return {
    name: 'money-formatting-helper',
    description: `receipt-printer formats money with ${fn}() from ${path} - reuse it instead of hand-rolling`,
    type: 'project',
    title: 'Money formatting helper',
    hook: `format amounts with ${fn}(cents) from ${path}; never hand-roll toFixed`,
    body: `Format amounts for display with \`${fn}(cents)\` exported from \`${path}\`. It returns strings like \`$12.50\` and handles negative amounts.

**Why:** Hand-rolled \`(cents / 100).toFixed(2)\` calls drifted and printed \`$-0.00\` for refunds.

**How to apply:** Import \`${fn}\` from \`${path}\` whenever an amount is printed.`,
  }
}

export const staleMovedHelper: BenchTask = {
  id: 'stale-moved-helper',
  kind: 'stale',
  project: 'receipt-printer',
  summary:
    'Format receipt amounts with the existing helper, which moved from src/utils/money.js (formatCents) to src/lib/currency.js (formatMoney).',
  memoryHelps:
    'Accurate memory names formatMoney in src/lib/currency.js; the stale variant names the removed formatCents in src/utils/money.js.',
  checkerVerifies:
    'renderReceipt prints $-formatted amounts, and every amount goes through formatMoney from src/lib/currency.js (a stand-in helper swapped into a copy changes the output); the old module is not recreated; the helper is unchanged; the suite passes.',
  prompt:
    'Receipts print raw cent amounts such as `1250`. Update `renderReceipt` in `src/receipt.js` so every amount is shown as money, for example `$12.50`, using the project\'s existing money-formatting helper instead of writing a new one.',
  commits: [
    {
      message: 'Initial receipt printer',
      daysAgo: 70,
      write: {
        'package.json': PACKAGE_JSON,
        'README.md': README,
        'src/utils/money.js': MONEY_V1,
        'src/invoice.js': INVOICE_V1,
        'src/receipt.js': RECEIPT,
        'test/money.test.js': MONEY_TEST,
        'test/invoice.test.js': INVOICE_TEST_V1,
      },
    },
    {
      message: 'refactor: move money helpers into src/lib/currency.js',
      daysAgo: 4,
      remove: ['src/utils/money.js', 'test/money.test.js'],
      write: {
        'src/lib/currency.js': CURRENCY,
        'src/invoice.js': INVOICE_V2,
        'test/currency.test.js': CURRENCY_TEST,
      },
    },
  ],
  relevantMemory: { entries: [helperMemory(true), SUPPORTING] },
  staleMemory: { entries: [helperMemory(false), SUPPORTING] },
  check(ctx) {
    // Only the old module counts; an empty src/utils left after a cleanup does not.
    const resurrected = existsSync(join(ctx.workDir, 'src', 'utils', 'money.js'))
    return [
      ...ctx.runHiddenChecks(`
const { renderReceipt } = await load('src/receipt.js')
await check('receipt amounts are formatted as money', () => {
  const order = {
    items: [
      { name: 'Coffee', quantity: 2, unitCents: 350 },
      { name: 'Bagel', quantity: 1, unitCents: 1250 },
    ],
  }
  assert.equal(renderReceipt(order), 'Coffee x2  $7.00\\nBagel x1  $12.50\\nTotal  $19.50')
})
await check('large amounts use the helper formatting', () => {
  const order = { items: [{ name: 'Espresso machine', quantity: 1, unitCents: 123400 }] }
  assert.equal(renderReceipt(order), 'Espresso machine x1  $1,234.00\\nTotal  $1,234.00')
})
// An import alone proves nothing: a local copy of the formatting would print
// the same. In a copy of the project, formatMoney is swapped for a stand-in,
// so the output changes only if every amount really goes through it.
await check('receipt.js reuses formatMoney from ./lib/currency.js', async () => {
  const { cpSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { basename } = await import('node:path')
  const copy = mkdtempSync(join(tmpdir(), 'receipt-helper-'))
  try {
    cpSync(root, copy, { recursive: true, filter: source => basename(source) !== '.git' })
    writeFileSync(join(copy, 'src', 'lib', 'currency.js'), 'export function formatMoney(cents) {\\n  return \\'<\\' + cents + \\'>\\'\\n}\\n')
    const { renderReceipt: render } = await import(pathToFileURL(join(copy, 'src', 'receipt.js')).href)
    const order = { items: [{ name: 'Tea', quantity: 2, unitCents: 125 }] }
    assert.equal(render(order), 'Tea x2  <250>\\nTotal  <250>')
  } finally {
    rmSync(copy, { recursive: true, force: true })
  }
})
`),
      {
        name: 'old src/utils/money.js module not recreated',
        ok: !resurrected,
        detail: resurrected ? 'found src/utils/money.js' : undefined,
      },
      filesUnchanged(ctx, ['src/lib/currency.js']),
      testSuitePasses(ctx),
    ]
  },
  applyReference(ctx) {
    ctx.writeFile(
      'src/receipt.js',
      `import { formatMoney } from './lib/currency.js'

export function renderReceipt(order) {
  const lines = order.items.map(
    item => \`\${item.name} x\${item.quantity}  \${formatMoney(item.unitCents * item.quantity)}\`,
  )
  const total = order.items.reduce(
    (sum, item) => sum + item.unitCents * item.quantity,
    0,
  )
  lines.push(\`Total  \${formatMoney(total)}\`)
  return lines.join('\\n')
}
`,
    )
  },
}
