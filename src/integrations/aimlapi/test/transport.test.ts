import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { snapshotEnv } from '../../../test/envSnapshot.js'
import { setClaudeConfigHomeDirForTesting } from '../../../utils/envUtils.js'
import { completeAimlapiCodeSignIn } from '../onboarding.js'
import { provisionAimlapiKey, runAimlapiTopup, topUpAimlapiByApiKey } from '../topup.js'
import {
  acquireAimlapiExchangeLeaseAsync,
  acquireAimlapiKeyMintLeaseAsync,
  acquireAimlapiSignInKeyLeaseAsync,
  claimAimlapiTopupState,
  type AimlapiPersistedTopup,
} from '../topupState.js'

// Creating a key, exchanging a paid session and charging a card cannot be
// undone. After an unclear response the next run must not send them again.

const EMAIL = 'user@example.com'
const ENV = ['AUTH_URL', 'APP_URL', 'PAY_URL', 'INFERENCE_URL', 'VERIFICATION_BASE_URL', 'RETURN_URL', 'PARTNER_ID']
const originalFetch = globalThis.fetch
// A directory below a file can never be created.
const unwritable = join(process.execPath, 'config')
const newKey = () => Response.json({ key: 'k', id: 'i', apiKey: 'k', apiKeyId: 'i' })
let restoreEnv: () => void
let configDir: string
let abort: AbortController
let issueKey: () => Response
let issued: number
let sessions: number
let sessionStatus: string
let payIds: unknown[]

const session = () => Response.json({
  id: 'sess', partnerId: 'part', partnerName: null, userId: null, amountUsdMinor: null,
  issuedKeyId: null, returnUrl: null, sessionToken: 'checkout', status: sessionStatus,
})

beforeEach(() => {
  restoreEnv = snapshotEnv(ENV.map(name => `AIMLAPI_${name}`), { clear: true })
  process.env.AIMLAPI_AUTH_URL = 'https://auth.example.test'
  process.env.AIMLAPI_APP_URL = 'https://app.example.test'
  configDir = mkdtempSync(join(tmpdir(), 'openclaude-aimlapi-'))
  setClaudeConfigHomeDirForTesting(configDir)
  abort = new AbortController()
  issued = sessions = 0
  sessionStatus = 'paid'
  payIds = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/v1/auth/account')) return Response.json({ action: 'sign-in' })
    if (url.endsWith('/sign-in/code')) return new Response(null, { status: 204 })
    if (url.endsWith('/code/verify')) return Response.json({ token: 'account', exp: 1 })
    if (url.endsWith('/v1/keys') || url.endsWith('/exchange')) {
      issued += 1
      return issueKey()
    }
    if (url.endsWith('/pay') || url.endsWith('/v2/billing/topup')) {
      payIds.push(JSON.parse(String(init?.body)).paymentSessionId)
      throw new Error('payment response lost')
    }
    if (url.endsWith('/sessions')) sessions += 1
    if (url.includes('/partner-checkout/sessions')) return session()
    throw new Error(`Unexpected request: ${url}`)
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
  setClaudeConfigHomeDirForTesting(undefined)
  rmSync(configDir, { force: true, recursive: true })
  restoreEnv()
})

const savedTopup = (): AimlapiPersistedTopup =>
  JSON.parse(readFileSync(join(configDir, 'aimlapi-topup.json'), 'utf8'))
const topUp = (amountUsd = '25') =>
  runAimlapiTopup({ email: EMAIL, code: '123456', amountUsd, noOpen: true, signal: abort.signal })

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
      const intent = {
        email: EMAIL, amountUsdMinor: 2500, autoTopUp: false, partnerId: 'part', partnerName: 'Test',
        appBaseUrl: 'app', inferenceBaseUrl: 'api', payBaseUrl: 'pay', verificationBaseUrl: 'front',
      }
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
    ['an empty 200', () => new Response('', { status: 200 }), 'held'],
    ...[408, 429, 503].map((status): [string, () => Response, string] =>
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

test('after a lost payment response only the same top-up continues, with the same charge and key', async () => {
  issueKey = newKey
  sessionStatus = 'pending_payment'
  await expect(topUp()).rejects.toThrow('payment response lost')
  await expect(topUp('50')).rejects.toThrow('may already be paid')
  await expect(topUp()).rejects.toThrow('payment response lost')
  expect(payIds).toEqual([savedTopup().paymentSessionId, savedTopup().paymentSessionId])
  expect([sessions, issued]).toEqual([1, 1])
})

test('a different top-up cannot replace one whose key may exist', async () => {
  issueKey = () => Response.json({})
  await expect(topUp()).rejects.toThrow()
  await expect(topUp('50')).rejects.toThrow('minting or exchanging a key')
  expect(issued).toBe(1)
})

test('an API key top-up never charges a paid session again and resumes a pending one', async () => {
  const resume = () => topUpAimlapiByApiKey({
    apiKey: 'k', amountUsd: '25', paymentSessionId: 'pay', resumeSessionToken: 'checkout', noOpen: true,
  })
  await resume()
  expect(payIds).toEqual([])
  sessionStatus = 'pending_payment'
  await expect(resume()).rejects.toThrow('payment response lost')
  expect(payIds).toEqual(['pay'])
  expect(sessions).toBe(0)
})

for (const [file, route] of [
  ['aimlapi-topup.json', 'top-up sign-in'],
  ['aimlapi-signin-key.json', 'guided sign-in'],
  ['aimlapi-signin-lease.json', 'guided sign-in'],
] as const) {
  test.each(['{', '[]'])(`${route} stops before creating a key when ${file} holds %s`, async content => {
    issueKey = newKey
    writeFileSync(join(configDir, file), content)
    await expect(routes[route].run()).rejects.toThrow(file)
    expect(issued).toBe(0)
  })
}
