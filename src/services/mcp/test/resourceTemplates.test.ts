import { expect, jest, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  McpError,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { connectSdkMcpServers } from '../../../entrypoints/sdk/permissions.js'
import { ListMcpResourceTemplatesTool as list } from '../../../tools/ListMcpResourceTemplatesTool/ListMcpResourceTemplatesTool.js'
import { ListMcpResourcesTool } from '../../../tools/ListMcpResourcesTool/ListMcpResourcesTool.js'
import { ReadMcpResourceTool } from '../../../tools/ReadMcpResourceTool/ReadMcpResourceTool.js'
import { getCurrentProjectConfig, saveCurrentProjectConfig } from '../../../utils/config.js'
import { isAutoModeAllowlistedTool } from '../../../utils/permissions/classifierDecision.js'
import { listAllMcpResourceTemplates } from '.././pagination.js'
import type { Tool, ToolUseContext } from '../../../Tool.js'
import {
  clearServerCache,
  connectToServer,
  getMcpResourceTools,
  getMcpToolsCommandsAndResources,
  getServerCacheKey,
} from '.././client.js'
import type { ConnectedMCPServer, MCPServerConnection } from '.././types.js'

const template = { name: 'Document', uriTemplate: 'file:///{path}' }

function context(...mcpClients: MCPServerConnection[]): ToolUseContext {
  return { options: { mcpClients }, abortController: new AbortController() } as ToolUseContext
}

test('template-only servers expose live listing in CLI and SDK without prefetch or reads', async () => {
  const name = 'template-fixture'
  const server = new Server({ name, version: '1' }, { capabilities: { resources: {} } })
  const client = new Client({ name: 'test', version: '1' })
  const [local, remote] = InMemoryTransport.createLinkedPair()
  const methods: string[] = []
  const send = local.send.bind(local)
  local.send = async message => {
    if ('method' in message) methods.push(message.method)
    await send(message)
  }
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [] }))
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: [template],
  }))
  // Share a real SDK connection with the two production inventory builders.
  const config = { type: 'stdio', command: 'fixture', args: [], scope: 'session' } as unknown as ConnectedMCPServer['config']
  try {
    await server.connect(remote)
    await client.connect(local)
    methods.length = 0
    const connection: ConnectedMCPServer = {
      type: 'connected', name, config, client,
      capabilities: client.getServerCapabilities()!,
      cleanup: () => client.close(),
    }
    connectToServer.cache.set(getServerCacheKey(name, config), Promise.resolve(connection))
    const cli: Tool[] = []
    await getMcpToolsCommandsAndResources(result => cli.push(...result.tools), { [name]: config })
    const sdk = await connectSdkMcpServers({ [name]: config })
    expect(methods).toEqual(['resources/list'])
    expect(list.shouldDefer).toBe(true)
    expect(list.isReadOnly()).toBe(true)
    expect(isAutoModeAllowlistedTool(list.name)).toBe(true)
    for (const tools of [cli, sdk.tools]) {
      expect(tools).toContain(list)
      expect(tools.some(t => t.name === 'ReadMcpResourceTool')).toBe(true)
      const result = await list.call({}, context(...sdk.clients))
      expect(result.data).toEqual([{ ...template, server: name }])
    }
    const delegated = context(connection)
    let current: MCPServerConnection = connection
    delegated.options.mcpInventory = {
      get: () => ({ clients: [current], tools: [] }),
      requireAuthentication: () => {},
    }
    current = { type: 'disabled', name, config }
    expect((await list.call({}, delegated)).data).toEqual([])
    expect(methods).toEqual(['resources/list', 'resources/templates/list', 'resources/templates/list'])
  } finally {
    await clearServerCache(name, config)
    await server.close()
  }
})

function fixture(name: string, ...pages: unknown[]) {
  const requests: unknown[] = []
  const connection: ConnectedMCPServer = {
    type: 'connected', name, capabilities: { resources: {} },
    config: { type: 'sdk', name, scope: 'dynamic' },
    cleanup: async () => {},
    client: {
      async request(request: unknown, schema: { parse(value: unknown): unknown }) {
        const page = pages[requests.length]
        requests.push(request)
        if (page instanceof Error) throw page
        return schema.parse(await (typeof page === 'function' ? page() : page))
      },
    } as unknown as Client,
  }
  return { connection, requests }
}

const page = { resourceTemplates: [template] }
const missing = new McpError(-32601, 'Method not found')
const traverse = (client: ConnectedMCPServer) =>
  listAllMcpResourceTemplates(client, new AbortController().signal)

test('preserves cursor and template text, projects safe metadata and bounds descriptions', async () => {
  const annotations = { audience: ['user'], priority: 0.5, lastModified: '2026-01-01T00:00:00Z' }
  const item = Object.freeze({
    uriTemplate: 'sample://Ａ/{+path}{?q}', name: 'A\u200bB', title: 'Title',
    description: 'x'.repeat(2050), mimeType: 'text/plain', _meta: { hidden: true },
    icons: [{ src: 'file:///icon' }], annotations: { ...annotations, hidden: true },
  })
  const { connection, requests } = fixture('docs',
    { resourceTemplates: [item], nextCursor: '' },
    { resourceTemplates: [], nextCursor: '  opaque/+= ' }, page,
  )
  const { data } = await list.call({}, context(connection))
  expect(requests).toEqual([
    { method: 'resources/templates/list' },
    { method: 'resources/templates/list', params: { cursor: '' } },
    { method: 'resources/templates/list', params: { cursor: '  opaque/+= ' } },
  ])
  expect(data).toEqual([{
    server: 'docs', uriTemplate: item.uriTemplate, name: 'AB', title: 'Title',
    description: 'x'.repeat(2048), mimeType: 'text/plain', annotations,
  }, { server: 'docs', ...template }])
  expect(list.mapToolResultToToolResultBlockParam(data, 'id').content).toBe(JSON.stringify(data))
})

test('legacy first page is empty, later failures discard partial results and can retry', async () => {
  expect(await traverse(fixture('legacy', missing).connection)).toEqual([])
  const broken = fixture('broken', { ...page, nextCursor: '' }, missing, page)
  const good = fixture('good', page)
  const unsupported = { ...good.connection, name: 'other', capabilities: {} }
  const disabled = { ...good.connection, name: 'off', type: 'disabled' as const }
  const ctx = context(unsupported, disabled, broken.connection, good.connection, good.connection)
  expect((await list.call({}, ctx)).data).toEqual([{ ...template, server: 'good' }])
  expect((await list.call({ server: 'broken' }, ctx)).data).toEqual([{ ...template, server: 'broken' }])
  await expect(list.call({ server: 'missing' }, ctx)).rejects.toThrow('not found')
  expect(good.requests).toHaveLength(1)
  expect(broken.requests).toHaveLength(3)
  expect(getMcpResourceTools([unsupported, disabled])).toEqual([])
})

test('shared resource helpers skip disabled SDK clients retained by print mode', async () => {
  const stale = fixture('disabled-sdk', { resources: [{ name: 'old', uri: 'test:///old' }] })
  const active = fixture('active-sdk', { resources: [] }, page)
  const ctx = context(stale.connection, active.connection)
  const previous = getCurrentProjectConfig().disabledMcpServers
  try {
    saveCurrentProjectConfig(c => ({ ...c, disabledMcpServers: [stale.connection.name] }))
    expect((await ListMcpResourcesTool.call({}, ctx)).data).toEqual([])
    expect((await list.call({}, ctx)).data).toEqual([{ ...template, server: 'active-sdk' }])
    await expect(ReadMcpResourceTool.call({
      server: stale.connection.name, uri: 'test:///old',
    }, ctx)).rejects.toThrow('not connected')
    expect(stale.requests).toEqual([])
  } finally {
    saveCurrentProjectConfig(c => ({ ...c, disabledMcpServers: previous }))
  }
})

test('rejects invalid pages, cursor cycles and limit violations', async () => {
  for (const pages of [
    [{ resourceTemplates: [{ name: 'missing URI' }] }],
    [{ resourceTemplates: [{ ...template, uriTemplate: 'file:///\u202e{path}' }] }],
    [{ ...page, nextCursor: null }],
    [{ ...page, nextCursor: '' }, { ...page, nextCursor: '' }],
    [new Error('transport error')],
  ]) {
    await expect(traverse(fixture('bad', ...pages).connection)).rejects.toThrow()
  }
  const pages = Array.from({ length: 100 }, (_, i) => ({ ...page, nextCursor: String(i) }))
  await expect(traverse(fixture('many', ...pages).connection)).rejects.toThrow('page limit')
  const many = { resourceTemplates: Array(10_001).fill(template) }
  await expect(traverse(fixture('many', many).connection)).rejects.toThrow('item limit')
  const wide = { resourceTemplates: [{ ...template, uriTemplate: '界'.repeat(170_000) }] }
  await expect(traverse(fixture('wide', { ...wide, nextCursor: '2' }, wide).connection))
    .rejects.toThrow('bytes')
})

test('rejects oversized combined JSON before returning any persistable result', async () => {
  const large = { resourceTemplates: [{ ...template, uriTemplate: 'x'.repeat(50_000) }] }
  const ctx = context(fixture('a', large).connection, fixture('b', large).connection)
  await expect(list.call({}, ctx)).rejects.toThrow('100,000')
})

test('one deadline covers all pages and cancellation propagates to the caller', async () => {
  jest.useFakeTimers()
  try {
    const secondStarted = Promise.withResolvers<void>()
    const second = Promise.withResolvers<unknown>()
    const slow = fixture('slow', () => {
      jest.advanceTimersByTime(59_000)
      return { ...page, nextCursor: '2' }
    }, () => {
      secondStarted.resolve()
      return second.promise
    })
    const pending = list.call({}, context(slow.connection))
    await secondStarted.promise
    jest.advanceTimersByTime(1000)
    expect((await pending).data).toEqual([])
    second.resolve(page)
    const ctx = context(slow.connection)
    ctx.abortController.abort(new Error('stop'))
    await expect(list.call({}, ctx)).rejects.toThrow('stop')
  } finally {
    jest.useRealTimers()
  }
})
