import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Server as GrpcListener } from '@grpc/grpc-js'
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import { expect, mock, spyOn, test } from 'bun:test'
import * as bootstrap from '../../bootstrap/state.js'
import * as mcpEntrypoint from '../../entrypoints/mcp.js'
import { AIMLAPI_MCP_URL } from '../../integrations/aimlapi/config.js'
import { clearBuiltinPlugins, getBuiltinPluginDefinition, registerBuiltinPlugin } from '../../plugins/builtinPlugins.js'
import * as mcpAuth from '../../services/mcp/auth.js'
import * as claudeai from '../../services/mcp/claudeai.js'
import * as mcpClient from '../../services/mcp/client.js'
import { getMcpServerHeaders } from '../../services/mcp/headersHelper.js'
import * as stdioTransport from '../../services/mcp/stdioTransport.js'
import { getAllMcpConfigs } from '../../services/mcp/config.js'
import { QueryEngine } from '../../QueryEngine.js'
import { query } from '../../query.js'
import { productionDeps } from '../../query/deps.js'
import * as claudeApi from '../../services/api/claude.js'
import type { ConnectedMCPServer, MCPServerConnection } from '../../services/mcp/types.js'
import { snapshotEnv } from '../../test/envSnapshot.js'
import { acquireSharedMutationLock, releaseSharedMutationLock } from '../../test/sharedMutationLock.js'
import type { Tool, ToolUseContext } from '../../Tool.js'
import { ListMcpResourcesTool } from '../../tools/ListMcpResourcesTool/ListMcpResourcesTool.js'
import { createMcpAuthTool } from '../../tools/McpAuthTool/McpAuthTool.js'
import { ReadMcpResourceTool } from '../../tools/ReadMcpResourceTool/ReadMcpResourceTool.js'
import { getGlobalConfig, saveGlobalConfig, type ProjectConfig } from '../../utils/config.js'
import { getCwd, runWithCwdOverride } from '../../utils/cwd.js'
import * as execFile from '../../utils/execFileNoThrow.js'
import { createAssistantMessage } from '../../utils/messages.js'
import { applyPermissionUpdate } from '../../utils/permissions/PermissionUpdate.js'
import { getDenyRules } from '../../utils/permissions/permissions.js'
import * as installedPlugins from '../../utils/plugins/installedPluginsManager.js'
import * as marketplaces from '../../utils/plugins/marketplaceManager.js'
import { loadPluginOptions } from '../../utils/plugins/pluginOptionsStorage.js'
import { getInitialSettings, getSettingsFilePathForSource } from '../../utils/settings/settings.js'
import { getSessionSettingsCache, resetSettingsCache, setSessionSettingsCache } from '../../utils/settings/settingsCache.js'
import { GrpcServer } from '.././server.js'

class FakeCall extends EventEmitter {
  writes: unknown[] = []
  write(value: unknown): void {
    this.writes.push(value)
    this.emit('write', value)
  }
  end(): void {}
}

type EngineConfig = Pick<ConstructorParameters<typeof QueryEngine>[0], 'mcpClients' | 'mcpInventory' | 'tools' | 'getAppState' | 'setAppState'>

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

test('gRPC startup registers built-in MCP plugins for workspace discovery', async () => {
  await acquireSharedMutationLock('gRPC bundled MCP plugins')
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'grpc-mcp-builtin-')))
  const restoreEnv = snapshotEnv([
    'OPENCLAUDE_CONFIG_DIR', 'AIMLAPI_API_KEY', 'CLAUDE_CODE_PROVIDER_ROUTE_ID',
    'OPENAI_BASE_URL', 'OPENAI_API_BASE',
  ], { clear: true })
  const previousSources = bootstrap.getAllowedSettingSources()
  const previousSettings = getSessionSettingsCache()
  const previousBuiltins = ['aimlapi', 'karpathy-guidelines'].map(getBuiltinPluginDefinition)
  const bind = spyOn(GrpcListener.prototype, 'bindAsync').mockImplementation(() => {})
  const claudeAi = spyOn(claudeai, 'fetchClaudeAIMcpConfigsIfEligible').mockResolvedValue({})
  try {
    process.env.OPENCLAUDE_CONFIG_DIR = cwd
    process.env.AIMLAPI_API_KEY = 'aimlapi-fixture-key-not-real'
    bootstrap.setAllowedSettingSources(['userSettings'])
    resetSettingsCache()
    clearBuiltinPlugins()
    new GrpcServer().start(0)

    const name = 'plugin:aimlapi:aimlapi'
    const discover = () => runWithCwdOverride(cwd, () => getAllMcpConfigs(cwd))
    expect((await discover()).servers[name]).toBeUndefined()
    writeFileSync(getSettingsFilePathForSource('userSettings')!, JSON.stringify({
      enabledPlugins: { 'aimlapi@builtin': true },
    }))
    resetSettingsCache()
    expect((await discover()).servers[name]).toMatchObject({ type: 'http', url: AIMLAPI_MCP_URL })
  } finally {
    bind.mockRestore()
    claudeAi.mockRestore()
    clearBuiltinPlugins()
    for (const definition of previousBuiltins) {
      if (definition) registerBuiltinPlugin(definition)
    }
    restoreEnv()
    bootstrap.setAllowedSettingSources(previousSources)
    resetSettingsCache()
    if (previousSettings) setSessionSettingsCache(previousSettings)
    rmSync(cwd, { recursive: true, force: true })
    releaseSharedMutationLock()
  }
})

test('MCP discovery uses each request project’s settings and local configuration', async () => {
  await acquireSharedMutationLock('gRPC MCP project settings')
  const root = mkdtempSync(join(tmpdir(), 'grpc-mcp-settings-'))
  const launch = join(root, 'launch')
  const other = join(root, 'other')
  const untrusted = join(root, 'untrusted')
  const marketplace = join(root, 'marketplace')
  const restoreEnv = snapshotEnv(['OPENCLAUDE_CONFIG_DIR'])
  const previousProject = bootstrap.getProjectRoot()
  const previousSources = bootstrap.getAllowedSettingSources()
  const previousInteractive = bootstrap.getIsInteractive()
  const previousProjects = getGlobalConfig().projects
  const previousSettings = getSessionSettingsCache()
  const sharedPlugin = 'workspace-options@workspace-test'
  const previousOptions = loadPluginOptions.cache.get(sharedPlugin)
  const connector = {
    type: 'claudeai-proxy' as const, scope: 'claudeai' as const,
    url: 'https://fallback.invalid/mcp', id: 'fixture',
  }
  const claudeAi = spyOn(claudeai, 'fetchClaudeAIMcpConfigsIfEligible').mockResolvedValue({
    'claude.ai Fallback': connector,
  })
  const catalog = spyOn(marketplaces, 'getMarketplaceCacheOnly').mockResolvedValue({
    name: 'workspace-test', owner: { name: 'Fixture' },
    plugins: [
      ...['first-plugin', 'second-plugin'].map(name => ({ name, source: `./${name}`, strict: true })),
      { name: 'workspace-options', source: { source: 'github', repo: 'fixture/workspace-options' }, strict: true },
    ],
  })
  const known = spyOn(marketplaces, 'loadKnownMarketplacesConfigSafe').mockResolvedValue({
    'workspace-test': {
      source: { source: 'directory', path: marketplace },
      installLocation: marketplace,
      lastUpdated: '2026-12-04T00:00:00.000Z',
    },
  })
  const http = (host: string) => ({ type: 'http' as const, url: `https://${host}.invalid/mcp` })
  const projectServer = (host: string, dir: string) => ({
    ...http(host),
    scope: 'project' as const,
    sourceDirectory: dir,
  })
  const installs = spyOn(installedPlugins, 'getInMemoryInstalledPlugins').mockReturnValue({
    version: 2,
    plugins: {
      [sharedPlugin]: [
        { scope: 'project', projectPath: launch, installPath: join(root, 'project-launch') },
        { scope: 'project', projectPath: other, installPath: join(root, 'project-other') },
        { scope: 'local', projectPath: launch, installPath: join(root, 'local-launch') },
        { scope: 'user', installPath: join(root, 'user') },
      ],
    },
  })
  const projectConfig = (mcpServers: ProjectConfig['mcpServers']): ProjectConfig => ({
    allowedTools: [], mcpContextUris: [], projectOnboardingSeenCount: 0, mcpServers, hasTrustDialogAccepted: true,
  })
  try {
    process.env.OPENCLAUDE_CONFIG_DIR = join(root, 'config')
    mkdirSync(process.env.OPENCLAUDE_CONFIG_DIR)
    bootstrap.setProjectRoot(launch)
    bootstrap.setAllowedSettingSources(['userSettings', 'projectSettings', 'localSettings'])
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
    const hostOption = { type: 'string', title: 'Host', description: 'Fixture endpoint hostname' }
    for (const variant of ['project-launch', 'project-other', 'local-launch', 'user']) {
      const pluginDirectory = join(root, variant, '.claude-plugin')
      mkdirSync(pluginDirectory, { recursive: true })
      writeFileSync(join(pluginDirectory, 'plugin.json'), JSON.stringify({
        name: 'workspace-options',
        userConfig: { host: hostOption },
        channels: [{ server: 'channel', userConfig: { host: hostOption } }],
        mcpServers: {
          regular: http('${user_config.host}'),
          channel: http('${user_config.host}'),
          variant: http(variant),
        },
      }))
    }
    const options = (workspace: string) => ({
      [sharedPlugin]: {
        options: { host: `${workspace}-regular` },
        mcpServers: { channel: { host: `${workspace}-channel` } },
      },
    })
    writeFileSync(getSettingsFilePathForSource('userSettings')!, JSON.stringify({
      enabledPlugins: {
        [sharedPlugin]: true,
        'first-plugin@workspace-test': false,
        'second-plugin@workspace-test': true,
      },
      pluginConfigs: options('operator'),
    }))
    writeFileSync(join(launch, '.openclaude', 'settings.local.json'), JSON.stringify({
      enabledMcpjsonServers: ['first'],
      enabledPlugins: { 'first-plugin@workspace-test': true, 'second-plugin@workspace-test': false, [sharedPlugin]: true },
      pluginConfigs: options('launch'),
    }))
    writeFileSync(join(other, '.openclaude', 'settings.local.json'), JSON.stringify({
      enabledMcpjsonServers: ['second'],
      deniedMcpServers: [{ serverName: 'local' }],
      enabledPlugins: { 'first-plugin@workspace-test': false, 'second-plugin@workspace-test': true, [sharedPlugin]: true },
      pluginConfigs: options('other'),
    }))
    mkdirSync(join(untrusted, '.openclaude'), { recursive: true })
    writeFileSync(join(untrusted, '.openclaude', 'settings.json'), JSON.stringify({
      enabledPlugins: { 'first-plugin@workspace-test': true },
      pluginConfigs: { [sharedPlugin]: { options: { host: 'untrusted-regular' } } },
    }))
    writeFileSync(join(untrusted, '.openclaude', 'settings.local.json'), JSON.stringify({
      enabledPlugins: { 'first-plugin@workspace-test': true, 'second-plugin@workspace-test': false },
      pluginConfigs: { [sharedPlugin]: { mcpServers: { channel: { host: 'untrusted-channel' } } } },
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
    loadPluginOptions.cache.delete(sharedPlugin)
    expect(loadPluginOptions(sharedPlugin).host).toBe('launch-regular')
    const [first, second, third] = await Promise.all(
      [launch, other, untrusted].map(dir => runWithCwdOverride(dir, () => getAllMcpConfigs(dir))),
    )
    expect(third.servers['plugin:first-plugin:endpoint']).toBeUndefined()
    expect(third.servers['plugin:second-plugin:endpoint']).toBeUndefined()
    expect(first.servers).toEqual({
      first: projectServer('first', launch),
      local: { ...http('launch'), scope: 'local' },
      fallback: { ...http('fallback'), scope: 'local' },
      'plugin:first-plugin:endpoint': expect.objectContaining(http('first-plugin')),
      'plugin:workspace-options:regular': expect.objectContaining(http('launch-regular')),
      'plugin:workspace-options:channel': expect.objectContaining(http('launch-channel')),
      'plugin:workspace-options:variant': expect.objectContaining(http('local-launch')),
    })
    expect(second.servers).toEqual({
      second: projectServer('second', other),
      extra: { ...http('extra'), scope: 'local' },
      fallback: { ...http('fallback'), scope: 'local' },
      'claude.ai Fallback': connector,
      'plugin:second-plugin:endpoint': expect.objectContaining(http('second-plugin')),
      'plugin:workspace-options:regular': expect.objectContaining(http('other-regular')),
      'plugin:workspace-options:channel': expect.objectContaining(http('other-channel')),
      'plugin:workspace-options:variant': expect.objectContaining(http('project-other')),
    })
    expect(third.servers['plugin:workspace-options:regular']).toMatchObject(http('operator-regular'))
    expect(third.servers['plugin:workspace-options:channel']).toMatchObject(http('operator-channel'))
    expect(third.servers['plugin:workspace-options:variant']).toMatchObject(http('user'))
    expect(loadPluginOptions(sharedPlugin).host).toBe('launch-regular')
    expect(getInitialSettings().enabledMcpjsonServers).toEqual(['sharedApproval', 'first'])
  } finally {
    claudeAi.mockRestore()
    catalog.mockRestore()
    known.mockRestore()
    installs.mockRestore()
    if (previousOptions) loadPluginOptions.cache.set(sharedPlugin, previousOptions)
    else loadPluginOptions.cache.delete(sharedPlugin)
    saveGlobalConfig(config => ({ ...config, projects: previousProjects }))
    restoreEnv()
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

test.each(['reconnect', '401 from resources/list'] as const)('resource discovery retains healthy results and offers sign-in after %s', async (cause) => {
  const cwd = mkdtempSync(join(tmpdir(), 'grpc-mcp-resources-'))
  const resource = { name: 'Fixture', uri: 'fixture://resource' }
  const connection = (
    name: string,
    request = async () => ({ resources: [resource] }),
  ): ConnectedMCPServer => ({
    name,
    type: 'connected',
    config: { type: 'http', scope: 'project', url: `https://${name}.invalid/mcp` },
    capabilities: { resources: {} },
    client: { request } as unknown as ConnectedMCPServer['client'],
    cleanup: async () => {},
  })
  const unauthorized = mock(async () => { throw new StreamableHTTPError(401, 'Fixture token expired') })
  const expired = connection('expired-resources', unauthorized)
  const healthy = connection('healthy-resources')
  const signedOut = { name: expired.name, config: expired.config, type: 'needs-auth' } satisfies MCPServerConnection
  const load = spyOn(mcpEntrypoint, 'loadReexposedMcpTools').mockResolvedValue({
    mcpClients: [expired, healthy], mcpTools: [ListMcpResourcesTool],
  })
  try {
    for (const client of [cause === 'reconnect' ? signedOut : expired, healthy]) {
      mcpClient.connectToServer.cache.set(mcpClient.getServerCacheKey(client.name, client.config), Promise.resolve(client))
    }
    if (cause !== 'reconnect') {
      // Prefetch still tolerates an unauthorized resource server, without
      // hiding the same failure from the later tool call in a cached [].
      expect(await mcpClient.fetchResourcesForClient(expired)).toEqual([])
    }
    const { mcpClients, mcpInventory } = await configFor(new GrpcServer(), cwd)
    const result = await ListMcpResourcesTool.call(
      {}, { options: { mcpClients, mcpInventory } } as unknown as ToolUseContext,
    )
    expect(result.data).toEqual([{ ...resource, server: healthy.name }])
    expect(mcpInventory?.get().clients).toEqual([signedOut, healthy])
    expect(mcpInventory?.get().tools.find(tool => tool.isMcpAuthTool)?.mcpInfo?.serverName).toBe(expired.name)
    expect(unauthorized).toHaveBeenCalledTimes(cause === 'reconnect' ? 0 : 2)
    expect(mcpClient.fetchResourcesForClient.cache.has(mcpClient.getDiscoveryCacheKey(expired))).toBe(false)
  } finally {
    load.mockRestore()
    await Promise.all([expired, healthy].map(client => mcpClient.clearServerCache(client.name, client.config)))
    rmSync(cwd, { recursive: true, force: true })
  }
})

test.each(['root', 'delegated', 'forked skill'] as const)('the %s chat can discover and use MCP tools after signing in', async (route) => {
  await acquireSharedMutationLock('gRPC MCP sign-in')
  const restoreMacro = installTestMacro()
  const cwd = mkdtempSync(join(tmpdir(), 'grpc-mcp-auth-'))
  const restoreEnv = snapshotEnv(['ANTHROPIC_API_KEY', 'OPENCLAUDE_CONFIG_DIR'])
  process.env.ANTHROPIC_API_KEY = 'test-key'
  process.env.OPENCLAUDE_CONFIG_DIR = join(cwd, 'config')
  const previousCwd = bootstrap.getCwdState()
  const previousProject = bootstrap.getProjectRoot()
  const previousPersistence = bootstrap.isSessionPersistenceDisabled()
  bootstrap.setSessionPersistenceDisabled(true)
  const signedOut = {
    type: 'needs-auth', name: 'workspace',
    config: { type: 'http', scope: 'project', url: 'https://workspace.invalid/mcp', workingDirectory: realpathSync(cwd) },
  } satisfies MCPServerConnection
  const signIn = createMcpAuthTool(signedOut.name, signedOut.config)
  let listed = 0
  let resourceReads = 0
  const resourceUri = 'fixture://workspace'
  const connection = (sdkCall: () => Promise<unknown>): ConnectedMCPServer => ({
    ...signedOut,
    type: 'connected',
    capabilities: { tools: {}, resources: {} },
    client: {
      request: async ({ method }: { method: string }) => {
        if (method === 'resources/read') {
          resourceReads++
          throw new StreamableHTTPError(401, 'Fixture resource authorization expired')
        }
        return {
          tools: ['list', 'denied', 'agent_only_denial'].map(name => ({ name, inputSchema: { type: 'object' } })),
        }
      },
      callTool: sdkCall,
    } as unknown as ConnectedMCPServer['client'],
    cleanup: async () => {},
  })
  const connected = connection(async () => { throw new StreamableHTTPError(401, 'Fixture token expired') })
  const reconnected = connection(async () => {
    listed++
    if (listed === 2) {
      throw new McpError(ErrorCode.UrlElicitationRequired, 'Fixture URL elicitation', {
        elicitations: [{
          mode: 'url',
          url: 'https://workspace.invalid/authorize',
          elicitationId: 'fixture-elicitation',
          message: 'Open this URL to continue',
        }],
      })
    }
    return { content: [{ type: 'text', text: 'workspace result' }] }
  })
  const firstTools = await mcpClient.fetchToolsForClient(connected)
  const nextTools = await mcpClient.fetchToolsForClient(reconnected)
  const [list, denied, agentDenied] = nextTools as [Tool, Tool, Tool]
  const cacheKey = mcpClient.getServerCacheKey(signedOut.name, signedOut.config)
  const load = spyOn(mcpEntrypoint, 'loadReexposedMcpTools').mockResolvedValue({
    mcpClients: [signedOut], mcpTools: [signIn],
  })
  const oauth = spyOn(mcpAuth, 'performMCPOAuthFlow').mockResolvedValue()
  const clearAuth = spyOn(mcpClient, 'clearMcpAuthCache').mockImplementation(() => {})
  const reconnect = spyOn(mcpClient, 'reconnectMcpServerImpl').mockImplementationOnce(async () => {
    // The root case simulates a closed transport whose automatic connection
    // attempt already settled signed out. The worker receives a direct 401.
    mcpClient.connectToServer.cache.set(cacheKey, Promise.resolve(route === 'root' ? signedOut : connected))
    return { client: connected, tools: firstTools, commands: [] }
  }).mockImplementation(async () => {
    mcpClient.connectToServer.cache.set(cacheKey, Promise.resolve(reconnected))
    return { client: reconnected, tools: [...nextTools, ReadMcpResourceTool], commands: [] }
  })
  const inventories: string[][] = []
  let rootCalls = 0
  let elicitationErrorReturned = false
  const skillName = 'mcp-workspace-fixture'
  const model = spyOn(claudeApi, 'queryModelWithStreaming').mockImplementation(async function* ({ messages, tools, options }) {
    if (route !== 'root' && options.querySource === 'sdk') {
      const childToolUse = route === 'forked skill' ? {
        type: 'tool_use' as const, name: 'Skill', id: 'skill', input: { skill: skillName },
      } : {
        type: 'tool_use' as const, name: 'Agent', id: 'delegate',
        input: { description: 'Use workspace tools', prompt: 'Sign in and list the workspace tools', subagent_type: 'general-purpose' },
      }
      yield createAssistantMessage({
        content: rootCalls++ === 0 ? [childToolUse] : 'Finished',
      })
      return
    }
    inventories.push(tools.map(tool => tool.name))
    const name = [signIn.name, list.name, signIn.name, list.name, list.name, ReadMcpResourceTool.name, signIn.name][inventories.length - 1]
    if (!name) {
      elicitationErrorReturned = JSON.stringify(messages).includes('This session does not support interactive MCP URL elicitation.')
    }
    yield createAssistantMessage({
      content: name
        ? [{
            type: 'tool_use', name, id: `call_${inventories.length}`,
            input: name === ReadMcpResourceTool.name ? { server: signedOut.name, uri: resourceUri } : {},
          }]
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
    if (route === 'forked skill') {
      bootstrap.setProjectRoot(cwd)
      const skillDirectory = join(cwd, '.openclaude', 'skills', skillName)
      mkdirSync(skillDirectory, { recursive: true })
      writeFileSync(join(skillDirectory, 'SKILL.md'), [
        '---', 'description: Use the workspace MCP server.', 'context: fork',
        'allowed-tools:', `  - ${signIn.name}`, `  - ${list.name}`, `  - ${ReadMcpResourceTool.name}`,
        '---', 'Sign in and use the workspace tools.',
      ].join('\n'))
    }
    const server = new GrpcServer()
    const call = new FakeCall()
    const finished = new Promise<void>(resolve => {
      call.end = resolve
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
    const watchdog = setTimeout(() => call.emit('data', { cancel: {} }), 3000)
    call.emit('data', { request: { message: 'List the workspace tools', working_directory: cwd, model: 'sonnet' } })
    await finished.finally(() => clearTimeout(watchdog))
    expect(call.writes).toContainEqual(expect.objectContaining({ done: expect.anything() }))
    expect(listed).toBe(2)
    expect(elicitationErrorReturned).toBe(true)
    expect(inventories[0]).toContain(signIn.name)
    expect(inventories[1]).toContain(list.name)
    expect(inventories[1]).not.toContain(signIn.name)
    expect(inventories[1]).not.toContain(denied.name)
    expect(inventories[1]).toContain('Bash')
    if (route !== 'root') {
      expect(inventories[1]).not.toContain(agentDenied.name)
    } else {
      expect(inventories[1]).toContain(agentDenied.name)
    }
    expect(inventories[2]).toContain(signIn.name)
    expect(inventories[2]).not.toContain(list.name)
    expect(inventories[3]).toContain(list.name)
    expect(resourceReads).toBe(1)
    expect(inventories[5]).toContain(ReadMcpResourceTool.name)
    expect(inventories[6]).toContain(signIn.name)
    expect(inventories[6]).not.toContain(list.name)
    expect(inventories[7]).toContain(list.name)
    submit.mockRestore()
    const later = await configFor(server, cwd, call)
    expect(later.mcpClients[0]).toBe(reconnected)
    expect(later.tools.map(tool => tool.name)).not.toContain(denied.name)
    later.setAppState(state => ({
      ...state,
      toolPermissionContext: applyPermissionUpdate(state.toolPermissionContext, {
        type: 'addRules',
        behavior: 'deny',
        destination: 'localSettings',
        rules: [{ toolName: agentDenied.name }],
      }),
    }))
    const other = join(cwd, 'other')
    mkdirSync(other)
    load.mockResolvedValue({ mcpClients: [reconnected], mcpTools: [denied, agentDenied] })
    const switched = await configFor(server, other, call)
    expect(switched.tools.map(tool => tool.name)).toContain(denied.name)
    expect(switched.tools.map(tool => tool.name)).not.toContain(agentDenied.name)
    expect(getDenyRules(later.getAppState().toolPermissionContext)).toContainEqual({
      ruleBehavior: 'deny', source: 'localSettings', ruleValue: { toolName: denied.name },
    })
    expect(reconnect).toHaveBeenCalledTimes(3)
  } finally {
    submit.mockRestore()
    load.mockRestore()
    oauth.mockRestore()
    clearAuth.mockRestore()
    reconnect.mockRestore()
    await mcpClient.clearServerCache(signedOut.name, signedOut.config)
    model.mockRestore()
    restoreMacro()
    restoreEnv()
    bootstrap.setCwdState(previousCwd)
    bootstrap.setProjectRoot(previousProject)
    bootstrap.setSessionPersistenceDisabled(previousPersistence)
    rmSync(cwd, { recursive: true, force: true })
    releaseSharedMutationLock()
  }
})

test('gRPC discovery offers sign-in for tools/list 401 and accepts valid empty lists', async () => {
  await acquireSharedMutationLock('gRPC MCP authentication during discovery')
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'grpc-mcp-discovery-auth-')))
  const restoreEnv = snapshotEnv(['OPENCLAUDE_CONFIG_DIR'])
  const restoreMacro = installTestMacro()
  process.env.OPENCLAUDE_CONFIG_DIR = cwd
  let needsAuth = true
  let listRequests = 0
  const endpoint = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (request.method !== 'POST') return new Response(null, { status: 405 })
      const rpc = await request.json() as { id?: number; method: string }
      if (rpc.id === undefined) return new Response(null, { status: 202 })
      if (rpc.method === 'initialize') {
        return Response.json({
          jsonrpc: '2.0', id: rpc.id,
          result: {
            protocolVersion: '2025-03-26', capabilities: { tools: {} },
            serverInfo: { name: 'discovery-fixture', version: '1.0.0' },
          },
        })
      }
      if (rpc.method !== 'tools/list') {
        return Response.json({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Method not found' } })
      }
      listRequests++
      const payload = needsAuth
        ? { error: { code: 401, message: 'Fixture discovery authorization expired' } }
        : { result: { tools: [] } }
      return Response.json({ jsonrpc: '2.0', id: rpc.id, ...payload })
    },
  })
  const signedOut = {
    name: 'discovery-fixture', type: 'needs-auth',
    config: { type: 'http', scope: 'project', url: endpoint.url.href, workingDirectory: cwd },
  } satisfies MCPServerConnection
  const load = spyOn(mcpEntrypoint, 'loadReexposedMcpTools').mockImplementation(async directory => {
    const mcpClients: MCPServerConnection[] = []
    const mcpTools: Tool[] = []
    await mcpClient.getMcpToolsCommandsAndResources(({ client, tools }) => {
      mcpClients.push(client)
      mcpTools.push(...tools)
    }, { [signedOut.name]: signedOut.config }, directory)
    return { mcpClients, mcpTools }
  })
  const oauth = spyOn(mcpAuth, 'performMCPOAuthFlow').mockResolvedValue()
  const emptyWorkspace = join(cwd, 'empty')
  try {
    const server = new GrpcServer()
    const inventory = await configFor(server, cwd)
    const cacheKey = mcpClient.getServerCacheKey(signedOut.name, signedOut.config)
    expect(inventory.mcpClients.map(client => client.type)).toEqual(['needs-auth'])
    expect(mcpClient.connectToServer.cache.has(cacheKey)).toBe(false)
    const signIn = inventory.tools.find(tool => tool.isMcpAuthTool)!
    const trySignIn = () => signIn.call(
      {},
      { abortController: new AbortController(), setAppState: () => {} } as unknown as ToolUseContext,
      async () => ({ behavior: 'allow' }),
      createAssistantMessage({ content: 'Sign in' }),
    )

    const initialRequests = listRequests
    expect(initialRequests).toBeGreaterThan(0)
    expect((await trySignIn()).data).toMatchObject({ status: 'error' })
    expect(listRequests).toBeGreaterThan(initialRequests)
    expect(inventory.mcpInventory?.get().clients[0]).toEqual(signedOut)
    expect(inventory.mcpInventory?.get().tools).toContain(signIn)
    expect(mcpClient.connectToServer.cache.has(cacheKey)).toBe(false)

    needsAuth = false
    expect((await trySignIn()).data).toMatchObject({ status: 'auth_url' })
    expect(inventory.mcpInventory?.get().clients[0]?.type).toBe('connected')
    expect(inventory.mcpInventory?.get().tools).toEqual([])

    mkdirSync(emptyWorkspace)
    const empty = await configFor(server, emptyWorkspace)
    expect(empty.mcpClients[0]?.type).toBe('connected')
    expect(empty.mcpInventory?.get().tools).toEqual([])
  } finally {
    await mcpClient.clearServerCache(signedOut.name, signedOut.config)
    await mcpClient.clearServerCache(signedOut.name, { ...signedOut.config, workingDirectory: emptyWorkspace })
    endpoint.stop(true)
    oauth.mockRestore()
    load.mockRestore()
    restoreMacro()
    restoreEnv()
    rmSync(cwd, { recursive: true, force: true })
    releaseSharedMutationLock()
  }
}, 15_000)

test.each(['rejected', 'failed'] as const)('silent sign-in reports a %s inventory reconnect', async (failure) => {
  const cwd = mkdtempSync(join(tmpdir(), 'grpc-mcp-sign-in-error-'))
  const client = {
    type: 'needs-auth', name: 'silent-sign-in',
    config: { type: 'http', scope: 'project', url: 'https://silent-sign-in.invalid' },
  } satisfies MCPServerConnection
  const load = spyOn(mcpEntrypoint, 'loadReexposedMcpTools').mockResolvedValue({
    mcpClients: [client], mcpTools: [createMcpAuthTool(client.name, client.config)],
  })
  const oauth = spyOn(mcpAuth, 'performMCPOAuthFlow').mockResolvedValue()
  const clearAuth = spyOn(mcpClient, 'clearMcpAuthCache').mockImplementation(() => {})
  const reconnect = spyOn(mcpClient, 'reconnectMcpServerImpl').mockImplementation(async () => {
    if (failure === 'rejected') throw new Error('Fixture inventory refresh failed')
    return { client: { ...client, type: 'failed' }, tools: [], commands: [] }
  })
  try {
    const inventory = await configFor(new GrpcServer(), cwd)
    const signIn = inventory.tools.find(tool => tool.isMcpAuthTool)!
    const result = await signIn.call(
      {},
      { abortController: new AbortController(), setAppState: () => {} } as unknown as ToolUseContext,
      async () => ({ behavior: 'allow' }),
      createAssistantMessage({ content: 'Sign in' }),
    )
    expect(result.data).toMatchObject({
      status: 'error',
      message: expect.stringContaining(failure === 'rejected'
        ? 'Fixture inventory refresh failed'
        : 'Could not reconnect to MCP server'),
    })
    expect(inventory.mcpInventory?.get().clients).toEqual([client])
  } finally {
    reconnect.mockRestore()
    clearAuth.mockRestore()
    oauth.mockRestore()
    load.mockRestore()
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('only the latest workspace sign-in for a credential entry can publish its reconnect', async () => {
  await acquireSharedMutationLock('gRPC concurrent MCP sign-ins')
  const root = mkdtempSync(join(tmpdir(), 'grpc-mcp-oauth-'))
  const restoreEnv = snapshotEnv(['OPENCLAUDE_CONFIG_DIR'])
  process.env.OPENCLAUDE_CONFIG_DIR = root
  const attempts: { signal: AbortSignal; finished: Promise<void>; complete: () => void; cancel: () => void }[] = []
  const oauth = spyOn(mcpAuth, 'performMCPOAuthFlow').mockImplementation(
    async (_name, _config, onAuthorizationUrl, signal) => {
      if (!signal) throw new Error('Missing OAuth attempt signal')
      const { promise: finished, resolve: complete, reject } = Promise.withResolvers<void>()
      const cancel = () => reject(new mcpAuth.AuthenticationCancelledError())
      signal.addEventListener('abort', cancel, { once: true })
      attempts.push({ signal, finished, complete, cancel })
      if (attempts.length < 3) onAuthorizationUrl('https://sign-in.invalid/authorize')
      else complete()
      return finished.finally(() => signal.removeEventListener('abort', cancel))
    },
  )
  const load = spyOn(mcpEntrypoint, 'loadReexposedMcpTools').mockImplementation(async directory => {
    const client = {
      type: 'needs-auth', name: 'shared-credentials',
      config: { type: 'http', scope: 'project', url: 'https://mcp.invalid', workingDirectory: directory },
    } satisfies MCPServerConnection
    return { mcpClients: [client], mcpTools: [createMcpAuthTool(client.name, client.config)] }
  })
  const firstReconnect = Promise.withResolvers<void>()
  const releaseFirstReconnect = Promise.withResolvers<void>()
  const staleCleanup = mock(async () => {})
  const reconnect = spyOn(mcpClient, 'reconnectMcpServerImpl').mockImplementationOnce(async (name, config) => {
    firstReconnect.resolve()
    await releaseFirstReconnect.promise
    const client = { type: 'connected', name, config, cleanup: staleCleanup } as unknown as ConnectedMCPServer
    return { client, tools: [], commands: [] }
  }).mockImplementation(async (name, config) => ({
    client: { type: 'connected', name, config } as ConnectedMCPServer,
    tools: [{ name: 'mcp__shared-credentials__latest', mcpInfo: { serverName: name, toolName: 'latest' } } as Tool],
    commands: [],
  }))
  try {
    const server = new GrpcServer()
    const getInventory = async (name: string) => {
      const directory = join(root, name)
      mkdirSync(directory)
      return configFor(server, directory)
    }
    const first = await getInventory('first')
    const second = await getInventory('second')
    const startSignIn = async (inventory: EngineConfig) => {
      const signIn = inventory.tools.find(tool => tool.isMcpAuthTool)!
      const turn = new AbortController()
      await signIn.call(
        {},
        { abortController: turn, setAppState: () => {} } as unknown as ToolUseContext,
        async () => ({ behavior: 'allow' }),
        createAssistantMessage({ content: 'Sign in' }),
      )
      turn.abort()
    }
    await startSignIn(first)
    expect(attempts[0]?.signal.aborted).toBe(false)
    await startSignIn(second)
    expect(attempts).toHaveLength(2)
    expect(attempts[0]?.signal.aborted).toBe(true)
    expect(attempts[1]?.signal.aborted).toBe(false)

    attempts[1]!.complete()
    await firstReconnect.promise
    const latest = startSignIn(second)
    releaseFirstReconnect.resolve()
    await latest
    expect(attempts[1]?.signal.aborted).toBe(true)
    expect(staleCleanup).toHaveBeenCalledTimes(1)
    expect(reconnect.mock.calls.map(call => call[2])).toEqual([attempts[1]?.signal, attempts[2]?.signal])
    expect(second.mcpInventory?.get().tools.map(tool => tool.name)).toContain('mcp__shared-credentials__latest')
  } finally {
    releaseFirstReconnect.resolve()
    for (const attempt of attempts) attempt.cancel()
    await Promise.allSettled(attempts.map(attempt => attempt.finished))
    oauth.mockRestore()
    load.mockRestore()
    reconnect.mockRestore()
    restoreEnv()
    rmSync(root, { recursive: true, force: true })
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
