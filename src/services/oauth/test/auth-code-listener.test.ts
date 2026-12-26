import { afterEach, expect, test } from 'bun:test'

import { AuthCodeListener } from '../auth-code-listener.js'

const listeners: AuthCodeListener[] = []

afterEach(() => {
  while (listeners.length > 0) {
    listeners.pop()?.close()
  }
})

test('cancelPendingAuthorization rejects a pending OAuth wait', async () => {
  const listener = new AuthCodeListener('/callback')
  listeners.push(listener)

  const pendingAuthorization = listener.waitForAuthorization(
    'state-test',
    async () => {},
  )

  listener.cancelPendingAuthorization(
    new Error('Codex OAuth flow was cancelled.'),
  )

  await expect(pendingAuthorization).rejects.toThrow(
    'Codex OAuth flow was cancelled.',
  )
})

test('ignores callback without authorization code and keeps waiting for a valid callback', async () => {
  const listener = new AuthCodeListener('/callback')
  listeners.push(listener)
  const port = await listener.start(0, '127.0.0.1')

  const pendingAuthorization = listener.waitForAuthorization(
    'expected-state',
    async () => {},
  )

  const missingAllRes = await fetch(`http://127.0.0.1:${port}/callback`)
  expect(missingAllRes.status).toBe(400)
  expect(await missingAllRes.text()).toBe('Authorization code not found')

  const missingCodeRes = await fetch(
    `http://127.0.0.1:${port}/callback?state=expected-state`,
  )
  expect(missingCodeRes.status).toBe(400)
  expect(await missingCodeRes.text()).toBe('Authorization code not found')

  const validReq = fetch(
    `http://127.0.0.1:${port}/callback?code=valid-code&state=expected-state`,
  )
  await expect(pendingAuthorization).resolves.toBe('valid-code')

  listener.handleSuccessRedirect([], res => {
    res.writeHead(200)
    res.end('ok')
  })
  const validRes = await validReq
  expect(validRes.status).toBe(200)
})

test('ignores callback with invalid state and keeps waiting for a valid callback', async () => {
  const listener = new AuthCodeListener('/callback')
  listeners.push(listener)
  const port = await listener.start(0, '127.0.0.1')

  const pendingAuthorization = listener.waitForAuthorization(
    'expected-state',
    async () => {},
  )

  const badStateRes = await fetch(
    `http://127.0.0.1:${port}/callback?code=spoofed&state=wrong-state`,
  )
  expect(badStateRes.status).toBe(400)
  expect(await badStateRes.text()).toBe('Invalid state parameter')

  const validReq = fetch(
    `http://127.0.0.1:${port}/callback?code=valid-code&state=expected-state`,
  )
  await expect(pendingAuthorization).resolves.toBe('valid-code')

  listener.handleSuccessRedirect([], res => {
    res.writeHead(200)
    res.end('ok')
  })
  const validRes = await validReq
  expect(validRes.status).toBe(200)
})

test('still rejects when authorization is declined with matching state', async () => {
  const listener = new AuthCodeListener('/callback', () => {})
  listeners.push(listener)
  const port = await listener.start(0, '127.0.0.1')

  const pendingAuthorization = listener.waitForAuthorization(
    'expected-state',
    async () => {},
  )
  const pendingError = pendingAuthorization.catch((err: unknown) => err)

  const badStateErrorRes = await fetch(
    `http://127.0.0.1:${port}/callback?error=access_denied&state=wrong-state`,
  )
  expect(badStateErrorRes.status).toBe(400)

  const declinedRes = await fetch(
    `http://127.0.0.1:${port}/callback?error=access_denied&state=expected-state`,
  )
  expect(declinedRes.status).toBe(400)
  expect(await declinedRes.text()).toBe('Authorization declined')

  const err = await pendingError
  expect(err).toBeInstanceOf(Error)
  expect((err as Error).message).toBe('Authorization declined')
})

test('still rejects when authorization is declined with matching state without onClientId', async () => {
  const listener = new AuthCodeListener('/callback')
  listeners.push(listener)
  const port = await listener.start(0, '127.0.0.1')

  const pendingAuthorization = listener.waitForAuthorization(
    'expected-state',
    async () => {},
  )
  const pendingError = pendingAuthorization.catch((err: unknown) => err)

  const badStateErrorRes = await fetch(
    `http://127.0.0.1:${port}/callback?error=access_denied&state=wrong-state`,
  )
  expect(badStateErrorRes.status).toBe(400)

  const declinedRes = await fetch(
    `http://127.0.0.1:${port}/callback?error=access_denied&state=expected-state`,
  )
  expect(declinedRes.status).toBe(400)
  expect(await declinedRes.text()).toBe('Authorization declined')

  const err = await pendingError
  expect(err).toBeInstanceOf(Error)
  expect((err as Error).message).toBe('Authorization declined')
})
