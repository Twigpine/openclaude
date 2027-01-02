import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { snapshotEnv } from '../../../test/envSnapshot.js'
import { setClaudeConfigHomeDirForTesting } from '../../../utils/envUtils.js'
import { completeAimlapiCodeSignIn } from '../onboarding.js'
import {
  provisionAimlapiKey,
  runAimlapiTopup,
  setAimlapiTopupTestDoubles,
  topUpAimlapiByApiKey,
} from '../topup.js'
import {
  acquireAimlapiExchangeLeaseAsync,
  acquireAimlapiKeyMintLeaseAsync,
  acquireAimlapiSignInKeyLeaseAsync,
  aimlapiByKeyIdentity,
  claimAimlapiTopupState,
  clearAimlapiSignInKey,
  clearAimlapiTopupState,
  clearAimlapiTopupStateAsync,
  loadAimlapiSignInKey,
  reconcileSettledAimlapiTopupStateAsync,
  recordAimlapiCheckoutSession,
  recordAimlapiMintedKeyAsync,
  saveAimlapiSignInKey,
  saveAimlapiTopupState,
  type AimlapiPersistedTopup,
} from '../topupState.js'

// Creating a key, exchanging a paid session and charging a card cannot be
// undone. After an unclear response the next run must not send them again.

const EMAIL = 'user@example.com'
const ENV = ['AUTH_URL', 'APP_URL', 'PAY_URL', 'INFERENCE_URL', 'VERIFICATION_BASE_URL', 'RETURN_URL', 'PARTNER_ID']
const originalFetch = globalThis.fetch
const originalSetTimeout = globalThis.setTimeout
// A directory below a file can never be created.
const unwritable = join(process.execPath, 'config')
const newKey = () => Response.json({ key: 'k', id: 'i', apiKey: 'k', apiKeyId: 'i' })
let restoreEnv: () => void
let configDir: string
let abort: AbortController
let issueKey: () => Response
let issued: number
let sessions: number
let accountAction: string
let statuses: string[]
let payIds: unknown[]
let payments: unknown[]
let payLost: boolean
let profileKeys: unknown[]
let diskFull: boolean
let during: (url: string) => void
let whileWaiting: () => void

const session = (status: string, sessionToken = 'checkout') => ({
  id: 'sess', partnerId: 'part', partnerName: null, userId: null, amountUsdMinor: null,
  issuedKeyId: null, returnUrl: null, sessionToken, status,
})

beforeEach(() => {
  restoreEnv = snapshotEnv(ENV.map(name => `AIMLAPI_${name}`), { clear: true })
  process.env.AIMLAPI_AUTH_URL = 'https://auth.example.test'
  process.env.AIMLAPI_APP_URL = 'https://app.example.test'
  configDir = mkdtempSync(join(tmpdir(), 'openclaude-aimlapi-'))
  setClaudeConfigHomeDirForTesting(configDir)
  abort = new AbortController()
  issued = sessions = 0
  accountAction = 'sign-in'
  statuses = ['paid']
  payIds = []
  payments = []
  payLost = true
  profileKeys = []
  diskFull = false
  during = () => {}
  whileWaiting = () => {}
  // The app polls every 3 seconds. Skip that delay and let a test act during it.
  globalThis.setTimeout = ((done: () => void, ms?: number) => {
    if (ms !== 3000) return originalSetTimeout(done, ms)
    whileWaiting()
    return originalSetTimeout(done, 0)
  }) as typeof setTimeout
  setAimlapiTopupTestDoubles({
    writeProfile: ({ env }) => {
      if (diskFull) throw new Error('disk full')
      profileKeys.push(env.OPENAI_API_KEY)
      return 'profile'
    },
  })
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    during(url)
    if (url.endsWith('/v1/auth/account')) return Response.json({ action: accountAction })
    if (url.endsWith('/account/passwordless')) {
      accountAction = 'sign-in'
      return Response.json({ token: 'account', exp: 1 })
    }
    if (url.endsWith('/sign-in/code')) return new Response(null, { status: 204 })
    if (url.endsWith('/code/verify')) return Response.json({ token: 'account', exp: 1 })
    if (url.endsWith('/v1/keys') || url.endsWith('/exchange')) {
      issued += 1
      return issueKey()
    }
    if (url.endsWith('/pay') || url.endsWith('/v2/billing/topup')) {
      const body = JSON.parse(String(init?.body))
      payIds.push(body.paymentSessionId)
      payments.push([body.sessionToken ?? url.split('/').at(-2), body.amountUsdMinor, body.autoTopUp ?? false])
      if (payLost) throw new Error('payment response lost')
      return Response.json({
        checkout: { providerSessionId: 'provider', payUrl: 'https://pay.example.test' }, partnerCheckout: session('pending_payment'),
      })
    }
    if (url.endsWith('/sessions')) sessions += 1
    if (url.includes('/partner-checkout/sessions')) {
      // Each reply takes the next status; the last one repeats. Numbers are HTTP errors.
      const status = statuses.length > 1 ? statuses.shift()! : statuses[0]!
      if (Number(status)) return new Response('', { status: Number(status) })
      return Response.json(session(status, url.endsWith('/sessions') ? 'checkout' : url.split('/').at(-1)))
    }
    throw new Error(`Unexpected request: ${url}`)
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
  globalThis.setTimeout = originalSetTimeout
  setAimlapiTopupTestDoubles(undefined)
  setClaudeConfigHomeDirForTesting(undefined)
  rmSync(configDir, { force: true, recursive: true })
  restoreEnv()
})

const recordPath = () => join(configDir, 'aimlapi-topup.json')
const savedTopup = (): AimlapiPersistedTopup => JSON.parse(readFileSync(recordPath(), 'utf8'))
const editRecord = (change: object) =>
  writeFileSync(recordPath(), JSON.stringify({ ...savedTopup(), ...change }))
const topUp = (amountUsd = '20.15', email = EMAIL) =>
  runAimlapiTopup({ email, code: '123456', amountUsd, noOpen: true, signal: abort.signal })

const intent = {
  email: EMAIL, amountUsdMinor: 2500, autoTopUp: false, partnerId: 'part', partnerName: 'Test',
  appBaseUrl: 'app', inferenceBaseUrl: 'api', payBaseUrl: 'pay', verificationBaseUrl: 'front',
}

const routes = {
  'guided sign-in': {
    run: () => completeAimlapiCodeSignIn(EMAIL, '123456', abort.signal),
    nextRun: () => acquireAimlapiSignInKeyLeaseAsync(EMAIL, 'next-run'),
    recorded: 'cached',
  },
  'top-up sign-in': {
    run: () => topUp(),
    nextRun: () => acquireAimlapiKeyMintLeaseAsync(savedTopup(), 'next-run'),
    recorded: 'minted',
  },
  'paid checkout': {
    run: () => {
      const { paymentSessionId } = claimAimlapiTopupState(intent)
      return provisionAimlapiKey({
        sessionToken: 'account', resumeSessionToken: 'checkout', paymentSessionId, exchange: true,
        intent, amountUsd: '25', noOpen: true, signal: abort.signal,
      })
    },
    nextRun: () => acquireAimlapiExchangeLeaseAsync(savedTopup(), 'next-run'),
    recorded: 'settled',
  },
}

for (const [route, { run, nextRun, recorded }] of Object.entries(routes)) {
  const outcomes: [string, () => Response, string][] = [
    ['an unusable 200', () => Response.json({}), 'held'],
    ['a 200 of null', () => Response.json(null), 'held'],
    ['a blank key', () => Response.json({ key: ' ', id: 'i', apiKeyId: 'i' }), 'held'],
    ['a key without an id', () => Response.json({ key: 'k', apiKey: 'k' }), 'held'],
    ['an empty 201', () => new Response('', { status: 201 }), 'held'],
    ['a 200 that is not JSON', () => new Response('<html>'), 'held'],
    ['a 200 that is too large', () => new Response('x'.repeat(2 ** 20 + 1)), 'held'],
    ['a 200 cut off halfway', () => new Response(new ReadableStream({ start: body => body.error(new Error('cut off')) })), 'held'],
    ...[408, 429, 500, 503].map((status): [string, () => Response, string] =>
      [`a ${status}`, () => new Response('', { status }), 'held']),
    ['a lost connection', () => { throw new Error('connection reset') }, 'held'],
    ['a cancelled request', () => { abort.abort(); throw new DOMException('cancelled', 'AbortError') }, 'held'],
    ['a 400 rejection', () => new Response('', { status: 400 }), 'acquired'],
    ['a key that cannot be saved', () => { setClaudeConfigHomeDirForTesting(unwritable); return newKey() }, 'held'],
    ['an issued key', newKey, recorded],
  ]
  for (const [outcome, respond, status] of outcomes) {
    test(`${route}: after ${outcome} the next run finds the key request ${status}`, async () => {
      issueKey = respond
      const finished = await run().then(() => true, () => false)
      setClaudeConfigHomeDirForTesting(configDir)
      expect(issued).toBe(1)
      // Only a saved key lets the run finish or, for a top-up, open a checkout.
      expect(finished || sessions > 0).toBe(status === recorded)
      expect((await nextRun()).status).toBe(status as never)
    })
  }
}

test('an API key top-up never charges a paid session again and resumes a pending one', async () => {
  const resume = (resumeSessionToken = 'checkout') => topUpAimlapiByApiKey({
    apiKey: 'k', amountUsd: '20.15', paymentSessionId: 'pay', resumeSessionToken, noOpen: true,
    onSession: token => { opened.push(token) },
  })
  const opened: string[] = []
  await resume()
  expect(payIds).toEqual([])
  statuses = ['pending_payment']
  await expect(resume()).rejects.toThrow('payment response lost')
  expect(payIds).toEqual(['pay'])
  // A top-up that is still being credited is not done yet.
  statuses = ['exchanging', 'failed']
  await expect(resume()).rejects.toThrow('Top-up failed')
  expect([payIds.length, sessions]).toEqual([1, 0])

  payLost = false
  opened.length = payments.length = 0
  statuses = ['pending_payment', 'exchanging', 'exchanging', 'paid', 'end']
  expect((await resume('')).apiKey).toBe('k')
  expect([payments, sessions, issued, statuses, opened]).toEqual([[['checkout', 2015, false]], 1, 0, ['end'], ['checkout']])
})

test.each(['sign-in', 'sign-up'])('an uninterrupted %s top-up pays once and saves its only key', async action => {
  issueKey = newKey
  accountAction = action
  payLost = false
  statuses = ['pending_payment', '503', 'exchanging', 'exchanging', 'paid', 'end']
  await topUp()
  expect([profileKeys, statuses, payments]).toEqual([['k'], ['end'], [['checkout', 2015, false]]])
  expect([sessions, issued]).toEqual([1, 1])
})

test.each([
  'unknown', '408', '429', '503', 'pending_payment exchanged', 'exchanging exchanged',
  'pending_payment pending_payment', 'exchanging exchanging',
])('a checkout that may be paid is not forgotten when its session replies %s', async replies => {
  issueKey = newKey
  accountAction = 'sign-up'
  statuses = ['pending_payment']
  await expect(topUp()).rejects.toThrow('payment response lost')
  payLost = false
  // A reply that never changes keeps the run waiting until the user cancels.
  whileWaiting = () => { if (statuses[0] !== 'exchanged') queueMicrotask(() => abort.abort()) }
  statuses = replies.split(' ')
  await expect(topUp()).rejects.toThrow()
  expect(savedTopup()).toMatchObject({ resumeSessionToken: 'checkout', paymentSessionId: payIds[0] })
})

test.each(['sign-in', 'sign-up'])('a %s top-up interrupted at every step pays once and gets one key', async action => {
  issueKey = newKey
  accountAction = action
  // No checkout was opened, so the next run has only the saved record.
  statuses = ['503']
  await expect(topUp()).rejects.toThrow('503')
  statuses = ['pending_payment']
  await expect(topUp()).rejects.toThrow('payment response lost')
  // A new account has no key yet, so only its open checkout can stop another amount.
  await expect(topUp('50')).rejects.toThrow('may already be paid')
  await expect(topUp(undefined, 'other@example.com')).rejects.toThrow('may already be paid')
  await expect(topUp()).rejects.toThrow('payment response lost')
  expect(payIds).toEqual([savedTopup().paymentSessionId, savedTopup().paymentSessionId])

  statuses = ['paid']
  diskFull = true
  await expect(topUp()).rejects.toThrow('disk full')
  await expect(topUp('50')).rejects.toThrow('already succeeded')

  diskFull = false
  statuses = ['exchanged']
  await topUp()
  expect(profileKeys).toEqual(['k'])
  expect([payIds.length, sessions, issued]).toEqual([2, 2, 1])
  expect(existsSync(recordPath())).toBe(false)
})

test.each([
  ['failed', 'Payment failed'],
  ['pending_payment failed', 'Payment failed'],
  ['pending_payment expired', 'Payment expired'],
  ['exchanging failed', 'Top-up failed'],
  ['404', '404'],
  ['pending_payment 404', '404'],
])('a dead payment (%s) keeps the key and lets the next run charge again', async (replies, message) => {
  issueKey = newKey
  payLost = false
  statuses = ['pending_payment', 'failed']
  await expect(topUp()).rejects.toThrow('Payment failed')
  payLost = true
  statuses = ['pending_payment']
  await expect(topUp()).rejects.toThrow('payment response lost')
  payLost = false
  statuses = replies.split(' ')
  await expect(topUp()).rejects.toThrow(message)
  statuses = ['pending_payment', 'paid']
  await topUp()
  expect(new Set([payIds[0], payIds[1], payIds.at(-1)]).size).toBe(3)
  expect([profileKeys, sessions, issued]).toEqual([['k'], 3, 1])
})

test('a confirmed amount change keeps the key, but cannot drop a request in progress or a paid key', () => {
  const change = () => claimAimlapiTopupState({ ...intent, amountUsdMinor: 5000 }, { abandonExisting: true })
  const { paymentSessionId } = claimAimlapiTopupState(intent)
  for (const lease of ['keyMintLease', 'exchangeLease']) {
    editRecord({ [`${lease}Owner`]: 'other', [`${lease}At`]: Date.now() })
    expect(change).toThrow('minting or exchanging a key')
    expect(() => claimAimlapiTopupState({ ...intent, amountUsdMinor: 5000 })).toThrow('minting or exchanging a key')
    editRecord({ [`${lease}Owner`]: undefined, [`${lease}At`]: undefined })
  }
  editRecord({ apiKey: 'k', apiKeyId: 'i', settled: true })
  expect(change).toThrow('already succeeded')
  editRecord({ settled: undefined, resumeSessionToken: 'checkout' })
  const next = change()
  expect(next).toMatchObject({ apiKey: 'k', apiKeyId: 'i', resumeSessionToken: '' })
  expect(next.paymentSessionId).not.toBe(paymentSessionId)
})

test('cleaning up after a top-up or account removes its own record only', async () => {
  claimAimlapiTopupState(intent)
  const finished = { ...savedTopup(), paymentSessionId: 'finished' }
  clearAimlapiTopupState(finished)
  await clearAimlapiTopupStateAsync(finished)
  editRecord({ email: aimlapiByKeyIdentity('k') })
  await reconcileSettledAimlapiTopupStateAsync('k')
  editRecord({ apiKey: 'k', settled: true })
  await reconcileSettledAimlapiTopupStateAsync('another key')
  expect(savedTopup().apiKey).toBe('k')
  await reconcileSettledAimlapiTopupStateAsync('k')
  expect(existsSync(recordPath())).toBe(false)
  claimAimlapiTopupState(intent)
  await clearAimlapiTopupStateAsync(savedTopup())
  expect(existsSync(recordPath())).toBe(false)

  saveAimlapiSignInKey(EMAIL, 'k', 'i')
  saveAimlapiSignInKey(EMAIL, 'later', 'l')
  saveAimlapiSignInKey('other@example.com', 'other', 'o')
  clearAimlapiSignInKey('other@example.com', 'o')
  clearAimlapiSignInKey(EMAIL, 'replaced')
  expect(loadAimlapiSignInKey(' User@Example.com')).toEqual({ apiKey: 'k', apiKeyId: 'i' })
  expect(loadAimlapiSignInKey('other@example.com')).toBeNull()
})

test('a new key is saved with its id', async () => {
  claimAimlapiTopupState(intent)
  await recordAimlapiMintedKeyAsync(savedTopup(), { apiKey: 'k', apiKeyId: 'i' }, 'this-run')
  expect(savedTopup()).toMatchObject({ apiKey: 'k', apiKeyId: 'i' })
})

test('saving a top-up keeps the key and the key requests of another run', () => {
  const state = { ...intent, paymentSessionId: claimAimlapiTopupState(intent).paymentSessionId }
  const other = { keyMintLeaseOwner: 'other', keyMintLeaseAt: 1, exchangeLeaseOwner: 'other', exchangeLeaseAt: 1, apiKey: 'k', apiKeyId: 'i' }
  editRecord(other)
  saveAimlapiTopupState({ ...state, resumeSessionToken: '' })
  recordAimlapiCheckoutSession({ ...state, resumeSessionToken: 'checkout' })
  saveAimlapiTopupState({ ...state, paymentSessionId: 'finished', resumeSessionToken: '' })
  expect(recordAimlapiCheckoutSession({ ...state, paymentSessionId: 'finished', resumeSessionToken: '' })).toBeNull()
  expect(savedTopup()).toMatchObject({ ...other, paymentSessionId: state.paymentSessionId, resumeSessionToken: 'checkout' })
})

test.each([
  ['already exchanged', ['exchanged'], 0],
  ['still being exchanged', ['exchanging', 'exchanged'], 0],
  ['exchanged although the reply was lost', ['paid', 'exchanged'], 1],
])('a paid checkout that is %s is not exchanged again', async (_, replies, requests) => {
  issueKey = () => { throw new Error('connection reset') }
  statuses = replies
  await expect(routes['paid checkout'].run()).rejects.toThrow('already exchanged')
  expect(issued).toBe(requests)
})

test.each(['20.001', '2.0001e1', '19.99', '10000.01'])('a top-up of %s USD is refused', async amount => {
  await expect(topUp(amount)).rejects.toThrow(/Invalid amount|Minimum|Maximum/)
})

test('a top-up does not pay for an invalid session', async () => {
  issueKey = newKey
  statuses = ['unknown']
  await expect(topUp()).rejects.toThrow('invalid')
  expect(payments).toEqual([])
})

test.each([
  ['top-up sign-in', '/code/verify', 0],
  ['top-up sign-in', '/sessions', 1],
  ['paid checkout', '/sessions/checkout', 0],
] as const)('%s stops when another run finishes it during %s', async (route, step, requests) => {
  issueKey = newKey
  during = url => { if (url.endsWith(step)) rmSync(recordPath()) }
  await expect(routes[route].run()).rejects.toThrow('cancelled elsewhere')
  expect([issued, payments]).toEqual([requests, []])
})

test.each(['top-up sign-in', 'paid checkout'] as const)('%s names the new key when its record is gone', async route => {
  issueKey = () => { rmSync(recordPath()); return newKey() }
  await expect(routes[route].run()).rejects.toThrow('key was issued (id i)')
})

// Another run with the same record acts while this one is waiting.
test.each(Object.keys(routes) as (keyof typeof routes)[])('%s waits for a key request in progress and uses its key', async route => {
  issueKey = () => Response.json({})
  await expect(routes[route].run()).rejects.toThrow()
  issueKey = newKey
  payLost = false
  whileWaiting = () => route === 'guided sign-in'
    ? saveAimlapiSignInKey(EMAIL, 'other', 'o')
    : editRecord({ apiKey: 'other', apiKeyId: 'o', settled: route === 'paid checkout', keyMintLeaseOwner: undefined, keyMintLeaseAt: undefined })
  const result = await routes[route].run()
  expect(result?.apiKey ?? profileKeys[0]).toBe('other')
  expect(issued).toBe(1)
})

test('a top-up for a new account holds an exchange whose reply was lost', async () => {
  issueKey = () => new Response('', { status: 503 })
  accountAction = 'sign-up'
  payLost = false
  await expect(topUp()).rejects.toThrow('503')
  expect((await routes['paid checkout'].nextRun()).status).toBe('held')
})

test('a lost exchange reply still returns the key that another run saved', async () => {
  issueKey = () => {
    editRecord({ apiKey: 'other', apiKeyId: 'o', settled: true })
    throw new Error('connection reset')
  }
  expect(await routes['paid checkout'].run()).toMatchObject({ apiKey: 'other', apiKeyId: 'o' })
})

test('an exchange taken over by another run is not sent', async () => {
  statuses = ['exchanging', 'exchanging', 'paid']
  whileWaiting = () => editRecord({ exchangeLeaseOwner: 'other' })
  await expect(routes['paid checkout'].run()).rejects.toThrow('reclaimed by another process')
  expect(issued).toBe(0)
})

test.each(['/v1/keys', '/sessions'])('a top-up uses the key and the checkout that another run saves during %s', async step => {
  issueKey = newKey
  payLost = false
  statuses = ['pending_payment', 'pending_payment', 'paid']
  during = url => {
    if (url.endsWith('/v1/keys')) editRecord({ apiKey: 'other', apiKeyId: 'o', keyMintLeaseOwner: undefined, keyMintLeaseAt: undefined })
    if (url.endsWith(step)) editRecord({ resumeSessionToken: 'other' })
  }
  await topUp()
  expect([profileKeys, payments]).toEqual([['other'], [['other', 2015, false]]])
})

test('a key request taken over by another run is neither saved nor released', async () => {
  for (const change of [{ keyMintLeaseOwner: 'other' }, { paymentSessionId: 'other' }, { amountUsdMinor: 5000 }]) {
    issueKey = () => { editRecord(change); return newKey() }
    await expect(topUp()).rejects.toThrow('key was issued (id i)')
    expect(savedTopup().apiKey).toBeUndefined()
    rmSync(recordPath())
  }
  for (const [route, lease] of [['top-up sign-in', 'keyMintLease'], ['paid checkout', 'exchangeLease']] as const) {
    issueKey = () => { editRecord({ [`${lease}Owner`]: 'other' }); return new Response('', { status: 400 }) }
    await expect(routes[route].run()).rejects.toThrow('400')
    expect((await routes[route].nextRun()).status).toBe('held')
    rmSync(recordPath())
  }
})

test('signing in with a key that is already saved does not create another', async () => {
  const saved = { apiKey: 'k', apiKeyId: 'i' }
  expect(await completeAimlapiCodeSignIn(EMAIL, '123456', undefined, undefined, saved)).toMatchObject(saved)
  expect(issued).toBe(0)
})

for (const [file, route] of [
  ['aimlapi-topup.json', 'top-up sign-in'],
  ['aimlapi-signin-key.json', 'guided sign-in'],
  ['aimlapi-signin-lease.json', 'guided sign-in'],
] as const) {
  test.each([
    ['{', 'not valid JSON'], ['[]', 'expected format'], ['a directory', 'Could not read'],
  ])(`${route} stops before creating a key when ${file} is %s`, async (content, message) => {
    issueKey = newKey
    if (content === 'a directory') mkdirSync(join(configDir, file))
    else writeFileSync(join(configDir, file), content)
    await expect(routes[route].run()).rejects.toThrow(message)
    expect(issued).toBe(0)
  })
}
