import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import path from 'path'
import { randomUUID } from 'crypto'
import uniqBy from 'lodash-es/uniqBy.js'
import { QueryEngine } from '../QueryEngine.js'
import { assembleToolPool } from '../tools.js'
import { getDefaultAppState } from '../state/AppStateStore.js'
import { AppState } from '../state/AppState.js'
import { FileStateCache, READ_FILE_STATE_CACHE_SIZE } from '../utils/fileStateCache.js'
import { getBuiltInAgents } from '../tools/AgentTool/builtInAgents.js'
import { loadReexposedMcpTools } from '../entrypoints/mcp.js'
import { initBuiltinPlugins } from '../plugins/bundled/index.js'
import { runWithCwdOverride } from '../utils/cwd.js'
import { reconnectMcpServerImpl, releaseUnownedMcpClient } from '../services/mcp/client.js'
import { mcpInfoFromString } from '../services/mcp/mcpStringUtils.js'
import type { MCPServerConnection } from '../services/mcp/types.js'
import type { Tool, ToolUseContext } from '../Tool.js'
import { createMcpAuthTool } from '../tools/McpAuthTool/McpAuthTool.js'
import type { Message } from '../types/message.js'
import { loadAllPermissionRulesFromDisk } from '../utils/permissions/permissionsLoader.js'
import { getFsImplementation } from '../utils/fsOperations.js'

const PROTO_PATH = path.resolve(import.meta.dirname, '../proto/openclaude.proto')

const packageDefinition = protoLoader.loadSync(PROTO_PATH, {
  keepCase: true,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
})

// proto-loader returns a deeply-nested untyped shape; we only need the AgentService
// definition from the OpenClaude v1 package, so narrow to that. The implementation
// map declares the method names; ServiceDefinition<T> requires T to be a record
// keyed by method name.
const protoDescriptor = grpc.loadPackageDefinition(packageDefinition) as unknown as {
  openclaude: {
    v1: {
      AgentService: { service: grpc.ServiceDefinition<{ Chat: never }> }
    }
  }
}
const openclaudeProto = protoDescriptor.openclaude.v1

// Shape of a single client message on the duplex Chat stream. Matches the
// `oneof` payload in openclaude.proto (ChatRequest | ToolInput | CancelRequest).
type ClientMessage = {
  request?: {
    session_id?: unknown
    message?: unknown
    working_directory?: unknown
    model?: unknown
  } | null
  input?: { prompt_id?: unknown; reply?: unknown } | null
  cancel?: unknown
}

const MAX_SESSIONS = 1000

type TextDeltaEvent = {
  type: 'content_block_delta'
  delta: {
    type: 'text_delta'
    text: string
  }
}

type TextContentBlock = {
  type: 'text'
  text: string
}

type ToolResultContentBlock = TextContentBlock | Record<string, unknown>

type ToolResultBlock = {
  type: 'tool_result'
  tool_use_id: string
  content?: string | ToolResultContentBlock[]
  is_error?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

function isTextDeltaEvent(event: Record<string, unknown>): event is TextDeltaEvent {
  if (event.type !== 'content_block_delta' || !isRecord(event.delta)) {
    return false
  }

  return event.delta.type === 'text_delta' && typeof event.delta.text === 'string'
}

function isToolResultBlock(block: unknown): block is ToolResultBlock {
  return (
    isRecord(block) &&
    block.type === 'tool_result' &&
    typeof block.tool_use_id === 'string'
  )
}

function isTextContentBlock(block: unknown): block is TextContentBlock {
  return isRecord(block) && block.type === 'text' && typeof block.text === 'string'
}

function toolResultContentToString(content: ToolResultBlock['content']): string {
  if (typeof content === 'string') {
    return content
  }

  if (Array.isArray(content)) {
    return content.map(block => (isTextContentBlock(block) ? block.text : '')).join('\n')
  }

  return ''
}

const RETRIED_MCP_STATES: ReadonlySet<MCPServerConnection['type']> = new Set(['failed', 'needs-auth'])

type McpLoadResult = Awaited<ReturnType<typeof loadReexposedMcpTools>>
type McpByCwdEntry = {
  inFlight: Promise<McpLoadResult> | null
  settled: McpLoadResult | null
}

export class GrpcServer {
  private server: grpc.Server
  private sessions: Map<string, Message[]> = new Map()
  // The configured MCP servers, connected once per working directory for the life of the server,
  // as the CLI connects them once per session. Which servers apply depends on the directory
  // (.mcp.json, project and local scopes), so each chat gets those of its working_directory.
  private mcpByCwd = new Map<string, McpByCwdEntry>()

  constructor() {
    this.server = new grpc.Server()
    this.server.addService(openclaudeProto.AgentService.service, {
      Chat: this.handleChat.bind(this),
    })
  }

  private storeSession(sessionId: string, messages: Message[]): void {
    const isExistingSession = this.sessions.delete(sessionId)
    if (!isExistingSession && this.sessions.size >= MAX_SESSIONS) {
      // Evict oldest session (Map preserves insertion order)
      const oldestSessionId = this.sessions.keys().next().value
      if (oldestSessionId !== undefined) {
        this.sessions.delete(oldestSessionId)
      }
    }
    this.sessions.set(sessionId, messages)
  }

  start(port: number = 50051, host: string = 'localhost') {
    initBuiltinPlugins()
    this.server.bindAsync(
      `${host}:${port}`,
      grpc.ServerCredentials.createInsecure(),
      (error, boundPort) => {
        if (error) {
          console.error('Failed to start gRPC server')
          return
        }
        console.log(`gRPC Server running at ${host}:${boundPort}`)
      }
    )
  }

  private mcpFor(cwd: string): Promise<McpLoadResult> {
    const existing = this.mcpByCwd.get(cwd)
    // Concurrent waiters on an in-flight load or reconnect share the exact same promise so
    // two streams for the same directory never receive divergent MCP client/tool snapshots.
    if (existing?.inFlight) {
      return existing.inFlight
    }

    if (existing?.settled) {
      const retry = existing.settled.mcpClients.filter(client => RETRIED_MCP_STATES.has(client.type))
      return retry.length > 0
        ? this.reconnectMcp(existing, retry)
        : Promise.resolve(existing.settled)
    }

    const entry: McpByCwdEntry = { inFlight: null, settled: null }
    // A load that throws is tried again in full by the next chat in that directory.
    const loaded = runWithCwdOverride(cwd, () => loadReexposedMcpTools(cwd)).then(
      result => {
        const signedOut = new Map(
          result.mcpClients.filter(client => client.type === 'needs-auth')
            .map(client => [client.name, client]),
        )
        entry.settled = {
          mcpClients: result.mcpClients,
          mcpTools: result.mcpTools.map(tool => {
            const client = tool.isMcpAuthTool && signedOut.get(tool.mcpInfo?.serverName ?? '')
            return client ? this.mcpSignInTool(entry, client) : tool
          }),
        }
        entry.inFlight = null
        return entry.settled
      },
      err => {
        if (this.mcpByCwd.get(cwd) === entry) this.mcpByCwd.delete(cwd)
        throw err
      },
    )
    entry.inFlight = loaded
    this.mcpByCwd.set(cwd, entry)
    return loaded
  }

  private mcpSignInTool(entry: McpByCwdEntry, { name, config }: MCPServerConnection) {
    return createMcpAuthTool(name, config, {
      onAuthenticated: async signal => {
        // Let an existing retry publish before deciding if sign-in still
        // requires a new connection. Both routes write through one cache.
        while (entry.inFlight) await entry.inFlight
        if (signal.aborted) return
        const client = entry.settled?.mcpClients.find(client => client.name === name)
        if (client && RETRIED_MCP_STATES.has(client.type)) {
          const inventory = await this.reconnectMcp(entry, [client], signal)
          if (!signal.aborted && !inventory.mcpClients.some(client => client.name === name && client.type === 'connected')) {
            throw new Error(`Could not reconnect to MCP server "${name}" after authorization.`)
          }
        }
      },
    })
  }

  private reconnectMcp(entry: McpByCwdEntry, retry: MCPServerConnection[], signal?: AbortSignal): Promise<McpLoadResult> {
    const reconnecting = Promise.all(
      retry.map(client => reconnectMcpServerImpl(client.name, client.config, signal)),
    ).then(async results => {
      if (signal?.aborted) {
        await Promise.all(results.map(({ client }) => releaseUnownedMcpClient(client.name, client.config, client)))
        return entry.settled!
      }
      const replacements = new Map<string, { client: MCPServerConnection; tools: Tool[] }>()
      for (const [index, result] of results.entries()) {
        const { client } = result
        if (client.type === 'connected') {
          replacements.set(client.name, result)
        } else if (client.type === 'needs-auth' && retry[index]?.type === 'failed') {
          replacements.set(client.name, { ...result, tools: [this.mcpSignInTool(entry, client)] })
        }
      }
      return this.replaceMcpServers(entry, replacements)
    }).finally(() => {
      entry.inFlight = null
    })
    entry.inFlight = reconnecting
    return reconnecting
  }

  private replaceMcpServers(
    entry: McpByCwdEntry,
    replacements: ReadonlyMap<string, { client: MCPServerConnection; tools: Tool[] }>,
  ): McpLoadResult {
    const current = entry.settled!
    if (replacements.size === 0) return current
    // Replace by exact server ownership and deduplicate resource tools,
    // which may be present in both the original pool and the reconnect.
    entry.settled = {
      mcpClients: current.mcpClients.map(client => replacements.get(client.name)?.client ?? client),
      mcpTools: uniqBy(
        [
          ...current.mcpTools.filter(tool => !replacements.has(tool.mcpInfo?.serverName ?? '')),
          ...[...replacements.values()].flatMap(result => result.tools),
        ],
        'name',
      ),
    }
    return entry.settled
  }

  private handleChat(call: grpc.ServerDuplexStream<ClientMessage, unknown>) {
    let engine: QueryEngine | null = null
    let appState: AppState = getDefaultAppState()
    const fileCache: FileStateCache = new FileStateCache(READ_FILE_STATE_CACHE_SIZE, 25 * 1024 * 1024)

    // To handle ActionRequired (ask user for permission)
    const pendingRequests = new Map<string, (reply: string) => void>()

    // Accumulated messages from previous turns for multi-turn context
    let previousMessages: Message[] = []
    let sessionId = ''
    let interrupted = false
    let connectingMcp = false

    call.on('data', async (clientMessage) => {
      try {
        if (clientMessage.request) {
          if (engine || connectingMcp) {
            call.write({
              error: {
                message: 'A request is already in progress on this stream',
                code: 'ALREADY_EXISTS'
              }
            })
            return
          }
          interrupted = false
          const req = clientMessage.request
          sessionId = req.session_id || ''
          previousMessages = []

          // Load previous messages from session store (cross-stream persistence)
          if (sessionId && this.sessions.has(sessionId)) {
            previousMessages = [...this.sessions.get(sessionId)!]
          }

          const toolNameById = new Map<string, string>()
          // QueryEngine uses the physical directory too. Resolve it before
          // MCP walks parent directories or looks up project approvals.
          const cwd = getFsImplementation().realpathSync(path.resolve(req.working_directory || process.cwd()))
          connectingMcp = true
          let mcp: McpLoadResult
          try {
            mcp = await this.mcpFor(cwd)
          } catch (err) {
            if (interrupted || call.cancelled) return
            throw err
          } finally {
            connectingMcp = false
          }
          // A cancel, the end of the stream, or the client cancelling the call itself (grpc-js
          // sets call.cancelled and sends neither) while the servers were connecting.
          if (interrupted || call.cancelled) return

          const entry = this.mcpByCwd.get(cwd)!
          const mcpDenyRules = loadAllPermissionRulesFromDisk(cwd).filter(
            ({ ruleBehavior, ruleValue }) =>
              ruleBehavior === 'deny' &&
              ruleValue.ruleContent === undefined &&
              mcpInfoFromString(ruleValue.toolName) !== null,
          )
          const getMcpInventory = () => {
            const snapshot = entry.settled ?? mcp
            return { clients: snapshot.mcpClients, tools: snapshot.mcpTools }
          }
          const mcpInventory: NonNullable<ToolUseContext['options']['mcpInventory']> = {
            get: getMcpInventory,
            requireAuthentication: active => {
              if (active.type !== 'connected' || !entry.settled?.mcpClients.includes(active)) return
              const client = { type: 'needs-auth' as const, name: active.name, config: active.config }
              this.replaceMcpServers(entry, new Map([
                [client.name, { client, tools: [this.mcpSignInTool(entry, client)] }],
              ]))
            },
          }
          // Keep disk rules in this request's view. A background agent can
          // retain the view even after the stream switches directories.
          let basePermissions = appState.toolPermissionContext
          let permissionContext = { ...basePermissions, workspaceDenyRules: mcpDenyRules }
          const getAppState = (): AppState => {
            if (basePermissions !== appState.toolPermissionContext) {
              basePermissions = appState.toolPermissionContext
              permissionContext = { ...basePermissions, workspaceDenyRules: mcpDenyRules }
            }
            return {
              ...appState,
              toolPermissionContext: permissionContext,
              mcp: { ...appState.mcp, ...getMcpInventory() },
            }
          }
          let toolPermissions: AppState['toolPermissionContext'] = permissionContext
          let { tools: mcpTools, clients: mcpClients } = getMcpInventory()
          let tools = assembleToolPool(toolPermissions, mcpTools)
          engine = new QueryEngine({
            cwd,
            tools,
            commands: [], // Slash commands
            mcpClients,
            mcpInventory,
            refreshTools: () => {
              const state = getAppState()
              if (toolPermissions !== state.toolPermissionContext || mcpTools !== state.mcp.tools) {
                toolPermissions = state.toolPermissionContext
                mcpTools = state.mcp.tools
                tools = assembleToolPool(toolPermissions, mcpTools)
              }
              mcpClients = state.mcp.clients
              return { tools, mcpClients }
            },
            // Register OpenClaude's built-in agents (general-purpose,
            // statusline-setup, optional code-guide). Without this the Agent
            // tool throws "Agent type 'general-purpose' not found" the moment
            // the model tries to spawn a subagent for investigation.
            agents: getBuiltInAgents(),
            ...(previousMessages.length > 0 ? { initialMessages: previousMessages } : {}),
            includePartialMessages: true,
            canUseTool: async (tool, input, context, assistantMsg, toolUseID) => {
              if (toolUseID) {
                toolNameById.set(toolUseID, tool.name)
              }
              // Notify client of the tool call first
              call.write({
                tool_start: {
                  tool_name: tool.name,
                  arguments_json: JSON.stringify(input),
                  tool_use_id: toolUseID
                }
              })

              // Ask user for permission
              const promptId = randomUUID()
              const question = `Approve ${tool.name}?`
              call.write({
                action_required: {
                  prompt_id: promptId,
                  question,
                  type: 'CONFIRM_COMMAND'
                }
              })

              return new Promise((resolve) => {
                pendingRequests.set(promptId, (reply) => {
                  if (reply.toLowerCase() === 'yes' || reply.toLowerCase() === 'y') {
                    resolve({ behavior: 'allow' })
                  } else {
                    resolve({
                      behavior: 'deny',
                      message: 'User denied via gRPC',
                      decisionReason: {
                        type: 'other',
                        reason: 'User denied via gRPC',
                      },
                    })
                  }
                })
              })
            },
            getAppState,
            setAppState: updater => {
              const previous = getAppState()
              const next = updater(previous)
              if (next === previous) return
              const { workspaceDenyRules: _workspaceDenyRules, ...baseContext } = next.toolPermissionContext
              appState = {
                ...next,
                toolPermissionContext: next.toolPermissionContext === permissionContext
                  ? basePermissions
                  : baseContext,
              }
            },
            readFileCache: fileCache,
            userSpecifiedModel: req.model,
            fallbackModel: req.model,
          })

          // Track accumulated response data for FinalResponse
          let fullText = ''
          let promptTokens = 0
          let completionTokens = 0

          const generator = engine.submitMessage(req.message)

          for await (const msg of generator) {
            if (msg.type === 'stream_event') {
              if (isTextDeltaEvent(msg.event)) {
                call.write({
                  text_chunk: {
                    text: msg.event.delta.text
                  }
                })
                fullText += msg.event.delta.text
              }
            } else if (msg.type === 'user') {
              // Extract tool results
              const content = msg.message.content
              if (Array.isArray(content)) {
                for (const block of content) {
                  if (isToolResultBlock(block)) {
                    const outputStr = toolResultContentToString(block.content)
                    call.write({
                      tool_result: {
                        tool_name: toolNameById.get(block.tool_use_id) ?? block.tool_use_id,
                        tool_use_id: block.tool_use_id,
                        output: outputStr,
                        is_error: block.is_error || false
                      }
                    })
                  }
                }
              }
            } else if (msg.type === 'result') {
              // Extract real token counts and final text from the result
              if (msg.subtype === 'success') {
                if (msg.result) {
                  fullText = msg.result
                }
                promptTokens = msg.usage?.input_tokens ?? 0
                completionTokens = msg.usage?.output_tokens ?? 0
              }
            }
          }

          if (!interrupted) {
            // Save messages for multi-turn context in subsequent requests
            previousMessages = [...engine.getMessages()]

            // Persist to session store for cross-stream resumption
            if (sessionId) {
              this.storeSession(sessionId, previousMessages)
            }

            call.write({
              done: {
                full_text: fullText,
                prompt_tokens: promptTokens,
                completion_tokens: completionTokens
              }
            })
          }

          engine = null

        } else if (clientMessage.input) {
          const promptId = clientMessage.input.prompt_id
          const reply = clientMessage.input.reply
          if (pendingRequests.has(promptId)) {
            pendingRequests.get(promptId)!(reply)
            pendingRequests.delete(promptId)
          }
        } else if (clientMessage.cancel) {
          interrupted = true
          if (engine) {
            engine.interrupt('grpc_cancel')
          }
          call.end()
        }
      } catch (err) {
        console.error('Error processing stream')
        call.write({
          error: {
            message: err instanceof Error ? err.message : "Internal server error",
            code: "INTERNAL"
          }
        })
        call.end()
      }
    })

    call.on('end', () => {
      interrupted = true
      // Unblock any pending permission prompts so canUseTool can return
      for (const resolve of pendingRequests.values()) {
        resolve('no')
      }
      if (engine) {
        engine.interrupt('grpc_stream_end')
      }
      engine = null
      pendingRequests.clear()
    })
  }
}
