// Server-initiated MCP tasks (the tasks utility from the MCP spec).
//
// A server that advertises capabilities.tasks.requests.tools.call may answer
// a task-augmented tools/call with a CreateTaskResult instead of a tool
// result. This module registers that remote task as a local 'mcp_server'
// background task, polls tasks/get until a terminal status, fetches the
// result through tasks/result, and delivers it through the existing task
// notification machinery.
//
// Experimental surface: the task APIs live under client.experimental.tasks
// in @modelcontextprotocol/sdk and may change across SDK versions.

import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  CallToolResultSchema,
  ErrorCode,
  McpError,
  type Task as McpTask,
  type TaskStatusNotificationParams,
} from '@modelcontextprotocol/sdk/types.js'
import { createTaskStateBase, generateTaskId } from '../../Task.js'
import type { SetAppState } from '../../Task.js'
import {
  markMcpServerTaskTerminal,
  type McpServerTaskCancelOptions,
  type McpServerTaskState,
  registerMcpServerTaskCanceler,
} from '../../tasks/McpServerTask/McpServerTask.js'
import { logForDebugging } from '../../utils/debug.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { sleep } from '../../utils/sleep.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import {
  appendTaskOutput,
  flushTaskOutput,
} from '../../utils/task/diskOutput.js'
import { registerTask, updateTaskState } from '../../utils/task/framework.js'
import type { AgentId } from '../../types/ids.js'
import type { ConnectedMCPServer } from './types.js'

const MIN_POLL_INTERVAL_MS = 1000
const DEFAULT_POLL_INTERVAL_MS = 2000
const MAX_POLL_INTERVAL_MS = 60000
// Bound on a tasks/result fetch after a terminal status. Explicit rather than
// the SDK default so the limit stays ours if that default changes.
const RESULT_FETCH_TIMEOUT_MS = 60000

export function isMcpTaskBackgroundingDisabled(): boolean {
  return isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND)
}

// ---------------------------------------------------------------------------
// Task-capable tool bookkeeping
//
// tools/list entries carry execution.taskSupport ('optional' | 'required' |
// 'forbidden'). fetchToolsForClient records it here per connection (keyed by
// the SDK Client, so a discovery run on a superseded connection cannot touch
// the entry of the connection that replaced it); callMCPTool checks it to
// decide between plain callTool and a task-augmented request.
// ---------------------------------------------------------------------------

type McpToolTaskSupport = 'optional' | 'required'

let taskSupportByClient = new WeakMap<
  Client,
  Map<string, McpToolTaskSupport>
>()

export function recordMcpToolTaskSupport(
  connection: ConnectedMCPServer,
  tools: readonly { name: string; execution?: { taskSupport?: string } }[],
): void {
  const supported = new Map<string, McpToolTaskSupport>()
  for (const tool of tools) {
    const taskSupport = tool.execution?.taskSupport
    if (taskSupport === 'optional' || taskSupport === 'required') {
      supported.set(tool.name, taskSupport)
    }
  }
  taskSupportByClient.set(connection.client, supported)
}

/** Forget a connection's recorded support after a failed discovery. */
export function clearMcpToolTaskSupport(connection: ConnectedMCPServer): void {
  taskSupportByClient.delete(connection.client)
}

/**
 * True when the server advertises task-augmented tools/call and the env
 * opt-out is unset. Only then does a call need tool discovery to decide
 * between the plain and the task-augmented path.
 */
export function mcpServerAdvertisesTaskTools(
  connection: ConnectedMCPServer,
): boolean {
  return !isMcpTaskBackgroundingDisabled() && mcpServerHasToolTaskCapability(connection)
}

function mcpServerHasToolTaskCapability(connection: ConnectedMCPServer): boolean {
  const serverTasks = connection.capabilities?.tasks as
    | { requests?: { tools?: { call?: unknown } } }
    | undefined
  return !!serverTasks?.requests?.tools?.call
}

/**
 * True when the server advertises task-augmented tools/call but no successful
 * tools/list has recorded support for this connection, so the answer from
 * mcpTaskSupportForTool is "unknown", not "none".
 */
export function isMcpToolTaskSupportUnknown(
  connection: ConnectedMCPServer,
  { requireForeground = false }: { requireForeground?: boolean } = {},
): boolean {
  return (
    (requireForeground
      ? mcpServerHasToolTaskCapability(connection)
      : mcpServerAdvertisesTaskTools(connection)) &&
    !taskSupportByClient.has(connection.client)
  )
}

/**
 * Task support for a tool call, or undefined when the call must take the
 * normal tools/call path. Requires the server to advertise
 * tasks.requests.tools.call, the tool to declare execution.taskSupport, and
 * the env opt-out to be unset.
 */
export function mcpTaskSupportForTool(
  connection: ConnectedMCPServer,
  toolName: string,
): McpToolTaskSupport | undefined {
  if (!mcpServerAdvertisesTaskTools(connection)) {
    return undefined
  }
  return declaredMcpToolTaskSupport(connection, toolName)
}

export function declaredMcpToolTaskSupport(
  connection: ConnectedMCPServer,
  toolName: string,
): McpToolTaskSupport | undefined {
  return taskSupportByClient.get(connection.client)?.get(toolName)
}

// ---------------------------------------------------------------------------
// Tracked tasks
// ---------------------------------------------------------------------------

type TrackedMcpServerTask = {
  client: Client
  serverName: string
  toolName: string
  mcpTaskId: string
  setAppState: SetAppState
  abort: AbortController
  finalized: boolean
  // Newest server update time accepted so far (ms since epoch); a status
  // observation older than this is a late reply and is ignored.
  lastUpdatedAtMs: number
  // Bumped for every accepted status observation. An in-flight tasks/get
  // snapshots this before its request: if it changed by the time the reply
  // arrives, a newer status landed while the reply was in flight. Two distinct
  // transitions may share a lastUpdatedAt, so the timestamp alone cannot tell
  // a superseded input_required reply from a current one.
  observationSeq: number
}

const trackedByLocalId = new Map<string, TrackedMcpServerTask>()
// Remote task ids are unique per server, not across servers or
// generations, so the lookup is keyed by server, task id, and SDK client.
const localIdByMcpTaskId = new Map<string, string>()

// SDK clients are distinct objects per connection generation, so give each
// one a stable id: two generations of one server may report the same remote
// task id, and the index must keep their mappings apart.
let nextMcpClientId = 1
const mcpClientIds = new WeakMap<Client, number>()

function mcpClientId(client: Client): number {
  let id = mcpClientIds.get(client)
  if (id === undefined) {
    id = nextMcpClientId++
    mcpClientIds.set(client, id)
  }
  return id
}

function mcpTaskKey(
  serverName: string,
  mcpTaskId: string,
  client: Client,
): string {
  return JSON.stringify([serverName, mcpTaskId, mcpClientId(client)])
}

/**
 * Drop the index entry for a tracked task, but only when the mapping still
 * points at this entry: a later registration may have taken the key over,
 * and removing it would cut the newer task's notification routing.
 */
function removeMcpTaskIndex(
  entry: TrackedMcpServerTask,
  localTaskId: string,
): void {
  const key = mcpTaskKey(entry.serverName, entry.mcpTaskId, entry.client)
  if (localIdByMcpTaskId.get(key) === localTaskId) {
    localIdByMcpTaskId.delete(key)
  }
}

/**
 * Register a server-created MCP task as a local background task and start
 * polling. Returns the local task id for the "task started" tool result.
 * A handle that already waits for input is failed closed instead of polled.
 */
export function trackMcpServerTask(opts: {
  connection: ConnectedMCPServer
  task: McpTask
  toolName: string
  description: string
  toolUseId?: string
  agentId?: AgentId
  setAppState: SetAppState
}): string {
  const { connection, task, toolName, description, toolUseId, agentId, setAppState } = opts
  const localTaskId = generateTaskId('mcp_server')

  // Register the kill hook lazily: a module-level call races the circular
  // McpServerTask -> framework import chain and hits a TDZ error.
  registerMcpServerTaskCanceler(cancelMcpServerTask)

  const state: McpServerTaskState = {
    ...createTaskStateBase(localTaskId, 'mcp_server', description, toolUseId),
    type: 'mcp_server',
    status: 'running',
    mcpServerName: connection.name,
    mcpToolName: toolName,
    mcpTaskId: task.taskId,
    agentId,
    statusMessage: task.statusMessage,
  }
  registerTask(state, setAppState)

  const entry: TrackedMcpServerTask = {
    client: connection.client,
    serverName: connection.name,
    toolName,
    mcpTaskId: task.taskId,
    setAppState,
    abort: new AbortController(),
    finalized: false,
    lastUpdatedAtMs: parseTimeMs(task.lastUpdatedAt) ?? 0,
    observationSeq: 0,
  }
  trackedByLocalId.set(localTaskId, entry)
  localIdByMcpTaskId.set(
    mcpTaskKey(connection.name, task.taskId, connection.client),
    localTaskId,
  )

  logForDebugging(
    `[MCP] tracking server task ${task.taskId} as local task ${localTaskId} (tool ${toolName} on ${connection.name})`,
  )
  // A CreateTask handle can already be parked in input_required. Nothing
  // can supply that input from a taskified call, so fail closed on the
  // handle instead of waiting for the first poll interval or a status
  // notification. The handle is the first observation, so no stale-reply
  // guard applies to it.
  if (task.status === 'input_required') {
    void failInputRequiredMcpServerTask(localTaskId, task.statusMessage)
    return localTaskId
  }
  void pollMcpServerTask(localTaskId, task)
  return localTaskId
}

function parseTimeMs(iso: string | undefined): number | undefined {
  if (iso === undefined) return undefined
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? undefined : ms
}

function clampPollInterval(interval: number | undefined): number {
  if (interval === undefined || !Number.isFinite(interval)) {
    return DEFAULT_POLL_INTERVAL_MS
  }
  return Math.min(Math.max(interval, MIN_POLL_INTERVAL_MS), MAX_POLL_INTERVAL_MS)
}

// The server may purge a task's result when its TTL ends, so the next poll
// has to land inside the remaining TTL. Aim for half of what is left, with a
// small floor so a nearly expired task is not polled in a tight loop. Tasks
// far from expiry, or already past it, keep the normal interval bounds.
const MIN_TTL_POLL_INTERVAL_MS = 50

function pollDelayWithinTtl(
  interval: number,
  task: Pick<McpTask, 'ttl' | 'createdAt'>,
): number {
  const createdAtMs = parseTimeMs(task.createdAt)
  if (
    task.ttl === null ||
    task.ttl === undefined ||
    !Number.isFinite(task.ttl) ||
    createdAtMs === undefined
  ) {
    return interval
  }
  const remaining = createdAtMs + task.ttl - Date.now()
  // Past the TTL the server may still hold the task; nothing is left to race.
  if (remaining <= 0) return interval
  return Math.min(
    interval,
    Math.max(MIN_TTL_POLL_INTERVAL_MS, Math.floor(remaining / 2)),
  )
}

async function pollMcpServerTask(
  localTaskId: string,
  initialTask: McpTask,
): Promise<void> {
  const entry = trackedByLocalId.get(localTaskId)
  if (!entry) return

  let delay = pollDelayWithinTtl(
    clampPollInterval(initialTask.pollInterval),
    initialTask,
  )
  while (!entry.abort.signal.aborted && !entry.finalized) {
    await sleep(delay, entry.abort.signal)
    if (entry.abort.signal.aborted || entry.finalized) {
      return
    }

    // Snapshot before the request so a push landing while it is in flight can
    // disambiguate an equal-timestamp reply. A strictly newer reply still wins.
    const observationSeqBeforeRequest = entry.observationSeq
    let status: McpTask
    try {
      status = (await entry.client.experimental.tasks.getTask(
        entry.mcpTaskId,
        { signal: entry.abort.signal },
      )) as McpTask
    } catch (e) {
      if (entry.abort.signal.aborted) {
        return
      }
      logForDebugging(
        `[MCP] tasks/get for ${entry.mcpTaskId} failed: ${e instanceof Error ? e.message : String(e)}`,
      )
      await finalizeMcpServerTask(
        localTaskId,
        'failed',
        `Lost contact with MCP server task: ${e instanceof Error ? e.message : String(e)}`,
      )
      return
    }

    delay = pollDelayWithinTtl(clampPollInterval(status.pollInterval), status)
    const replyAtMs = parseTimeMs(status.lastUpdatedAt)
    // Mirror the notification guard: an undated input_required reply cannot be
    // ordered against an observation already applied, so keep polling instead
    // of failing a task that has since progressed.
    if (
      status.status === 'input_required' &&
      replyAtMs === undefined &&
      entry.observationSeq > 0
    ) {
      continue
    }
    const strictlyNewer =
      replyAtMs !== undefined && replyAtMs > entry.lastUpdatedAtMs
    // A push during the request only makes an equal/older reply ambiguous;
    // a strictly newer reply is current regardless of what landed meanwhile.
    const superseded =
      !strictlyNewer && entry.observationSeq !== observationSeqBeforeRequest
    const observed = superseded
      ? false
      : applyMcpTaskStatusMessage(
          localTaskId,
          status.statusMessage,
          status.lastUpdatedAt,
        )

    if (observed && status.status === 'input_required') {
      await failInputRequiredMcpServerTask(localTaskId, status.statusMessage)
      return
    }

    if (
      status.status === 'completed' ||
      status.status === 'failed' ||
      status.status === 'cancelled'
    ) {
      await finalizeMcpServerTask(
        localTaskId,
        status.status,
        status.statusMessage,
        true,
      )
      return
    }
  }
}

/**
 * Applies a status observation and reports whether it is current. Terminal
 * transitions do not consult this: a server's terminal status is authoritative
 * even when its timestamp is old. An `input_required` observation does, since
 * it ends the task locally and a late copy must not undo a newer status.
 *
 * Accepting an observation advances the entry's sequence so an in-flight
 * tasks/get can tell that a status landed while it waited. A push and a poll
 * reply may carry the same lastUpdatedAt, so ordering by time alone is not
 * enough for that case; a strictly newer reply is applied regardless of the
 * sequence. Notifications arrive in order on a connection, so arrival order
 * is authoritative for them; the crossing this guards is a delayed poll reply.
 */
function applyMcpTaskStatusMessage(
  localTaskId: string,
  statusMessage: string | undefined,
  lastUpdatedAt?: string,
): boolean {
  const entry = trackedByLocalId.get(localTaskId)
  if (!entry) return false
  // A tasks/get reply and a pushed notification can cross. Keep the newest
  // server observation; an equal timestamp is not older, so it applies.
  const observedAtMs = parseTimeMs(lastUpdatedAt)
  if (observedAtMs !== undefined) {
    if (observedAtMs < entry.lastUpdatedAtMs) return false
    entry.lastUpdatedAtMs = observedAtMs
  }
  if (statusMessage !== undefined) {
    updateTaskState<McpServerTaskState>(localTaskId, entry.setAppState, task =>
      task.statusMessage === statusMessage ? task : { ...task, statusMessage },
    )
  }
  entry.observationSeq++
  return true
}

/**
 * A taskified tools/call cannot carry server-initiated requests: the client
 * capability handshake deliberately omits taskified elicitation/sampling
 * (see client.ts). When a server parks a task in `input_required`, no client
 * path exists to supply the input, so end the local task with an actionable
 * reason instead of polling until the server's TTL expires.
 *
 * This is a locally generated failure: no tasks/result fetch, and the remote
 * task is left to the server. The message points the operator at the
 * synchronous tools/call path, where elicitation is supported.
 */
function failInputRequiredMcpServerTask(
  localTaskId: string,
  serverMessage?: string,
): Promise<void> {
  const reason = serverMessage
    ? `MCP server task is waiting for input: ${serverMessage}`
    : 'MCP server task is waiting for input that cannot be handled in a background task'
  const message = `${reason}. Taskified server-initiated requests are not supported; rerun the tool with CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND=1 to use the normal elicitation flow. The server task may keep running until its TTL.`
  logForDebugging(`[MCP] ${message}`)
  return finalizeMcpServerTask(localTaskId, 'failed', message)
}

/**
 * Terminal transition, single-flight across the poll loop, status
 * notifications, kill, and disconnect paths. Deleting the tracked entry
 * before the awaits makes repeat calls no-ops.
 */
async function finalizeMcpServerTask(
  localTaskId: string,
  status: 'completed' | 'failed' | 'cancelled',
  statusMessage?: string,
  // True when the server itself reported the terminal status, so a stored
  // tasks/result may exist. Locally generated terminals (poll errors, kill)
  // never ask the server for one.
  serverReported = false,
): Promise<void> {
  const entry = trackedByLocalId.get(localTaskId)
  if (!entry || entry.finalized) return
  entry.finalized = true
  entry.abort.abort()
  trackedByLocalId.delete(localTaskId)
  removeMcpTaskIndex(entry, localTaskId)

  if (status === 'completed') {
    try {
      const result = await entry.client.experimental.tasks.getTaskResult(
        entry.mcpTaskId,
        CallToolResultSchema,
        { timeout: RESULT_FETCH_TIMEOUT_MS },
      )
      appendTaskOutput(localTaskId, jsonStringify(result, null, 2) ?? '')
      await flushTaskOutput(localTaskId)
      // CallToolResult.isError marks a tool execution error reported as a
      // successful task completion; it is a failure for the UI and the
      // notification, same as the synchronous path treats it.
      if (result.isError) {
        const errorText = result.content?.find(
          block => block.type === 'text' && 'text' in block,
        )
        markMcpServerTaskTerminal(localTaskId, entry.setAppState, 'failed', {
          statusMessage:
            errorText && 'text' in errorText
              ? errorText.text
              : 'MCP tool reported an error',
        })
      } else {
        markMcpServerTaskTerminal(localTaskId, entry.setAppState, 'completed')
      }
    } catch (e) {
      const message = `Task completed but tasks/result failed: ${e instanceof Error ? e.message : String(e)}`
      logForDebugging(`[MCP] ${message}`)
      appendTaskOutput(localTaskId, message)
      await flushTaskOutput(localTaskId)
      markMcpServerTaskTerminal(localTaskId, entry.setAppState, 'failed', {
        statusMessage: message,
      })
    }
    return
  }

  // Server-reported failed or cancelled: the server may keep diagnostic
  // content under tasks/result. Fetch it best-effort; the statusMessage
  // stays the fallback, and the local terminal state does not depend on it.
  let payload: string | undefined
  // A JSON-RPC error from tasks/result is the task's own error, as opposed
  // to a timeout or a closed connection, which say nothing about the task.
  let protocolError: string | undefined
  if (serverReported) {
    try {
      const result = await entry.client.experimental.tasks.getTaskResult(
        entry.mcpTaskId,
        CallToolResultSchema,
        { timeout: RESULT_FETCH_TIMEOUT_MS },
      )
      payload = jsonStringify(result, null, 2) || undefined
    } catch (e) {
      logForDebugging(
        `[MCP] tasks/result for ${status} task ${entry.mcpTaskId} unavailable: ${e instanceof Error ? e.message : String(e)}`,
      )
      if (
        e instanceof McpError &&
        e.code !== ErrorCode.RequestTimeout &&
        e.code !== ErrorCode.ConnectionClosed
      ) {
        protocolError = e.message
      }
    }
  }

  if (status === 'failed') {
    const message =
      statusMessage ?? protocolError ?? 'MCP server reported task failure'
    const diagnostic =
      payload ?? (statusMessage === undefined ? undefined : protocolError)
    appendTaskOutput(
      localTaskId,
      diagnostic === undefined ? message : `${message}\n${diagnostic}`,
    )
    await flushTaskOutput(localTaskId)
    markMcpServerTaskTerminal(localTaskId, entry.setAppState, 'failed', {
      statusMessage: message,
    })
    return
  }

  // No payload: the server's reason is all there is to read.
  const output = payload ?? protocolError ?? statusMessage
  if (output !== undefined) {
    appendTaskOutput(localTaskId, output)
    await flushTaskOutput(localTaskId)
  }
  markMcpServerTaskTerminal(localTaskId, entry.setAppState, 'killed', {
    statusMessage,
  })
}

/**
 * Eager update from a notifications/tasks/status message. The poll loop
 * stays the reliable path; this just shortens the latency when the server
 * pushes updates. The notification arrives on one connection's transport,
 * so the caller passes that connection's SDK client: two generations of
 * one server may report the same task id, and only the client tells their
 * pushes apart.
 */
export function handleMcpTaskStatusNotification(
  serverName: string,
  params: TaskStatusNotificationParams,
  client: Client,
): void {
  const localTaskId = localIdByMcpTaskId.get(
    mcpTaskKey(serverName, params.taskId, client),
  )
  if (!localTaskId) return
  const entry = trackedByLocalId.get(localTaskId)
  if (!entry || entry.serverName !== serverName || entry.finalized) return

  // Without a usable timestamp an input_required push cannot be ordered
  // against an observation already applied. Treat a late copy as stale rather
  // than failing a task that has since progressed; the first input_required
  // still fails a task that has seen no other observation.
  if (
    params.status === 'input_required' &&
    parseTimeMs(params.lastUpdatedAt) === undefined &&
    entry.observationSeq > 0
  ) {
    return
  }

  const observed = applyMcpTaskStatusMessage(
    localTaskId,
    params.statusMessage,
    params.lastUpdatedAt,
  )
  if (observed && params.status === 'input_required') {
    void failInputRequiredMcpServerTask(localTaskId, params.statusMessage)
    return
  }
  if (
    params.status === 'completed' ||
    params.status === 'failed' ||
    params.status === 'cancelled'
  ) {
    void finalizeMcpServerTask(
      localTaskId,
      params.status,
      params.statusMessage,
      true,
    )
  }
}

/**
 * Kill path: tasks/cancel on the live connection. Registered as the
 * McpServerTask kill hook at module load. With releaseOnFailure (agent exit),
 * a rejected cancel ends the local task as failed and stops tracking it,
 * since nothing remains to stop it later or receive its completion.
 */
async function cancelMcpServerTask(
  localTaskId: string,
  opts?: McpServerTaskCancelOptions,
): Promise<boolean> {
  const entry = trackedByLocalId.get(localTaskId)
  if (!entry) return false
  if (entry.finalized) return true
  try {
    await entry.client.experimental.tasks.cancelTask(
      entry.mcpTaskId,
      opts?.timeoutMs === undefined ? undefined : { timeout: opts.timeoutMs },
    )
  } catch (e) {
    if (opts?.releaseOnFailure) {
      if (entry.finalized) return true
      entry.finalized = true
      entry.abort.abort()
      trackedByLocalId.delete(localTaskId)
      removeMcpTaskIndex(entry, localTaskId)
      markMcpServerTaskTerminal(localTaskId, entry.setAppState, 'failed', {
        statusMessage: `Cancel request failed (tasks/cancel): ${e instanceof Error ? e.message : String(e)}; the server may still be running the task`,
      })
      return true
    }
    // The server refused (for example it does not implement tasks/cancel),
    // so the task may still be running there. Keep tracking it, say why the
    // stop did not take, and let the caller leave it running and retryable.
    const reason = `Cancel request failed (tasks/cancel): ${e instanceof Error ? e.message : String(e)}`
    updateTaskState<McpServerTaskState>(localTaskId, entry.setAppState, task => ({
      ...task,
      cancelError: reason,
    }))
    throw e
  }
  await finalizeMcpServerTask(localTaskId, 'cancelled')
  return true
}

/**
 * Connection closed before a tracked task reached a terminal status. The
 * remote task may still run server-side, but nothing can observe or cancel
 * it now, so the local task fails instead of wedging the task list.
 */
export function failMcpServerTasksForServer(
  serverName: string,
  reason: string,
  /**
   * When set, only tasks run on this SDK client fail. A generation's
   * close must not stop another generation's live tasks: reconnect
   * leaves a retired generation open while its replacement takes over
   * the cache, so the closing generation fails only its own tasks
   * (CodeRabbit #2493 review 5968087303). Callers that omit it keep
   * the name-keyed behaviour, as before.
   */
  client?: Client,
): void {
  for (const [localTaskId, entry] of [...trackedByLocalId]) {
    if (entry.serverName !== serverName || entry.finalized) continue
    if (client !== undefined && entry.client !== client) continue
    entry.finalized = true
    entry.abort.abort()
    trackedByLocalId.delete(localTaskId)
    removeMcpTaskIndex(entry, localTaskId)
    appendTaskOutput(localTaskId, reason)
    // Flush before the terminal mark so the notification's output-file is
    // readable by the time the model can consume it.
    void (async () => {
      try {
        await flushTaskOutput(localTaskId)
      } catch (e) {
        logForDebugging(`[MCP] task output flush failed: ${e}`)
      }
      markMcpServerTaskTerminal(localTaskId, entry.setAppState, 'failed', {
        statusMessage: reason,
      })
    })()
  }
}

/** Test hook: drop all tracking state. */
export function _resetMcpServerTasksForTest(): void {
  for (const entry of trackedByLocalId.values()) {
    entry.abort.abort()
  }
  trackedByLocalId.clear()
  localIdByMcpTaskId.clear()
  taskSupportByClient = new WeakMap()
}
