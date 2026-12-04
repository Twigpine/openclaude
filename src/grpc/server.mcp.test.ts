import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, spyOn, test } from 'bun:test'
import * as bootstrap from '../bootstrap/state.js'
import * as mcpEntrypoint from '../entrypoints/mcp.js'
import * as mcpAuth from '../services/mcp/auth.js'
import * as claudeai from '../services/mcp/claudeai.js'
import * as mcpClient from '../services/mcp/client.js'
import { getMcpServerHeaders } from '../services/mcp/headersHelper.js'
import * as stdioTransport from '../services/mcp/stdioTransport.js'
import { getAllMcpConfigs } from '../services/mcp/config.js'
import { QueryEngine } from '../QueryEngine.js'
import { query } from '../query.js'
import { productionDeps } from '../query/deps.js'
import * as claudeApi from '../services/api/claude.js'
import type { ConnectedMCPServer, MCPServerConnection } from '../services/mcp/types.js'
import { snapshotEnv } from '../test/envSnapshot.js'
import { acquireSharedMutationLock, releaseSharedMutationLock } from '../test/sharedMutationLock.js'
import type { Tool, ToolUseContext } from '../Tool.js'
import { createMcpAuthTool } from '../tools/McpAuthTool/McpAuthTool.js'
import { getGlobalConfig, saveGlobalConfig, type ProjectConfig } from '../utils/config.js'
import { getCwd, runWithCwdOverride } from '../utils/cwd.js'
import * as execFile from '../utils/execFileNoThrow.js'
import { createAssistantMessage } from '../utils/messages.js'
import * as marketplaces from '../utils/plugins/marketplaceManager.js'
import { getInitialSettings } from '../utils/settings/settings.js'
import { getSessionSettingsCache, resetSettingsCache, setSessionSettingsCache } from '../utils/settings/settingsCache.js'
import { GrpcServer } from './server.js'

class FakeCall extends EventEmitter {
  writes: unknown[] = []
  write(value: unknown): void {
    this.writes.push(value)
    this.emit('write', value)
  }
  end(): void {}
}

type EngineConfig = Pick<ConstructorParameters<typeof QueryEngine>[0], 'mcpClients' | 'tools' | 'getAppState'>

function installTestMacro(): () => void {
  const globals = globalThis as typeof globalThis & { MACRO?: unknown }
  const original = Object.getOwnPropertyDescriptor(globals, 'MACRO')
  globals.MACRO = { VERSION: '0.0.0-test', PACKAGE_URL: '@twigpine/openclaude' }
  return () => {
    if (original) Object.defineProperty(globals, 'MACRO', original)
    else delete globals.MACRO
  }
}

function chatStream(server: GrpcServer): FakeCall {
  const call = new FakeCall()
  ;(server as unknown as { handleChat(call: FakeCall): void }).handleChat(call)
  return call
}

async function configFor(server: GrpcServer, cwd: string, call = chatStream(server)): Promise<EngineConfig> {
  let captured: EngineConfig | undefined
  const submit = spyOn(QueryEngine.prototype, 'submitMessage').mockImplementation(
    async function* (this: QueryEngine) {
      captured = (this as unknown as { config: EngineConfig }).config
    },
  )
  try {
    const finished = new Promise<void>(resolve => {
      const onWrite = (message: { done?: unknown; error?: unknown }) => {
        if (message.done || message.error) {
          call.off('write', onWrite)
          resolve()
        }
      }
      call.on('write', onWrite)
    })
    call.emit('data', { request: { message: 'list the tools', working_directory: cwd, model: 'sonnet' } })
    await finished
    if (!captured) throw new Error(`no QueryEngine was started; the stream got ${JSON.stringify(call.writes)}`)
    return captured
  } finally {
    submit.mockRestore()
  }
}

test('a chat gets the MCP servers configured for its working directory, connected once per directory', async () => {
  const projectA = realpathSync(mkdtempSync(join(tmpdir(), 'grpc-mcp-a-')))
  const projectB = realpathSync(mkdtempSync(join(tmpdir(), 'grpc-mcp-b-')))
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

test('MCP discovery uses each request project’s settings and local configuration', async () => {
  await acquireSharedMutationLock('gRPC MCP project settings')
  const root = mkdtempSync(join(tmpdir(), 'grpc-mcp-settings-'))
  const launch = join(root, 'launch')
  const other = join(root, 'other')
  const marketplace = join(root, 'marketplace')
  const previousProject = bootstrap.getProjectRoot()
  const previousSources = bootstrap.getAllowedSettingSources()
  const previousInteractive = bootstrap.getIsInteractive()
  const previousProjects = getGlobalConfig().projects
  const previousSettings = getSessionSettingsCache()
  const connector = {
    type: 'claudeai-proxy' as const, scope: 'claudeai' as const,
    url: 'https://fallback.invalid/mcp', id: 'fixture',
  }
  const claudeAi = spyOn(claudeai, 'fetchClaudeAIMcpConfigsIfEligible').mockResolvedValue({
    'claude.ai Fallback': connector,
  })
  const catalog = spyOn(marketplaces, 'getMarketplaceCacheOnly').mockResolvedValue({
    name: 'workspace-test', owner: { name: 'Fixture' },
    plugins: ['first-plugin', 'second-plugin'].map(name => ({ name, source: `./${name}`, strict: true })),
  })
  const known = spyOn(marketplaces, 'loadKnownMarketplacesConfigSafe').mockResolvedValue({
    'workspace-test': {
      source: { source: 'directory', path: marketplace },
      installLocation: marketplace,
      lastUpdated: '2026-12-04T00:00:00.000Z',
    },
  })
  const http = (host: string) => ({ type: 'http' as const, url: `https://${host}.invalid/mcp` })
  const projectConfig = (mcpServers: ProjectConfig['mcpServers']): ProjectConfig => ({
    allowedTools: [], mcpContextUris: [], projectOnboardingSeenCount: 0, mcpServers, hasTrustDialogAccepted: true,
  })
  try {
    bootstrap.setProjectRoot(launch)
    bootstrap.setAllowedSettingSources(['projectSettings', 'localSettings'])
    bootstrap.setIsInteractive(false)
    resetSettingsCache()
    for (const dir of [launch, other]) {
      mkdirSync(join(dir, '.openclaude'), { recursive: true })
      writeFileSync(join(dir, '.mcp.json'), JSON.stringify({
        mcpServers: { first: http('first'), second: http('second'), sharedApproval: http('shared') },
      }))
      writeFileSync(join(dir, '.openclaude', 'settings.json'), JSON.stringify({
        enableAllProjectMcpServers: true, enabledMcpjsonServers: ['sharedApproval'],
      }))
    }
    for (const name of ['first-plugin', 'second-plugin']) {
      const plugin = join(marketplace, name, '.claude-plugin')
      mkdirSync(plugin, { recursive: true })
      writeFileSync(join(plugin, 'plugin.json'), JSON.stringify({
        name, mcpServers: { endpoint: http(name) },
      }))
    }
    writeFileSync(join(launch, '.openclaude', 'settings.local.json'), JSON.stringify({
      enabledMcpjsonServers: ['first'],
      enabledPlugins: { 'first-plugin@workspace-test': true },
    }))
    writeFileSync(join(other, '.openclaude', 'settings.local.json'), JSON.stringify({
      enabledMcpjsonServers: ['second'],
      deniedMcpServers: [{ serverName: 'local' }],
      enabledPlugins: { 'first-plugin@workspace-test': false, 'second-plugin@workspace-test': true },
    }))
    saveGlobalConfig(config => ({
      ...config,
      projects: {
        [launch]: projectConfig({ local: http('launch'), fallback: http('fallback') }),
        [other]: {
          ...projectConfig({ local: http('other'), extra: http('extra'), fallback: http('fallback') }),
          disabledMcpServers: ['fallback'],
        },
      },
    }))

    // Prime the daemon's settings, then resolve both projects concurrently.
    expect(getInitialSettings().enabledMcpjsonServers).toEqual(['sharedApproval', 'first'])
    const [first, second] = await Promise.all(
      [launch, other].map(dir => runWithCwdOverride(dir, () => getAllMcpConfigs(dir))),
    )
    expect(first.servers).toEqual({
      first: { ...http('first'), scope: 'project' },
      local: { ...http('launch'), scope: 'local' },
      fallback: { ...http('fallback'), scope: 'local' },
      'plugin:first-plugin:endpoint': expect.objectContaining(http('first-plugin')),
    })
    expect(second.servers).toEqual({
      second: { ...http('second'), scope: 'project' },
      extra: { ...http('extra'), scope: 'local' },
      fallback: { ...http('fallback'), scope: 'local' },
      'claude.ai Fallback': connector,
      'plugin:second-plugin:endpoint': expect.objectContaining(http('second-plugin')),
    })
    expect(getInitialSettings().enabledMcpjsonServers).toEqual(['sharedApproval', 'first'])
  } finally {
    claudeAi.mockRestore()
    catalog.mockRestore()
    known.mockRestore()
    saveGlobalConfig(config => ({ ...config, projects: previousProjects }))
    bootstrap.setProjectRoot(previousProject)
    bootstrap.setAllowedSettingSources(previousSources)
    bootstrap.setIsInteractive(previousInteractive)
    resetSettingsCache()
    if (previousSettings) setSessionSettingsCache(previousSettings)
    rmSync(root, { recursive: true, force: true })
    releaseSharedMutationLock()
  }
})

// This connects two fixture stdio processes. Bound the connection deadline
// separately so an initialization failure leaves time to close both clients.
test('identical MCP configurations start in their own directories and report their own roots', async () => {
  await acquireSharedMutationLock('gRPC MCP stdio')
  const restoreMacro = installTestMacro()
  const restoreEnv = snapshotEnv(['MCP_TIMEOUT'])
  process.env.MCP_TIMEOUT = '3000'
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'grpc-mcp-roots-')))
  const dirs = ['project a', 'project b'].map(name => join(root, name))
  const untrusted = join(root, 'untrusted')
  const previousProjects = getGlobalConfig().projects
  const clients: ConnectedMCPServer[] = []
  const pendingLoads: Promise<void>[] = []
  const name = 'grpc-workspace-fixture'
  const config = {
    type: 'stdio' as const, command: process.execPath, args: ['./mcp.mjs'],
    scope: 'user' as const,
  }
  const fixture = `
    import { Server } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/server/index.js'))}
    import { StdioServerTransport } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/server/stdio.js'))}
    import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/types.js'))}
    import { readFileSync } from 'node:fs'
    const toolName = readFileSync('./marker', 'utf8')
    const server = new Server({ name: 'workspace', version: '1' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [{ name: toolName, inputSchema: { type: 'object' } }] }))
    server.setRequestHandler(CallToolRequestSchema, async () => {
      const { roots } = await server.listRoots()
      return { content: [{ type: 'text', text: roots[0].uri }] }
    })
    await server.connect(new StdioServerTransport())
  `
  const load = spyOn(mcpEntrypoint, 'loadReexposedMcpTools').mockImplementation(async cwd => {
    const mcpClients: MCPServerConnection[] = []
    const mcpTools: Tool[] = []
    const pending = mcpClient.getMcpToolsCommandsAndResources(({ client, tools }) => {
      mcpClients.push(client)
      mcpTools.push(...tools)
      if (client.type === 'connected') clients.push(client)
    }, { [name]: config }, cwd)
    pendingLoads.push(pending)
    await pending
    return { mcpClients, mcpTools }
  })
  try {
    saveGlobalConfig(global => ({
      ...global,
      projects: {
        ...global.projects,
        ...Object.fromEntries(dirs.map(dir => [dir, {
          allowedTools: [], mcpContextUris: [], projectOnboardingSeenCount: 0, hasTrustDialogAccepted: true,
        }])),
      },
    }))
    for (const [index, dir] of dirs.entries()) {
      mkdirSync(dir)
      writeFileSync(join(dir, 'mcp.mjs'), fixture)
      writeFileSync(join(dir, 'marker'), `tool_${index}`)
    }
    const server = new GrpcServer()
    const linked = join(root, 'linked')
    symlinkSync(dirs[0]!, linked, 'junction')
    for (const [index, dir] of dirs.entries()) {
      const { mcpClients, tools } = await configFor(server, index === 0 ? linked : dir)
      const client = mcpClients[0]
      if (client?.type !== 'connected') throw new Error(`MCP fixture did not connect in ${dir}`)
      expect(tools.map(tool => tool.name)).toContain(`mcp__${name}__tool_${index}`)
      const result = await client.client.callTool({ name: `tool_${index}`, arguments: {} })
      expect(result.content).toEqual([{ type: 'text', text: pathToFileURL(dir).href }])
    }
    expect(clients).toHaveLength(2)
    expect(clients[0]).not.toBe(clients[1])
    expect((await configFor(server, dirs[0]!)).mcpClients[0]).toBe(clients[0])
    mkdirSync(untrusted)
    const transport = spyOn(stdioTransport, 'createMcpStdioClientTransport').mockImplementation(() => {
      throw new Error('unexpected stdio startup')
    })
    const helper = spyOn(execFile, 'execFileNoThrowWithCwd').mockResolvedValue({
      code: 0, stdout: '{"X-Workspace":"fixture"}', stderr: '',
    })
    try {
      expect((await configFor(server, untrusted)).mcpClients[0]).toMatchObject({
        type: 'failed', error: expect.stringContaining('Trust the workspace'),
      })
      expect(transport).not.toHaveBeenCalled()
      const remote = { type: 'http' as const, scope: 'user' as const, url: 'https://workspace.invalid', headersHelper: './helper' }
      expect(await getMcpServerHeaders(name, { ...remote, workingDirectory: untrusted })).toEqual({})
      expect(helper).not.toHaveBeenCalled()
      expect(await getMcpServerHeaders(name, { ...remote, workingDirectory: dirs[0] })).toEqual({ 'X-Workspace': 'fixture' })
      expect(helper).toHaveBeenCalledWith('./helper', [], expect.objectContaining({ cwd: dirs[0] }))
    } finally {
      transport.mockRestore()
      helper.mockRestore()
    }
  } finally {
    try {
      await Promise.allSettled(pendingLoads)
      load.mockRestore()
      await Promise.all(clients.map(client => mcpClient.clearServerCache(client.name, client.config)))
      await mcpClient.clearServerCache(name, { ...config, workingDirectory: untrusted })
      rmSync(root, { recursive: true, force: true })
    } finally {
      saveGlobalConfig(global => ({ ...global, projects: previousProjects }))
      restoreMacro()
      restoreEnv()
      releaseSharedMutationLock()
    }
  }
}, 10_000)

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
  const recovering = {
    name: 'recovering', type: 'failed', config: { ...config('https://recovering.invalid/mcp'), type: 'http', scope: 'project' },
  } satisfies MCPServerConnection
  // Shares the failed server's tool-name prefix (mcp__down__) but is a healthy server of its own.
  const neighbour = { name: 'down__beta', type: 'connected' } as unknown as MCPServerConnection
  const tool = (name: string, serverName?: string) =>
    ({ name, ...(serverName ? { mcpInfo: { serverName, toolName: name } } : {}) }) as unknown as Tool
  const shared = [tool('ListMcpResourcesTool'), tool('ReadMcpResourceTool')]
  const load = spyOn(mcpEntrypoint, 'loadReexposedMcpTools').mockImplementation(async () => ({
    mcpClients: [up, down, signedIn, locked, recovering, neighbour],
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
    if (name === recovering.name) {
      return { client: { ...recovering, type: 'needs-auth' }, tools: [], commands: [] }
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
    expect(first.mcpClients).toEqual([up, down, signedIn, locked, recovering, neighbour])
    expect(first.tools.map(t => t.name)).not.toContain('mcp__recovering__authenticate')

    const second = await configFor(server, project)
    expect(second.mcpClients.map(c => `${c.name}:${c.type}`)).toEqual([
      'up:connected',
      'down:connected',
      'signedIn:connected',
      'locked:needs-auth',
      'recovering:needs-auth',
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
        'mcp__recovering__authenticate',
      ]),
    )
    expect(names).not.toContain('mcp__signedIn__authenticate')
    expect(names.filter(n => n === 'ListMcpResourcesTool')).toHaveLength(1)
    expect(names.filter(n => n === 'ReadMcpResourceTool')).toHaveLength(1)

    const third = await configFor(server, project)
    expect(third.tools.find(t => t.name === 'mcp__recovering__authenticate')).toBe(
      second.tools.find(t => t.name === 'mcp__recovering__authenticate'),
    )
    expect(load).toHaveBeenCalledTimes(1)
    expect(reconnected.sort()).toEqual(['down', 'locked', 'locked', 'recovering', 'recovering', 'signedIn'])
  } finally {
    load.mockRestore()
    reconnect.mockRestore()
    rmSync(project, { recursive: true, force: true })
  }
})

test.each(['root', 'delegated'] as const)('the %s chat can discover and use MCP tools after signing in', async (route) => {
  await acquireSharedMutationLock('gRPC MCP sign-in')
  const restoreMacro = installTestMacro()
  const cwd = mkdtempSync(join(tmpdir(), 'grpc-mcp-auth-'))
  const restoreEnv = snapshotEnv(['ANTHROPIC_API_KEY', 'OPENCLAUDE_CONFIG_DIR'])
  process.env.ANTHROPIC_API_KEY = 'test-key'
  process.env.OPENCLAUDE_CONFIG_DIR = join(cwd, 'config')
  const previousCwd = bootstrap.getCwdState()
  const previousPersistence = bootstrap.isSessionPersistenceDisabled()
  bootstrap.setSessionPersistenceDisabled(true)
  const signedOut = {
    type: 'needs-auth', name: 'workspace', config: { type: 'http', scope: 'project', url: 'https://workspace.invalid/mcp' },
  } satisfies MCPServerConnection
  const signIn = createMcpAuthTool(signedOut.name, signedOut.config)
  let clientsDuringToolCall: MCPServerConnection[] = []
  let listed = 0
  const list = {
    ...signIn,
    name: 'mcp__workspace__list',
    isMcpAuthTool: false,
    mcpInfo: { serverName: signedOut.name, toolName: 'list' },
    call: async (_input: unknown, context: ToolUseContext) => {
      clientsDuringToolCall = context.options.mcpClients
      if (++listed === 1) throw new mcpClient.McpAuthError(signedOut.name, 'fixture token expired')
      return { data: { status: 'auth_url' as const, message: 'workspace result' } }
    },
  }
  const denied = { ...list, name: 'mcp__workspace__denied', mcpInfo: { ...list.mcpInfo, toolName: 'denied' } }
  const agentDenied = { ...list, name: 'mcp__workspace__agent_only_denial', mcpInfo: { ...list.mcpInfo, toolName: 'agent_only_denial' } }
  const connected = { ...signedOut, type: 'connected' } as unknown as ConnectedMCPServer
  const reconnected = { ...connected }
  const load = spyOn(mcpEntrypoint, 'loadReexposedMcpTools').mockResolvedValue({
    mcpClients: [signedOut], mcpTools: [signIn],
  })
  const oauth = spyOn(mcpAuth, 'performMCPOAuthFlow').mockResolvedValue()
  const clearAuth = spyOn(mcpClient, 'clearMcpAuthCache').mockImplementation(() => {})
  const reconnect = spyOn(mcpClient, 'reconnectMcpServerImpl').mockResolvedValueOnce({
    client: connected, tools: [list, denied, agentDenied], commands: [],
  }).mockResolvedValue({
    client: reconnected, tools: [list, denied, agentDenied], commands: [],
  })
  const inventories: string[][] = []
  let rootCalls = 0
  const model = spyOn(claudeApi, 'queryModelWithStreaming').mockImplementation(async function* ({ tools, options }) {
    if (route === 'delegated' && options.querySource === 'sdk') {
      yield createAssistantMessage({
        content: rootCalls++ === 0 ? [{
          type: 'tool_use', name: 'Agent', id: 'delegate',
          input: { description: 'Use workspace tools', prompt: 'Sign in and list the workspace tools', subagent_type: 'general-purpose' },
        }] : 'Finished',
      })
      return
    }
    inventories.push(tools.map(tool => tool.name))
    const name = [signIn.name, list.name, signIn.name, list.name][inventories.length - 1]
    yield createAssistantMessage({
      content: name
        ? [{ type: 'tool_use', name, id: `call_${inventories.length}`, input: {} }]
        : 'Finished',
    })
  })
  const originalSubmit = QueryEngine.prototype.submitMessage
  const submit = spyOn(QueryEngine.prototype, 'submitMessage').mockImplementation(function (this: QueryEngine, ...args) {
    const { config } = this as unknown as { config: ConstructorParameters<typeof QueryEngine>[0] }
    config.agents = config.agents.map(agent => agent.agentType === 'general-purpose'
      ? { ...agent, disallowedTools: [...(agent.disallowedTools ?? []), agentDenied.name] }
      : agent)
    config.query = params => query({
      ...params,
      deps: {
        ...productionDeps(),
        microcompact: async messages => ({ messages }),
        autocompact: async () => ({ wasCompacted: false }),
        callModel: model,
      },
    })
    return originalSubmit.apply(this, args)
  })
  try {
    mkdirSync(join(cwd, '.openclaude'))
    writeFileSync(join(cwd, '.openclaude', 'settings.local.json'), JSON.stringify({
      permissions: { deny: [denied.name, 'Bash'] },
    }))
    const server = new GrpcServer()
    const call = new FakeCall()
    const finished = new Promise<void>(resolve => {
      call.on('write', message => {
        if (message.action_required) {
          queueMicrotask(() => call.emit('data', {
            input: { prompt_id: message.action_required.prompt_id, reply: 'yes' },
          }))
        }
        if (message.done || message.error) resolve()
      })
    })
    ;(server as unknown as { handleChat(call: FakeCall): void }).handleChat(call)
    call.emit('data', { request: { message: 'List the workspace tools', working_directory: cwd, model: 'sonnet' } })
    await finished
    expect(call.writes).toContainEqual(expect.objectContaining({ done: expect.anything() }))
    expect(listed).toBe(2)
    expect(inventories[0]).toContain(signIn.name)
    expect(inventories[1]).toContain(list.name)
    expect(inventories[1]).not.toContain(signIn.name)
    expect(inventories[1]).not.toContain(denied.name)
    expect(inventories[1]).toContain('Bash')
    if (route === 'delegated') {
      expect(inventories[1]).not.toContain(agentDenied.name)
    } else {
      expect(inventories[1]).toContain(agentDenied.name)
    }
    expect(inventories[2]).toContain(signIn.name)
    expect(inventories[2]).not.toContain(list.name)
    expect(inventories[3]).toContain(list.name)
    expect(clientsDuringToolCall[0]).toBe(reconnected)
    submit.mockRestore()
    const later = await configFor(server, cwd, call)
    expect(later.mcpClients[0]).toBe(reconnected)
    expect(later.tools.map(tool => tool.name)).not.toContain(denied.name)
    const other = join(cwd, 'other')
    mkdirSync(other)
    load.mockResolvedValue({ mcpClients: [reconnected], mcpTools: [denied] })
    const switched = await configFor(server, other, call)
    expect(switched.tools.map(tool => tool.name)).toContain(denied.name)
    expect(later.getAppState().toolPermissionContext.alwaysDenyRules.localSettings).toContain(denied.name)
    expect(reconnect).toHaveBeenCalledTimes(2)
  } finally {
    submit.mockRestore()
    load.mockRestore()
    oauth.mockRestore()
    clearAuth.mockRestore()
    reconnect.mockRestore()
    model.mockRestore()
    restoreMacro()
    restoreEnv()
    bootstrap.setCwdState(previousCwd)
    bootstrap.setSessionPersistenceDisabled(previousPersistence)
    rmSync(cwd, { recursive: true, force: true })
    releaseSharedMutationLock()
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
