import { expect, spyOn, test } from 'bun:test'
import * as storage from '../../../utils/secureStorage/index.js'
import { performMCPOAuthFlow } from '../auth.js'
import * as ports from '../oauthPort.js'

test('cancelling MCP sign-in releases the callback port while discovery is pending', async () => {
  const abort = new AbortController()
  const discovering = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<Response>()
  const secure = spyOn(storage, 'getSecureStorage').mockReturnValue({
    name: 'empty', read: () => null, readAsync: async () => null,
    update: () => ({ success: true }), delete: () => true,
  })
  const open = ports.openCallbackServer
  const listening = Promise.withResolvers<Awaited<ReturnType<typeof open>>>()
  const listener = spyOn(ports, 'openCallbackServer').mockImplementation(async () => {
    const callback = await open()
    listening.resolve(callback)
    return callback
  })
  const request = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(() => {
    discovering.resolve()
    return pending.promise
  }, { preconnect: fetch.preconnect }))
  const flow = performMCPOAuthFlow(
    'test', { type: 'http', url: 'https://example.invalid/mcp' },
    () => {}, abort.signal, { skipBrowserOpen: true },
  )
  try {
    await Promise.race([discovering.promise, flow])
    const { server, port } = await listening.promise
    expect(server.listening).toBe(true)
    abort.abort()
    const replacement = await open(port)
    replacement.server.close()
  } finally {
    abort.abort()
    pending.resolve(new Response(null, { status: 404 }))
    await flow.catch(() => {})
    request.mockRestore()
    listener.mockRestore()
    secure.mockRestore()
  }
  await expect(flow).rejects.toThrow(/cancel|abort/i)
})
