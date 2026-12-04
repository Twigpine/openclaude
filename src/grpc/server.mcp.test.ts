import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, spyOn, test } from 'bun:test'
import * as mcpEntrypoint from '../entrypoints/mcp.js'
import * as mcpClient from '../services/mcp/client.js'
import { QueryEngine } from '../QueryEngine.js'
import type { MCPServerConnection } from '../services/mcp/types.js'
import type { Tool } from '../Tool.js'
import { getCwd } from '../utils/cwd.js'
import { GrpcServer } from './server.js'

class FakeCall extends EventEmitter {
  writes: unknown[] = []
  write(value: unknown): void {
    this.writes.push(value)
  }
  end(): void {}
}

type EngineConfig = { mcpClients: MCPServerConnection[]; tools: readonly Tool[] }

// Starts one chat on a fresh stream and returns the config the server gave the QueryEngine.
async function configFor(server: GrpcServer, cwd: string): Promise<EngineConfig> {
  let captured: EngineConfig | undefined
  const submit = spyOn(QueryEngine.prototype, 'submitMessage').mockImplementation(
    async function* (this: QueryEngine) {
      captured = (this as unknown as { config: EngineConfig }).config
    },
  )
  try {
    const call = new FakeCall()
    ;(server as unknown as { handleChat(call: FakeCall): void }).handleChat(call)
    call.emit('data', { request: { message: 'list the tools', working_directory: cwd, model: 'sonnet' } })
    for (let i = 0; i < 200 && !captured; i++) await Bun.sleep(5)
    if (!captured) throw new Error(`no QueryEngine was started; the stream got ${JSON.stringify(call.writes)}`)
    return captured
  } finally {
    submit.mockRestore()
  }
}

test('a chat gets the MCP servers configured for its working directory, connected once per directory', async () => {
  const projectA = mkdtempSync(join(tmpdir(), 'grpc-mcp-a-'))
  const projectB = mkdtempSync(join(tmpdir(), 'grpc-mcp-b-'))
  const client = { name: 'example_mcp', type: 'connected' } as unknown as MCPServerConnection
  const tool = { name: 'mcp__example_mcp__list' } as unknown as Tool
  const loadedIn: string[] = []
  const load = spyOn(mcpEntrypoint, 'loadReexposedMcpTools').mockImplementation(async () => {
    loadedIn.push(getCwd())
    return { mcpClients: [client], mcpTools: [tool] }
  })
  try {
    const server = new GrpcServer()
    const first = await configFor(server, projectA)
    expect(first.mcpClients).toEqual([client])
    expect(first.tools.map(t => t.name)).toContain('mcp__example_mcp__list')

    const second = await configFor(server, projectA)
    expect(second.mcpClients).toEqual([client])
    await configFor(server, projectB)
    expect(loadedIn).toEqual([projectA, projectB])
  } finally {
    load.mockRestore()
    rmSync(projectA, { recursive: true, force: true })
    rmSync(projectB, { recursive: true, force: true })
  }
})

test('while the MCP servers connect, a second request is refused and a cancel starts no engine', async () => {
  let finishLoading!: () => void
  const loading = new Promise<void>(resolve => {
    finishLoading = resolve
  })
  const load = spyOn(mcpEntrypoint, 'loadReexposedMcpTools').mockImplementation(async () => {
    await loading
    return { mcpClients: [], mcpTools: [] }
  })
  const submit = spyOn(QueryEngine.prototype, 'submitMessage').mockImplementation(async function* () {})
  try {
    const call = new FakeCall()
    ;(new GrpcServer() as unknown as { handleChat(call: FakeCall): void }).handleChat(call)
    const request = { request: { message: 'hi', working_directory: process.cwd(), model: 'sonnet' } }
    call.emit('data', request)
    await Bun.sleep(5)
    call.emit('data', request)
    call.emit('data', { cancel: {} })
    finishLoading()
    await Bun.sleep(20)

    expect(call.writes).toContainEqual({
      error: { message: 'A request is already in progress on this stream', code: 'ALREADY_EXISTS' },
    })
    expect(submit).not.toHaveBeenCalled()
  } finally {
    load.mockRestore()
    submit.mockRestore()
  }
})

test('a reconnected server replaces only its own tools; one still signed out keeps its sign-in tool', async () => {
  const project = mkdtempSync(join(tmpdir(), 'grpc-mcp-retry-'))
  const config = (url: string) => ({ type: 'http', url, scope: 'project' })
  const up = { name: 'up', type: 'connected' } as unknown as MCPServerConnection
  const down = { name: 'down', type: 'failed', config: config('https://down.invalid/mcp') } as unknown as MCPServerConnection
  const signedIn = { name: 'signedIn', type: 'needs-auth', config: config('https://signedin.invalid/mcp') } as unknown as MCPServerConnection
  const locked = { name: 'locked', type: 'needs-auth', config: config('https://locked.invalid/mcp') } as unknown as MCPServerConnection
  // Shares the failed server's tool-name prefix (mcp__down__) but is a healthy server of its own.
  const neighbour = { name: 'down__beta', type: 'connected' } as unknown as MCPServerConnection
  const tool = (name: string, serverName?: string) =>
    ({ name, ...(serverName ? { mcpInfo: { serverName, toolName: name } } : {}) }) as unknown as Tool
  const shared = [tool('ListMcpResourcesTool'), tool('ReadMcpResourceTool')]
  const load = spyOn(mcpEntrypoint, 'loadReexposedMcpTools').mockImplementation(async () => ({
    mcpClients: [up, down, signedIn, locked, neighbour],
    mcpTools: [
      tool('mcp__up__a', 'up'),
      tool('mcp__signedIn__authenticate', 'signedIn'),
      tool('mcp__locked__authenticate', 'locked'),
      tool('mcp__down__beta__c', 'down__beta'),
      ...shared,
    ],
  }))
  const reconnected: string[] = []
  const reconnect = spyOn(mcpClient, 'reconnectMcpServerImpl').mockImplementation(async name => {
    reconnected.push(name)
    if (name === 'locked') {
      // Still signed out: the connector returns the client and no tools.
      return { client: locked, tools: [], commands: [] }
    }
    // A resource-capable server's reconnect adds the shared resource tools again.
    return {
      client: { name, type: 'connected' } as unknown as MCPServerConnection,
      tools: [tool(`mcp__${name}__b`, name), ...shared],
      commands: [],
    }
  })
  try {
    const server = new GrpcServer()
    const first = await configFor(server, project)
    expect(first.mcpClients).toEqual([up, down, signedIn, locked, neighbour])

    const second = await configFor(server, project)
    expect(second.mcpClients.map(c => `${c.name}:${c.type}`)).toEqual([
      'up:connected',
      'down:connected',
      'signedIn:connected',
      'locked:needs-auth',
      'down__beta:connected',
    ])
    const names = second.tools.map(t => t.name)
    expect(names).toEqual(
      expect.arrayContaining([
        'mcp__up__a',
        'mcp__down__b',
        'mcp__signedIn__b',
        'mcp__down__beta__c',
        'mcp__locked__authenticate',
      ]),
    )
    expect(names).not.toContain('mcp__signedIn__authenticate')
    expect(names.filter(n => n === 'ListMcpResourcesTool')).toHaveLength(1)
    expect(names.filter(n => n === 'ReadMcpResourceTool')).toHaveLength(1)

    await configFor(server, project)
    expect(load).toHaveBeenCalledTimes(1)
    expect(reconnected.sort()).toEqual(['down', 'locked', 'locked', 'signedIn'])
  } finally {
    load.mockRestore()
    reconnect.mockRestore()
    rmSync(project, { recursive: true, force: true })
  }
})

test('a call the client cancelled while the MCP servers connect starts no engine', async () => {
  let finishLoading!: () => void
  const loading = new Promise<void>(resolve => {
    finishLoading = resolve
  })
  const load = spyOn(mcpEntrypoint, 'loadReexposedMcpTools').mockImplementation(async () => {
    await loading
    return { mcpClients: [], mcpTools: [] }
  })
  const submit = spyOn(QueryEngine.prototype, 'submitMessage').mockImplementation(async function* () {})
  try {
    const call = new FakeCall() as FakeCall & { cancelled: boolean }
    call.cancelled = false
    ;(new GrpcServer() as unknown as { handleChat(call: FakeCall): void }).handleChat(call)
    call.emit('data', { request: { message: 'hi', working_directory: process.cwd(), model: 'sonnet' } })
    await Bun.sleep(5)
    // grpc-js marks the call cancelled and emits 'cancelled', with no 'end' and no cancel message.
    call.cancelled = true
    call.emit('cancelled')
    finishLoading()
    await Bun.sleep(20)

    expect(submit).not.toHaveBeenCalled()
  } finally {
    load.mockRestore()
    submit.mockRestore()
  }
})

test('concurrent streams for the same working directory share one in-flight MCP load and retry', async () => {
  const project = mkdtempSync(join(tmpdir(), 'grpc-mcp-concurrent-'))
  const up = { name: 'up', type: 'connected' } as unknown as MCPServerConnection
  const down = {
    name: 'down',
    type: 'failed',
    config: { type: 'http', url: 'https://down.invalid/mcp', scope: 'project' },
  } as unknown as MCPServerConnection
  const tool = (name: string, serverName: string) =>
    ({ name, mcpInfo: { serverName, toolName: name } }) as unknown as Tool

  let loadStarted!: () => void
  const onLoadStarted = new Promise<void>(resolve => {
    loadStarted = resolve
  })
  let finishLoading!: () => void
  const loading = new Promise<void>(resolve => {
    finishLoading = resolve
  })
  const load = spyOn(mcpEntrypoint, 'loadReexposedMcpTools').mockImplementation(async () => {
    loadStarted()
    await loading
    return { mcpClients: [up, down], mcpTools: [tool('mcp__up__a', 'up')] }
  })

  let holdReconnect = false
  let reconnectStarted!: () => void
  const onReconnectStarted = new Promise<void>(resolve => {
    reconnectStarted = resolve
  })
  let finishReconnect!: () => void
  const reconnecting = new Promise<void>(resolve => {
    finishReconnect = resolve
  })
  const reconnected: string[] = []
  const reconnect = spyOn(mcpClient, 'reconnectMcpServerImpl').mockImplementation(async name => {
    reconnected.push(name)
    if (holdReconnect) {
      reconnectStarted()
      await reconnecting
    }
    return {
      client: { name, type: 'connected' } as unknown as MCPServerConnection,
      tools: [tool(`mcp__${name}__b`, name)],
      commands: [],
    }
  })

  const captured: EngineConfig[] = []
  let onNextCapture: (() => void) | null = null
  const waitForCount = (count: number) =>
    new Promise<void>(resolve => {
      const check = () => {
        if (captured.length >= count) {
          onNextCapture = null
          resolve()
        }
      }
      onNextCapture = check
      check()
    })
  const submit = spyOn(QueryEngine.prototype, 'submitMessage').mockImplementation(
    async function* (this: QueryEngine) {
      captured.push((this as unknown as { config: EngineConfig }).config)
      onNextCapture?.()
    },
  )

  try {
    const server = new GrpcServer()
    const startChat = () => {
      const call = new FakeCall()
      ;(server as unknown as { handleChat(call: FakeCall): void }).handleChat(call)
      call.emit('data', { request: { message: 'hi', working_directory: project, model: 'sonnet' } })
      return call
    }

    // Two concurrent streams arrive during the initial cold load.
    const bothFirstDone = waitForCount(2)
    startChat()
    await onLoadStarted
    startChat()
    await Promise.resolve()
    finishLoading()
    await bothFirstDone

    expect(load).toHaveBeenCalledTimes(1)
    expect(reconnected).toEqual([])
    expect(captured[0]!.mcpClients).toEqual(captured[1]!.mcpClients)
    expect(captured[0]!.tools.map(t => t.name)).toEqual(captured[1]!.tools.map(t => t.name))

    // Two concurrent streams arrive after settlement while the failed server reconnects.
    holdReconnect = true
    const bothRetryDone = waitForCount(4)
    startChat()
    await onReconnectStarted
    startChat()
    await Promise.resolve()
    finishReconnect()
    await bothRetryDone

    expect(load).toHaveBeenCalledTimes(1)
    expect(reconnected).toEqual(['down'])
    expect(captured[2]!.mcpClients.map(c => `${c.name}:${c.type}`)).toEqual(['up:connected', 'down:connected'])
    expect(captured[3]!.mcpClients).toEqual(captured[2]!.mcpClients)
    expect(captured[2]!.tools.map(t => t.name)).toContain('mcp__down__b')
    expect(captured[3]!.tools.map(t => t.name)).toEqual(captured[2]!.tools.map(t => t.name))
  } finally {
    finishLoading()
    finishReconnect()
    load.mockRestore()
    reconnect.mockRestore()
    submit.mockRestore()
    rmSync(project, { recursive: true, force: true })
  }
})

test('a rejected MCP load does not write to an already-cancelled stream, while a live stream still gets INTERNAL', async () => {
  const project = mkdtempSync(join(tmpdir(), 'grpc-mcp-reject-'))
  let loadStarted!: () => void
  const onLoadStarted = new Promise<void>(resolve => {
    loadStarted = resolve
  })
  let failLoading!: (err: Error) => void
  const firstLoad = new Promise<never>((_, reject) => {
    failLoading = reject
  })
  let attempt = 0
  const load = spyOn(mcpEntrypoint, 'loadReexposedMcpTools').mockImplementation(async () => {
    attempt += 1
    if (attempt === 1) {
      loadStarted()
      return await firstLoad
    }
    throw new Error('mcp load failed')
  })
  const submit = spyOn(QueryEngine.prototype, 'submitMessage').mockImplementation(async function* () {})
  try {
    const server = new GrpcServer()

    const cancelledCall = new FakeCall()
    ;(server as unknown as { handleChat(call: FakeCall): void }).handleChat(cancelledCall)
    cancelledCall.emit('data', { request: { message: 'hi', working_directory: project, model: 'sonnet' } })
    await onLoadStarted
    cancelledCall.emit('data', { cancel: {} })
    failLoading(new Error('mcp load failed'))
    await Bun.sleep(20)

    expect(cancelledCall.writes).toEqual([])
    expect(submit).not.toHaveBeenCalled()

    // Evicted on failure, so a subsequent live chat retries and still receives INTERNAL on error.
    const liveCall = new FakeCall()
    ;(server as unknown as { handleChat(call: FakeCall): void }).handleChat(liveCall)
    liveCall.emit('data', { request: { message: 'hi', working_directory: project, model: 'sonnet' } })
    for (let i = 0; i < 200 && liveCall.writes.length === 0; i++) await Bun.sleep(5)

    expect(load).toHaveBeenCalledTimes(2)
    expect(liveCall.writes).toEqual([
      { error: { message: 'mcp load failed', code: 'INTERNAL' } },
    ])
  } finally {
    failLoading(new Error('cleanup'))
    firstLoad.catch(() => {})
    load.mockRestore()
    submit.mockRestore()
    rmSync(project, { recursive: true, force: true })
  }
})
