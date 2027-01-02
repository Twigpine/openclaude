import { queryInternals, sessionInternals } from './helpers/query-test-doubles.js'
import { describe, test, expect, vi, beforeAll, afterAll } from 'bun:test'
import { unstable_v2_createSession } from '../../src/entrypoints/sdk/index.js'
import { query } from '../../src/entrypoints/sdk/index.js'
import type { MCPServerConnection } from '../../src/services/mcp/types.js'
import { snapshotEnv } from '../../src/test/envSnapshot.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../src/test/sharedMutationLock.js'

// sendMessage drains trigger init(), which checks auth. Stub it for CI.
const AUTH_KEY = 'ANTHROPIC_API_KEY'
let restoreEnv: (() => void) | undefined

beforeAll(async () => {
  await acquireSharedMutationLock('tests/sdk/mcp-cleanup.test.ts')
  restoreEnv = snapshotEnv([AUTH_KEY])
  if (!process.env[AUTH_KEY]) process.env[AUTH_KEY] = 'sk-test-mcp-cleanup-stub'
})

afterAll(() => {
  try {
    restoreEnv?.()
    restoreEnv = undefined
  } finally {
    releaseSharedMutationLock()
  }
})

function createCleanupSpy(rejectWith?: Error) {
  let resolveCalled!: () => void
  const called = new Promise<void>(resolve => {
    resolveCalled = resolve
  })
  const mockCleanup = vi.fn(() => {
    resolveCalled()
    return rejectWith ? Promise.reject(rejectWith) : Promise.resolve(undefined)
  })
  return { mockCleanup, called }
}

describe('MCP cleanup on session close', () => {
  test('session.close() disconnects MCP clients', async () => {
    const { mockCleanup, called } = createCleanupSpy()
    const mockMcpClient: MCPServerConnection = {
      type: 'connected',
      name: 'test-server',
      cleanup: mockCleanup,
      serverInfo: { name: 'test', version: '1.0' },
      tools: [],
      config: { scope: 'session' },
    }

    const session = unstable_v2_createSession({
      cwd: process.cwd(),
    })

    const sessionImpl = sessionInternals(session)
    if (sessionImpl._engine?.setMcpClients) {
      sessionImpl._engine.setMcpClients([mockMcpClient])
    }

    session.close()

    await called
    expect(mockCleanup).toHaveBeenCalled()
  })

  test('session.close() handles MCP cleanup errors gracefully', async () => {
    const { mockCleanup, called } = createCleanupSpy(new Error('MCP cleanup error'))
    const mockMcpClient: MCPServerConnection = {
      type: 'connected',
      name: 'error-server',
      cleanup: mockCleanup,
      serverInfo: { name: 'test', version: '1.0' },
      tools: [],
      config: { scope: 'session' },
    }

    const session = unstable_v2_createSession({
      cwd: process.cwd(),
    })

    const sessionImpl = sessionInternals(session)
    if (sessionImpl._engine?.setMcpClients) {
      sessionImpl._engine.setMcpClients([mockMcpClient])
    }

    expect(() => session.close()).not.toThrow()

    await called
    expect(mockCleanup).toHaveBeenCalled()
  })

  test('session.close() clears engine reference', async () => {
    const session = unstable_v2_createSession({
      cwd: process.cwd(),
    })

    const sessionImpl = sessionInternals(session)
    expect(sessionImpl._engine).not.toBeNull()

    session.close()

    expect(sessionImpl._engine).toBeNull()
  })
})

describe('MCP cleanup on query close', () => {
  test('query.close() disconnects MCP clients', async () => {
    const { mockCleanup, called } = createCleanupSpy()
    const mockMcpClient: MCPServerConnection = {
      type: 'connected',
      name: 'test-server',
      cleanup: mockCleanup,
      serverInfo: { name: 'test', version: '1.0' },
      tools: [],
      config: { scope: 'session' },
    }

    const q = query({
      prompt: 'test',
      options: { cwd: process.cwd() },
    })

    const queryImpl = queryInternals(q)
    if (queryImpl._engine?.setMcpClients) {
      queryImpl._engine.setMcpClients([mockMcpClient])
    }

    q.close()

    await called
    expect(mockCleanup).toHaveBeenCalled()
  })

  test('query.close() handles MCP cleanup errors gracefully', async () => {
    const { mockCleanup, called } = createCleanupSpy(new Error('MCP cleanup error'))
    const mockMcpClient: MCPServerConnection = {
      type: 'connected',
      name: 'error-server',
      cleanup: mockCleanup,
      serverInfo: { name: 'test', version: '1.0' },
      tools: [],
      config: { scope: 'session' },
    }

    const q = query({
      prompt: 'test',
      options: { cwd: process.cwd() },
    })

    const queryImpl = queryInternals(q)
    if (queryImpl._engine?.setMcpClients) {
      queryImpl._engine.setMcpClients([mockMcpClient])
    }

    expect(() => q.close()).not.toThrow()
    await called
    expect(mockCleanup).toHaveBeenCalled()
  })

  test('query.close() clears engine reference', async () => {
    const q = query({
      prompt: 'test',
      options: { cwd: process.cwd() },
    })

    const queryImpl = queryInternals(q)
    expect(queryImpl._engine).not.toBeNull()

    q.close()

    expect(queryImpl._engine).toBeNull()
  })
})
