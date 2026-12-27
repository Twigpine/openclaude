import { expect, test } from 'bun:test'
import { GrpcServer } from '../server.js'

test('refreshing a full-cache session protects it from the next eviction', () => {
  const server = new GrpcServer()
  const internal = server as unknown as {
    sessions: Map<string, unknown[]>
    storeSession: (sessionId: string, messages: unknown[]) => void
  }

  for (let index = 0; index < 1_000; index++) {
    internal.sessions.set(`session-${index}`, [])
  }

  internal.storeSession('session-0', [])
  internal.storeSession('new-session', [])

  expect(internal.sessions.has('session-0')).toBe(true)
  expect(internal.sessions.has('session-1')).toBe(false)
  expect(internal.sessions.has('new-session')).toBe(true)
})
