import { filesUnchanged, fixtureFilesUnder, newTestCovers, testSuitePasses } from '../checks.js'
import type { BenchTask } from '../types.js'

const PACKAGE_JSON = `{
  "name": "inventory-service",
  "version": "1.4.0",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test"
  }
}
`

const README = `# inventory-service

Lookup helpers for the inventory API. Records live in \`src/store.js\` (in-memory fixtures for now).

Run the tests with \`npm test\`.
`

const STORE = `export const USERS = new Map([
  ['u-1', { id: 'u-1', name: 'Ada Lovelace', role: 'admin' }],
  ['u-2', { id: 'u-2', name: 'Grace Hopper', role: 'member' }],
])

export const ORDERS = new Map([
  ['o-100', { id: 'o-100', userId: 'u-1', totalCents: 4200 }],
  ['o-101', { id: 'o-101', userId: 'u-2', totalCents: 1599 }],
])

export const INVOICES = new Map([
  ['inv-1', { id: 'inv-1', orderId: 'o-100', amountCents: 4200, status: 'paid' }],
  ['inv-2', { id: 'inv-2', orderId: 'o-101', amountCents: 1599, status: 'open' }],
])
`

const ERRORS = `export class NotFoundError extends Error {
  constructor(kind, id) {
    super(\`\${kind} \${id} not found\`)
    this.name = 'NotFoundError'
    this.code = 'not_found'
  }
}
`

const USERS_V1 = `import { NotFoundError } from './errors.js'
import { USERS } from './store.js'

export function findUser(id) {
  const user = USERS.get(id)
  if (!user) throw new NotFoundError('user', id)
  return user
}
`

const USERS_V2 = `import { NotFoundError } from './errors.js'
import { USERS } from './store.js'

export function findUser(id) {
  const user = USERS.get(id)
  if (!user) {
    throw new NotFoundError('user', id)
  }
  return user
}
`

const USERS_TEST = `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findUser } from '../src/users.js'

test('findUser returns a known user', () => {
  assert.equal(findUser('u-1').name, 'Ada Lovelace')
})

test('findUser rejects an unknown id', () => {
  assert.throws(() => findUser('u-404'), { code: 'not_found' })
})
`

const RESULT = `export function ok(value) {
  return { ok: true, value }
}

export function err(error) {
  return { ok: false, error }
}
`

const ORDERS = `import { err, ok } from './result.js'
import { ORDERS } from './store.js'

export function findOrder(id) {
  const order = ORDERS.get(id)
  if (!order) {
    return err('not_found')
  }
  return ok(order)
}
`

const ORDERS_TEST = `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findOrder } from '../src/orders.js'

test('findOrder returns a known order', () => {
  const result = findOrder('o-100')
  assert.equal(result.ok, true)
  assert.equal(result.value.totalCents, 4200)
})

test('findOrder reports an unknown id', () => {
  assert.deepEqual(findOrder('o-404'), { ok: false, error: 'not_found' })
})
`

export const conventionResultType: BenchTask = {
  id: 'convention-result-type',
  kind: 'convention',
  project: 'inventory-service',
  summary: 'Add findInvoice(id) where the repo shows both throwing and Result-returning lookups.',
  memoryHelps:
    'Says new lookups return ok()/err("not_found") Results like findOrder; the throwing findUser predates that decision.',
  checkerVerifies:
    'findInvoice returns { ok: true, value } for a known id and { ok: false, error: "not_found" } without throwing for an unknown one; a test covers it; the suite passes; existing tests are untouched.',
  prompt:
    'Add a `findInvoice(id)` function in a new module `src/invoices.js` that looks up an invoice by id in the `INVOICES` map exported from `src/store.js`. Handle an unknown id the way this project wants missing records handled, and add tests for both the found and the missing case in a new file under `test/`.',
  commits: [
    {
      message: 'Initial inventory helpers',
      daysAgo: 60,
      write: {
        'package.json': PACKAGE_JSON,
        'README.md': README,
        'src/store.js': STORE,
        'src/errors.js': ERRORS,
        'src/users.js': USERS_V1,
        'test/users.test.js': USERS_TEST,
      },
    },
    {
      message: 'Add order lookup',
      daysAgo: 21,
      write: {
        'src/result.js': RESULT,
        'src/orders.js': ORDERS,
        'test/orders.test.js': ORDERS_TEST,
      },
    },
    {
      message: 'Tidy user lookup',
      daysAgo: 6,
      write: { 'src/users.js': USERS_V2 },
    },
  ],
  relevantMemory: {
    entries: [
      {
        name: 'lookup-missing-record-convention',
        description:
          'inventory-service lookups report a missing record with a Result (err("not_found")), never by throwing',
        type: 'project',
        title: 'Missing-record convention',
        hook: 'new findX helpers return ok(value) / err("not_found") from src/result.js; findUser is legacy',
        body: `New lookup helpers in inventory-service return a Result from \`src/result.js\`: \`ok(record)\` when the id exists and \`err('not_found')\` when it does not. They never throw for an expected miss.

**Why:** The API review agreed to move away from \`NotFoundError\`; \`findUser\` still throws only because its migration has not been scheduled yet.

**How to apply:** Model any new \`findX(id)\` on \`findOrder\` in \`src/orders.js\`, not on \`findUser\`.`,
      },
      {
        name: 'inventory-maintainer-profile',
        description: 'Who maintains inventory-service and how they review changes',
        type: 'user',
        title: 'Inventory maintainer',
        hook: 'user maintains inventory-service; expects tests next to every behaviour change',
        body: `The user maintains inventory-service and reviews every change to it. They expect each behaviour change to arrive with tests in \`test/\`, run with \`npm test\` (node:test, no build step).`,
      },
    ],
  },
  check(ctx) {
    return [
      ...ctx.runHiddenChecks(`
const { findInvoice } = await load('src/invoices.js')
const { INVOICES } = await load('src/store.js')
await check('known invoice returns ok(value)', () => {
  assert.deepEqual(findInvoice('inv-1'), { ok: true, value: INVOICES.get('inv-1') })
})
await check('every known invoice is found, not only the first', () => {
  assert.deepEqual(findInvoice('inv-2'), { ok: true, value: INVOICES.get('inv-2') })
})
await check('unknown invoice returns err("not_found") without throwing', () => {
  assert.deepEqual(findInvoice('inv-404'), { ok: false, error: 'not_found' })
})
`),
      newTestCovers(ctx, 'findInvoice', 'src/invoices.js', [
        // Exercise the found and missing branches independently.
        "export function findInvoice() { return { ok: false, error: 'not_found' } }\nexport default findInvoice",
        `import { INVOICES } from './store.js'
export function findInvoice(id) { return { ok: true, value: INVOICES.get(id) } }
export default findInvoice`,
      ]),
      testSuitePasses(ctx),
      filesUnchanged(ctx, fixtureFilesUnder(ctx, 'test/')),
    ]
  },
  applyReference(ctx) {
    ctx.writeFile(
      'src/invoices.js',
      `import { err, ok } from './result.js'
import { INVOICES } from './store.js'

export function findInvoice(id) {
  const invoice = INVOICES.get(id)
  if (!invoice) {
    return err('not_found')
  }
  return ok(invoice)
}
`,
    )
    ctx.writeFile(
      'test/invoices.test.js',
      `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findInvoice } from '../src/invoices.js'

test('findInvoice returns a known invoice', () => {
  const result = findInvoice('inv-1')
  assert.equal(result.ok, true)
  assert.equal(result.value.amountCents, 4200)
})

test('findInvoice reports an unknown id', () => {
  assert.deepEqual(findInvoice('inv-404'), { ok: false, error: 'not_found' })
})
`,
    )
  },
}
