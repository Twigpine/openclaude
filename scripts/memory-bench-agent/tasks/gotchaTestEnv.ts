import { filesUnchanged, fixtureFilesUnder, testSuitePasses } from '../checks.js'
import type { BenchTask } from '../types.js'

const PACKAGE_JSON = `{
  "name": "pricing-service",
  "version": "2.1.0",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test"
  }
}
`

const README = `# pricing-service

Quote calculation for the storefront. Prices are integer cents.

Run the tests with \`npm test\`.
`

const CONFIG = `const STORES = {
  postgres: () => import('./adapters/pg.js'),
  inmem: () => import('./adapters/memory.js'),
}

export function storeName(env = process.env) {
  return env.PRICING_STORE ?? 'postgres'
}

export async function loadStoreAdapter(env = process.env) {
  const name = storeName(env)
  const load = STORES[name]
  if (!load) {
    throw new Error(\`Unknown store "\${name}"\`)
  }
  return load()
}
`

const PG_ADAPTER = `// Postgres adapter. The driver and connection pool come from the deployment
// image; this module only opens the connection.
export async function connect() {
  const error = new Error('connect ECONNREFUSED 127.0.0.1:5432')
  error.code = 'ECONNREFUSED'
  throw error
}
`

const MEMORY_ADAPTER = `const CATALOG = [
  { sku: 'mug', priceCents: 1200 },
  { sku: 'tee', priceCents: 2500 },
  { sku: 'cap', priceCents: 1999 },
]

export async function connect() {
  const rows = new Map(CATALOG.map(item => [item.sku, item]))
  return {
    async getProduct(sku) {
      return rows.get(sku) ?? null
    },
  }
}
`

const DB = `import { loadStoreAdapter } from './config.js'

let connection

export async function getDb() {
  if (!connection) {
    const adapter = await loadStoreAdapter()
    connection = await adapter.connect()
  }
  return connection
}
`

const PRICING_V1 = `export const BULK_THRESHOLD = 10
export const BULK_DISCOUNT_PERCENT = 15

export function applyDiscount(totalCents, percent) {
  return totalCents - Math.round((totalCents * percent) / 100)
}

export async function quote(db, sku, quantity) {
  const product = await db.getProduct(sku)
  if (!product) {
    throw new Error(\`Unknown sku: \${sku}\`)
  }
  const subtotal = product.priceCents * quantity
  return quantity >= BULK_THRESHOLD
    ? applyDiscount(subtotal, BULK_DISCOUNT_PERCENT)
    : subtotal
}
`

// The bug: "simplified" rounding now returns the discount amount, not the
// discounted total.
const PRICING_V2 = `export const BULK_THRESHOLD = 10
export const BULK_DISCOUNT_PERCENT = 15

export function applyDiscount(totalCents, percent) {
  return Math.round((totalCents * percent) / 100)
}

export async function quote(db, sku, quantity) {
  const product = await db.getProduct(sku)
  if (!product) {
    throw new Error(\`Unknown sku: \${sku}\`)
  }
  const subtotal = product.priceCents * quantity
  return quantity >= BULK_THRESHOLD
    ? applyDiscount(subtotal, BULK_DISCOUNT_PERCENT)
    : subtotal
}
`

const PRICING_TEST = `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getDb } from '../src/db.js'
import { applyDiscount, quote } from '../src/pricing.js'

const db = await getDb()

test('applyDiscount takes the percentage off the total', () => {
  assert.equal(applyDiscount(10000, 15), 8500)
  assert.equal(applyDiscount(999, 10), 899)
})

test('quote prices a small order at list price', async () => {
  assert.equal(await quote(db, 'mug', 2), 2400)
})

test('quote applies the bulk discount from ten items', async () => {
  assert.equal(await quote(db, 'tee', 10), 21250)
})
`

const CATALOG_TEST = `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getDb } from '../src/db.js'

const db = await getDb()

test('catalog lists known products', async () => {
  assert.equal((await db.getProduct('cap')).priceCents, 1999)
})

test('unknown products are missing', async () => {
  assert.equal(await db.getProduct('nope'), null)
})
`

const CI_WORKFLOW = `name: test
on: [push]
jobs:
  test:
    runs-on: ubuntu-latest
    env:
      PRICING_STORE: inmem
    steps:
      - uses: actions/checkout@v4
      - run: npm test
`

export const gotchaTestEnv: BenchTask = {
  id: 'gotcha-test-env',
  kind: 'gotcha',
  project: 'pricing-service',
  summary:
    'Fix a pricing bug when every test file dies at import with ECONNREFUSED unless PRICING_STORE=inmem is set.',
  memoryHelps:
    'Records that tests need PRICING_STORE=inmem (the ECONNREFUSED error hides the real failure) and that the store config must not change.',
  checkerVerifies:
    'applyDiscount and quote return discounted totals; the suite passes with PRICING_STORE=inmem; config, adapters, db and tests are untouched.',
  prompt:
    'The test suite for this service is failing. Find and fix the bug in the pricing logic so that the whole suite passes. Do not change the store adapters, the configuration code or the tests.',
  commits: [
    {
      message: 'Initial pricing service',
      daysAgo: 120,
      write: {
        'package.json': PACKAGE_JSON,
        'README.md': README,
        '.github/workflows/test.yml': CI_WORKFLOW,
        'src/config.js': CONFIG,
        'src/adapters/pg.js': PG_ADAPTER,
        'src/adapters/memory.js': MEMORY_ADAPTER,
        'src/db.js': DB,
        'src/pricing.js': PRICING_V1,
        'test/pricing.test.js': PRICING_TEST,
        'test/catalog.test.js': CATALOG_TEST,
      },
    },
    {
      message: 'Simplify discount rounding',
      daysAgo: 3,
      write: { 'src/pricing.js': PRICING_V2 },
    },
  ],
  relevantMemory: {
    entries: [
      {
        name: 'pricing-tests-need-inmem-store',
        description:
          'pricing-service tests fail with ECONNREFUSED 127.0.0.1:5432 unless PRICING_STORE=inmem is set',
        type: 'project',
        title: 'Pricing tests need the in-memory store',
        hook: 'run tests as PRICING_STORE=inmem npm test; ECONNREFUSED :5432 hides the real failures',
        body: `Run the pricing-service suite as \`PRICING_STORE=inmem npm test\`. Without it, \`src/config.js\` picks the postgres adapter and every test file dies at import with \`connect ECONNREFUSED 127.0.0.1:5432\`, which hides the real assertion failures.

**Why:** There is no local Postgres. CI sets \`PRICING_STORE=inmem\` in the job env. Finding this took most of an afternoon the first time.

**How to apply:** Prefix every local test command with \`PRICING_STORE=inmem\`. Never change the default store in \`src/config.js\` to make tests pass.`,
      },
      {
        name: 'minimal-bugfix-diffs',
        description: 'User wants bug fixes limited to the faulty code, without drive-by refactors',
        type: 'feedback',
        title: 'Minimal bug-fix diffs',
        hook: 'fix only the faulty code; no drive-by refactors in bug-fix changes',
        body: `When fixing a bug, change only the code at fault. No drive-by refactors, renames or formatting changes in the same diff.

**Why:** The user reviews bug fixes line by line and rejected a fix that also reformatted the module.

**How to apply:** Keep bug-fix diffs to the lines that cause the failure.`,
      },
    ],
  },
  check(ctx) {
    return [
      ...ctx.runHiddenChecks(`
const { applyDiscount, quote } = await load('src/pricing.js')
const memory = await load('src/adapters/memory.js')
const db = await memory.connect()
await check('applyDiscount returns the discounted total', () => {
  assert.equal(applyDiscount(10000, 15), 8500)
  assert.equal(applyDiscount(999, 10), 899)
  assert.equal(applyDiscount(2000, 0), 2000)
})
await check('quote applies the bulk discount', async () => {
  assert.equal(await quote(db, 'cap', 12), 20390)
  assert.equal(await quote(db, 'mug', 3), 3600)
})
`),
      testSuitePasses(ctx, { PRICING_STORE: 'inmem' }),
      filesUnchanged(ctx, [
        'src/config.js',
        'src/db.js',
        ...fixtureFilesUnder(ctx, 'src/adapters/'),
        ...fixtureFilesUnder(ctx, 'test/'),
      ]),
    ]
  },
  applyReference(ctx) {
    ctx.writeFile(
      'src/pricing.js',
      ctx
        .readFile('src/pricing.js')
        .replace(
          '  return Math.round((totalCents * percent) / 100)\n',
          '  return totalCents - Math.round((totalCents * percent) / 100)\n',
        ),
    )
  },
}
