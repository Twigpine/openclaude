import { feature } from 'bun:bundle'
import type { UUID } from 'crypto'
import type { Dirent } from 'fs'
// Sync fs primitives for readFileTailSync — separate from fs/promises
// imports above. Named (not wildcard) per CLAUDE.md style; no collisions
// with the async-suffixed names.
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'fs'
import {
  appendFile as fsAppendFile,
  open as fsOpen,
  mkdir,
  readdir,
  readFile,
  readlink,
  stat,
  unlink,
  writeFile,
} from 'fs/promises'
import memoize from 'lodash-es/memoize.js'
import { basename, dirname, join, relative, sep, isAbsolute, resolve as resolvePath } from 'path'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import {
  getOriginalCwd,
  getPlanSlugCache,
  getProjectRoot,
  getPromptId,
  getReplayIndexBuilder,
  getSdkContext,
  getSessionId,
  getSessionProjectDir,
  onSessionSwitch,
  switchSession,
} from '../bootstrap/state.js'
import {
  COMMAND_NAME_TAG,
  LOCAL_COMMAND_CAVEAT_TAG,
  LOCAL_COMMAND_STDERR_TAG,
  LOCAL_COMMAND_STDOUT_TAG,
  TICK_TAG,
} from '../constants/xml.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import * as sessionIngress from '../services/api/sessionIngress.js'
import {
  isReplModeEnabled,
  REPL_TOOL_NAME,
} from '../tools/REPLTool/constants.js'
import {
  type AgentId,
  asAgentId,
  asSessionId,
  type SessionId,
} from '../types/ids.js'
import type { AttributionSnapshotMessage } from '../types/logs.js'
import {
  type ContentReplacementEntry,
  type ContextCollapseCommitEntry,
  type ContextCollapseSnapshotEntry,
  type Entry,
  type FileHistorySnapshotMessage,
  type GoalStateEntry,
  type LogOption,
  type PersistedWorktreeSession,
  type SerializedMessage,
  type SessionBranchEntry,
  sortLogs,
  type SpeculationAcceptMessage,
  type TranscriptMessage,
} from '../types/logs.js'
import type {
  AssistantMessage,
  AttachmentMessage,
  Message,
  SystemCompactBoundaryMessage,
  SystemMessage,
  UserMessage,
} from '../types/message.js'
import type { QueueOperationMessage } from '../types/messageQueueTypes.js'
import { uniq } from './array.js'
import { replaceFileAtomic } from './atomicReplace.js'
import { registerCleanup } from './cleanupRegistry.js'
import { updateSessionName } from './concurrentSessions.js'
import { getCwd } from './cwd.js'
import { logForDebugging } from './debug.js'
import { logForDiagnosticsNoPII } from './diagLogs.js'
import { getProjectsDir, isEnvTruthy } from './envUtils.js'
import { getErrnoCode, isFsInaccessible } from './errors.js'
import { getTaskOutputPath } from './task/diskOutput.js'
import type { FileHistorySnapshot } from './fileHistory.js'
import { formatFileSize } from './format.js'
import { getFsImplementation } from './fsOperations.js'
import { getWorktreePaths } from './getWorktreePaths.js'
import { getBranch } from './git.js'
import { gracefulShutdownSync, isShuttingDown } from './gracefulShutdown.js'
import { logError } from './log.js'
import {
  extractTag,
  isCompactBoundaryMessage,
  SYNTHETIC_MODEL,
} from './messages.js'
import { sanitizePath } from './path.js'
import {
  extractJsonStringField,
  extractLastJsonStringField,
  LITE_READ_BUF_SIZE,
  readHeadAndTail,
  readTranscriptForLoad,
  SKIP_PRECOMPACT_THRESHOLD,
} from './sessionStoragePortable.js'
import { shouldSkipSessionPersistence } from './sessionPersistencePolicy.js'
import { jsonParse, jsonStringify } from './slowOperations.js'
import {
  isTranscriptFileLockClaimedByAsyncOperation,
  withTranscriptFileLock,
  withTranscriptFileLockSync,
} from './transcriptFileLock.js'
import type { ContentReplacementRecord } from './toolResultStorage.js'
import { validateUuid } from './uuid.js'

// Cache MACRO.VERSION at module level to work around bun --define bug in async contexts
// See: https://github.com/oven-sh/bun/issues/26168
const VERSION = typeof MACRO !== 'undefined' ? MACRO.VERSION : 'unknown'

let builtInCommandNamesCache: Set<string> | undefined

function getBuiltInCommandNames(): Set<string> {
  if (builtInCommandNamesCache) return builtInCommandNamesCache
  const commands =
    require('../commands.js') as typeof import('../commands.js')
  const names = commands.builtInCommandNames()
  builtInCommandNamesCache = names
  return names
}

type Transcript = (
  | UserMessage
  | AssistantMessage
  | AttachmentMessage
  | SystemMessage
)[]

// Use getOriginalCwd() at each call site instead of capturing at module load
// time. getCwd() at import time may run before bootstrap resolves symlinks via
// realpathSync, causing a different sanitized project directory than what
// getOriginalCwd() returns after bootstrap. This split-brain made sessions
// saved under one path invisible when loaded via the other.

/**
 * Pre-compiled regex to skip non-meaningful messages when extracting first prompt.
 * Matches anything starting with a lowercase XML-like tag (IDE context, hook
 * output, task notifications, channel messages, etc.) or a synthetic interrupt
 * marker. Kept in sync with sessionStoragePortable.ts — generic pattern avoids
 * an ever-growing allowlist that falls behind as new notification types ship.
 */
// 50 MB — bounds the tombstone slow scan. Session files can grow to multiple
// GB (inc-3930), while a target outside the tail window is exceptionally rare.
const MAX_TOMBSTONE_REWRITE_BYTES = 50 * 1024 * 1024
const TRANSCRIPT_COPY_CHUNK_BYTES = 64 * 1024

type TranscriptByteRange = { start: number; end: number }

type TranscriptLineSpan = TranscriptByteRange & {
  hasTerminator: boolean
}

type QueuedAppend = {
  kind: 'append'
  entry: Entry
  resolve: () => void
  reject: (error: unknown) => void
}

type QueuedRewrite = {
  kind: 'rewrite'
  rewrite: (signal: AbortSignal) => Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
}

type QueuedDirectAppend = {
  kind: 'direct-append'
  data: string
  resolve?: () => void
  reject?: (error: unknown) => void
}

type TranscriptWriteOperation =
  | QueuedAppend
  | QueuedDirectAppend
  | QueuedRewrite

type TranscriptRewriteHooksForTesting = {
  enqueued?: (filePath: string) => void
  beforeBarrierRelease?: (filePath: string) => void
  beforeFileAppend?: (filePath: string) => void
}

let transcriptRewriteHooksForTesting: TranscriptRewriteHooksForTesting = {}

/** @internal Deterministic rewrite scheduler hooks for concurrency tests. */
export function setTranscriptRewriteHooksForTesting(
  hooks: TranscriptRewriteHooksForTesting,
): void {
  transcriptRewriteHooksForTesting = hooks
}

/** @internal Reset deterministic rewrite scheduler hooks. */
export function resetTranscriptRewriteHooksForTesting(): void {
  transcriptRewriteHooksForTesting = {}
}

type SessionFileHandle = Awaited<ReturnType<typeof fsOpen>>

function transcriptLineHasUuid(lineBytes: Uint8Array, targetUuid: UUID): boolean {
  try {
    const entry = jsonParse(Buffer.from(lineBytes).toString('utf8').trim())
    return (
      typeof entry === 'object' &&
      entry !== null &&
      'uuid' in entry &&
      entry.uuid === targetUuid
    )
  } catch {
    return false
  }
}

async function readTranscriptRange(
  handle: SessionFileHandle,
  start: number,
  end: number,
): Promise<Buffer> {
  const result = Buffer.allocUnsafe(end - start)
  let offset = 0
  while (offset < result.length) {
    const { bytesRead } = await handle.read(
      result,
      offset,
      result.length - offset,
      start + offset,
    )
    if (bytesRead === 0) {
      throw new Error('Transcript changed while scanning tombstone target')
    }
    offset += bytesRead
  }
  return result
}

function findTailTombstoneSpan(
  tail: Buffer,
  tailStart: number,
  targetUuid: UUID,
): TranscriptLineSpan | undefined {
  const needle = Buffer.from(`"uuid":"${targetUuid}"`)
  let searchFrom = tail.length - needle.length

  while (searchFrom >= 0) {
    const matchIndex = tail.lastIndexOf(needle, searchFrom)
    if (matchIndex < 0) return undefined

    const previousNewline = tail.lastIndexOf(0x0a, matchIndex)
    if (previousNewline < 0 && tailStart !== 0) {
      // The candidate line began before the tail window. A bounded slow scan
      // is required to validate its top-level UUID.
      return undefined
    }

    const lineStart = previousNewline + 1
    const nextNewline = tail.indexOf(0x0a, matchIndex + needle.length)
    const lineContentEnd = nextNewline >= 0 ? nextNewline : tail.length
    if (
      transcriptLineHasUuid(
        tail.subarray(lineStart, lineContentEnd),
        targetUuid,
      )
    ) {
      return {
        start: tailStart + lineStart,
        end: tailStart + (nextNewline >= 0 ? nextNewline + 1 : tail.length),
        hasTerminator: nextNewline >= 0,
      }
    }

    // The needle belonged to a nested value on an unrelated line. Skip the
    // entire line so another occurrence on it cannot be mistaken for a key.
    searchFrom = lineStart - 1
  }

  return undefined
}

async function scanTranscriptTombstoneSpans(
  filePath: string,
  fileSize: number,
  targetUuid: UUID,
): Promise<TranscriptLineSpan[]> {
  const needle = `"uuid":"${targetUuid}"`
  const handle = await fsOpen(filePath, 'r')
  const spans: TranscriptLineSpan[] = []
  const buffer = Buffer.allocUnsafe(TRANSCRIPT_COPY_CHUNK_BYTES)
  let offset = 0
  let lineStart = 0
  let lineHasNeedle = false
  let needleCarry = ''

  const finishLine = async (contentEnd: number, hasTerminator: boolean) => {
    if (lineHasNeedle) {
      const lineBytes = await readTranscriptRange(handle, lineStart, contentEnd)
      if (transcriptLineHasUuid(lineBytes, targetUuid)) {
        spans.push({
          start: lineStart,
          end: hasTerminator ? contentEnd + 1 : contentEnd,
          hasTerminator,
        })
      }
    }
    lineStart = hasTerminator ? contentEnd + 1 : contentEnd
    lineHasNeedle = false
    needleCarry = ''
  }

  try {
    while (offset < fileSize) {
      const length = Math.min(buffer.length, fileSize - offset)
      const { bytesRead } = await handle.read(buffer, 0, length, offset)
      if (bytesRead === 0) {
        throw new Error('Transcript changed while scanning tombstone target')
      }

      let segmentStart = 0
      while (segmentStart < bytesRead) {
        const newline = buffer.indexOf(0x0a, segmentStart)
        const segmentEnd = newline >= 0 && newline < bytesRead ? newline : bytesRead
        // UUID needles are ASCII. Latin-1 maps each byte one-to-one so chunk
        // boundaries cannot corrupt the substring scan or alter copied bytes.
        const segmentText = buffer.toString('latin1', segmentStart, segmentEnd)
        const searchText = needleCarry + segmentText
        if (searchText.includes(needle)) lineHasNeedle = true
        needleCarry = searchText.slice(-(needle.length - 1))

        if (newline < 0 || newline >= bytesRead) break
        await finishLine(offset + newline, true)
        segmentStart = newline + 1
      }

      offset += bytesRead
    }

    if (lineStart < fileSize) await finishLine(fileSize, false)
    return spans
  } finally {
    await handle.close()
  }
}

function rangesExcludingSpans(
  fileSize: number,
  spans: TranscriptLineSpan[],
): TranscriptByteRange[] {
  const ranges: TranscriptByteRange[] = []
  let cursor = 0
  for (const span of spans) {
    if (cursor < span.start) ranges.push({ start: cursor, end: span.start })
    cursor = span.end
  }
  if (cursor < fileSize) ranges.push({ start: cursor, end: fileSize })
  return ranges
}

async function* streamTranscriptRanges(
  filePath: string,
  ranges: TranscriptByteRange[],
): AsyncGenerator<Uint8Array> {
  const handle = await fsOpen(filePath, 'r')
  const buffer = Buffer.allocUnsafe(TRANSCRIPT_COPY_CHUNK_BYTES)
  try {
    for (const range of ranges) {
      let position = range.start
      while (position < range.end) {
        const length = Math.min(buffer.length, range.end - position)
        const { bytesRead } = await handle.read(buffer, 0, length, position)
        if (bytesRead === 0) {
          throw new Error('Transcript changed while building replacement')
        }
        position += bytesRead
        yield buffer.subarray(0, bytesRead)
      }
    }
  } finally {
    await handle.close()
  }
}

async function finalTombstoneBoundary(
  filePath: string,
  span: TranscriptLineSpan,
): Promise<number> {
  if (span.hasTerminator || span.start === 0) return span.start

  const handle = await fsOpen(filePath, 'r')
  try {
    const separator = Buffer.allocUnsafe(2)
    const readStart = Math.max(0, span.start - separator.length)
    const { bytesRead } = await handle.read(
      separator,
      0,
      span.start - readStart,
      readStart,
    )
    const bytes = separator.subarray(0, bytesRead)
    if (bytes.at(-1) !== 0x0a) return span.start
    return bytes.at(-2) === 0x0d ? span.start - 2 : span.start - 1
  } finally {
    await handle.close()
  }
}

async function adjustFinalUnterminatedRemovalSpan(
  filePath: string,
  fileSize: number,
  spans: TranscriptLineSpan[],
): Promise<TranscriptLineSpan[]> {
  const finalSpan = spans.at(-1)
  if (
    !finalSpan ||
    finalSpan.end !== fileSize ||
    finalSpan.hasTerminator
  ) {
    return spans
  }

  const boundary = await finalTombstoneBoundary(filePath, finalSpan)
  if (boundary === finalSpan.start) return spans
  return [
    ...spans.slice(0, -1),
    { ...finalSpan, start: boundary },
  ]
}

async function truncateFinalTranscriptLine(
  filePath: string,
  span: TranscriptLineSpan,
  expectedSize: number,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted()
  const boundary = await finalTombstoneBoundary(filePath, span)
  const handle = await fsOpen(filePath, 'r+')
  try {
    if ((await handle.stat()).size !== expectedSize) {
      throw new Error('Transcript changed before final tombstone truncate')
    }
    signal?.throwIfAborted()
    await handle.truncate(boundary)
    await handle.datasync()
  } finally {
    await handle.close()
  }
}

async function* serializeTranscriptEntries(
  entries: Iterable<unknown>,
): AsyncGenerator<string> {
  for (const entry of entries) yield jsonStringify(entry) + '\n'
}

const SKIP_FIRST_PROMPT_PATTERN =
  /^(?:\s*<[a-z][\w-]*[\s>]|\[Request interrupted by user[^\]]*\])/

/**
 * Type guard to check if an entry is a transcript message.
 * Transcript messages include user, assistant, attachment, and system messages.
 * IMPORTANT: This is the single source of truth for what constitutes a transcript message.
 * loadTranscriptFile() uses this to determine which messages to load into the chain.
 *
 * Progress messages are NOT transcript messages. They are ephemeral UI state
 * and must not be persisted to the JSONL or participate in the parentUuid
 * chain. Including them caused chain forks that orphaned real conversation
 * messages on resume (see #14373, #23537).
 */
export function isTranscriptMessage(entry: Entry): entry is TranscriptMessage {
  return (
    entry.type === 'user' ||
    entry.type === 'assistant' ||
    entry.type === 'attachment' ||
    entry.type === 'system'
  )
}

/**
 * Entries that participate in the parentUuid chain. Used on the write path
 * (insertMessageChain, useLogMessages) to skip progress when assigning
 * parentUuid. Old transcripts with progress already in the chain are handled
 * by the progressBridge rewrite in loadTranscriptFile.
 */
export function isChainParticipant(m: Pick<Message, 'type'>): boolean {
  return m.type !== 'progress'
}

const LOCAL_COMMAND_TAGS = [
  COMMAND_NAME_TAG,
  LOCAL_COMMAND_STDOUT_TAG,
  LOCAL_COMMAND_STDERR_TAG,
  LOCAL_COMMAND_CAVEAT_TAG,
]

/**
 * True for a message that makes the session worth saving: a real prompt, tool
 * result or model reply. Local slash-command bookkeeping (`/clear`, `/exit`,
 * `/sessions` and their output) and synthetic replies are not, so a launch
 * that only runs commands leaves no transcript behind — no empty "/exit"
 * entry in /resume and no resume hint for it at exit.
 */
function startsConversation(message: Message): boolean {
  if (message.type === 'assistant') {
    return message.message.model !== SYNTHETIC_MODEL
  }
  if (message.type !== 'user' || message.isMeta) return false
  const content = message.message.content
  const blocks =
    typeof content === 'string' ? [{ type: 'text', text: content }] : content
  return blocks.some(
    block =>
      block.type !== 'text' ||
      !LOCAL_COMMAND_TAGS.some(tag => block.text.trimStart().startsWith(`<${tag}>`)),
  )
}

type LegacyProgressEntry = {
  type: 'progress'
  uuid: UUID
  parentUuid: UUID | null
}

/**
 * Progress entries in transcripts written before PR #24099. They are not
 * in the Entry type union anymore but still exist on disk with uuid and
 * parentUuid fields. loadTranscriptFile bridges the chain across them.
 */
function isLegacyProgressEntry(entry: unknown): entry is LegacyProgressEntry {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'type' in entry &&
    entry.type === 'progress' &&
    'uuid' in entry &&
    typeof entry.uuid === 'string'
  )
}

/**
 * High-frequency tool progress ticks (1/sec for Sleep, per-chunk for Bash).
 * These are UI-only: not sent to the API, not rendered after the tool
 * completes. Used by REPL.tsx to replace-in-place instead of appending, and
 * by loadTranscriptFile to skip legacy entries from old transcripts.
 */
const EPHEMERAL_PROGRESS_TYPES = new Set([
  'bash_progress',
  'powershell_progress',
  'mcp_progress',
  'waiting_for_task',
  ...(feature('PROACTIVE') || feature('KAIROS')
    ? (['sleep_progress'] as const)
    : []),
])
export function isEphemeralToolProgress(dataType: unknown): boolean {
  return typeof dataType === 'string' && EPHEMERAL_PROGRESS_TYPES.has(dataType)
}

export function getTranscriptPath(): string {
  // An established session keeps writing to its pinned transcript even
  // when the working directory moves — entering or exiting a worktree
  // changes originalCwd without changing the session — so the cached
  // pointer is the transcript actually receiving writes. Export it
  // instead of re-deriving a path under the new cwd that no file was
  // ever written to (consumers opening that path get ENOENT). No pointer
  // yet (fresh session) keeps the cwd-derived path. The pointer is
  // per-context-identity, so overlapping SDK sessions keep their own.
  const pinned = project?.sessionFile ?? null
  if (pinned !== null) return pinned
  const projectDir = getSessionProjectDir() ?? getProjectDir(getProjectRoot())
  return join(projectDir, `${getSessionId()}.jsonl`)
}

export function getTranscriptPathForSession(sessionId: string): string {
  // When asking for the CURRENT session's transcript, honor sessionProjectDir
  // the same way getTranscriptPath() does. Without this, hooks get a
  // transcript_path computed from originalCwd while the actual file was
  // written to sessionProjectDir (set by switchActiveSession on resume/branch)
  // — different directories, so the hook sees MISSING (gh-30217). CC-34
  // made sessionId + sessionProjectDir atomic precisely to prevent this
  // kind of drift; this function just wasn't updated to read both.
  //
  // For OTHER session IDs we can only guess via originalCwd — we don't
  // track a sessionId→projectDir map. Callers wanting a specific other
  // session's path should pass fullPath explicitly (most save* functions
  // already accept this).
  if (sessionId === getSessionId()) {
    return getTranscriptPath()
  }
  const projectDir = getProjectDir(getProjectRoot())
  return join(projectDir, `${sessionId}.jsonl`)
}

// 50 MB — session JSONL can grow to multiple GB (inc-3930). Callers that
// read the raw transcript must bail out above this threshold to avoid OOM.
export const MAX_TRANSCRIPT_READ_BYTES = 50 * 1024 * 1024

// In-memory map of agentId → subdirectory for grouping related subagent
// transcripts (e.g. workflow runs write to subagents/workflows/<runId>/).
// Populated before the agent runs; consulted by getAgentTranscriptPath.
const agentTranscriptSubdirs = new Map<string, string>()

export function setAgentTranscriptSubdir(
  agentId: string,
  subdir: string,
): void {
  agentTranscriptSubdirs.set(agentId, subdir)
}

export function clearAgentTranscriptSubdir(agentId: string): void {
  agentTranscriptSubdirs.delete(agentId)
}

export function getAgentTranscriptPath(agentId: AgentId): string {
  // Same sessionProjectDir consistency as getTranscriptPathForSession —
  // subagent transcripts live under the session dir, so if the session
  // transcript is at sessionProjectDir, subagent transcripts are too.
  const projectDir = getSessionProjectDir() ?? getProjectDir(getProjectRoot())
  const sessionId = getSessionId()
  const subdir = agentTranscriptSubdirs.get(agentId)
  const base = subdir
    ? join(projectDir, sessionId, 'subagents', subdir)
    : join(projectDir, sessionId, 'subagents')
  return join(base, `agent-${agentId}.jsonl`)
}

// Completion can retain a transcript submitted before /clear. Reuse that
// task's exact output link when no current-session transcript exists; do not
// search historical sessions. Metadata must follow the same selected file.
async function getAgentTranscriptReadPath(agentId: AgentId): Promise<string> {
  const currentPath = getAgentTranscriptPath(agentId)
  try {
    await stat(currentPath)
    return currentPath
  } catch (error) {
    if (getErrnoCode(error) !== 'ENOENT') throw error
  }
  const outputPath = getTaskOutputPath(agentId)
  try {
    const target = resolvePath(dirname(outputPath), await readlink(outputPath))
    const relativePath = relative(getProjectsDir(), target)
    const parts = relativePath.split(sep)
    // Accept only generated project/session/subagents paths for this agent.
    // Grouping directories and the resumed project override can be released
    // before this read. Require a destination recorded by this agent's producer.
    if (!isAbsolute(relativePath) && parts[0] !== '..' && parts.length >= 4 &&
      validateUuid(parts[1]) && parts[2] === 'subagents' &&
      parts.at(-1) === `agent-${agentId}.jsonl` &&
      getProject().sidechainProducerPaths.get(agentId)?.has(target)) return target
  } catch (error) {
    if (!isFsInaccessible(error) && getErrnoCode(error) !== 'EINVAL') throw error
  }
  return currentPath
}

function getAgentMetadataPath(agentId: AgentId): string {
  return getAgentTranscriptPath(agentId).replace(/\.jsonl$/, '.meta.json')
}

export type AgentMetadata = {
  agentType: string
  /** Worktree path if the agent was spawned with isolation: "worktree" */
  worktreePath?: string
  /** Explicit AgentTool cwd override for the agent's working directory.
   * Persisted even when a worktree exists so resume can fall back to the
   * child-repo directory after worktree cleanup (multi-repo parents). */
  cwd?: string
  /** Original task description from the AgentTool input. Persisted so a
   * resumed agent's notification can show the original description instead
   * of a placeholder. Optional — older metadata files lack this field. */
  description?: string
  /** Source of the agent definition (e.g. 'built-in', 'projectSettings').
   * Used on resume to verify the resolved definition matches the original. */
  source?: string
}

/**
 * Persist the agentType used to launch a subagent. Read by resume to
 * route correctly when subagent_type is omitted — without this, resuming
 * a fork silently degrades to general-purpose (4KB system prompt, no
 * inherited history). Sidecar file avoids JSONL schema changes.
 *
 * Also stores the worktreePath when the agent was spawned with worktree
 * isolation, enabling resume to restore the correct cwd.
 */
export async function writeAgentMetadata(
  agentId: AgentId,
  metadata: AgentMetadata,
): Promise<void> {
  const path = getAgentMetadataPath(agentId)
  await mkdir(dirname(path), { recursive: true })
  await replaceFileAtomic(path, JSON.stringify(metadata))
}

export async function readAgentMetadata(
  agentId: AgentId,
): Promise<AgentMetadata | null> {
  try {
    const path = (await getAgentTranscriptReadPath(agentId)).replace(/\.jsonl$/, '.meta.json')
    const raw = await readFile(path, 'utf-8')
    return JSON.parse(raw) as AgentMetadata
  } catch (e) {
    if (isFsInaccessible(e)) return null
    throw e
  }
}

export type RemoteAgentMetadata = {
  taskId: string
  remoteTaskType: string
  /** CCR session ID — used to fetch live status from the Sessions API on resume. */
  sessionId: string
  title: string
  command: string
  spawnedAt: number
  toolUseId?: string
  isLongRunning?: boolean
  isUltraplan?: boolean
  isRemoteReview?: boolean
  remoteTaskMetadata?: Record<string, unknown>
}

function getRemoteAgentsDir(): string {
  // Same sessionProjectDir fallback as getAgentTranscriptPath — the project
  // dir (containing the .jsonl), not the session dir, so sessionId is joined.
  const projectDir = getSessionProjectDir() ?? getProjectDir(getProjectRoot())
  return join(projectDir, getSessionId(), 'remote-agents')
}

function getRemoteAgentMetadataPath(taskId: string): string {
  return join(getRemoteAgentsDir(), `remote-agent-${taskId}.meta.json`)
}

/**
 * Persist metadata for a remote-agent task so it can be restored on session
 * resume. Per-task sidecar file (sibling dir to subagents/) survives
 * hydrateSessionFromRemote's .jsonl wipe; status is always fetched fresh
 * from CCR on restore — only identity is persisted locally.
 */
export async function writeRemoteAgentMetadata(
  taskId: string,
  metadata: RemoteAgentMetadata,
): Promise<void> {
  const path = getRemoteAgentMetadataPath(taskId)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(metadata))
}

export async function readRemoteAgentMetadata(
  taskId: string,
): Promise<RemoteAgentMetadata | null> {
  const path = getRemoteAgentMetadataPath(taskId)
  try {
    const raw = await readFile(path, 'utf-8')
    return JSON.parse(raw) as RemoteAgentMetadata
  } catch (e) {
    if (isFsInaccessible(e)) return null
    throw e
  }
}

export async function deleteRemoteAgentMetadata(taskId: string): Promise<void> {
  const path = getRemoteAgentMetadataPath(taskId)
  try {
    await unlink(path)
  } catch (e) {
    if (isFsInaccessible(e)) return
    throw e
  }
}

/**
 * Scan the remote-agents/ directory for all persisted metadata files.
 * Used by restoreRemoteAgentTasks to reconnect to still-running CCR sessions.
 */
export async function listRemoteAgentMetadata(): Promise<
  RemoteAgentMetadata[]
> {
  const dir = getRemoteAgentsDir()
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (e) {
    if (isFsInaccessible(e)) return []
    throw e
  }
  const results: RemoteAgentMetadata[] = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.meta.json')) continue
    try {
      const raw = await readFile(join(dir, entry.name), 'utf-8')
      results.push(JSON.parse(raw) as RemoteAgentMetadata)
    } catch (e) {
      // Skip unreadable or corrupt files — a partial write from a crashed
      // fire-and-forget persist shouldn't take down the whole restore.
      logForDebugging(
        `listRemoteAgentMetadata: skipping ${entry.name}: ${String(e)}`,
      )
    }
  }
  return results
}

export function sessionIdExists(sessionId: string): boolean {
  const projectDir = getProjectDir(getProjectRoot())
  const sessionFile = join(projectDir, `${sessionId}.jsonl`)
  const fs = getFsImplementation()
  try {
    fs.statSync(sessionFile)
    return true
  } catch {
    return false
  }
}

// exported for testing
export function getNodeEnv(): string {
  return process.env.NODE_ENV || 'development'
}

// exported for testing
export function getUserType(): string {
  return process.env.USER_TYPE || 'external'
}

function getEntrypoint(): string | undefined {
  return process.env.OPENCLAUDE_ENTRYPOINT
}

export function isCustomTitleEnabled(): boolean {
  return true
}

// Memoized: called 12+ times per turn via hooks.ts createBaseHookInput
// (PostToolUse path, 5×/turn) + various save* functions. Input is a cwd
// string; homedir/env/regex are all session-invariant so the result is
// stable for a given input. Worktree switches just change the key — no
// cache clear needed.
export const getProjectDir = memoize((projectDir: string): string => {
  return join(getProjectsDir(), sanitizePath(projectDir))
})

let project: Project | null = null
let cleanupRegistered = false
/** Held so the subscription can be given up again — see resetProjectForTesting. */
let unsubscribeSessionSwitch: (() => void) | null = null
/**
 * The session the last switch anywhere in this process moved to, and the
 * project directory it was resolved under.
 *
 * Raised in review. `switchSession(id, projectDir)` sets BOTH, and emits only
 * the id — so a switch that keeps the id and changes the directory would slip
 * past an id-only guard and leave the pointer aimed at the old directory's
 * file. The SDK does exactly that: `v2.ts` switches before every turn with
 * the session's own `_sessionProjectDir`, and `query.ts` with the resolved
 * transcript dir.
 */
let pointerSessionId: string | null = null
let pointerProjectDir: string | null = null

/**
 * Follow switchSession with the file pointer.
 *
 * `Project.sessionFile` is resolved once and cached per SDK context (see
 * the accessor on Project: one entry per session id + project directory
 * (+ cwd in SDK contexts), so overlapping sessions cannot share a
 * pointer). Every CLI path
 * that changes the active session resets it by hand immediately
 * afterwards — sessionRestore.ts, /clear, print.ts all call
 * resetSessionFilePointer right after switchSession, and its own docstring
 * says that is when to call it.
 *
 * The v2 SDK does not, because it cannot: `unstable_v2_createSession` hands
 * back a session object and the switch happens inside sendMessage, with no
 * moment the embedder could hook. So a second session created in one process
 * went on writing into the FIRST session's file. Its records carried its own
 * sessionId, so nothing looked wrong until something tried to resume it:
 * `resolveSessionFilePath` found no file, the resume came back with zero
 * prior messages, and the conversation was gone.
 *
 * Measured in an embedder (2026-09-30): one project directory, one .jsonl,
 * and inside it three sessions' records — 3979, 917 and 348 — while two of
 * the three had no file of their own. An interrupt resumed the newest and
 * silently started from nothing.
 *
 * Only on a real change: v2 calls switchSession before EVERY turn with the id
 * it already has, and resetting the pointer each time would drop buffered
 * entries and re-resolve the same path for nothing. "The same" means both the
 * id and the project directory, because both decide the path — and it must
 * hold for this context AND for the process: the switch is a no-op only when
 * the switching context's own outgoing identity matches the incoming one
 * (its deferred startup selections have nowhere to migrate from) and the
 * last switch anywhere already moved to the same identity. Either
 * comparison alone is wrong: a process-wide last-switch check suppresses a
 * second context's real switch to the same id (two overlapping sessions can
 * share an id in different directories, and the second one's deferred
 * startup selections still need carrying), while a per-context check alone
 * misses a fresh context constructed with the target identity already in
 * place — its outgoing identity then reads as the incoming one even though
 * the session really moved (e.g. the same id in another directory).
 */
function followSessionSwitches(): void {
  if (unsubscribeSessionSwitch) return
  pointerSessionId = getSessionId()
  pointerProjectDir = getSessionProjectDir()
  unsubscribeSessionSwitch = onSessionSwitch((sessionId, previous) => {
    // The signal carries the incoming id and the outgoing identity; read
    // the directory rather than receiving it: switchSession has already
    // set it by the time it emits.
    const projectDir = getSessionProjectDir()
    // A no-op switch for this context: the id and directory are the ones
    // it already had, so there is nothing to carry across — and the last
    // switch anywhere already moved here. `switchSession` sets BOTH, so a
    // switch that keeps the id and changes the directory is a real change:
    // the SDK does exactly that (v2.ts switches before every turn with
    // the session's own `_sessionProjectDir`, query.ts with the resolved
    // transcript dir) and the pointer must follow it.
    if (
      sessionId === previous.sessionId &&
      projectDir === previous.sessionProjectDir &&
      sessionId === pointerSessionId &&
      projectDir === pointerProjectDir
    )
      return
    pointerSessionId = sessionId
    pointerProjectDir = projectDir
    // The outgoing identity is this context's key before the switch:
    // the only correct source for the deferred startup selections
    // migrateStartupMetadata carries across. A global "last written"
    // key would point at whichever overlapping session wrote last.
    // The key is the context-aware one (see sessionFileKeyForIdentity):
    // the CLI's global context omits the cwd, so a switch made while
    // inside a worktree still reports the established identity.
    const previousKey = getProject().sessionFileKeyForIdentity(
      previous.sessionId,
      previous.sessionProjectDir,
    )
    // Lazily re-resolved from the new session id on the next write. An
    // existing file is appended to, not replaced — a resume lands back in the
    // conversation it came from.
    project?.resetSessionFile(previousKey)
  })
}

function getProject(): Project {
  if (!project) {
    project = new Project()
    followSessionSwitches()

    // Register flush as a cleanup handler (only once)
    if (!cleanupRegistered) {
      registerCleanup(async () => {
        // Flush queued writes first, then re-append session metadata
        // (customTitle, tag) so they always appear in the last 64KB tail
        // window. readLiteMetadata only reads the tail to extract these
        // fields — if enough messages are appended after a /rename, the
        // custom-title entry gets pushed outside the window and --resume
        // shows the auto-generated firstPrompt instead.
        await project?.flush()
        try {
          project?.reAppendSessionMetadataOnShutdown()
        } catch {
          // Best-effort — don't let metadata re-append crash the cleanup
        }

        try {
          const { resetAllReplayIndexBuilders } = await import('src/bootstrap/state.js')
          const replayBuilders = resetAllReplayIndexBuilders()
          if (!shouldSkipSessionPersistence()) {
            const { writeReplayIndex } = await import('./replayIndex.js')
            for (const { sessionId, builder, projectDir } of replayBuilders) {
              const transcriptPath = projectDir
                ? join(projectDir, `${sessionId}.jsonl`)
                : getTranscriptPathForSession(sessionId)
              const index = builder.build(sessionId)
              await writeReplayIndex(sessionId, transcriptPath, index)
            }
          }
        } catch {
          // Best-effort — don't let replay index cleanup crash shutdown
        }
      })
      cleanupRegistered = true
    }
  }
  return project
}

/**
 * Reset the Project singleton's flush state for testing.
 * This ensures tests don't interfere with each other via shared counter state.
 */
export function resetProjectFlushStateForTesting(): void {
  project?._resetFlushState()
}

/**
 * Reset the entire Project singleton for testing.
 * This ensures tests with different CLAUDE_CONFIG_DIR values
 * don't share stale sessionFile paths.
 */
export function resetProjectForTesting(): void {
  project = null
  // Give up the switch subscription with the singleton it resets.
  //
  // Raised in review. `resetStateForTests()` calls `sessionSwitched.clear()`,
  // which drops every listener at once. A module that merely remembered "I am
  // subscribed" would then believe it was still following switches while its
  // listener was gone, and since test files share one bun process that
  // silently stops pointer-following for every test that runs afterwards —
  // failing the switch tests in a full-suite run and nowhere else.
  //
  // Unsubscribing and forgetting lets the next getProject() register afresh. A
  // stale unsubscribe against an already-cleared signal is a no-op, so this
  // heals the resetStateForTests() case as well as its own.
  unsubscribeSessionSwitch?.()
  unsubscribeSessionSwitch = null
  pointerSessionId = null
  pointerProjectDir = null
}

export function setSessionFileForTesting(path: string): void {
  getProject().sessionFile = path
}

/**
 * The cached transcript file pointer for the current session context,
 * for testing. Proves a deletion marked while the existence check was in
 * flight does not resurrect the pointer for the deleted transcript.
 */
export function getSessionFileForTesting(): string | null {
  return getProject().sessionFile
}

/**
 * Size of the per-context transcript caches (paths + metadata) for testing.
 * Proves the bound: creating more sessions than MAX_SESSION_CACHE_ENTRIES
 * must not grow the caches past it.
 */
export function getSessionTranscriptCacheSizeForTesting(): number {
  return getProject()._sessionTranscriptCacheSize()
}

/**
 * Number of dropped-metadata snapshots awaiting restore, for testing.
 * Proves the bound on the other side: a successful deletion must discard
 * its snapshot instead of retaining it until the path is recycled.
 */
export function getDroppedSessionMetadataSizeForTesting(): number {
  return getProject()._droppedSessionMetadataSize()
}

/**
 * Number of started-session identities retained, for testing. Proves the
 * bound on the third retained state (see startedSessionKeys): creating
 * more sessions than MAX_SESSION_CACHE_ENTRIES must not grow it past the
 * bound, and deleting a transcript must release its identity.
 */
export function getStartedSessionKeysSizeForTesting(): number {
  return getProject()._startedSessionKeysSize()
}

type InternalEventWriter = (
  eventType: string,
  payload: Record<string, unknown>,
  options?: { isCompaction?: boolean; agentId?: string },
) => Promise<void>

/**
 * Register a CCR v2 internal event writer for transcript persistence.
 * When set, transcript messages are written as internal worker events
 * instead of going through v1 Session Ingress.
 */
export function setInternalEventWriter(writer: InternalEventWriter): void {
  getProject().setInternalEventWriter(writer)
}

type InternalEventReader = () => Promise<
  { payload: Record<string, unknown>; agent_id?: string }[] | null
>

/**
 * Register a CCR v2 internal event reader for session resume.
 * When set, hydrateFromCCRv2InternalEvents() can fetch foreground and
 * subagent internal events to reconstruct conversation state on reconnection.
 */
export function setInternalEventReader(
  reader: InternalEventReader,
  subagentReader: InternalEventReader,
): void {
  getProject().setInternalEventReader(reader)
  getProject().setInternalSubagentEventReader(subagentReader)
}

/**
 * Set the remote ingress URL on the current Project for testing.
 * This simulates what hydrateRemoteSession does in production.
 */
export function setRemoteIngressUrlForTesting(url: string): void {
  getProject().setRemoteIngressUrl(url)
}

const REMOTE_FLUSH_INTERVAL_MS = 10

type SidechainDestination = { path: string; sessionId: UUID }

/**
 * Session metadata cached for the session active in the current context
 * only — title, tag, agent, mode, worktree, PR link, goal, branch.
 *
 * `Project` is a process-wide singleton, but the session it appends for
 * is context-scoped (`bootstrap/state.ts`), so these caches must be
 * scoped to the same identity as `sessionFile` (see `sessionFileKey`).
 * They were plain process-wide fields: one session's switch cleared
 * another session's cached title (via `resetSessionFile` →
 * `clearSessionMetadata`), and the other session's
 * `reAppendSessionMetadata` then wrote the first session's tag into its
 * own transcript whenever its own tail held no tag — the same bug class
 * as #2267, one layer up. Scoping them per context keeps a switch or
 * reset in one context from touching another's metadata.
 */
type SessionMetadata = {
  tag?: string
  title?: string
  agentName?: string
  agentColor?: string
  lastPrompt?: string
  agentSetting?: string
  mode?: 'coordinator' | 'normal'
  codeMode?: boolean
  // Tri-state: absent = never touched (don't write), null = exited worktree,
  // object = currently in worktree. reAppendSessionMetadata writes null so
  // --resume knows the session exited (vs. crashed while inside).
  worktree?: PersistedWorktreeSession | null
  prNumber?: number
  prUrl?: string
  prRepository?: string
  goal?: GoalStateEntry['goal']
  /**
   * Monotonic sequence of the last goal write cached under this key.
   * Set alongside `goal` (see currentSessionGoal) and cleared with it, so
   * the two always travel as a pair — including through
   * mergeSessionMetadata. Lets shutdown reconcile alias entries for one
   * transcript last-writer-wins (see reconcileAliasMetadata): the caches
   * carry no timestamps, so without it a stale active goal from an
   * earlier alias cannot be told apart from a later clear.
   */
  goalSeq?: number
  /**
   * Monotonic sequence of the last worktree write cached under this key.
   * Set alongside `worktree` (see currentSessionWorktree) and cleared
   * with it, so the two always travel as a pair — including through
   * mergeSessionMetadata. Lets shutdown reconcile alias entries for one
   * transcript last-writer-wins (see reconcileAliasMetadata): the caches
   * carry no timestamps, so without it a stale worktree object from an
   * earlier alias cannot be told apart from a later exit (null) — and
   * the merge would follow sessionFiles order instead of write order,
   * resurrecting the worktree after the exit.
   */
  worktreeSeq?: number
  branch?: SessionBranchEntry
}

/**
 * Merge a saved metadata snapshot with a newer live entry for the same
 * session. The live entry's defined fields win — a concurrent update is
 * fresher — and the saved entry fills in the fields the live one lacks
 * (a title/tag cached before the entry was recreated). `undefined` never
 * clobbers a saved field: setSessionMetadataField deletes a field instead
 * of storing undefined. `null` is a real value (worktree: exited) and wins
 * like any other defined field.
 */
function mergeSessionMetadata(
  saved: SessionMetadata,
  current: SessionMetadata,
): SessionMetadata {
  const merged: SessionMetadata = { ...saved }
  for (const field of Object.keys(current) as Array<keyof SessionMetadata>) {
    const value = current[field]
    if (value !== undefined) merged[field] = value as never
  }
  return merged
}

/**
 * Identity of the transcript `getTranscriptPath()` derives for one
 * session: the session id, the project directory, and the cwd it falls
 * back to. All three are context-scoped, so two overlapping SDK
 * sessions — and the same id resumed in two directories — never share
 * a cache entry. The same triple always derives the same path, so a
 * missed reset (e.g. the same-id switch v2 makes before every turn)
 * can only reuse the correct path.
 *
 * This is the SDK form of the key. The CLI's global context omits the
 * cwd (see `Project.sessionFileKeyForIdentity`): its cwd is mutable
 * within one conversation, so keying on it would hide an established
 * pointer and its metadata behind a worktree cwd change (#2489).
 */
function sessionFileKeyFor(
  sessionId: SessionId,
  projectDir: string | null,
  cwd: string,
): string {
  return `${sessionId}\0${projectDir ?? ''}\0${cwd}`
}

/**
 * Split a cache key back into its identity components: session id,
 * project directory (null when the key carries none), and — for SDK
 * keys — the destination cwd (null for global keys, which carry none).
 */
function splitSessionFileKey(key: string): {
  sessionId: string
  projectDir: string | null
  cwd: string | null
} {
  const parts = key.split('\0')
  return {
    sessionId: parts[0] ?? '',
    projectDir: parts[1] ? parts[1] : null,
    cwd: parts[2] ?? null,
  }
}

class Project {
  // Minimal cache for current session only (not all sessions) — one entry
  // per context identity (see sessionFileKey), never shared across sessions.
  private sessionMetadata = new Map<string, SessionMetadata>()

  /** Metadata for the session active in the current context, if any. */
  private metadataForRead(): SessionMetadata | undefined {
    const key = this.sessionFileKey()
    const entry = this.sessionMetadata.get(key)
    if (entry) {
      // Touch so the bounded cache evicts least-recently-used entries first.
      this.sessionMetadata.delete(key)
      this.sessionMetadata.set(key, entry)
    }
    return entry
  }

  /**
   * True when the current context's session has an established transcript
   * on disk even though its cached pointer was evicted (see
   * restoreEvictedSessionFile): the file's existence is the same
   * established-start evidence the pointer is. A deleted mark means the
   * transcript is being removed, so it does not count.
   */
  private hasEstablishedTranscript(): boolean {
    const transcriptPath = resolvePath(getTranscriptPath())
    return (
      !this.isDeletedSessionFile(transcriptPath) &&
      existsSync(transcriptPath)
    )
  }

  /** Metadata for the session active in the current context, creating it. */
  private metadataForWrite(): SessionMetadata {
    const key = this.sessionFileKey()
    let entry = this.sessionMetadata.get(key)
    if (entry) {
      this.sessionMetadata.delete(key)
    } else {
      entry = {}
    }
    this.sessionMetadata.set(key, entry)
    // A metadata write for an identity with an established pointer is a
    // live session re-caching after eviction: boundSessionCaches evicted
    // its started identity with the metadata, so re-mark it — otherwise
    // a later switch would treat it as provisional and migrate these
    // fields into the next session. The pointer itself may have been
    // evicted too; an existing transcript on disk is the same evidence
    // of an established session, so re-mark then as well. A provisional
    // identity has neither a pointer nor a transcript, so deferred
    // startup selections still migrate. The disk check runs only when
    // the pointer is gone, so the common path pays no extra stat.
    if (this.sessionFiles.has(key) || this.hasEstablishedTranscript()) {
      this.markSessionStarted(key)
    }
    this.boundSessionCaches()
    return entry
  }

  /**
   * Move deferred startup selections (title, agent setting, worktree)
   * cached under a previous session identity into the current context's
   * entry.
   *
   * They are cached before --continue/--resume chooses a transcript,
   * under the startup session's identity; the switch (or regenerate)
   * that picks the resumed session changes the key, so without this
   * carry `resetSessionFile`'s startup preservation below would read an
   * empty entry and drop them. `previousKey` is the outgoing identity
   * the switch itself reports (see onSessionSwitch): under overlap it
   * is the only correct source — a global "last written" key would
   * point at whichever overlapping session wrote last, and moving from
   * it would steal that session's title. Only before this context's
   * session has started: once a session is established its metadata
   * belongs to it and must never migrate to another session. The source
   * must be a key whose session has not started either: without that,
   * a switch away from a live session would move its title/agent/
   * worktree into the new one — and delete them from its own entry,
   * since this is a move. Null when the reset follows no switch
   * (explicit reset, deletion): there is nothing to carry.
   */
  private migrateStartupMetadata(previousKey: string | null): void {
    if (this.hasStartedSessionInCurrentContext()) return
    const currentKey = this.sessionFileKey()
    if (previousKey === null || previousKey === currentKey) return
    if (this.startedSessionKeys.has(previousKey)) return
    const previous = this.sessionMetadata.get(previousKey)
    if (!previous) return
    const current = this.metadataForWrite()
    // Fill only fields this context does not already have; a value cached
    // under this identity already is the newer word for it.
    if (current.title === undefined && previous.title !== undefined) {
      current.title = previous.title
    }
    if (
      current.agentSetting === undefined &&
      previous.agentSetting !== undefined
    ) {
      current.agentSetting = previous.agentSetting
    }
    if (current.worktree === undefined && previous.worktree !== undefined) {
      current.worktree = previous.worktree
      if (previous.worktreeSeq !== undefined) {
        current.worktreeSeq = previous.worktreeSeq
      }
    }
    // Move, don't copy: the selections now belong to the resumed session.
    delete previous.title
    delete previous.agentSetting
    delete previous.worktree
    delete previous.worktreeSeq
    if (Object.keys(previous).length === 0) {
      this.sessionMetadata.delete(previousKey)
    }
  }

  private setSessionMetadataField<K extends keyof SessionMetadata>(
    field: K,
    value: SessionMetadata[K] | undefined,
  ): void {
    if (value === undefined) {
      const key = this.sessionFileKey()
      const entry = this.sessionMetadata.get(key)
      if (!entry) return
      delete entry[field]
      if (Object.keys(entry).length === 0) this.sessionMetadata.delete(key)
      return
    }
    this.metadataForWrite()[field] = value
  }

  /** Metadata entry for an explicit cache key, without creating it. */
  private metadataEntryForKey(key: string): SessionMetadata | undefined {
    const entry = this.sessionMetadata.get(key)
    if (entry) {
      // Touch so the bounded cache evicts least-recently-used entries first.
      this.sessionMetadata.delete(key)
      this.sessionMetadata.set(key, entry)
    }
    return entry
  }

  /**
   * Metadata entry for an explicit cache key, creating it. Mirrors
   * metadataForWrite: an identity with an established pointer or an
   * existing transcript is a live session re-caching after eviction, so
   * it is re-marked started.
   */
  private metadataForWriteForKey(key: string): SessionMetadata {
    let entry = this.sessionMetadata.get(key)
    if (entry) {
      this.sessionMetadata.delete(key)
    } else {
      entry = {}
    }
    this.sessionMetadata.set(key, entry)
    const transcriptPath = this.transcriptPathForKey(key)
    if (
      this.sessionFiles.has(key) ||
      (!this.isDeletedSessionFile(transcriptPath) &&
        existsSync(transcriptPath))
    ) {
      this.markSessionStarted(key)
    }
    this.boundSessionCaches()
    return entry
  }

  /** Set one metadata field under an explicit cache key. */
  private setSessionMetadataFieldForKey<K extends keyof SessionMetadata>(
    key: string,
    field: K,
    value: SessionMetadata[K] | undefined,
  ): void {
    if (value === undefined) {
      const entry = this.sessionMetadata.get(key)
      if (!entry) return
      delete entry[field]
      if (Object.keys(entry).length === 0) this.sessionMetadata.delete(key)
      return
    }
    this.metadataForWriteForKey(key)[field] = value
  }

  get currentSessionTag(): string | undefined {
    return this.metadataForRead()?.tag
  }
  set currentSessionTag(tag: string | undefined) {
    this.setSessionMetadataField('tag', tag)
  }
  get currentSessionTitle(): string | undefined {
    return this.metadataForRead()?.title
  }
  set currentSessionTitle(title: string | undefined) {
    this.setSessionMetadataField('title', title)
  }
  get currentSessionAgentName(): string | undefined {
    return this.metadataForRead()?.agentName
  }
  set currentSessionAgentName(agentName: string | undefined) {
    this.setSessionMetadataField('agentName', agentName)
  }
  get currentSessionAgentColor(): string | undefined {
    return this.metadataForRead()?.agentColor
  }
  set currentSessionAgentColor(agentColor: string | undefined) {
    this.setSessionMetadataField('agentColor', agentColor)
  }
  get currentSessionLastPrompt(): string | undefined {
    return this.metadataForRead()?.lastPrompt
  }
  set currentSessionLastPrompt(lastPrompt: string | undefined) {
    this.setSessionMetadataField('lastPrompt', lastPrompt)
  }
  get currentSessionAgentSetting(): string | undefined {
    return this.metadataForRead()?.agentSetting
  }
  set currentSessionAgentSetting(agentSetting: string | undefined) {
    this.setSessionMetadataField('agentSetting', agentSetting)
  }
  get currentSessionMode(): 'coordinator' | 'normal' | undefined {
    return this.metadataForRead()?.mode
  }
  set currentSessionMode(mode: 'coordinator' | 'normal' | undefined) {
    this.setSessionMetadataField('mode', mode)
  }
  get currentSessionCodeMode(): boolean | undefined {
    return this.metadataForRead()?.codeMode
  }
  set currentSessionCodeMode(codeMode: boolean | undefined) {
    this.setSessionMetadataField('codeMode', codeMode)
  }
  get currentSessionWorktree(): PersistedWorktreeSession | null | undefined {
    return this.metadataForRead()?.worktree
  }
  set currentSessionWorktree(
    worktree: PersistedWorktreeSession | null | undefined,
  ) {
    this.setSessionMetadataField('worktree', worktree)
    // Order stamp for the worktree write (see `worktreeSeq`): an exit
    // (null) is a real value and gets a stamp like any other write;
    // deleting the field (undefined) drops its stamp with it, so a stale
    // sequence can never outrank a live worktree state in
    // reconcileAliasMetadata.
    const entry = this.sessionMetadata.get(this.sessionFileKey())
    if (!entry) return
    if (worktree === undefined) delete entry.worktreeSeq
    else entry.worktreeSeq = ++this.worktreeWriteSeq
  }
  get currentSessionPrNumber(): number | undefined {
    return this.metadataForRead()?.prNumber
  }
  set currentSessionPrNumber(prNumber: number | undefined) {
    this.setSessionMetadataField('prNumber', prNumber)
  }
  get currentSessionPrUrl(): string | undefined {
    return this.metadataForRead()?.prUrl
  }
  set currentSessionPrUrl(prUrl: string | undefined) {
    this.setSessionMetadataField('prUrl', prUrl)
  }
  get currentSessionPrRepository(): string | undefined {
    return this.metadataForRead()?.prRepository
  }
  set currentSessionPrRepository(prRepository: string | undefined) {
    this.setSessionMetadataField('prRepository', prRepository)
  }
  get currentSessionGoal(): GoalStateEntry['goal'] | undefined {
    return this.metadataForRead()?.goal
  }
  set currentSessionGoal(goal: GoalStateEntry['goal'] | undefined) {
    this.setSessionMetadataField('goal', goal)
    // Order stamp for the goal write (see `goalSeq`): a clear (null) is a
    // real value and gets a stamp like any other write; deleting the field
    // (undefined) drops its stamp with it, so a stale sequence can never
    // outrank a live goal in reconcileAliasMetadata.
    const entry = this.sessionMetadata.get(this.sessionFileKey())
    if (!entry) return
    if (goal === undefined) delete entry.goalSeq
    else entry.goalSeq = ++this.goalWriteSeq
  }
  get currentSessionBranch(): SessionBranchEntry | undefined {
    return this.metadataForRead()?.branch
  }
  set currentSessionBranch(branch: SessionBranchEntry | undefined) {
    this.setSessionMetadataField('branch', branch)
  }

  /**
   * Cached transcript path for the session active in the current context.
   *
   * `Project` is a process-wide singleton, but the session it appends for
   * is context-scoped: each SDK session runs its turns inside its own
   * `AsyncLocalStorage` context (`bootstrap/state.ts`), and two sessions
   * can overlap in one process. A single cached pointer let one session's
   * switch resolve the pointer to its own file and the other session's
   * in-flight append follow it — the `isCurrentSession` check still
   * passed, because the id really is that session's in its own context —
   * so records landed in the wrong transcript (#2267).
   *
   * The pointer is therefore cached per context identity (see
   * `sessionFileKey`), not per process: a switch or reset in one context
   * only ever touches that context's entry, and an in-flight turn keeps
   * resolving to its own file. Reads and writes go through this accessor
   * so every existing call site becomes context-scoped with no other
   * change; the CLI's process-global session is just the context with no
   * SDK store, so its behavior is unchanged.
   */
  get sessionFile(): string | null {
    const key = this.sessionFileKey()
    const path = this.sessionFiles.get(key)
    if (path === undefined) return null
    // Touch so the bounded cache evicts least-recently-used entries first.
    this.sessionFiles.delete(key)
    this.sessionFiles.set(key, path)
    return path
  }

  set sessionFile(path: string | null) {
    this.setSessionFileForKey(this.sessionFileKey(), path)
  }

  /**
   * Set the cached transcript path under an explicit cache key, for
   * callers that captured the identity before an await (see appendEntry):
   * the ambient key after the await may name a different session.
   */
  private setSessionFileForKey(key: string, path: string | null): void {
    if (path === null) {
      this.sessionFiles.delete(key)
    } else {
      this.sessionFiles.delete(key)
      this.sessionFiles.set(key, path)
      this.boundSessionCaches()
    }
  }

  // One cached path per context identity. Entries are dropped with their
  // context's reset and with the singleton (resetProjectForTesting) — but
  // a closed SDK session gets neither: neither v2 nor query close() touches
  // sessionStorage, so without a bound the map would keep one entry per
  // session a long-running host ever materialized. Cap both per-context
  // caches (paths + metadata, same identity) and evict least-recently-used
  // entries; eviction is safe because a path is always re-derived from
  // its context identity (getTranscriptPath) and title/tag refresh from
  // the transcript tail on re-append.
  private sessionFiles = new Map<string, string>()

  // First key computed per SDK context object, per base identity
  // (session id + project directory). Pins an established SDK
  // destination across the Enter/ExitWorktree cwd changes of its own
  // turn (see sessionFileKeyForIdentity); the WeakMap releases the memo
  // with the context, so it retains nothing past the turn (#2489).
  private sdkSessionFileKeyMemo = new WeakMap<object, Map<string, string>>()

  // Monotonic counter stamping goal writes (see `goalSeq` on
  // SessionMetadata). Process-wide: only the relative order of writes
  // in this process matters for alias reconciliation at shutdown.
  private goalWriteSeq = 0

  // Monotonic counter stamping worktree writes (see `worktreeSeq` on
  // SessionMetadata). Same rule as goalWriteSeq: only the relative
  // order of writes in this process matters.
  private worktreeWriteSeq = 0

  // Bound for the per-context transcript caches, matching the LRU default
  // in conversationCache. Far above any realistic count of overlapping
  // live sessions; eviction only ever drops long-idle contexts.
  private readonly MAX_SESSION_CACHE_ENTRIES = 100

  /** Evict least-recently-used entries past the bound, from all three caches. */
  private boundSessionCaches(): void {
    while (this.sessionFiles.size > this.MAX_SESSION_CACHE_ENTRIES) {
      const oldest = this.sessionFiles.keys().next().value
      if (oldest === undefined) return
      this.sessionFiles.delete(oldest)
      this.sessionMetadata.delete(oldest)
    }
    while (this.sessionMetadata.size > this.MAX_SESSION_CACHE_ENTRIES) {
      const oldest = this.sessionMetadata.keys().next().value
      if (oldest === undefined) return
      this.sessionMetadata.delete(oldest)
      this.sessionFiles.delete(oldest)
      // The started guard protects this entry's metadata from migrating;
      // dropping the guard without the metadata would let a later switch
      // move it into another session, so they are evicted together.
      this.startedSessionKeys.delete(oldest)
    }
    while (this.startedSessionKeys.size > this.MAX_SESSION_CACHE_ENTRIES) {
      const oldest = this.startedSessionKeys.keys().next().value
      if (oldest === undefined) return
      this.startedSessionKeys.delete(oldest)
      // Same pairing in the other direction: the guard and the metadata
      // it protects are evicted together, so an evicted identity can
      // never migrate fields it still has cached.
      this.sessionMetadata.delete(oldest)
    }
  }

  /** @internal Size of the per-context transcript caches, for testing. */
  _sessionTranscriptCacheSize(): number {
    return Math.max(
      this.sessionFiles.size,
      this.sessionMetadata.size,
      this.startedSessionKeys.size,
    )
  }

  /** @internal Number of dropped metadata snapshots awaiting restore, for testing. */
  _droppedSessionMetadataSize(): number {
    return this.droppedSessionMetadata.size
  }

  /** @internal Number of started-session identities retained, for testing. */
  _startedSessionKeysSize(): number {
    return this.startedSessionKeys.size
  }

  /**
   * Cache key for a session identity as the current context sees it.
   *
   * In the CLI's global context the key is the session id + project
   * directory only: the CLI is one conversation at a time, and its cwd
   * moves — EnterWorktreeTool, resume's worktree restore — without
   * changing the session, so keying on the cwd hides an established
   * pointer and its metadata behind the new cwd and splits the
   * conversation across two transcripts (#2489). A fresh session still
   * derives its path from the current cwd at materialization; only an
   * established identity is pinned to its session + project directory.
   *
   * In an SDK context the key keeps the cwd: two sessions may share an
   * id with no project directory in different working directories, and
   * those are genuinely separate destinations. An SDK session's cwd is
   * stable for its life (a fresh context per turn, from the session's
   * own cwd), so it never hides an established pointer the way the
   * CLI's does.
   */
  sessionFileKeyForIdentity(
    sessionId: SessionId,
    projectDir: string | null,
  ): string {
    const ctx = getSdkContext()
    if (ctx === undefined) {
      return `${sessionId}\0${projectDir ?? ''}`
    }
    // The SDK context object identifies one turn of one session, and its
    // originalCwd is mutable within that turn: EnterWorktreeTool changes
    // it without changing the session. The first key computed in the turn
    // pins the destination; later computations in the same turn keep it,
    // so an established pointer and its metadata stay reachable across
    // Enter/ExitWorktree. A fresh context (a new turn, or a different
    // session) derives afresh, so genuinely different same-id SDK
    // destinations in different cwds keep their own keys (#2489).
    const base = `${sessionId}\0${projectDir ?? ''}`
    let memo = this.sdkSessionFileKeyMemo.get(ctx)
    if (!memo) {
      memo = new Map()
      this.sdkSessionFileKeyMemo.set(ctx, memo)
    }
    const pinned = memo.get(base)
    if (pinned !== undefined) return pinned
    const key = sessionFileKeyFor(sessionId, projectDir, getOriginalCwd())
    memo.set(base, key)
    return key
  }

  /**
   * Transcript path a cache key names: the same derivation
   * getTranscriptPath() uses, with the key's own cwd instead of the live
   * one, so a key still names its transcript after the cwd moved.
   */
  private transcriptPathForKey(key: string): string {
    const { sessionId, projectDir, cwd } = splitSessionFileKey(key)
    return join(
      projectDir ?? getProjectDir(cwd ?? getOriginalCwd()),
      `${sessionId}.jsonl`,
    )
  }

  /** Identity of the transcript `getTranscriptPath()` derives in this context (see sessionFileKeyForIdentity). */
  private sessionFileKey(): string {
    return this.sessionFileKeyForIdentity(
      getSessionId(),
      getSessionProjectDir(),
    )
  }
  // Which context identities have started a session in this process: a
  // key joins when its session materializes, or when a reset moves away
  // from its established pointer. Per key, not per process — one
  // overlapping SDK session materializing must not make a second
  // context's deferred startup selections look already started (see
  // migrateStartupMetadata). A conversation can start without a file
  // when persistence is disabled.
  //
  // A Map, not a Set, so the started state shares the caches' LRU bound
  // (see boundSessionCaches): closing sessions, deleting transcripts,
  // and evicting caches release keys instead of retaining one per
  // session a long-running host ever materialized (#2489).
  private startedSessionKeys = new Map<string, true>()

  /** True when the session for the current context has started. */
  private hasStartedSessionInCurrentContext(): boolean {
    const key = this.sessionFileKey()
    if (!this.startedSessionKeys.has(key)) return false
    // Touch so the bounded cache evicts least-recently-used entries first.
    this.startedSessionKeys.delete(key)
    this.startedSessionKeys.set(key, true)
    return true
  }

  /**
   * Mark one session identity started, refreshing its recency in the
   * bounded started-state cache (see boundSessionCaches).
   */
  private markSessionStarted(key: string): void {
    this.startedSessionKeys.delete(key)
    this.startedSessionKeys.set(key, true)
    this.boundSessionCaches()
  }

  /**
   * Mark the session for the current context as started.
   *
   * Adopting a resumed transcript binds its pointer without recording a
   * conversation message, so without this the session still looks
   * unstarted: a later switch would treat it as a provisional identity
   * and migrateStartupMetadata would move its title, agent setting, and
   * worktree into the new session. An adopted session is established —
   * its file already exists on disk — so it counts as started.
   */
  markCurrentSessionStarted(): void {
    this.markSessionStarted(this.sessionFileKey())
  }
  // Entries buffered while sessionFile is null, keyed by their transcript path
  // (session ID and project directory). Flushed on that destination's first
  // user/assistant message — prevents metadata-only session files without
  // letting one session's buffer leak into another's transcript. Keyed rather
  // than a single slot: a switch away and back must not lose them.
  private pendingEntries = new Map<string, Entry[]>()
  private remoteIngressUrl: string | null = null
  private internalEventWriter: InternalEventWriter | null = null
  private internalEventReader: InternalEventReader | null = null
  private internalSubagentEventReader: InternalEventReader | null = null
  private pendingWriteCount: number = 0
  private flushResolvers: Array<() => void> = []
  // Appends and complete-file rewrites share one per-file operation queue.
  // This makes a rewrite an ordering barrier: earlier appends reach the old
  // inode before it is copied, and later appends reach the replacement.
  private writeQueues = new Map<string, TranscriptWriteOperation[]>()
  private rewriteBarrierFiles = new Set<string>()
  private pendingRewriteCounts = new Map<string, number>()
  /** Synchronous appends queued behind an async write, until they are written. */
  private deferredSynchronousAppends = new Map<string, Set<{ data: string }>>()
  private pendingDirectAppends = new Map<string, Set<Promise<void>>>()
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private activeDrain: Promise<void> | null = null
  private FLUSH_INTERVAL_MS = 100
  private readonly MAX_CHUNK_BYTES = 100 * 1024 * 1024

  constructor() {}

  /** @internal Reset flush/queue state for testing. */
  _resetFlushState(): void {
    this.pendingWriteCount = 0
    this.flushResolvers = []
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = null
    this.activeDrain = null
    this.writeQueues = new Map()
    this.rewriteBarrierFiles = new Set()
    this.pendingRewriteCounts = new Map()
    this.deferredSynchronousAppends = new Map()
    this.pendingDirectAppends = new Map()
  }

  private incrementPendingWrites(): void {
    this.pendingWriteCount++
  }

  private decrementPendingWrites(): void {
    this.pendingWriteCount--
    if (this.pendingWriteCount === 0) {
      // Resolve all waiting flush promises
      for (const resolve of this.flushResolvers) {
        resolve()
      }
      this.flushResolvers = []
    }
  }

  private async trackWrite<T>(fn: () => Promise<T>): Promise<T> {
    this.incrementPendingWrites()
    try {
      return await fn()
    } finally {
      this.decrementPendingWrites()
    }
  }

  private enqueueWrite(filePath: string, entry: Entry): Promise<void> {
    const append = new Promise<void>((resolve, reject) => {
      let queue = this.writeQueues.get(filePath)
      if (!queue) {
        queue = []
        this.writeQueues.set(filePath, queue)
      }
      queue.push({ kind: 'append', entry, resolve, reject })
      this.scheduleDrain()
    })
    // Most append call sites are intentionally fire-and-forget. Mark failures
    // handled here while preserving rejection for the callers that do await.
    void append.catch(() => {})
    return append
  }

  private enqueueRewrite(
    filePath: string,
    rewrite: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let queue = this.writeQueues.get(filePath)
      if (!queue) {
        queue = []
        this.writeQueues.set(filePath, queue)
      }
      this.rewriteBarrierFiles.add(filePath)
      this.pendingRewriteCounts.set(
        filePath,
        (this.pendingRewriteCounts.get(filePath) ?? 0) + 1,
      )
      queue.push({ kind: 'rewrite', rewrite, resolve, reject })
      transcriptRewriteHooksForTesting.enqueued?.(filePath)
      this.scheduleDrain()
    })
  }

  private scheduleDrain(): void {
    if (this.flushTimer || this.activeDrain) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      void this.startDrain()
    }, this.FLUSH_INTERVAL_MS)
  }

  private startDrain(): Promise<void> {
    if (this.activeDrain) return this.activeDrain

    const drain = this.drainWriteQueue()
    this.activeDrain = drain
    void drain.then(
      () => this.finishDrain(drain),
      error => {
        this.finishDrain(drain)
        logError(error)
      },
    )
    return drain
  }

  private finishDrain(drain: Promise<void>): void {
    if (this.activeDrain !== drain) return
    this.activeDrain = null
    if (this.writeQueues.size > 0) this.scheduleDrain()
  }

  private async appendDirectlyToFile(
    filePath: string,
    data: string,
  ): Promise<void> {
    if (this.isDeletedSessionFile(filePath)) return
    transcriptRewriteHooksForTesting.beforeFileAppend?.(filePath)
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
    await withTranscriptFileLock(filePath, async signal => {
      signal.throwIfAborted()
      await fsAppendFile(filePath, data, { mode: 0o600 })
    })
  }

  private appendToFile(filePath: string, data: string): Promise<void> {
    if (this.rewriteBarrierFiles.has(filePath)) {
      return this.enqueueDirectAppend(filePath, data)
    }

    const append = this.appendDirectlyToFile(filePath, data)
    let pending = this.pendingDirectAppends.get(filePath)
    if (!pending) {
      pending = new Set()
      this.pendingDirectAppends.set(filePath, pending)
    }
    pending.add(append)
    const removePending = () => {
      pending?.delete(append)
      if (pending?.size === 0) this.pendingDirectAppends.delete(filePath)
    }
    void append.then(removePending, removePending)
    return append
  }

  private enqueueDirectAppend(filePath: string, data: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.queueDirectAppend(filePath, { data, resolve, reject })
    })
  }

  private queueDirectAppend(
    filePath: string,
    append: Omit<QueuedDirectAppend, 'kind'>,
  ): void {
    let queue = this.writeQueues.get(filePath)
    if (!queue) {
      queue = []
      this.writeQueues.set(filePath, queue)
    }
    queue.push({ kind: 'direct-append', ...append })
    this.scheduleDrain()
  }

  /** @internal Route synchronous metadata appends around a queued rewrite. */
  _deferSynchronousAppend(filePath: string, data: string): boolean {
    if (
      !this.rewriteBarrierFiles.has(filePath) &&
      !this.deferredSynchronousAppends.has(filePath) &&
      !isTranscriptFileLockClaimedByAsyncOperation(filePath)
    ) {
      return false
    }
    const deferred = this.deferredSynchronousAppends.get(filePath) ?? new Set()
    this.deferredSynchronousAppends.set(filePath, deferred)
    const append = { data }
    deferred.add(append)
    const settle = () => {
      deferred.delete(append)
      if (
        deferred.size === 0 &&
        this.deferredSynchronousAppends.get(filePath) === deferred
      ) {
        this.deferredSynchronousAppends.delete(filePath)
      }
    }
    this.queueDirectAppend(filePath, {
      data,
      resolve: settle,
      reject: error => {
        settle()
        logError(error)
      },
    })
    return true
  }

  /** The transcript tail as it will read once deferred appends are written. */
  private readFileTailWithDeferredAppends(filePath: string): string {
    const deferred = this.deferredSynchronousAppends.get(filePath) ?? []
    return (
      readFileTailSync(filePath) +
      Array.from(deferred, append => append.data).join('')
    )
  }

  private async runRewriteOperation(
    filePath: string,
    rewrite: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    const earlierDirectAppends = this.pendingDirectAppends.get(filePath)
    if (earlierDirectAppends) await Promise.all(earlierDirectAppends)
    if (this.isDeletedSessionFile(filePath)) return
    await withTranscriptFileLock(filePath, signal => rewrite(signal))
    transcriptRewriteHooksForTesting.beforeBarrierRelease?.(filePath)
  }

  private finishRewrite(filePath: string): void {
    const remaining = (this.pendingRewriteCounts.get(filePath) ?? 1) - 1
    if (remaining === 0) this.pendingRewriteCounts.delete(filePath)
    else this.pendingRewriteCounts.set(filePath, remaining)
  }

  private async flushQueuedAppends(
    filePath: string,
    content: string,
    operations: QueuedAppend[],
  ): Promise<void> {
    // Every operation corresponds to serialized content, so an empty batch has
    // no promises to settle.
    if (content.length === 0) return
    try {
      await this.appendDirectlyToFile(filePath, content)
    } catch (error) {
      for (const operation of operations) operation.reject(error)
      throw error
    }
    for (const operation of operations) operation.resolve()
  }

  private rejectQueuedOperations(
    filePath: string,
    operations: TranscriptWriteOperation[],
    error: unknown,
  ): void {
    for (const operation of operations) {
      if (operation.kind === 'append') {
        operation.reject(error)
      } else if (operation.kind === 'rewrite') {
        operation.reject(error)
        this.finishRewrite(filePath)
      } else if (operation.reject) {
        operation.reject(error)
      } else {
        logError(error)
      }
    }
  }

  private async drainWriteQueue(): Promise<void> {
    for (const [filePath, queue] of this.writeQueues) {
      if (queue.length === 0) {
        if (!this.pendingRewriteCounts.has(filePath)) {
          this.rewriteBarrierFiles.delete(filePath)
        }
        this.writeQueues.delete(filePath)
        continue
      }
      const batch = queue.splice(0)

      let content = ''
      let queuedAppends: QueuedAppend[] = []
      let operationIndex = 0

      try {
        for (; operationIndex < batch.length; operationIndex++) {
          const operation = batch[operationIndex]!
          if (operation.kind === 'rewrite') {
            await this.flushQueuedAppends(filePath, content, queuedAppends)
            content = ''
            queuedAppends = []
            try {
              await this.runRewriteOperation(filePath, operation.rewrite)
              operation.resolve()
            } catch (error) {
              operation.reject(error)
            } finally {
              this.finishRewrite(filePath)
            }
            continue
          }

          if (operation.kind === 'direct-append') {
            await this.flushQueuedAppends(filePath, content, queuedAppends)
            content = ''
            queuedAppends = []
            try {
              await this.appendDirectlyToFile(filePath, operation.data)
              operation.resolve?.()
            } catch (error) {
              if (operation.reject) operation.reject(error)
              else logError(error)
            }
            continue
          }

          const line = jsonStringify(operation.entry) + '\n'
          if (content.length + line.length >= this.MAX_CHUNK_BYTES) {
            await this.flushQueuedAppends(filePath, content, queuedAppends)
            content = ''
            queuedAppends = []
          }
          content += line
          queuedAppends.push(operation)
        }

        await this.flushQueuedAppends(filePath, content, queuedAppends)
        content = ''
        queuedAppends = []
      } catch (error) {
        for (const operation of queuedAppends) operation.reject(error)
        this.rejectQueuedOperations(
          filePath,
          batch.slice(operationIndex),
          error,
        )
        throw error
      } finally {
        if (!this.pendingRewriteCounts.has(filePath) && queue.length === 0) {
          this.rewriteBarrierFiles.delete(filePath)
        }
        if (queue.length === 0) this.writeQueues.delete(filePath)
      }
    }
  }

  async replaceTranscriptFile(
    filePath: string,
    data: string | Uint8Array | AsyncIterable<string | Uint8Array>,
  ): Promise<void> {
    return this.trackWrite(() =>
      this.enqueueRewrite(filePath, signal =>
        replaceFileAtomic(filePath, data, { signal }),
      ),
    )
  }

  /**
   * Reset the session file pointer after switchSession/regenerateSessionId.
   * `previousKey` is the outgoing context's cache key, reported by the
   * switch itself: deferred startup selections cached under it are
   * carried into the new session (see migrateStartupMetadata). Null
   * when the reset follows no switch (explicit reset, deletion) — there
   * is nothing to carry.
   */
  resetSessionFile(previousKey: string | null = null): void {
    // Startup selections are cached before --continue/--resume chooses a
    // transcript. Keep only those deferred fields through its switch and
    // explicit reset.
    if (this.sessionFile !== null) {
      this.markSessionStarted(this.sessionFileKey())
    }
    // The selections were cached under the startup session's identity;
    // carry them into this context before preserving them below.
    if (!this.hasStartedSessionInCurrentContext()) {
      this.migrateStartupMetadata(previousKey)
    }
    const startupMetadata = !this.hasStartedSessionInCurrentContext()
      ? {
          title: this.currentSessionTitle,
          agentSetting: this.currentSessionAgentSetting,
          codeMode: this.currentSessionCodeMode,
          worktree: this.currentSessionWorktree,
          worktreeSeq: this.sessionMetadata.get(this.sessionFileKey())
            ?.worktreeSeq,
        }
      : undefined
    this.sessionFile = null
    // The "current session only" metadata caches must not survive the move to
    // another session: reAppendSessionMetadata would otherwise write them into
    // the next session's transcript. They are scoped per context (see the
    // accessors on Project), so clearing here drops only this context's
    // entry — another overlapping session's cached title/tag is untouched.
    // The CLI already paired resetSessionFilePointer with
    // clearSessionMetadata() by hand (see REPL.tsx); doing it here makes the
    // SDK path follow the same rule, since it has no restoreSessionMetadata
    // call to put them back.
    //
    // Once this context's session has started, that rule no longer needs the clear: the
    // incoming session's own entry belongs to it, and clearing here would
    // drop a returning session's cached title on every turn switch — if the
    // title has fallen outside the transcript tail, the next write cannot
    // re-append it. Another session's metadata lives under its own key and
    // cannot leak into this session's transcript. So the clear (and the
    // startup restore with it) runs only before this context's session has started,
    // where it drops stale pre-startup fields before the deferred selections
    // are restored. CLI resume flows that want a clean cache clear explicitly
    // (see REPL.tsx) and are unaffected.
    if (!this.hasStartedSessionInCurrentContext()) {
      this.clearSessionMetadata()
      if (startupMetadata) {
        this.currentSessionTitle = startupMetadata.title
        this.currentSessionAgentSetting = startupMetadata.agentSetting
        this.currentSessionCodeMode = startupMetadata.codeMode
        this.currentSessionWorktree = startupMetadata.worktree
        // The restore re-asserts a value cached before the switch: keep
        // its original write order instead of the setter's fresh stamp,
        // so a stale startup worktree cannot outrank a later exit from
        // another alias (see `worktreeSeq`).
        const restored = this.sessionMetadata.get(this.sessionFileKey())
        if (
          restored &&
          startupMetadata.worktree !== undefined &&
          startupMetadata.worktreeSeq !== undefined
        ) {
          restored.worktreeSeq = startupMetadata.worktreeSeq
        }
      }
    }
    // Buffered entries are deliberately NOT dropped: they belong to the
    // session that recorded them and are flushed when THAT session
    // materializes. A switch away and back must keep them.
  }

  /** Drops the "current session only" metadata caches for this context. */
  clearSessionMetadata(): void {
    this.sessionMetadata.delete(this.sessionFileKey())
  }

  /**
   * Restore the cached file pointer for the current context when it was
   * dropped while the transcript still exists on disk — the same rule
   * appendEntry applies (see there): LRU eviction (boundSessionCaches)
   * drops long-idle contexts, and a switch drops it too. A deleted mark
   * or a missing file means there is nothing to re-stamp into; an
   * existing transcript re-derives its pointer instead. No new file is
   * created: the pointer is only restored, never resolved for a path
   * that does not exist yet. Sync, like reAppendSessionMetadata itself:
   * the async transcriptExists check appendEntry uses is not available
   * here, and existsSync is the same existence test
   * restoreSessionWrites already uses.
   */
  private restoreEvictedSessionFile(): void {
    if (this.sessionFile !== null) return
    const pendingPath = resolvePath(getTranscriptPath())
    if (
      !this.isDeletedSessionFile(pendingPath) &&
      existsSync(pendingPath)
    ) {
      this.sessionFile = pendingPath
    }
  }

  /**
   * Re-append cached session metadata to the end of the transcript file.
   * This ensures metadata stays within the tail window that readLiteMetadata
   * reads during progressive loading.
   *
   * Called from two contexts with different file-ordering implications:
   * - During compaction (compact.ts, reactiveCompact.ts): writes metadata
   *   just before the boundary marker is emitted - these entries end up
   *   before the boundary and are recovered by scanPreBoundaryMetadata.
   * - On session exit (cleanup handler): writes metadata at EOF after all
   *   boundaries - this is what enables loadTranscriptFile's pre-compact
   *   skip to find metadata without a forward scan.
   *
   * External-writer safety for SDK-mutable fields (custom-title, tag):
   * before re-appending, refresh the cache from the tail scan window. If an
   * external process (SDK renameSession/tagSession) wrote a fresher value,
   * our stale cache absorbs it and the re-append below persists it — not
   * the stale CLI value. If no entry is in the tail (evicted, or never
   * written by the SDK), the cache is the only source of truth and is
   * re-appended as-is.
   *
   * Re-append is unconditional (even when the value is already in the
   * tail): during compaction, a title 40KB from EOF is inside the current
   * tail window but will fall out once the post-compaction session grows.
   * Skipping the re-append would defeat the purpose of this call. Fields
   * the SDK cannot touch (last-prompt, agent-*, mode, pr-link) have no
   * external-writer concern — their caches are authoritative.
   */
  reAppendSessionMetadata(skipTitleRefresh = false): void {
    // Persistence disabled means no transcript writes at all. Without
    // this, restoreEvictedSessionFile below would resurrect the pointer
    // for an existing transcript and the appends would write last-prompt
    // and the rest into it despite --no-session-persistence — bypassing
    // the per-entry guard appendEntry applies, because this writes
    // through appendEntryToFile directly. materializeSessionFile already
    // returns early under the same policy; the exit-cleanup and
    // compaction callers reach here without that guard.
    if (this.shouldSkipPersistence()) return
    if (!this.sessionFile) this.restoreEvictedSessionFile()
    const sessionFile = this.sessionFile
    if (!sessionFile) return
    const sessionId = getSessionId() as UUID
    if (!sessionId) return
    this.reAppendSessionMetadataForKey(
      this.sessionFileKey(),
      sessionFile,
      sessionId,
      skipTitleRefresh,
    )
  }

  /**
   * Re-append cached session metadata for one explicit cache key, with
   * that key's own session id. The ambient reAppendSessionMetadata
   * delegates to this for the current context; the shutdown cleanup
   * calls it once per retained transcript after its async context has
   * ended (#2489). Same serializer and field rules in both cases.
   *
   * `entryOverride` is the shutdown-reconciled metadata for several
   * alias keys of one transcript (see reconcileAliasMetadata): the stamp
   * uses it instead of the single key's entry. The title/tag tail
   * refresh below still runs against it, and still writes back into
   * that key's cache — the merged values are the file's authoritative
   * ones for this transcript.
   */
  private reAppendSessionMetadataForKey(
    key: string,
    sessionFile: string,
    sessionId: UUID,
    skipTitleRefresh = false,
    entryOverride?: SessionMetadata,
  ): void {
    // One sync tail read to refresh SDK-mutable fields. Same
    // LITE_READ_BUF_SIZE window readLiteMetadata uses. Empty string on
    // failure → extract returns null → cache is the only source of truth.
    const tail = this.readFileTailWithDeferredAppends(sessionFile)

    // Absorb any fresher SDK-written title/tag into our cache. If the SDK
    // wrote while we had the session open, our cache is stale — the tail
    // value is authoritative. If the tail has nothing (evicted or never
    // written externally), the cache stands.
    //
    // Filter with startsWith to match only top-level JSONL entries (col 0)
    // and not "type":"tag" appearing inside a nested tool_use input that
    // happens to be JSON-serialized into a message.
    const entry = entryOverride ?? this.metadataEntryForKey(key)
    let title = entry?.title
    let tag = entry?.tag
    const tailLines = tail.split('\n')
    if (!skipTitleRefresh) {
      const titleLine = tailLines.findLast(l =>
        l.startsWith('{"type":"custom-title"'),
      )
      if (titleLine) {
        const tailTitle = extractLastJsonStringField(titleLine, 'customTitle')
        // `!== undefined` distinguishes no-match from empty-string match.
        // renameSession rejects empty titles, but the CLI is defensive: an
        // external writer with customTitle:"" should clear the cache so the
        // re-append below skips it (instead of resurrecting a stale title).
        if (tailTitle !== undefined) {
          title = tailTitle || undefined
          this.setSessionMetadataFieldForKey(key, 'title', title)
        }
      }
    }
    const tagLine = tailLines.findLast(l => l.startsWith('{"type":"tag"'))
    if (tagLine) {
      const tailTag = extractLastJsonStringField(tagLine, 'tag')
      // Same: tagSession(id, null) writes `tag:""` to clear.
      if (tailTag !== undefined) {
        tag = tailTag || undefined
        this.setSessionMetadataFieldForKey(key, 'tag', tag)
      }
    }

    // lastPrompt is re-appended so readLiteMetadata can show what the
    // user was most recently doing. Written first so customTitle/tag/etc
    // land closer to EOF (they're the more critical fields for tail reads).
    if (entry?.lastPrompt) {
      appendEntryToFile(sessionFile, {
        type: 'last-prompt',
        lastPrompt: entry.lastPrompt,
        sessionId,
      })
    }
    if (entry?.codeMode !== undefined) {
      appendEntryToFile(sessionFile, {
        type: 'code-mode',
        codeMode: entry.codeMode,
        sessionId,
      })
    }
    // Unconditional: cache was refreshed from tail above; re-append keeps
    // the entry at EOF so compaction-pushed content doesn't evict it.
    if (title) {
      appendEntryToFile(sessionFile, {
        type: 'custom-title',
        customTitle: title,
        sessionId,
      })
    }
    if (tag) {
      appendEntryToFile(sessionFile, {
        type: 'tag',
        tag,
        sessionId,
      })
    }
    if (entry?.agentName) {
      appendEntryToFile(sessionFile, {
        type: 'agent-name',
        agentName: entry.agentName,
        sessionId,
      })
    }
    if (entry?.agentColor) {
      appendEntryToFile(sessionFile, {
        type: 'agent-color',
        agentColor: entry.agentColor,
        sessionId,
      })
    }
    if (entry?.agentSetting) {
      appendEntryToFile(sessionFile, {
        type: 'agent-setting',
        agentSetting: entry.agentSetting,
        sessionId,
      })
    }
    if (entry?.mode) {
      appendEntryToFile(sessionFile, {
        type: 'mode',
        mode: entry.mode,
        sessionId,
      })
    }
    if (entry?.worktree !== undefined) {
      appendEntryToFile(sessionFile, {
        type: 'worktree-state',
        worktreeSession: entry.worktree,
        sessionId,
      })
    }
    if (
      entry?.prNumber !== undefined &&
      entry.prUrl &&
      entry.prRepository
    ) {
      appendEntryToFile(sessionFile, {
        type: 'pr-link',
        sessionId,
        prNumber: entry.prNumber,
        prUrl: entry.prUrl,
        prRepository: entry.prRepository,
        timestamp: new Date().toISOString(),
      })
    }
    if (
      entry?.goal &&
      (entry.goal.status === 'active' || entry.goal.status === 'paused')
    ) {
      appendEntryToFile(sessionFile, {
        type: 'goal-state',
        sessionId,
        goal: entry.goal,
      })
    }
    if (entry?.branch) {
      appendEntryToFile(sessionFile, {
        ...entry.branch,
        sessionId,
      })
    }
  }

  /**
   * One authoritative metadata state for several cache keys naming the
   * same transcript. Two SDK contexts with the same session id and an
   * explicit project directory but different cwds keep separate keys
   * (see sessionFileKeyForIdentity) — deliberately, so genuinely
   * separate SDK destinations stay isolated — but with an explicit
   * project directory those keys are aliases of ONE transcript, and
   * stamping each in turn replays stale state over fresher state.
   * The keys themselves are left alone; only the shutdown stamp is
   * reconciled, so per-context isolation during the turns is untouched.
   *
   * Other fields fold defined-wins in cache order, matching the old
   * per-key stamping where the last alias stamped won for tail-read
   * fields. The goal and the worktree state are the exceptions: each
   * resolves last-writer-wins by its sequence (`goalSeq`,
   * `worktreeSeq`), and an explicit clear (goal: null) or exit
   * (worktree: null) with the highest sequence is authoritative —
   * reAppendSessionMetadataForKey writes nothing for a null goal, so
   * the merged entry's null lets the clear already in the file stand
   * as the last goal-state entry instead of resurrecting the cleared
   * goal, and it writes null for a worktree exit so the merged entry's
   * null lets the exit already in the file stand as the last
   * worktree-state entry instead of resurrecting the exited worktree.
   */
  private reconcileAliasMetadata(keys: string[]): SessionMetadata {
    let merged: SessionMetadata = {}
    for (const key of keys) {
      const entry = this.metadataEntryForKey(key)
      if (!entry) continue
      merged = mergeSessionMetadata(merged, entry)
    }
    let bestSeq = -1
    let bestGoal: SessionMetadata['goal'] = undefined
    let hasGoal = false
    for (const key of keys) {
      const entry = this.metadataEntryForKey(key)
      if (!entry || entry.goal === undefined) continue
      const seq = entry.goalSeq ?? 0
      if (seq >= bestSeq) {
        bestSeq = seq
        bestGoal = entry.goal
        hasGoal = true
      }
    }
    if (hasGoal) {
      merged.goal = bestGoal
      merged.goalSeq = bestSeq
    } else {
      delete merged.goal
      delete merged.goalSeq
    }
    let bestWorktreeSeq = -1
    let bestWorktree: SessionMetadata['worktree'] = undefined
    let hasWorktree = false
    for (const key of keys) {
      const entry = this.metadataEntryForKey(key)
      if (!entry || entry.worktree === undefined) continue
      const seq = entry.worktreeSeq ?? 0
      if (seq >= bestWorktreeSeq) {
        bestWorktreeSeq = seq
        bestWorktree = entry.worktree
        hasWorktree = true
      }
    }
    if (hasWorktree) {
      merged.worktree = bestWorktree
      merged.worktreeSeq = bestWorktreeSeq
    } else {
      delete merged.worktree
      delete merged.worktreeSeq
    }
    return merged
  }

  /**
   * Shutdown re-append: one stamp per retained transcript, not per
   * cache key. The shutdown cleanup runs in the host/global context,
   * after the SDK turns it serves have left their async contexts — the
   * ambient getters cannot reach those sessions' pointers or metadata,
   * so without this their titles/tags fall outside the listing windows
   * (#2489). Only sessions with a retained pointer are covered;
   * evicted sessions stay out of scope. Called by the process-global
   * cleanup handler, not by compaction or materialization — those serve
   * one live session only.
   *
   * The ambient pointer is restored first (an evicted session
   * re-derives it from its existing transcript, as
   * reAppendSessionMetadata does) so it joins the grouping like any
   * other retained pointer: a transcript the global context also names
   * is stamped once, with the same reconciled state, instead of once
   * per alias. Bounded by the per-context cache bound (see
   * boundSessionCaches).
   */
  reAppendSessionMetadataOnShutdown(): void {
    if (this.shouldSkipPersistence()) return
    if (!this.sessionFile) this.restoreEvictedSessionFile()
    const keysByPath = new Map<string, string[]>()
    for (const [key, path] of [...this.sessionFiles]) {
      const resolved = resolvePath(path)
      const keys = keysByPath.get(resolved) ?? []
      keys.push(key)
      keysByPath.set(resolved, keys)
    }
    for (const [resolved, keys] of keysByPath) {
      if (this.isDeletedSessionFile(resolved)) continue
      // A transcript removed by another process leaves no deletion
      // marker: isDeletedSessionFile only covers this instance's
      // forgetDeletedSession, and readFileTailSync returns '' for a
      // missing file — so without this check the stamp below recreates
      // the transcript from cached metadata, and the deleted session
      // reappears in listings (#2489). The check lives here, not in
      // reAppendSessionMetadataForKey: materializeSessionFile re-appends
      // before the file exists on purpose, to create it with the cached
      // startup metadata. (A deletion racing this check is the same
      // residual micro-race as materializeSessionFile's — see the
      // deliberate non-fixes on #2489.)
      if (!existsSync(resolved)) continue
      const { sessionId } = splitSessionFileKey(keys[0])
      if (!sessionId) continue
      // One key: the existing per-key behavior, unchanged. Several keys
      // for one transcript: stamp once with the reconciled state.
      if (keys.length === 1) {
        this.reAppendSessionMetadataForKey(
          keys[0],
          resolved,
          sessionId as UUID,
        )
      } else {
        this.reAppendSessionMetadataForKey(
          keys[0],
          resolved,
          sessionId as UUID,
          false,
          this.reconcileAliasMetadata(keys),
        )
      }
    }
  }

  /**
   * Drain the queued-write loop (and clear a pending drain timer)
   * without waiting for tracked writes to finish.
   *
   * forgetDeletedSession uses this instead of flush(): a turn parked in
   * waitForDeletionToSettle holds its tracked-write count while it waits
   * for the deletion to settle, so flush()'s count wait would deadlock —
   * the deletion waits for the turn, the turn waits for the deletion,
   * and nothing bounds the wait. The count wait is not needed here:
   * queued appends are drained (and dropped for the marked path at write
   * time, see appendDirectlyToFile), direct appends that already passed
   * the mark check are awaited separately below via
   * pendingDirectAppends, and every other write path checks the mark
   * when it actually writes.
   */
  private async drainWriteQueues(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }

    while (this.activeDrain || this.writeQueues.size > 0) {
      if (this.activeDrain) {
        await this.activeDrain
        continue
      }
      if (this.flushTimer) {
        clearTimeout(this.flushTimer)
        this.flushTimer = null
      }
      await this.startDrain()
    }
  }

  async flush(): Promise<void> {
    await this.drainWriteQueues()

    // Wait for non-queue tracked operations (e.g. removeMessageByUuid)
    if (this.pendingWriteCount === 0) {
      return
    }
    return new Promise<void>(resolve => {
      this.flushResolvers.push(resolve)
    })
  }

  /**
   * Remove a message from the transcript by UUID.
   * Used for tombstoning orphaned messages from failed streaming attempts.
   *
   * A final line can be committed with one durable truncate. Any removal
   * that preserves later bytes is built in a sibling file and renamed over
   * the transcript so interruption never exposes a truncated live file.
   */
  async removeMessageByUuid(targetUuid: UUID): Promise<void> {
    if (this.sessionFile === null) return
    const sessionFile = this.sessionFile

    return this.trackWrite(async () => {
      try {
        await this.enqueueRewrite(sessionFile, async signal => {
          try {
            const handle = await fsOpen(sessionFile, 'r')
            let fileSize = 0
            let tailSpan: TranscriptLineSpan | undefined
            try {
              fileSize = (await handle.stat()).size
              if (fileSize === 0) return

              const chunkLength = Math.min(fileSize, LITE_READ_BUF_SIZE)
              const tailStart = fileSize - chunkLength
              const buffer = Buffer.allocUnsafe(chunkLength)
              const { bytesRead } = await handle.read(
                buffer,
                0,
                chunkLength,
                tailStart,
              )
              tailSpan = findTailTombstoneSpan(
                buffer.subarray(0, bytesRead),
                tailStart,
                targetUuid,
              )
            } finally {
              await handle.close()
            }

            if (tailSpan) {
              if (tailSpan.end === fileSize) {
                await truncateFinalTranscriptLine(
                  sessionFile,
                  tailSpan,
                  fileSize,
                  signal,
                )
                return
              }
              await replaceFileAtomic(
                sessionFile,
                streamTranscriptRanges(
                  sessionFile,
                  rangesExcludingSpans(fileSize, [tailSpan]),
                ),
                { expectedTargetSize: fileSize, signal },
              )
              return
            }

            // Slow path: the target is outside the tail window, its line is
            // longer than that window, or tail candidates only contained a
            // nested UUID. The guard retains the existing 50 MB policy.
            if (fileSize > MAX_TOMBSTONE_REWRITE_BYTES) {
              logForDebugging(
                'Skipping tombstone removal: session file too large ' +
                  `(${formatFileSize(fileSize)})`,
                { level: 'warn' },
              )
              return
            }

            const spans = await scanTranscriptTombstoneSpans(
              sessionFile,
              fileSize,
              targetUuid,
            )
            if (spans.length === 0) return
            if (spans.length === 1 && spans[0]!.end === fileSize) {
              await truncateFinalTranscriptLine(
                sessionFile,
                spans[0]!,
                fileSize,
                signal,
              )
              return
            }

            const removalSpans = await adjustFinalUnterminatedRemovalSpan(
              sessionFile,
              fileSize,
              spans,
            )

            await replaceFileAtomic(
              sessionFile,
              streamTranscriptRanges(
                sessionFile,
                rangesExcludingSpans(fileSize, removalSpans),
              ),
              { expectedTargetSize: fileSize, signal },
            )
          } catch (error) {
            // Tombstones are best-effort: a missing file or failed atomic
            // replacement leaves the previous transcript intact.
            logForDebugging(`Tombstone removal failed: ${error}`)
          }
        })
      } catch {
        // An earlier direct append may also fail while the rewrite barrier is
        // waiting for it. Preserve the historical best-effort contract.
      }
    })
  }

  /**
   * True when test env / cleanupPeriodDays=0 / --no-session-persistence /
   * OPENCLAUDE_SKIP_PROMPT_HISTORY should suppress all transcript writes.
   * Shared guard for appendEntry and materializeSessionFile so both skip
   * consistently. The env var is set by tmuxSocket.ts so Tungsten-spawned
   * test sessions don't pollute the user's --resume list.
   */
  private shouldSkipPersistence(): boolean {
    return shouldSkipSessionPersistence()
  }

  /**
   * Create the session file, write cached startup metadata, and flush
   * buffered entries. Called on the first user/assistant message.
   */
  private async materializeSessionFile(): Promise<void> {
    // Runtime metadata must not become startup selections just because this
    // conversation opted out of writing its transcript.
    this.markSessionStarted(this.sessionFileKey())
    // Guard here too — reAppendSessionMetadata writes via appendEntryToFile
    // (not appendEntry) so it would bypass the per-entry persistence check
    // and create a metadata-only file despite --no-session-persistence.
    if (this.shouldSkipPersistence()) return
    // Derive the path without publishing the pointer yet: a deletion
    // settling during the wait below drops a pointer published here
    // (forgetSessionCaches), and materialization would not restore it —
    // the transcript is gone, so nothing can re-derive it, and the first
    // message would stay buffered and unwritten.
    const pendingPath = resolvePath(getTranscriptPath())
    // A deletion of this transcript may be in flight: forgetDeletedSession
    // marked the path, but the caller has not removed the file yet. The
    // restore below only fires once the file is gone, so without this
    // wait a turn starting in that window would keep the mark, have its
    // writes dropped, and lose its first message to the removal. Wait
    // for the deletion to settle first — then the file is either gone
    // (the restore un-marks and the turn starts clean) or it survived
    // and the failure path already restored writes.
    if (this.isDeletedSessionFile(pendingPath)) {
      await this.waitForDeletionToSettle(pendingPath)
    }
    // Publish the pointer only now that the deletion has settled: any
    // pointer published before the wait may have been dropped by the
    // deletion's cache cleanup while this turn was parked on it.
    const sessionFile = resolvePath(this.ensureCurrentSessionFile())
    // A deleted session's id may be reused by a fresh session at the same
    // path: the transcript is gone, so the deleted mark no longer protects
    // anything — it would only drop the new session's writes (the write
    // layer drops every append to a marked path, and the buffer path never
    // flushes). A returning session's file exists, so this only fires for a
    // fresh session at a recycled path. forgetDeletedSession already awaited
    // every pre-delete write, and materialize only runs for a live session's
    // first conversation message — late title/summary/metadata writes from
    // the deleted session go through appendEntry/appendEntryToFile directly
    // and never reach it.
    if (
      this.isDeletedSessionFile(sessionFile) &&
      !(await this.transcriptExists(sessionFile))
    ) {
      this.restoreSessionWrites(sessionFile)
    }
    // mode/agentSetting are cache-only pre-materialization; write them now.
    this.reAppendSessionMetadata()
    const buffered = this.pendingEntries.get(sessionFile)
    if (buffered && buffered.length > 0) {
      this.pendingEntries.delete(sessionFile)
      for (const entry of buffered) {
        await this.appendEntry(entry)
      }
    }
  }

  private sidechainWrites = new Map<string, Promise<void>>()
  // Producer destinations outlive /clear and project/subdirectory overrides.
  readonly sidechainProducerPaths = new Map<string, Set<string>>()

  private async appendSidechainEntry(agentId: string, path: string, data: string): Promise<void> {
    await this.appendToFile(path, data)
    let paths = this.sidechainProducerPaths.get(agentId)
    if (!paths) {
      paths = new Set()
      this.sidechainProducerPaths.set(agentId, paths)
    }
    paths.add(resolvePath(path))
  }

  insertSidechainTranscript(
    messages: Transcript,
    agentId?: string,
    startingParentUuid?: UUID | null,
    captureDestination = true,
  ): Promise<void> {
    // Track the predecessor wait too: shutdown flushes must see queued chains.
    return this.trackWrite(async () => {
      if (!agentId) {
        return this.insertMessageChain(messages, true, agentId, startingParentUuid)
      }
      // Handoff can restart the same agent before its old iterator has closed.
      // Join whole chains; the file lock alone only serializes single appends.
      const destination: SidechainDestination | undefined = captureDestination ? {
        path: getAgentTranscriptPath(asAgentId(agentId)),
        sessionId: getSessionId() as UUID,
      } : undefined
      // Live-path producers still serialize chains, without freezing a session.
      const path = destination?.path ?? `live:${agentId}`
      const previous = this.sidechainWrites.get(path)
      const write = (previous?.catch(() => {}) ?? Promise.resolve()).then(() =>
        this.insertMessageChain(messages, true, agentId, startingParentUuid, undefined, destination),
      )
      this.sidechainWrites.set(path, write)
      try {
        await write
      } finally {
        if (this.sidechainWrites.get(path) === write) this.sidechainWrites.delete(path)
      }
    })
  }

  async insertMessageChain(
    messages: Transcript,
    isSidechain: boolean = false,
    agentId?: string,
    startingParentUuid?: UUID | null,
    teamInfo?: { teamName?: string; agentName?: string },
    sidechainDestination?: SidechainDestination,
  ) {
    return this.trackWrite(async () => {
      let parentUuid: UUID | null = startingParentUuid ?? null

      // A deletion of this session's transcript may be in flight while
      // its pointer is already cached: the gate below only materializes —
      // and waits for the deletion to settle — when the pointer is null,
      // so a turn starting in that window would append into the marked
      // path and have its message discarded by the write layer. If the
      // removal then fails, the surviving transcript is missing the
      // turn's first message (#2489). Wait for the deletion to settle
      // first; the gate below then re-reads the pointer — dropped by the
      // deletion's cache cleanup — and materializes it afresh, from the
      // surviving transcript when the removal failed or clean at the
      // recycled path when it succeeded. Scoped to this
      // session's own transcript: a sidechain insert for another session
      // writes to its own file, not this pointer. The wait cannot
      // deadlock the deletion: forgetDeletedSession only drains the
      // write queues, it never waits for a parked turn's write count.
      const insertsIntoCurrentSession =
        !sidechainDestination ||
        sidechainDestination.sessionId === getSessionId()
      const cachedSessionFile = this.sessionFile
      if (
        insertsIntoCurrentSession &&
        cachedSessionFile !== null &&
        this.isDeletedSessionFile(cachedSessionFile)
      ) {
        await this.waitForDeletionToSettle(cachedSessionFile)
      }

      // First conversation message materializes the session file.
      // Hook progress/attachment messages and local-command bookkeeping
      // alone stay buffered.
      if (
        this.sessionFile === null && messages.some(startsConversation) &&
        (!sidechainDestination || sidechainDestination.sessionId === getSessionId())
      ) {
        await this.materializeSessionFile()
      }

      // Get current git branch once for this message chain
      let gitBranch: string | undefined
      try {
        gitBranch = await getBranch()
      } catch {
        // Not in a git repo or git command failed
        gitBranch = undefined
      }

      // Get slug if one exists for this session (used for plan files, etc.)
      const sessionId = sidechainDestination?.sessionId ?? getSessionId()
      const slug = getPlanSlugCache().get(sessionId)

      // Resolved parentUuid of each chain participant written in this batch,
      // keyed by message uuid. Used to detect when the sourceToolAssistantUUID
      // override would fork a sibling branch off a chain this batch already
      // extended past the assistant (REPL virtual inner provenance).
      const resolvedParentByUuid = new Map<UUID, UUID | null>()
      const persistedParentByUuid = isSidechain
        ? undefined
        : (await getSessionMessageIndex(sessionId as UUID)).parents

      for (const message of messages) {
        const isCompactBoundary = isCompactBoundaryMessage(message)

        // For tool_result messages, use the assistant message UUID from the message
        // if available (set at creation time), otherwise fall back to sequential parent
        let effectiveParentUuid = parentUuid
        if (
          message.type === 'user' &&
          'sourceToolAssistantUUID' in message &&
          message.sourceToolAssistantUUID
        ) {
          const sourceUuid = message.sourceToolAssistantUUID
          effectiveParentUuid = sourceUuid
          // The override exists for late-arriving parallel tool results that
          // must attach back to their own assistant across separate inserts.
          // Across one batch or earlier persisted writes it can instead fork
          // a sibling branch: a Code Mode REPL turn writes the virtual inner
          // provenance chain off the outer assistant first, then the outer
          // tool_result last. Pointing the outer result back at the outer
          // assistant makes it a sibling of the virtual chain root, and
          // buildConversationChain's single parent walk drops the entire
          // virtual branch on resume. When the sequential parent already
          // descends from the source assistant, the linear write-order parent
          // preserves both the pairing (carried by tool_use_id) and every
          // intermediate message, so keep it.
          let cursor: UUID | null = parentUuid
          const ancestrySeen = new Set<UUID>()
          while (cursor !== null && !ancestrySeen.has(cursor)) {
            if (cursor === sourceUuid) {
              effectiveParentUuid = parentUuid
              break
            }
            ancestrySeen.add(cursor)
            const next = resolvedParentByUuid.has(cursor)
              ? resolvedParentByUuid.get(cursor)
              : persistedParentByUuid?.get(cursor)
            if (next === undefined) break
            cursor = next
          }
        }

        const transcriptMessage: TranscriptMessage = {
          parentUuid: isCompactBoundary ? null : effectiveParentUuid,
          logicalParentUuid: isCompactBoundary ? parentUuid : undefined,
          isSidechain,
          teamName: teamInfo?.teamName,
          agentName: teamInfo?.agentName,
          promptId:
            message.type === 'user' ? (getPromptId() ?? undefined) : undefined,
          agentId,
          ...message,
          // Session-stamp fields MUST come after the spread. On --fork-session
          // and --resume, messages arrive as SerializedMessage (carries source
          // sessionId/cwd/etc. because removeExtraFields only strips parentUuid
          // and isSidechain). If sessionId isn't re-stamped, FRESH.jsonl ends up
          // with messages stamped sessionId=A but content-replacement entries
          // stamped sessionId=FRESH (from insertContentReplacement), and
          // loadFullLog's sessionId-keyed contentReplacements lookup misses →
          // replacement records lost → FROZEN misclassification.
          userType: getUserType(),
          entrypoint: getEntrypoint(),
          cwd: getCwd(),
          sessionId,
          version: VERSION,
          gitBranch,
          slug,
        }
        await this.appendEntry(transcriptMessage, sidechainDestination?.sessionId, sidechainDestination)
        const shouldTrackReplay = !this.shouldSkipPersistence()
        if (shouldTrackReplay && !isSidechain && message.type === 'user') {
          const content = getFirstMeaningfulUserMessageTextContent([message])
          if (content) {
            try {
              getReplayIndexBuilder().trackUserMessage(
                content,
                message.timestamp ?? new Date().toISOString(),
              )
            } catch {
              // Replay tracking is best-effort and must not affect transcript writes.
            }
          }
        }
        if (shouldTrackReplay && !isSidechain && message.type === 'system') {
          try {
            if (message.subtype === 'api_error') {
              getReplayIndexBuilder().trackRetry(
                'api',
                message.error.message || `API error ${message.error.status ?? ''}`.trim(),
                message.timestamp ?? new Date().toISOString(),
                {
                  attempt: message.retryAttempt,
                  maxRetries: message.maxRetries,
                  retryDelayMs: message.retryInMs,
                },
              )
            } else if (message.subtype === 'permission_retry') {
              getReplayIndexBuilder().trackRetry(
                'permission',
                message.content,
                message.timestamp ?? new Date().toISOString(),
                {
                  commands: message.commands,
                },
              )
            }
          } catch {
            // Replay tracking is best-effort and must not affect transcript writes.
          }
        }
        if (isChainParticipant(message)) {
          resolvedParentByUuid.set(
            message.uuid as UUID,
            transcriptMessage.parentUuid ?? null,
          )
          parentUuid = message.uuid
        }
      }

      // Cache this turn's user prompt for reAppendSessionMetadata —
      // the --resume picker shows what the user was last doing.
      // Overwritten every turn by design.
      if (!isSidechain) {
        const text = getFirstMeaningfulUserMessageTextContent(messages)
        if (text) {
          const flat = text.replace(/\n/g, ' ').trim()
          this.currentSessionLastPrompt =
            flat.length > 200 ? flat.slice(0, 200).trim() + '…' : flat
        }
      }
    })
  }

  async insertFileHistorySnapshot(
    messageId: UUID,
    snapshot: FileHistorySnapshot,
    isSnapshotUpdate: boolean,
  ) {
    return this.trackWrite(async () => {
      const fileHistoryMessage: FileHistorySnapshotMessage = {
        type: 'file-history-snapshot',
        messageId,
        snapshot,
        isSnapshotUpdate,
      }
      await this.appendEntry(fileHistoryMessage)
    })
  }

  async insertQueueOperation(queueOp: QueueOperationMessage) {
    return this.trackWrite(async () => {
      await this.appendEntry(queueOp)
    })
  }

  async insertAttributionSnapshot(snapshot: AttributionSnapshotMessage) {
    return this.trackWrite(async () => {
      await this.appendEntry(snapshot)
    })
  }

  async insertContentReplacement(
    replacements: ContentReplacementRecord[],
    agentId?: AgentId,
  ) {
    return this.trackWrite(async () => {
      const entry: ContentReplacementEntry = {
        type: 'content-replacement',
        sessionId: getSessionId() as UUID,
        agentId,
        replacements,
      }
      await this.appendEntry(entry)
    })
  }

  async insertGoalState(goal: GoalStateEntry['goal'], sessionId: UUID) {
    return this.trackWrite(async () => {
      const entry: GoalStateEntry = {
        type: 'goal-state',
        sessionId,
        goal,
      }
      if (sessionId === getSessionId()) {
        // Keep an explicit clear as null, not undefined: undefined deletes
        // the field from the cache, erasing the evidence that the goal was
        // cleared — and a failed-deletion merge would then restore the saved
        // active goal over it. Null is a real value (see
        // mergeSessionMetadata) and wins like any other defined field.
        this.currentSessionGoal = goal
      }
      await this.appendEntry(entry, sessionId)
    })
  }

  async appendEntry(
    entry: Entry,
    sessionId: UUID = getSessionId() as UUID,
    sidechainDestination?: SidechainDestination,
  ) {
    if (this.shouldSkipPersistence()) {
      return
    }

    if (sidechainDestination && isTranscriptMessage(entry) && entry.isSidechain && entry.agentId !== undefined) {
      // The queue key, session stamp and every append belong to the submission,
      // even if /clear changes the active session while this chain is waiting.
      await this.appendSidechainEntry(entry.agentId, sidechainDestination.path, jsonStringify(entry) + '\n')
      return
    }

    const currentSessionId = getSessionId() as UUID
    const isCurrentSession = sessionId === currentSessionId

    let sessionFile: string
    if (isCurrentSession) {
      // Buffer until materializeSessionFile runs (first user/assistant message).
      if (this.sessionFile === null) {
        const pendingPath = resolvePath(getTranscriptPath())
        // Capture the originating identity before the existence check
        // below: a switch while it is in flight changes the ambient
        // identity, and publishing through the ambient setter would
        // install this path under the new session's key (#2489).
        const originKey = this.sessionFileKey()
        // The cached pointer can be dropped while the transcript already
        // exists on disk — LRU eviction (boundSessionCaches) drops
        // long-idle contexts, and a switch drops it too. Buffering here
        // would strand the entry: only materializeSessionFile flushes the
        // buffer, on the first user/assistant message, and a turn that ends
        // after a non-conversation record (e.g. goal-state) never reaches
        // it. The file already exists, so restoring the pointer cannot
        // create a metadata-only file; write through instead. Deleted
        // transcripts are never buffered: the write layer drops them
        // either way, and the pointer must not be resurrected for one.
        if (
          !this.isDeletedSessionFile(pendingPath) &&
          (await this.transcriptExists(pendingPath)) &&
          !this.isDeletedSessionFile(pendingPath)
        ) {
          // Publish under the identity that initiated the lookup, and
          // write to the captured destination — not to whatever the
          // ambient key resolves to now.
          this.setSessionFileForKey(originKey, pendingPath)
          sessionFile = pendingPath
        } else {
          // Re-check after the await above: a deletion may have marked
          // the path while the existence check was in flight. Deferred
          // writes for a deleted transcript are dropped, not buffered —
          // a late write from the deleted session (an attribution
          // snapshot, a goal update) would otherwise sit in the buffer
          // until a fresh session reusing the id materializes, and flush
          // into its transcript. A live session's own writes reach the
          // file through the write layer, which drops marked paths.
          if (this.isDeletedSessionFile(pendingPath)) return
          let buffered = this.pendingEntries.get(pendingPath)
          if (!buffered) {
            buffered = []
            this.pendingEntries.set(pendingPath, buffered)
          }
          buffered.push(entry)
          return
        }
      } else {
        sessionFile = this.sessionFile
      }
    } else {
      const existing = await this.getExistingSessionFile(sessionId)
      if (!existing) {
        logError(
          new Error(
            `appendEntry: session file not found for other session ${sessionId}`,
          ),
        )
        return
      }
      sessionFile = existing
    }

    // Only load current session messages if needed
    if (entry.type === 'summary') {
      // Summaries can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'custom-title') {
      // Custom titles can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'ai-title') {
      // AI titles can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'last-prompt') {
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'task-summary') {
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'tag') {
      // Tags can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'agent-name') {
      // Agent names can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'agent-color') {
      // Agent colors can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'agent-setting') {
      // Agent settings can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'pr-link') {
      // PR links can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'file-history-snapshot') {
      // File history snapshots can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'attribution-snapshot') {
      // Attribution snapshots can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'speculation-accept') {
      // Speculation accept entries can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'mode') {
      // Mode entries can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'code-mode') {
      // Code Mode entries can always be appended
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'worktree-state') {
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'content-replacement') {
      // Content replacement records can always be appended. Subagent records
      // go to the sidechain file (for AgentTool resume); main-thread
      // records go to the session file (for /resume).
      const targetFile = entry.agentId
        ? getAgentTranscriptPath(entry.agentId)
        : sessionFile
      void this.enqueueWrite(targetFile, entry)
    } else if (entry.type === 'goal-state') {
      await this.appendToFile(sessionFile, jsonStringify(entry) + '\n')
    } else if (entry.type === 'session-branch') {
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'marble-origami-commit') {
      // Always append. Commit order matters for restore (later commits may
      // reference earlier commits' summary messages), so these must be
      // written in the order received and read back sequentially.
      void this.enqueueWrite(sessionFile, entry)
    } else if (entry.type === 'marble-origami-snapshot') {
      // Always append. Last-wins on restore — later entries supersede.
      void this.enqueueWrite(sessionFile, entry)
    } else {
      const messageIndex = await getSessionMessageIndex(sessionId)
      const messageSet = messageIndex.uuids
      if (entry.type === 'queue-operation') {
        // Queue operations are always appended to the session file
        void this.enqueueWrite(sessionFile, entry)
      } else if (isTranscriptMessage(entry)) {
        // At this point, entry must be a TranscriptMessage (user/assistant/attachment/system)
        // All other entry types have been handled above
        const isAgentSidechain =
          entry.isSidechain && entry.agentId !== undefined
        const targetFile = isAgentSidechain
          ? getAgentTranscriptPath(asAgentId(entry.agentId!))
          : sessionFile

        // For message entries, check if UUID already exists in current session.
        // Skip dedup for agent sidechain LOCAL writes — they go to a separate
        // file, and fork-inherited parent messages share UUIDs with the main
        // session transcript. Deduping against the main session's set would
        // drop them, leaving the persisted sidechain transcript incomplete
        // (resume-of-fork loads a 10KB file instead of the full 85KB inherited
        // context).
        //
        // The sidechain bypass applies ONLY to the local file write — remote
        // persistence (session-ingress) uses a single Last-Uuid chain per
        // sessionId, so re-POSTing a UUID it already has 409s and eventually
        // exhausts retries → gracefulShutdownSync(1). See inc-4718.
        const isNewUuid = !messageSet.has(entry.uuid)
        if (isAgentSidechain || isNewUuid) {
          if (isAgentSidechain) {
            // Agent completion awaits this producer. Use the existing per-file
            // append/lock path so unrelated session queues cannot gate output.
            await this.appendSidechainEntry(entry.agentId!, targetFile, jsonStringify(entry) + '\n')
          } else {
            void this.enqueueWrite(targetFile, entry)
          }

          if (!isAgentSidechain) {
            // messageSet is main-file-authoritative. Sidechain entries go to a
            // separate agent file — adding their UUIDs here causes recordTranscript
            // to skip them on the main thread (line ~1270), so the message is never
            // written to the main session file. The next main-thread message then
            // chains its parentUuid to a UUID that only exists in the agent file,
            // and --resume's buildConversationChain terminates at the dangling ref.
            // Same constraint for remote (inc-4718 above): sidechain persisting a
            // UUID the main thread hasn't written yet → 409 when main writes it.
            messageSet.add(entry.uuid)
            messageIndex.parents.set(entry.uuid, entry.parentUuid ?? null)

            if (isTranscriptMessage(entry)) {
              await this.persistToRemote(sessionId, entry)
            }
          }
        }
      } else {
        const entryType = (entry as { type?: string }).type ?? 'unknown'
        // Exhaustiveness guard: entry is never here when every Entry variant
        // has an append policy above.
        const _exhaustive: never = entry
        void _exhaustive
        throw new Error(`Unhandled session storage entry type: ${entryType}`)
      }
    }
  }

  /**
   * Loads the sessionFile variable.
   * Do not need to create session files until they are written to.
   */
  private ensureCurrentSessionFile(): string {
    if (this.sessionFile === null) {
      this.sessionFile = getTranscriptPath()
    }

    return this.sessionFile
  }

  /**
   * Returns the session file path if it exists, null otherwise.
   * Used for writing to sessions other than the current one.
   * Caches positive results so we only stat once per session.
   */
  private existingSessionFiles = new Map<string, string>()

  /**
   * Transcripts deleted (e.g. from /sessions) during this process. Writers
   * that finish later — async AI title, task summary, queued appends, the
   * exit-time metadata re-append — would otherwise recreate the file with
   * metadata only, and the session would reappear in /sessions and /resume.
   */
  private deletedSessionFiles = new Set<string>()

  /**
   * Metadata cache entries and started identities dropped by
   * forgetDeletedSession, keyed by the deleted transcript's resolved
   * path. Restored by restoreSessionWrites when the transcript survives
   * its removal; a fresh session at a recycled path consumes (discards)
   * the snapshot instead, so the new transcript never inherits the
   * deleted session's title/tag. Overlapping deletions of the same
   * transcript merge into one snapshot — a later attempt must not
   * overwrite the original with the (possibly empty) set it dropped —
   * and the snapshot is discarded by finishDeletedSession once the last
   * overlapping attempt finishes, so a successful removal leaves
   * nothing behind. Like deletedSessionFiles, an entry lingers only
   * while its deletion attempts are still running.
   *
   * The started identities ride in the same snapshot as the metadata
   * they guard: a failed removal restores both together, so the
   * surviving session keeps its established status and a later switch
   * cannot migrate its title into another session.
   */
  private droppedSessionMetadata = new Map<
    string,
    {
      metadata: Array<[string, SessionMetadata]>
      startedKeys: Set<string>
    }
  >()

  /**
   * Deletion attempts still running per resolved transcript path (see
   * forgetDeletedSession / finishDeletedSession). The snapshot above
   * survives until this count reaches zero, so an overlapping deletion
   * whose removal fails can still restore from it. The count is also
   * the "a deletion is in flight" signal a new turn reusing the id
   * waits on (see waitForDeletionToSettle): it is raised when
   * forgetDeletedSession marks the path, so it covers the whole
   * mark-before-unlink window, not just the removal itself.
   */
  private pendingDeletionAttempts = new Map<string, number>()

  // Turns parked while a deletion of one transcript finishes, keyed by
  // the same resolved path as pendingDeletionAttempts. Resolved by
  // finishDeletedSession when the last attempt for the path settles.
  private deletionSettledWaiters = new Map<string, Array<() => void>>()

  /**
   * Wait until no deletion attempt is in flight for this transcript.
   * A new turn reusing a deleted id calls this from
   * materializeSessionFile before deciding whether the deleted mark
   * still protects anything: without the wait it would see the mark
   * with the file still present, skip the restore, and have its writes
   * dropped — then lose its first message to the removal. Returns at
   * once when no deletion is in flight. Both deletion callers pair
   * every forgetDeletedSession with finishDeletedSession on all paths,
   * so the wait always resolves.
   */
  private waitForDeletionToSettle(filePath: string): Promise<void> {
    const resolved = resolvePath(filePath)
    if (!this.pendingDeletionAttempts.has(resolved)) {
      return Promise.resolve()
    }
    return new Promise<void>(resolve => {
      const waiters = this.deletionSettledWaiters.get(resolved)
      if (waiters) {
        waiters.push(resolve)
      } else {
        this.deletionSettledWaiters.set(resolved, [resolve])
      }
    })
  }

  /** Release the turns waitForDeletionToSettle parked for this transcript. */
  private notifyDeletionSettled(filePath: string): void {
    const resolved = resolvePath(filePath)
    const waiters = this.deletionSettledWaiters.get(resolved)
    if (!waiters) return
    this.deletionSettledWaiters.delete(resolved)
    for (const resolve of waiters) resolve()
  }

  /** True when `filePath` is a transcript deleted earlier in this process. */
  isDeletedSessionFile(filePath: string): boolean {
    return (
      this.deletedSessionFiles.size > 0 &&
      this.deletedSessionFiles.has(resolvePath(filePath))
    )
  }

  /**
   * Drop the per-context transcript caches belonging to the deleted
   * transcript — the cached file pointer and the cached metadata (title,
   * tag, ...). A cache key names its transcript: session id + project
   * directory. The same id in another project directory keeps its cached
   * pointer and metadata: if its title has fallen outside both 64KB
   * windows, a later re-append could not restore it from the tail.
   *
   * Returns the metadata entries and started identities dropped, so
   * restoreSessionWrites can put them back when the transcript survives
   * its removal.
   */
  private forgetSessionCaches(
    sessionId: UUID,
    transcriptPath: string,
  ): {
    metadata: Array<[string, SessionMetadata]>
    startedKeys: string[]
  } {
    const deleted = resolvePath(transcriptPath)
    const namesDeletedTranscript = (key: string): boolean => {
      if (!key.startsWith(`${sessionId}\0`)) return false
      const parts = key.split('\0')
      const projectDir = parts[1] ?? ''
      if (projectDir) {
        return (
          resolvePath(join(projectDir, `${sessionId}.jsonl`)) === deleted
        )
      }
      // No explicit project directory: the key's transcript is the one
      // its cached pointer already resolves to. A pointerless SDK entry
      // still names its destination cwd in the key's third component —
      // compare the transcript that key derives, so a same-id session in
      // another cwd keeps its cached metadata. A pointerless global entry
      // names no destination of its own, and the id alone names the
      // deletion's transcript.
      const pointer = this.sessionFiles.get(key)
      if (pointer) return resolvePath(pointer) === deleted
      if (splitSessionFileKey(key).cwd !== null) {
        return resolvePath(this.transcriptPathForKey(key)) === deleted
      }
      return true
    }
    // Read the sibling pointers before dropping them below: a metadata
    // entry's transcript is the one its own cached pointer resolves to.
    const droppedMetadata: Array<[string, SessionMetadata]> = []
    for (const key of [...this.sessionMetadata.keys()]) {
      if (namesDeletedTranscript(key)) {
        const entry = this.sessionMetadata.get(key)
        if (entry) droppedMetadata.push([key, entry])
        this.sessionMetadata.delete(key)
      }
    }
    // The started identities for the deleted transcript are released
    // with its caches: a deleted session must not keep retaining its
    // identity in a long-running host (#2489). They ride in the snapshot
    // with the metadata, so a failed removal restores them together.
    const droppedStartedKeys: string[] = []
    for (const key of [...this.startedSessionKeys.keys()]) {
      if (namesDeletedTranscript(key)) {
        droppedStartedKeys.push(key)
        this.startedSessionKeys.delete(key)
      }
    }
    for (const key of [...this.sessionFiles.keys()]) {
      if (namesDeletedTranscript(key)) this.sessionFiles.delete(key)
    }
    return { metadata: droppedMetadata, startedKeys: droppedStartedKeys }
  }

  async forgetDeletedSession(
    sessionId: UUID,
    transcriptPath: string,
  ): Promise<void> {
    const resolved = resolvePath(transcriptPath)
    this.deletedSessionFiles.add(resolved)
    // Count the attempt from the mark, not from the settle below: the
    // count is also the "a deletion is in flight" signal a new turn
    // reusing this id waits on (see waitForDeletionToSettle), and the
    // window it must cover starts at the mark — before flush() — not
    // after it. Both callers pair every forget with finishDeletedSession
    // on all paths, so the count always returns to zero.
    this.pendingDeletionAttempts.set(
      resolved,
      (this.pendingDeletionAttempts.get(resolved) ?? 0) + 1,
    )
    this.existingSessionFiles.delete(sessionId)
    // The session is gone; its buffered entries have nowhere to go.
    this.pendingEntries.delete(resolved)
    if (this.sessionFile && this.isDeletedSessionFile(this.sessionFile)) {
      this.resetSessionFile()
    }
    // Let an in-flight drain finish so no write lands after the caller
    // removes the file; queued appends for it are now skipped. Drain only
    // — flush() would also wait for tracked writes to finish, and a turn
    // parked on this deletion (see waitForDeletionToSettle) holds its
    // count until it settles, which is this call: that wait never ends.
    await this.drainWriteQueues()
    // flush() does not wait for direct appends. One that passed the deleted
    // check before the path was marked can still be waiting on mkdir or the
    // file lock, and would recreate the file after the caller removes it.
    const inFlight = [...this.pendingDirectAppends]
      .filter(([path]) => this.isDeletedSessionFile(path))
      .flatMap(([, appends]) => [...appends])
    await Promise.allSettled(inFlight)
    // The session is gone for good: drop its per-context caches too, or a
    // later query reusing its id and cwd hits the same sessionFileKey and
    // the fresh transcript inherits the deleted session's cached title/tag
    // (the fresh file's tail holds neither, so the stale cache stands on
    // re-append). Only the caches naming the deleted transcript are
    // dropped: the same id in another project directory keeps its own.
    // The deleter runs in another context, so a current-context-only clear
    // cannot reach these entries. Only after the settle above: a flush
    // failure leaves the transcript on disk, and its caches must survive
    // with it. The dropped metadata is kept for restoreSessionWrites, in
    // case the removal itself fails and the transcript survives. A later
    // overlapping deletion of the same transcript merges into the snapshot
    // instead of replacing it: the first attempt may have dropped the only
    // entry holding the title, and the second would otherwise overwrite it
    // with an empty set. The snapshot stays until finishDeletedSession runs
    // for the last overlapping attempt.
    const dropped = this.forgetSessionCaches(sessionId, transcriptPath)
    const existing = this.droppedSessionMetadata.get(resolved)
    if (existing) {
      for (const [key, entry] of dropped.metadata) {
        const prior = existing.metadata.find(([priorKey]) => priorKey === key)
        if (prior) {
          // A concurrent update recreated this entry after the first deletion
          // dropped it: keep both sides' fields, the newer entry winning on
          // the fields it defines.
          prior[1] = mergeSessionMetadata(prior[1], entry)
        } else {
          existing.metadata.push([key, entry])
        }
      }
      for (const key of dropped.startedKeys) existing.startedKeys.add(key)
    } else {
      this.droppedSessionMetadata.set(resolved, {
        metadata: dropped.metadata,
        startedKeys: new Set(dropped.startedKeys),
      })
    }
  }

  /**
   * Undo forgetDeletedSession for a transcript that could not be removed.
   * The metadata cache entries and started identities dropped for it are
   * restored — but only when the transcript is still on disk. A fresh
   * session at a recycled path also calls this (via materializeSessionFile)
   * to un-mark the path, and restoring the deleted session's title/tag
   * there would hand them to the new transcript: when the file is gone the
   * snapshot is consumed (discarded) instead. When the file survives, a
   * live update may have recreated an entry under the same key while
   * deletion was pending, so the saved fields are merged with the live
   * entry instead of skipping the key (which lost the title/tag) or
   * overwriting it (which lost the concurrent update). The restored entries
   * count against the cache bound, like any other write. The snapshot
   * itself stays until finishDeletedSession runs for the last overlapping
   * deletion attempt, so a still-running attempt can restore from it too.
   * The file pointer needs no snapshot: it re-derives from the context
   * identity, and the eviction fix restores it when the transcript exists.
   */
  restoreSessionWrites(transcriptPath: string): void {
    const resolved = resolvePath(transcriptPath)
    // Another deletion attempt for this transcript is still in flight:
    // its unlink may yet remove the file, so the write block must stay
    // until the last attempt settles. Un-marking here would let a
    // replacement turn write to the surviving file, only for the other
    // attempt's unlink to remove its data — and leave the path unmarked,
    // so later metadata appends could recreate the deleted transcript.
    // The snapshot stays too: the remaining attempt restores from it if
    // its own removal fails, or discards it via finishDeletedSession if
    // it succeeds. The caller's own attempt is counted, so "another" is
    // a count above one; a fresh session at a recycled path restores with
    // no attempt in flight and is unaffected.
    if ((this.pendingDeletionAttempts.get(resolved) ?? 0) > 1) return
    this.deletedSessionFiles.delete(resolved)
    const dropped = this.droppedSessionMetadata.get(resolved)
    if (!dropped || !existsSync(resolved)) {
      // No transcript to restore into (recycled path): consume the snapshot
      // so the new transcript never inherits the deleted session's title/tag.
      this.droppedSessionMetadata.delete(resolved)
      return
    }
    for (const [key, entry] of dropped.metadata) {
      const current = this.sessionMetadata.get(key)
      if (!current) {
        // Copy: the snapshot stays until the deletion attempts finish, so
        // the live cache must not alias its entries.
        this.sessionMetadata.set(key, { ...entry })
      } else {
        // A live update recreated this entry while deletion was pending:
        // keep its fields and fill the saved ones (title, tag) back in
        // around it.
        this.sessionMetadata.set(key, mergeSessionMetadata(entry, current))
      }
    }
    // The surviving session is established again: its started identities
    // were dropped with its caches above, so restore them with the
    // metadata — otherwise a later switch would treat it as provisional
    // and migrate its title into the next session.
    for (const key of dropped.startedKeys) {
      this.startedSessionKeys.set(key, true)
    }
    this.boundSessionCaches()
  }

  /**
   * Mark one deletion attempt finished for a transcript forgetDeletedSession
   * dropped the caches for. The snapshot survives while other attempts for
   * the same transcript are still running, so an overlapping deletion whose
   * removal fails can still restore from it. Once the last attempt finishes
   * the snapshot is discarded: the transcript is either gone (nothing can
   * restore it any more) or it survived and the failure path already
   * restored the entries — either way keeping it would leak one snapshot
   * per deletion. Callers must restore on the failure path before this,
   * as deleteSession and deleteSessionFiles do. The deleted-file marker is
   * untouched: only restoreSessionWrites (or a fresh session at a recycled
   * path) clears it.
   */
  finishDeletedSession(transcriptPath: string): void {
    const resolved = resolvePath(transcriptPath)
    const inFlight = this.pendingDeletionAttempts.get(resolved)
    if (inFlight === undefined) return
    if (inFlight > 1) {
      this.pendingDeletionAttempts.set(resolved, inFlight - 1)
      return
    }
    this.pendingDeletionAttempts.delete(resolved)
    this.droppedSessionMetadata.delete(resolved)
    // The last attempt settled: a new turn parked on this transcript
    // (see materializeSessionFile) may proceed now.
    this.notifyDeletionSettled(resolved)
  }

  private async getExistingSessionFile(
    sessionId: UUID,
  ): Promise<string | null> {
    const cached = this.existingSessionFiles.get(sessionId)
    if (cached) return cached

    const targetFile = getTranscriptPathForSession(sessionId)
    try {
      await stat(targetFile)
      this.existingSessionFiles.set(sessionId, targetFile)
      return targetFile
    } catch (e) {
      if (isFsInaccessible(e)) return null
      throw e
    }
  }

  /**
   * True when a transcript already exists at exactly this path. Unlike
   * getExistingSessionFile, this stats the caller's path directly instead of
   * the sessionId-keyed cache, so a session that moved project directories
   * cannot mistake another directory's file for this one.
   */
  private async transcriptExists(filePath: string): Promise<boolean> {
    try {
      await stat(filePath)
      return true
    } catch (e) {
      if (isFsInaccessible(e)) return false
      throw e
    }
  }

  private async persistToRemote(sessionId: UUID, entry: TranscriptMessage) {
    if (isShuttingDown()) {
      return
    }

    // CCR v2 path: write as internal worker event
    if (this.internalEventWriter) {
      try {
        await this.internalEventWriter(
          'transcript',
          entry as unknown as Record<string, unknown>,
          {
            ...(isCompactBoundaryMessage(entry) && { isCompaction: true }),
            ...(entry.agentId && { agentId: entry.agentId }),
          },
        )
      } catch {
        logEvent('tengu_session_persistence_failed', {})
        logForDebugging('Failed to write transcript as internal event')
      }
      return
    }

    // v1 Session Ingress path
    if (
      !isEnvTruthy(process.env.ENABLE_SESSION_PERSISTENCE) ||
      !this.remoteIngressUrl
    ) {
      return
    }

    const success = await sessionIngress.appendSessionLog(
      sessionId,
      entry,
      this.remoteIngressUrl,
    )

    if (!success) {
      logEvent('tengu_session_persistence_failed', {})
      gracefulShutdownSync(1, 'other')
    }
  }

  setRemoteIngressUrl(url: string): void {
    this.remoteIngressUrl = url
    logForDebugging(`Remote persistence enabled with URL: ${url}`)
    if (url) {
      // If using CCR, don't delay messages by any more than 10ms.
      this.FLUSH_INTERVAL_MS = REMOTE_FLUSH_INTERVAL_MS
    }
  }

  setInternalEventWriter(writer: InternalEventWriter): void {
    this.internalEventWriter = writer
    logForDebugging(
      'CCR v2 internal event writer registered for transcript persistence',
    )
    // Use fast flush interval for CCR v2
    this.FLUSH_INTERVAL_MS = REMOTE_FLUSH_INTERVAL_MS
  }

  setInternalEventReader(reader: InternalEventReader): void {
    this.internalEventReader = reader
    logForDebugging(
      'CCR v2 internal event reader registered for session resume',
    )
  }

  setInternalSubagentEventReader(reader: InternalEventReader): void {
    this.internalSubagentEventReader = reader
    logForDebugging(
      'CCR v2 subagent event reader registered for session resume',
    )
  }

  getInternalEventReader(): InternalEventReader | null {
    return this.internalEventReader
  }

  getInternalSubagentEventReader(): InternalEventReader | null {
    return this.internalSubagentEventReader
  }
}

export type TeamInfo = {
  teamName?: string
  agentName?: string
}

// Filter out already-recorded messages before passing to insertMessageChain.
// Without this, after compaction messagesToKeep (same UUIDs as pre-compact
// messages) are dedup-skipped by appendEntry but still advance the parentUuid
// cursor in insertMessageChain, causing new messages to chain from pre-compact
// UUIDs instead of the post-compact summary — orphaning the compact boundary.
//
// `startingParentUuidHint`: used by useLogMessages to pass the parent from
// the previous incremental slice, avoiding an O(n) scan to rediscover it.
//
// Skip-tracking: already-recorded messages are tracked as the parent ONLY if
// they form a PREFIX (appear before any new message). This handles both cases:
//  - Growing-array callers (QueryEngine, queryHelpers, LocalMainSessionTask,
//    trajectory): recorded messages are always a prefix → tracked → correct
//    parent chain for new messages.
//  - Compaction (useLogMessages): new CB/summary appear FIRST, then recorded
//    messagesToKeep → not a prefix → not tracked → CB gets parentUuid=null
//    (correct: truncates --continue chain at compact boundary).
export async function recordTranscript(
  messages: Message[],
  teamInfo?: TeamInfo,
  startingParentUuidHint?: UUID,
  allMessages?: readonly Message[],
): Promise<UUID | null> {
  const cleanedMessages = cleanMessagesForLogging(messages, allMessages)
  const sessionId = getSessionId() as UUID
  const messageSet = await getSessionMessages(sessionId)
  const newMessages: typeof cleanedMessages = []
  let startingParentUuid: UUID | undefined = startingParentUuidHint
  let seenNewMessage = false
  for (const m of cleanedMessages) {
    if (messageSet.has(m.uuid as UUID)) {
      // Only track skipped messages that form a prefix. After compaction,
      // messagesToKeep appear AFTER new CB/summary, so this skips them.
      if (!seenNewMessage && isChainParticipant(m)) {
        startingParentUuid = m.uuid as UUID
      }
    } else {
      newMessages.push(m)
      seenNewMessage = true
    }
  }
  if (newMessages.length > 0) {
    await getProject().insertMessageChain(
      newMessages,
      false,
      undefined,
      startingParentUuid,
      teamInfo,
    )
  }
  // Return the last ACTUALLY recorded chain-participant's UUID, OR the
  // prefix-tracked UUID if no new chain participants were recorded. This lets
  // callers (useLogMessages) maintain the correct parent chain even when the
  // slice is all-recorded (rewind, /resume scenarios where every message is
  // already in messageSet). Progress is skipped — it's written to the JSONL
  // but nothing chains TO it (see isChainParticipant).
  const lastRecorded = newMessages.findLast(isChainParticipant)
  return (lastRecorded?.uuid as UUID | undefined) ?? startingParentUuid ?? null
}

export async function recordSidechainTranscript(
  messages: Message[],
  agentId?: string,
  startingParentUuid?: UUID | null,
  { captureDestination = true }: { captureDestination?: boolean } = {},
) {
  await getProject().insertSidechainTranscript(
    cleanMessagesForLogging(messages), agentId, startingParentUuid, captureDestination,
  )
}

export async function recordQueueOperation(queueOp: QueueOperationMessage) {
  await getProject().insertQueueOperation(queueOp)
}

/**
 * Remove a message from the transcript by UUID.
 * Used when a tombstone is received for an orphaned message.
 */
export async function removeTranscriptMessage(targetUuid: UUID): Promise<void> {
  await getProject().removeMessageByUuid(targetUuid)
}

export async function recordFileHistorySnapshot(
  messageId: UUID,
  snapshot: FileHistorySnapshot,
  isSnapshotUpdate: boolean,
) {
  await getProject().insertFileHistorySnapshot(
    messageId,
    snapshot,
    isSnapshotUpdate,
  )
}

export async function recordAttributionSnapshot(
  snapshot: AttributionSnapshotMessage,
) {
  await getProject().insertAttributionSnapshot(snapshot)
}

export async function recordContentReplacement(
  replacements: ContentReplacementRecord[],
  agentId?: AgentId,
) {
  await getProject().insertContentReplacement(replacements, agentId)
}

export async function recordSpeculationAccept(
  entry: SpeculationAcceptMessage,
): Promise<void> {
  await getProject().appendEntry(entry)
}

export async function recordGoalState(
  goal: GoalStateEntry['goal'],
  sessionId: UUID = getSessionId() as UUID,
) {
  await getProject().insertGoalState(goal, sessionId)
}

/**
 * Call before deleting a saved session's transcript: blocks every later
 * write to it in this process and waits for pending writes to settle.
 */
export async function forgetDeletedSession(
  sessionId: UUID,
  transcriptPath: string,
): Promise<void> {
  await getProject().forgetDeletedSession(sessionId, transcriptPath)
}

/**
 * Undo forgetDeletedSession when the transcript is still on disk (its removal
 * failed), so this process keeps writing to it instead of dropping writes.
 */
export function restoreSessionWrites(transcriptPath: string): void {
  getProject().restoreSessionWrites(transcriptPath)
}

/**
 * Mark one deletion attempt finished for a transcript forgetDeletedSession
 * dropped the caches for; discards its metadata snapshot once the last
 * overlapping attempt finishes. Call after the removal (or after restoring
 * on the failure path) in every delete path that called
 * forgetDeletedSession.
 */
export function finishDeletedSession(transcriptPath: string): void {
  getProject().finishDeletedSession(transcriptPath)
}

/**
 * Reset the session file pointer after switchSession/regenerateSessionId.
 * The new file is created lazily on the first user/assistant message.
 */
export async function resetSessionFilePointer() {
  getProject().resetSessionFile()
}

/**
 * Adopt the existing session file after --continue/--resume (non-fork).
 * Call after switchSession + resetSessionFilePointer + restoreSessionMetadata:
 * getTranscriptPath() now derives the resumed file's path from the switched
 * sessionId, and the cache holds the final metadata (--name title, resumed
 * mode/tag/agent).
 *
 * Setting sessionFile here — instead of waiting for materializeSessionFile
 * on the first user message — lets the exit cleanup handler's
 * reAppendSessionMetadata run (it bails when sessionFile is null). Without
 * this, `-c -n foo` + quit-before-message drops the title on the floor:
 * the in-memory cache is correct but never written. The resumed file
 * already exists on disk (we loaded from it), so this can't create an
 * orphan the way a fresh --name session would.
 *
 * skipTitleRefresh: restoreSessionMetadata populated the cache from the
 * same disk read microseconds ago, so refreshing from the tail here is a
 * no-op — unless --name was used, in which case it would clobber the fresh
 * CLI title with the stale disk value. After this write, disk == cache and
 * later calls (compaction, exit cleanup) absorb SDK writes normally.
 */
export function adoptResumedSessionFile(): void {
  const project = getProject()
  project.sessionFile = getTranscriptPath()
  // The resumed session is established, not provisional: mark it started
  // so a later switch does not migrate its title/agent/worktree away.
  project.markCurrentSessionStarted()
  project.reAppendSessionMetadata(true)
}

/**
 * Append a context-collapse commit entry to the transcript. One entry per
 * commit, in commit order. On resume these are collected into an ordered
 * array and handed to restoreFromEntries() which rebuilds the commit log.
 */
export async function recordContextCollapseCommit(commit: {
  collapseId: string
  summaryUuid: string
  summaryContent: string
  summary: string
  firstArchivedUuid: string
  lastArchivedUuid: string
  archivedCount: number
}): Promise<void> {
  const sessionId = getSessionId() as UUID
  if (!sessionId) return
  await getProject().appendEntry({
    type: 'marble-origami-commit',
    sessionId,
    ...commit,
  })
}

/**
 * Snapshot the staged queue + spawn state. Written after each ctx-agent
 * spawn resolves (when staged contents may have changed). Last-wins on
 * restore — the loader keeps only the most recent snapshot entry.
 */
export async function recordContextCollapseSnapshot(snapshot: {
  staged: Array<{
    startUuid: string
    endUuid: string
    summary: string
    risk: number
    stagedAt: number
  }>
  armed: boolean
  lastSpawnTokens: number
}): Promise<void> {
  const sessionId = getSessionId() as UUID
  if (!sessionId) return
  await getProject().appendEntry({
    type: 'marble-origami-snapshot',
    sessionId,
    ...snapshot,
  })
}

export async function flushSessionStorage(): Promise<void> {
  await getProject().flush()
}

export async function hydrateRemoteSession(
  sessionId: string,
  ingressUrl: string,
): Promise<boolean> {
  switchSession(asSessionId(sessionId))

  const project = getProject()

  try {
    const remoteLogs = await sessionIngress.getSessionLogs(
      sessionId,
      ingressUrl,
    )
    if (remoteLogs === null || remoteLogs.length === 0) {
      logForDebugging('Remote session hydration returned no transcript')
      logForDiagnosticsNoPII('error', 'hydrate_remote_session_read_fail')
      return false
    }

    // Ensure the project directory and session file exist
    const projectDir = getProjectDir(getProjectRoot())
    await mkdir(projectDir, { recursive: true, mode: 0o700 })

    const sessionFile = getTranscriptPathForSession(sessionId)

    await project.replaceTranscriptFile(
      sessionFile,
      serializeTranscriptEntries(remoteLogs),
    )

    logForDebugging(`Hydrated ${remoteLogs.length} entries from remote`)
    return remoteLogs.length > 0
  } catch (error) {
    logForDebugging(`Error hydrating session from remote: ${error}`)
    logForDiagnosticsNoPII('error', 'hydrate_remote_session_fail')
    return false
  } finally {
    // Set remote ingress URL after hydrating the remote session
    // to ensure we've always synced with the remote session
    // prior to enabling persistence
    project.setRemoteIngressUrl(ingressUrl)
  }
}

/**
 * Hydrate session state from CCR v2 internal events.
 * Fetches foreground and subagent events via the registered readers,
 * extracts transcript entries from payloads, and writes them to the
 * local transcript files (main + per-agent).
 * The server handles compaction filtering — it returns events starting
 * from the latest compaction boundary.
 */
export async function hydrateFromCCRv2InternalEvents(
  sessionId: string,
): Promise<boolean> {
  const startMs = Date.now()
  switchSession(asSessionId(sessionId))

  const project = getProject()
  const reader = project.getInternalEventReader()
  if (!reader) {
    logForDebugging('No internal event reader registered for CCR v2 resume')
    return false
  }

  try {
    // Fetch foreground events
    const events = await reader()
    if (!events || events.length === 0) {
      logForDebugging('CCR v2 hydration returned no foreground transcript')
      logForDiagnosticsNoPII('error', 'hydrate_ccr_v2_read_fail')
      return false
    }

    const projectDir = getProjectDir(getProjectRoot())
    await mkdir(projectDir, { recursive: true, mode: 0o700 })

    // Commit the foreground transcript before reporting hydration success.
    const sessionFile = getTranscriptPathForSession(sessionId)
    await project.replaceTranscriptFile(
      sessionFile,
      serializeTranscriptEntries(events.map(event => event.payload)),
    )

    logForDebugging(
      `Hydrated ${events.length} foreground entries from CCR v2 internal events`,
    )

    // Fetch and write subagent events
    let subagentEventCount = 0
    let subagentWriteFailures = 0
    const subagentReader = project.getInternalSubagentEventReader()
    if (subagentReader) {
      const subagentEvents = await subagentReader()
      if (subagentEvents === null) {
        logForDebugging('Failed to read CCR v2 subagent events for resume')
        logForDiagnosticsNoPII('error', 'hydrate_ccr_v2_subagent_read_fail')
        return false
      }
      if (subagentEvents.length > 0) {
        subagentEventCount = subagentEvents.length
        // Group by agent_id
        const byAgent = new Map<string, Record<string, unknown>[]>()
        for (const e of subagentEvents) {
          const agentId = e.agent_id || ''
          if (!agentId) continue
          let list = byAgent.get(agentId)
          if (!list) {
            list = []
            byAgent.set(agentId, list)
          }
          list.push(e.payload)
        }

        // Agent files are independent commits. Queue them together so a
        // failed transcript does not prevent or corrupt its siblings.
        await Promise.all(
          Array.from(byAgent, async ([agentId, entries]) => {
            const agentFile = getAgentTranscriptPath(asAgentId(agentId))
            try {
              await mkdir(dirname(agentFile), { recursive: true, mode: 0o700 })
              await project.replaceTranscriptFile(
                agentFile,
                serializeTranscriptEntries(entries),
              )
            } catch {
              subagentWriteFailures++
              logForDebugging(
                'Failed to hydrate one CCR v2 subagent transcript',
              )
              logForDiagnosticsNoPII(
                'error',
                'hydrate_ccr_v2_subagent_write_fail',
              )
            }
          }),
        )

        if (subagentWriteFailures === 0) {
          logForDebugging(
            `Hydrated ${subagentEvents.length} subagent entries ` +
              `across ${byAgent.size} agents`,
          )
        }
      }
    }

    if (subagentWriteFailures > 0) return false

    logForDiagnosticsNoPII('info', 'hydrate_ccr_v2_completed', {
      duration_ms: Date.now() - startMs,
      event_count: events.length,
      subagent_event_count: subagentEventCount,
    })
    return events.length > 0
  } catch (error) {
    // Re-throw epoch mismatch so the worker doesn't race against gracefulShutdown
    if (
      error instanceof Error &&
      error.message === 'CCRClient: Epoch mismatch (409)'
    ) {
      throw error
    }
    logForDebugging(`Error hydrating session from CCR v2: ${error}`)
    logForDiagnosticsNoPII('error', 'hydrate_ccr_v2_fail')
    return false
  }
}

function extractFirstPrompt(transcript: TranscriptMessage[]): string {
  const textContent = getFirstMeaningfulUserMessageTextContent(transcript)
  if (textContent) {
    let result = textContent.replace(/\n/g, ' ').trim()

    // Store a reasonably long version for display-time truncation
    // The actual truncation will be applied at display time based on terminal width
    if (result.length > 200) {
      result = result.slice(0, 200).trim() + '…'
    }

    return result
  }

  return 'No prompt'
}

/**
 * Returns the first meaningful user text from the transcript, scanning from the start.
 * Skips meta/compact-summary entries and non-meaningful command or metadata content.
 */
export function getFirstMeaningfulUserMessageTextContent<T extends Message>(
  transcript: T[],
): string | undefined {
  for (const msg of transcript) {
    if (msg.type !== 'user' || msg.isMeta) continue
    // Skip compact summary messages - they should not be treated as the first prompt
    if ('isCompactSummary' in msg && msg.isCompactSummary) continue

    const content = msg.message?.content
    if (!content) continue

    // Collect all text values. For array content (common in VS Code where
    // IDE metadata tags come before the user's actual prompt), iterate all
    // text blocks so we don't miss the real prompt hidden behind
    // <ide_selection>/<ide_opened_file> blocks.
    const texts: string[] = []
    if (typeof content === 'string') {
      texts.push(content)
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block.type === 'text' && block.text) {
          texts.push(block.text)
        }
      }
    }

    for (const textContent of texts) {
      if (!textContent) continue

      const commandNameTag = extractTag(textContent, COMMAND_NAME_TAG)
      if (commandNameTag) {
        const commandName = commandNameTag.replace(/^\//, '')

        // If it's a built-in command, then it's unlikely to provide
        // meaningful context (e.g. `/model sonnet`)
        if (getBuiltInCommandNames().has(commandName)) {
          continue
        } else {
          // Otherwise, for custom commands, then keep it only if it has
          // arguments (e.g. `/review reticulate splines`)
          const commandArgs = extractTag(textContent, 'command-args')?.trim()
          if (!commandArgs) {
            continue
          }
          // Return clean formatted command instead of raw XML
          return `${commandNameTag} ${commandArgs}`
        }
      }

      // Format bash input with ! prefix (as user typed it). Checked before
      // the generic XML skip so bash-mode sessions get a meaningful title.
      const bashInput = extractTag(textContent, 'bash-input')
      if (bashInput) {
        return `! ${bashInput}`
      }

      // Skip non-meaningful messages (local command output, hook output,
      // autonomous tick prompts, task notifications, pure IDE metadata tags)
      if (SKIP_FIRST_PROMPT_PATTERN.test(textContent)) {
        continue
      }

      return textContent
    }
  }
  return undefined
}

export function removeExtraFields(
  transcript: TranscriptMessage[],
): SerializedMessage[] {
  return transcript.map(m => {
    const { isSidechain, parentUuid, ...serializedMessage } = m
    return serializedMessage
  })
}

/**
 * Splice the preserved segment back into the chain after compaction.
 *
 * Preserved messages exist in the JSONL with their ORIGINAL pre-compact
 * parentUuids (recordTranscript dedup-skipped them — can't rewrite).
 * The internal chain (keep[i+1]→keep[i]) is intact; only endpoints need
 * patching: head→anchor, and anchor's other children→tail. Anchor is the
 * last summary for suffix-preserving, boundary itself for prefix-preserving.
 *
 * Only the LAST seg-boundary is relinked — earlier segs were summarized
 * into it. Everything physically before the absolute-last boundary (except
 * preservedUuids) is deleted, which handles all multi-boundary shapes
 * without special-casing.
 *
 * Mutates the Map in place.
 */
function applyPreservedSegmentRelinks(
  messages: Map<UUID, TranscriptMessage>,
): {
  relinkFailed: boolean
} {
  let relinkFailed = false
  type Seg = NonNullable<
    SystemCompactBoundaryMessage['compactMetadata']['preservedSegment']
  >

  // Find the absolute-last boundary and the last seg-boundary (can differ:
  // manual /compact after reactive compact → seg is stale).
  let lastSeg: Seg | undefined
  let lastSegBoundaryIdx = -1
  let absoluteLastBoundaryIdx = -1
  const entryIndex = new Map<UUID, number>()
  let i = 0
  for (const entry of messages.values()) {
    entryIndex.set(entry.uuid, i)
    if (isCompactBoundaryMessage(entry)) {
      absoluteLastBoundaryIdx = i
      const seg = entry.compactMetadata?.preservedSegment
      if (seg) {
        lastSeg = seg
        lastSegBoundaryIdx = i
      }
    }
    i++
  }
  // No seg anywhere → no-op. findUnresolvedToolUse etc. read the full map.
  if (!lastSeg) return { relinkFailed }

  // Seg stale (no-seg boundary came after): skip relink, still prune at
  // absolute — otherwise the stale preserved chain becomes a phantom leaf.
  const segIsLive = lastSegBoundaryIdx === absoluteLastBoundaryIdx

  // Validate tail→head BEFORE mutating so malformed metadata never keeps
  // the full pre-compact history alive on resume. If the walk breaks, mark
  // the relink as failed and fall through to absolute-boundary pruning.
  const preservedUuids = new Set<UUID>()
  if (segIsLive) {
    const walkSeen = new Set<UUID>()
    const tailInTranscript = messages.has(lastSeg.tailUuid)
    const headInTranscript = messages.has(lastSeg.headUuid)
    const anchorInTranscript = messages.has(lastSeg.anchorUuid)
    let cur = messages.get(lastSeg.tailUuid)
    let reachedHead = false
    let failureKind:
      | 'missing_tail'
      | 'missing_parent'
      | 'null_parent_before_head'
      | 'cycle_before_head'
      | 'missing_anchor' = 'missing_tail'
    let lastSeenUuid: UUID | undefined
    let lastSeenType: TranscriptMessage['type'] | undefined
    let breakParentUuid: UUID | null | undefined

    while (cur) {
      if (walkSeen.has(cur.uuid)) {
        failureKind = 'cycle_before_head'
        break
      }
      walkSeen.add(cur.uuid)
      preservedUuids.add(cur.uuid)
      lastSeenUuid = cur.uuid
      lastSeenType = cur.type
      if (cur.uuid === lastSeg.headUuid) {
        reachedHead = true
        break
      }
      breakParentUuid = cur.parentUuid
      if (!breakParentUuid) {
        failureKind = 'null_parent_before_head'
        break
      }
      const next = messages.get(breakParentUuid)
      if (!next) {
        failureKind = 'missing_parent'
        break
      }
      cur = next
    }

    if (!reachedHead || !anchorInTranscript) {
      if (!anchorInTranscript && reachedHead) {
        failureKind = 'missing_anchor'
      }
      // tail→head walk broke — a UUID in the preserved segment isn't in the
      // transcript. Fail closed: keep only the post-boundary chain instead of
      // loading the full pre-compact history on resume.
      relinkFailed = true
      preservedUuids.clear()
      logEvent('tengu_relink_walk_broken', {
        failureKind:
          failureKind as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        tailInTranscript,
        headInTranscript,
        anchorInTranscript,
        walkSteps: walkSeen.size,
        transcriptSize: messages.size,
        tailIndex: entryIndex.get(lastSeg.tailUuid),
        headIndex: entryIndex.get(lastSeg.headUuid),
        anchorIndex: entryIndex.get(lastSeg.anchorUuid),
        lastSeenType:
          lastSeenType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        breakParentInTranscript: Boolean(
          breakParentUuid && messages.has(breakParentUuid),
        ),
        breakParentIsNull: breakParentUuid === null,
      })
      logForDiagnosticsNoPII('warn', 'relink_walk_broken', {
        failureKind,
        tailInTranscript,
        headInTranscript,
        anchorInTranscript,
        walkSteps: walkSeen.size,
        transcriptSize: messages.size,
      })
      logForDebugging(
        `[sessionStorage] preserved-segment relink failed: kind=${failureKind} tail=${lastSeg.tailUuid} head=${lastSeg.headUuid} anchor=${lastSeg.anchorUuid} lastSeen=${lastSeenUuid ?? 'none'} breakParent=${breakParentUuid ?? 'null'}`,
      )
    }
  }

  if (segIsLive && !relinkFailed) {
    const head = messages.get(lastSeg.headUuid)
    if (head) {
      messages.set(lastSeg.headUuid, {
        ...head,
        parentUuid: lastSeg.anchorUuid,
      })
    }
    // Tail-splice: anchor's other children → tail. No-op if already pointing
    // at tail (the useLogMessages race case).
    for (const [uuid, msg] of messages) {
      if (msg.parentUuid === lastSeg.anchorUuid && uuid !== lastSeg.headUuid) {
        messages.set(uuid, { ...msg, parentUuid: lastSeg.tailUuid })
      }
    }
    // Zero stale usage: on-disk input_tokens reflect pre-compact context
    // (~190K) — stripStaleUsage only patched in-memory copies that were
    // dedup-skipped. Without this, resume → immediate autocompact spiral.
    for (const uuid of preservedUuids) {
      const msg = messages.get(uuid)
      if (msg?.type !== 'assistant') continue
      messages.set(uuid, {
        ...msg,
        message: {
          ...msg.message,
          usage: {
            ...msg.message.usage,
            input_tokens: 0,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      })
    }
  }

  // Prune everything physically before the absolute-last boundary that
  // isn't preserved. preservedUuids empty when !segIsLive → full prune.
  const toDelete: UUID[] = []
  for (const [uuid] of messages) {
    const idx = entryIndex.get(uuid)
    if (
      idx !== undefined &&
      idx < absoluteLastBoundaryIdx &&
      !preservedUuids.has(uuid)
    ) {
      toDelete.push(uuid)
    }
  }
  for (const uuid of toDelete) messages.delete(uuid)
  return { relinkFailed }
}

const PERSISTED_OUTPUT_TAG = Buffer.from('<persisted-output>')
const TOOL_USE_RESULT_KEY = Buffer.from('"toolUseResult":')

function isJsonWhitespaceByte(byte: number | undefined): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d
}

function skipJsonWhitespace(buf: Buffer, index: number, end: number): number {
  let i = index
  while (i < end && isJsonWhitespaceByte(buf[i])) i++
  return i
}

function findJsonValueEnd(buf: Buffer, start: number, end: number): number {
  let i = skipJsonWhitespace(buf, start, end)
  const first = buf[i]
  if (first === undefined) return end

  if (first === 0x22) {
    i++
    let escapeNext = false
    while (i < end) {
      const byte = buf[i]!
      if (escapeNext) {
        escapeNext = false
      } else if (byte === 0x5c) {
        escapeNext = true
      } else if (byte === 0x22) {
        return i + 1
      }
      i++
    }
    return end
  }

  if (first === 0x7b || first === 0x5b) {
    const stack = [first]
    i++
    let inString = false
    let escapeNext = false
    while (i < end) {
      const byte = buf[i]!
      if (escapeNext) {
        escapeNext = false
      } else if (inString) {
        if (byte === 0x5c) escapeNext = true
        else if (byte === 0x22) inString = false
      } else if (byte === 0x22) {
        inString = true
      } else if (byte === 0x7b || byte === 0x5b) {
        stack.push(byte)
      } else if (byte === 0x7d || byte === 0x5d) {
        const open = stack.at(-1)
        if (
          (byte === 0x7d && open === 0x7b) ||
          (byte === 0x5d && open === 0x5b)
        ) {
          stack.pop()
          if (stack.length === 0) return i + 1
        }
      }
      i++
    }
    return end
  }

  while (i < end) {
    const byte = buf[i]!
    if (byte === 0x2c || byte === 0x7d) return i
    i++
  }
  return end
}

function stripPersistedToolUseResultFromLine(line: Buffer): Buffer {
  if (
    line.indexOf(PERSISTED_OUTPUT_TAG) === -1 ||
    line.indexOf(TOOL_USE_RESULT_KEY) === -1
  ) {
    return line
  }

  let depth = 0
  let inString = false
  let escapeNext = false
  const keyLen = TOOL_USE_RESULT_KEY.length

  for (let i = 0; i <= line.length - keyLen; i++) {
    const byte = line[i]!
    if (escapeNext) {
      escapeNext = false
      continue
    }
    if (inString) {
      if (byte === 0x5c) escapeNext = true
      else if (byte === 0x22) inString = false
      continue
    }
    if (byte === 0x22) {
      if (
        depth === 1 &&
        line.compare(TOOL_USE_RESULT_KEY, 0, keyLen, i, i + keyLen) === 0
      ) {
        const valueEnd = findJsonValueEnd(line, i + keyLen, line.length)
        let removeStart = i
        let removeEnd = valueEnd
        const afterValue = skipJsonWhitespace(line, valueEnd, line.length)

        if (afterValue < line.length && line[afterValue] === 0x2c) {
          removeEnd = afterValue + 1
        } else {
          let beforeKey = i - 1
          while (beforeKey >= 0 && isJsonWhitespaceByte(line[beforeKey])) {
            beforeKey--
          }
          if (beforeKey >= 0 && line[beforeKey] === 0x2c) {
            removeStart = beforeKey
          }
        }

        return Buffer.concat([
          line.subarray(0, removeStart),
          line.subarray(removeEnd),
        ])
      }
      inString = true
      continue
    }
    if (byte === 0x7b || byte === 0x5b) depth++
    else if (byte === 0x7d || byte === 0x5d) depth--
  }

  return line
}

export function stripPersistedToolUseResultsFromJSONLBuffer(buf: Buffer): Buffer {
  if (
    buf.indexOf(PERSISTED_OUTPUT_TAG) === -1 ||
    buf.indexOf(TOOL_USE_RESULT_KEY) === -1
  ) {
    return buf
  }

  const NEWLINE = 0x0a
  const chunks: Buffer[] = []
  let changed = false
  let start = 0

  while (start < buf.length) {
    let end = buf.indexOf(NEWLINE, start)
    let hasNewline = true
    if (end === -1) {
      end = buf.length
      hasNewline = false
    }
    const line = buf.subarray(start, end)
    const sanitized = stripPersistedToolUseResultFromLine(line)
    if (sanitized !== line) changed = true
    chunks.push(sanitized)
    if (hasNewline) chunks.push(buf.subarray(end, end + 1))
    start = end + (hasNewline ? 1 : 0)
  }

  return changed ? Buffer.concat(chunks) : buf
}

function forEachParsedJSONLBufferEntry<T>(
  buf: Buffer,
  visit: (entry: T) => void,
  logParseContent = true,
): void {
  const parse = logParseContent ? jsonParse : JSON.parse
  const bufLen = buf.length
  let start = 0

  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    start = 3
  }

  while (start < bufLen) {
    let end = buf.indexOf(0x0a, start)
    if (end === -1) end = bufLen

    const line = buf.toString('utf8', start, end).trim()
    start = end + 1
    if (!line) continue

    try {
      visit(parse(line) as T)
    } catch {
      // Skip malformed lines
    }
  }
}

/**
 * Delete messages that Snip executions removed from the in-memory array,
 * and relink parentUuid across the gaps.
 *
 * Unlike compact_boundary which truncates a prefix, snip removes
 * middle ranges. The JSONL is append-only, so removed messages stay on disk
 * and the surviving messages' parentUuid chains walk through them. Without
 * this filter, buildConversationChain reconstructs the full unsnipped history
 * and resume immediately PTLs (adamr-20260320-165831: 397K displayed → 1.65M
 * actual).
 *
 * Deleting alone is not enough: the surviving message AFTER a removed range
 * has parentUuid pointing INTO the gap. buildConversationChain would hit
 * messages.get(undefined) and stop, orphaning everything before the gap. So
 * after delete we relink: for each survivor with a dangling parentUuid, walk
 * backward through the removed region's own parent links to the first
 * non-removed ancestor.
 *
 * The boundary records removedUuids at execution time so we can replay the
 * exact removal on load. Older boundaries without removedUuids are skipped —
 * resume loads their pre-snip history (the pre-fix behavior).
 *
 * Mutates the Map in place.
 */
function applySnipRemovals(messages: Map<UUID, TranscriptMessage>): void {
  // Structural check — snipMetadata only exists on the boundary subtype.
  // Avoids the subtype literal which is in excluded-strings.txt
  // (HISTORY_SNIP is internal-only; the literal must not leak into external builds).
  type WithSnipMeta = { snipMetadata?: { removedUuids?: UUID[] } }
  const toDelete = new Set<UUID>()
  for (const entry of messages.values()) {
    const removedUuids = (entry as WithSnipMeta).snipMetadata?.removedUuids
    if (!removedUuids) continue
    for (const uuid of removedUuids) toDelete.add(uuid)
  }
  if (toDelete.size === 0) return

  // Capture each to-delete entry's own parentUuid BEFORE deleting so we can
  // walk backward through contiguous removed ranges. Entries not in the Map
  // (already absent, e.g. from a prior compact_boundary prune) contribute no
  // link; the relink walk will stop at the gap and pick up null (chain-root
  // behavior — same as if compact truncated there, which it did).
  const deletedParent = new Map<UUID, UUID | null>()
  let removedCount = 0
  for (const uuid of toDelete) {
    const entry = messages.get(uuid)
    if (!entry) continue
    deletedParent.set(uuid, entry.parentUuid)
    messages.delete(uuid)
    removedCount++
  }

  // Relink survivors with dangling parentUuid. Walk backward through
  // deletedParent until we hit a UUID not in toDelete (or null). Path
  // compression: after resolving, seed the map with the resolved link so
  // subsequent survivors sharing the same chain segment don't re-walk.
  const resolve = (start: UUID): UUID | null => {
    const path: UUID[] = []
    let cur: UUID | null | undefined = start
    while (cur && toDelete.has(cur)) {
      path.push(cur)
      cur = deletedParent.get(cur)
      if (cur === undefined) {
        cur = null
        break
      }
    }
    for (const p of path) deletedParent.set(p, cur)
    return cur
  }
  let relinkedCount = 0
  for (const [uuid, msg] of messages) {
    if (!msg.parentUuid || !toDelete.has(msg.parentUuid)) continue
    messages.set(uuid, { ...msg, parentUuid: resolve(msg.parentUuid) })
    relinkedCount++
  }

  logEvent('tengu_snip_resume_filtered', {
    removed_count: removedCount,
    relinked_count: relinkedCount,
  })
}

/**
 * O(n) single-pass: find the message with the latest timestamp matching a predicate.
 * Replaces the `[...values].filter(pred).sort((a,b) => Date(b)-Date(a))[0]` pattern
 * which is O(n log n) + 2n Date allocations.
 */
function findLatestMessage<T extends { timestamp: string }>(
  messages: Iterable<T>,
  predicate: (m: T) => boolean,
): T | undefined {
  let latest: T | undefined
  let maxTime = -Infinity
  for (const m of messages) {
    if (!predicate(m)) continue
    const t = Date.parse(m.timestamp)
    if (t > maxTime) {
      maxTime = t
      latest = m
    }
  }
  return latest
}

/**
 * Builds a conversation chain from a leaf message to root
 * @param messages Map of all messages
 * @param leafMessage The leaf message to start from
 * @returns Array of messages from root to leaf
 */
export function buildConversationChain(
  messages: Map<UUID, TranscriptMessage>,
  leafMessage: TranscriptMessage,
): TranscriptMessage[] {
  const transcript: TranscriptMessage[] = []
  const seen = new Set<UUID>()
  let currentMsg: TranscriptMessage | undefined = leafMessage
  while (currentMsg) {
    if (seen.has(currentMsg.uuid)) {
      logError(
        new Error(
          `Cycle detected in parentUuid chain at message ${currentMsg.uuid}. Returning partial transcript.`,
        ),
      )
      logEvent('tengu_chain_parent_cycle', {})
      break
    }
    seen.add(currentMsg.uuid)
    transcript.push(currentMsg)
    currentMsg = currentMsg.parentUuid
      ? messages.get(currentMsg.parentUuid)
      : undefined
  }
  transcript.reverse()
  return recoverOrphanedParallelToolResults(messages, transcript, seen)
}

/**
 * Post-pass for buildConversationChain: recover sibling assistant blocks and
 * tool_results that the single-parent walk orphaned.
 *
 * Streaming (claude.ts:~2024) emits one AssistantMessage per content_block_stop
 * — N parallel tool_uses → N messages, distinct uuid, same message.id. Each
 * tool_result's sourceToolAssistantUUID points to its own one-block assistant,
 * so insertMessageChain's override (line ~894) writes each TR's parentUuid to a
 * DIFFERENT assistant. The topology is a DAG; the walk above is a linked-list
 * traversal and keeps only one branch.
 *
 * Two loss modes observed in production (both fixed here):
 *   1. Sibling assistant orphaned: walk goes prev→asstA→TR_A→next, drops asstB
 *      (same message.id, chained off asstA) and TR_B.
 *   2. Progress-fork (legacy, pre-#23537): each tool_use asst had a progress
 *      child (continued the write chain) AND a TR child. Walk followed
 *      progress; TRs were dropped. No longer written (progress removed from
 *      transcript persistence), but old transcripts still have this shape.
 *
 * Read-side fix: the write topology is already on disk for old transcripts;
 * this recovery pass handles them.
 */
function recoverOrphanedParallelToolResults(
  messages: Map<UUID, TranscriptMessage>,
  chain: TranscriptMessage[],
  seen: Set<UUID>,
): TranscriptMessage[] {
  type ChainAssistant = Extract<TranscriptMessage, { type: 'assistant' }>
  const chainAssistants = chain.filter(
    (m): m is ChainAssistant => m.type === 'assistant',
  )
  if (chainAssistants.length === 0) return chain

  // Anchor = last on-chain member of each sibling group. chainAssistants is
  // already in chain order, so later iterations overwrite → last wins.
  const anchorByMsgId = new Map<string, ChainAssistant>()
  for (const a of chainAssistants) {
    if (a.message.id) anchorByMsgId.set(a.message.id, a)
  }

  // O(n) precompute: sibling groups and TR index. Prefer the result's
  // sourceToolAssistantUUID over its write parent: a late parallel result can be
  // parented to another result or an intermediate non-virtual message when the
  // linear write chain has already moved past its assistant. The source uuid is
  // the pairing authority; parentUuid is only the legacy/fork fallback.
  const siblingsByMsgId = new Map<string, TranscriptMessage[]>()
  const toolResultsByAsst = new Map<UUID, TranscriptMessage[]>()
  for (const m of messages.values()) {
    if (m.type === 'assistant' && m.message.id) {
      const group = siblingsByMsgId.get(m.message.id)
      if (group) group.push(m)
      else siblingsByMsgId.set(m.message.id, [m])
    } else if (
      m.type === 'user' &&
      Array.isArray(m.message.content) &&
      m.message.content.some(b => b.type === 'tool_result')
    ) {
      const ownerUuid = 'sourceToolAssistantUUID' in m && m.sourceToolAssistantUUID
        ? m.sourceToolAssistantUUID
        : m.parentUuid
      if (!ownerUuid) continue
      const group = toolResultsByAsst.get(ownerUuid)
      if (group) group.push(m)
      else toolResultsByAsst.set(ownerUuid, [m])
    }
  }

  // For each message.id group touching the chain: collect off-chain siblings,
  // then off-chain TRs for ALL members. Splice right after the last on-chain
  // member so the group stays contiguous for normalizeMessagesForAPI's merge
  // and every TR lands after its tool_use.
  const processedGroups = new Set<string>()
  const inserts = new Map<UUID, TranscriptMessage[]>()
  let recoveredCount = 0
  for (const asst of chainAssistants) {
    const msgId = asst.message.id
    if (!msgId || processedGroups.has(msgId)) continue
    processedGroups.add(msgId)

    const group = siblingsByMsgId.get(msgId) ?? [asst]
    const orphanedSiblings = group.filter(s => !seen.has(s.uuid))
    const orphanedTRs: TranscriptMessage[] = []
    for (const member of group) {
      const trs = toolResultsByAsst.get(member.uuid)
      if (!trs) continue
      for (const tr of trs) {
        if (!seen.has(tr.uuid)) orphanedTRs.push(tr)
      }
    }
    if (orphanedSiblings.length === 0 && orphanedTRs.length === 0) continue

    // Timestamp sort keeps content-block / completion order; stable-sort
    // preserves JSONL write order on ties.
    orphanedSiblings.sort((a, b) => a.timestamp.localeCompare(b.timestamp))
    orphanedTRs.sort((a, b) => a.timestamp.localeCompare(b.timestamp))

    const anchor = anchorByMsgId.get(msgId)!
    const recovered = [...orphanedSiblings, ...orphanedTRs]
    for (const r of recovered) seen.add(r.uuid)
    recoveredCount += recovered.length
    inserts.set(anchor.uuid, recovered)
  }

  if (recoveredCount === 0) return chain
  logEvent('tengu_chain_parallel_tr_recovered', {
    recovered_count: recoveredCount,
  })

  const result: TranscriptMessage[] = []
  for (const m of chain) {
    result.push(m)
    const toInsert = inserts.get(m.uuid)
    if (toInsert) result.push(...toInsert)
  }
  return result
}

/**
 * Find the latest turn_duration checkpoint in the reconstructed chain and
 * compare its recorded messageCount against the chain's position at that
 * point. Emits tengu_resume_consistency_delta for BigQuery monitoring of
 * write→load round-trip drift — the class of bugs where snip/compact/
 * parallel-TR operations mutate in-memory but the parentUuid walk on disk
 * reconstructs a different set (adamr-20260320-165831: 397K displayed →
 * 1.65M actual on resume).
 *
 * delta > 0: resume loaded MORE than in-session (the usual failure mode)
 * delta < 0: resume loaded FEWER (chain truncation — #22453 class)
 * delta = 0: round-trip consistent
 *
 * Called from loadConversationForResume — fires once per resume, not on
 * /share or log-listing chain rebuilds.
 */
export function checkResumeConsistency(chain: Message[]): void {
  for (let i = chain.length - 1; i >= 0; i--) {
    const m = chain[i]!
    if (m.type !== 'system' || m.subtype !== 'turn_duration') continue
    const expected = m.messageCount
    if (expected === undefined) return
    // `i` is the 0-based index of the checkpoint in the reconstructed chain.
    // The checkpoint was appended AFTER messageCount messages, so its own
    // position should be messageCount (i.e., i === expected).
    const actual = i
    logEvent('tengu_resume_consistency_delta', {
      expected,
      actual,
      delta: actual - expected,
      chain_length: chain.length,
      checkpoint_age_entries: chain.length - 1 - i,
    })
    return
  }
}

/**
 * Builds a file history snapshot chain from the conversation
 */
function buildFileHistorySnapshotChain(
  fileHistorySnapshots: Map<UUID, FileHistorySnapshotMessage>,
  conversation: TranscriptMessage[],
): FileHistorySnapshot[] {
  const snapshots: FileHistorySnapshot[] = []
  // messageId → last index in snapshots[] for O(1) update lookup
  const indexByMessageId = new Map<string, number>()
  for (const message of conversation) {
    const snapshotMessage = fileHistorySnapshots.get(message.uuid)
    if (!snapshotMessage) {
      continue
    }
    const { snapshot, isSnapshotUpdate } = snapshotMessage
    const existingIndex = isSnapshotUpdate
      ? indexByMessageId.get(snapshot.messageId)
      : undefined
    if (existingIndex === undefined) {
      indexByMessageId.set(snapshot.messageId, snapshots.length)
      snapshots.push(snapshot)
    } else {
      snapshots[existingIndex] = snapshot
    }
  }
  return snapshots
}

/**
 * Builds an attribution snapshot chain from the conversation.
 * Unlike file history snapshots, attribution snapshots are returned in full
 * because they use generated UUIDs (not message UUIDs) and represent
 * cumulative state that should be restored on session resume.
 */
function buildAttributionSnapshotChain(
  attributionSnapshots: Map<UUID, AttributionSnapshotMessage>,
  _conversation: TranscriptMessage[],
): AttributionSnapshotMessage[] {
  // Return all attribution snapshots - they will be merged during restore
  return Array.from(attributionSnapshots.values())
}

/**
 * Loads a transcript from a JSON or JSONL file and converts it to LogOption format
 * @param filePath Path to the transcript file (.json or .jsonl)
 * @returns LogOption containing the transcript messages
 * @throws Error if file doesn't exist or contains invalid data
 */
export async function loadTranscriptFromFile(
  filePath: string,
): Promise<LogOption> {
  if (filePath.endsWith('.jsonl')) {
    const {
      messages,
      summaries,
      customTitles,
      tags,
      fileHistorySnapshots,
      attributionSnapshots,
      contextCollapseCommits,
      contextCollapseSnapshot,
      leafUuids,
      contentReplacements,
      codeModes,
      worktreeStates,
      goalStates,
      sessionBranches,
    } = await loadTranscriptFile(filePath)

    if (messages.size === 0) {
      throw new Error('No messages found in JSONL file')
    }

    // Find the most recent leaf message using pre-computed leaf UUIDs
    const leafMessage = findLatestMessage(messages.values(), msg =>
      leafUuids.has(msg.uuid),
    )

    if (!leafMessage) {
      throw new Error('No valid conversation chain found in JSONL file')
    }

    // Build the conversation chain backwards from leaf to root
    const transcript = buildConversationChain(messages, leafMessage)

    const summary = summaries.get(leafMessage.uuid)
    const customTitle = customTitles.get(leafMessage.sessionId as UUID)
    const tag = tags.get(leafMessage.sessionId as UUID)
    const sessionId = leafMessage.sessionId as UUID
    return {
      ...convertToLogOption(
        transcript,
        0,
        summary,
        customTitle,
        buildFileHistorySnapshotChain(fileHistorySnapshots, transcript),
        tag,
        filePath,
        buildAttributionSnapshotChain(attributionSnapshots, transcript),
        undefined,
        contentReplacements.get(sessionId) ?? [],
      ),
      contextCollapseCommits: contextCollapseCommits.filter(
        e => e.sessionId === sessionId,
      ),
      contextCollapseSnapshot:
        contextCollapseSnapshot?.sessionId === sessionId
          ? contextCollapseSnapshot
          : undefined,
      worktreeSession: worktreeStates.has(sessionId)
        ? worktreeStates.get(sessionId)
        : undefined,
      codeMode: codeModes.get(sessionId),
      goal: goalStates.get(sessionId),
      sessionBranch: sessionBranches.get(sessionId),
    }
  }

  // json log files
  const content = await readFile(filePath, { encoding: 'utf-8' })
  let parsed: unknown

  try {
    parsed = jsonParse(content)
  } catch (error) {
    throw new Error(`Invalid JSON in transcript file: ${error}`)
  }

  let messages: TranscriptMessage[]

  if (Array.isArray(parsed)) {
    messages = parsed
  } else if (parsed && typeof parsed === 'object' && 'messages' in parsed) {
    if (!Array.isArray(parsed.messages)) {
      throw new Error('Transcript messages must be an array')
    }
    messages = parsed.messages
  } else {
    throw new Error(
      'Transcript must be an array of messages or an object with a messages array',
    )
  }

  return convertToLogOption(
    messages,
    0,
    undefined,
    undefined,
    undefined,
    undefined,
    filePath,
  )
}

/**
 * Checks if a user message has visible content (text or image, not just tool_result).
 * Tool results are displayed as part of collapsed groups, not as standalone messages.
 * Also excludes meta messages which are not shown to the user.
 */
function hasVisibleUserContent(message: TranscriptMessage): boolean {
  if (message.type !== 'user') return false

  // Meta messages are not shown to the user
  if (message.isMeta) return false

  const content = message.message?.content
  if (!content) return false

  // String content is always visible
  if (typeof content === 'string') {
    return content.trim().length > 0
  }

  // Array content: check for text or image blocks (not tool_result)
  if (Array.isArray(content)) {
    return content.some(
      block =>
        block.type === 'text' ||
        block.type === 'image' ||
        block.type === 'document',
    )
  }

  return false
}

/**
 * Checks if an assistant message has visible text content (not just tool_use blocks).
 * Tool uses are displayed as grouped/collapsed UI elements, not as standalone messages.
 */
function hasVisibleAssistantContent(message: TranscriptMessage): boolean {
  if (message.type !== 'assistant') return false

  const content = message.message?.content
  if (!content || !Array.isArray(content)) return false

  // Check for text block (not just tool_use/thinking blocks)
  return content.some(
    block =>
      block.type === 'text' &&
      typeof block.text === 'string' &&
      block.text.trim().length > 0,
  )
}

/**
 * Counts visible messages that would appear as conversation turns in the UI.
 * Excludes:
 * - System, attachment, and progress messages
 * - User messages with isMeta flag (hidden from user)
 * - User messages that only contain tool_result blocks (displayed as collapsed groups)
 * - Assistant messages that only contain tool_use blocks (displayed as collapsed groups)
 */
function countVisibleMessages(transcript: TranscriptMessage[]): number {
  let count = 0
  for (const message of transcript) {
    switch (message.type) {
      case 'user':
        // Count user messages with visible content (text, image, not just tool_result or meta)
        if (hasVisibleUserContent(message)) {
          count++
        }
        break
      case 'assistant':
        // Count assistant messages with text content (not just tool_use)
        if (hasVisibleAssistantContent(message)) {
          count++
        }
        break
      case 'attachment':
      case 'system':
      case 'progress':
        // These message types are not counted as visible conversation turns
        break
    }
  }
  return count
}

function convertToLogOption(
  transcript: TranscriptMessage[],
  value: number = 0,
  summary?: string,
  customTitle?: string,
  fileHistorySnapshots?: FileHistorySnapshot[],
  tag?: string,
  fullPath?: string,
  attributionSnapshots?: AttributionSnapshotMessage[],
  agentSetting?: string,
  contentReplacements?: ContentReplacementRecord[],
): LogOption {
  if (transcript.length === 0) {
    throw new Error('convertToLogOption: cannot convert empty transcript')
  }
  const lastMessage = transcript.at(-1)!
  const firstMessage = transcript[0]!

  // Get the first user message for the prompt
  const firstPrompt = extractFirstPrompt(transcript)

  // Create timestamps from message timestamps
  const created = new Date(firstMessage.timestamp)
  const modified = new Date(lastMessage.timestamp)

  return {
    date: lastMessage.timestamp,
    messages: removeExtraFields(transcript),
    fullPath,
    value,
    created,
    modified,
    firstPrompt,
    messageCount: countVisibleMessages(transcript),
    isSidechain: firstMessage.isSidechain,
    teamName: firstMessage.teamName,
    agentName: firstMessage.agentName,
    agentSetting,
    leafUuid: lastMessage.uuid,
    summary,
    customTitle,
    tag,
    fileHistorySnapshots: fileHistorySnapshots,
    attributionSnapshots: attributionSnapshots,
    contentReplacements,
    gitBranch: lastMessage.gitBranch,
    projectPath: firstMessage.cwd,
  }
}

async function trackSessionBranchingAnalytics(
  logs: LogOption[],
): Promise<void> {
  const sessionIdCounts = new Map<string, number>()
  let maxCount = 0
  for (const log of logs) {
    const sessionId = getSessionIdFromLog(log)
    if (sessionId) {
      const newCount = (sessionIdCounts.get(sessionId) || 0) + 1
      sessionIdCounts.set(sessionId, newCount)
      maxCount = Math.max(newCount, maxCount)
    }
  }

  // Early exit if no duplicates detected
  if (maxCount <= 1) {
    return
  }

  // Count sessions with branches and calculate stats using functional approach
  const branchCounts = Array.from(sessionIdCounts.values()).filter(c => c > 1)
  const sessionsWithBranches = branchCounts.length
  const totalBranches = branchCounts.reduce((sum, count) => sum + count, 0)

  logEvent('tengu_session_forked_branches_fetched', {
    total_sessions: sessionIdCounts.size,
    sessions_with_branches: sessionsWithBranches,
    max_branches_per_session: Math.max(...branchCounts),
    avg_branches_per_session: Math.round(totalBranches / sessionsWithBranches),
    total_transcript_count: logs.length,
  })
}

export async function fetchLogs(limit?: number): Promise<LogOption[]> {
  const projectDir = getProjectDir(getProjectRoot())
  const logs = await getSessionFilesLite(projectDir, limit, getProjectRoot())

  await trackSessionBranchingAnalytics(logs)

  return logs
}

/**
 * Append an entry to a session file. Creates the parent dir if missing.
 */
/* eslint-disable custom-rules/no-sync-fs -- sync callers (exit cleanup, materialize) */
function appendEntryToFile(
  fullPath: string,
  entry: Record<string, unknown>,
): void {
  const fs = getFsImplementation()
  if (project?.isDeletedSessionFile(fullPath)) return
  const line = jsonStringify(entry) + '\n'
  if (project?._deferSynchronousAppend(fullPath, line)) return
  fs.mkdirSync(dirname(fullPath), { mode: 0o700 })
  withTranscriptFileLockSync(fullPath, () => {
    fs.appendFileSync(fullPath, line, { mode: 0o600 })
  })
}

/**
 * Sync tail read for reAppendSessionMetadata's external-writer check.
 * fstat on the already-open fd (no extra path lookup); reads the same
 * LITE_READ_BUF_SIZE window that readLiteMetadata scans. Returns empty
 * string on any error so callers fall through to unconditional behavior.
 */
function readFileTailSync(fullPath: string): string {
  let fd: number | undefined
  try {
    fd = openSync(fullPath, 'r')
    const st = fstatSync(fd)
    const tailOffset = Math.max(0, st.size - LITE_READ_BUF_SIZE)
    const buf = Buffer.allocUnsafe(
      Math.min(LITE_READ_BUF_SIZE, st.size - tailOffset),
    )
    const bytesRead = readSync(fd, buf, 0, buf.length, tailOffset)
    return buf.toString('utf8', 0, bytesRead)
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // closeSync can throw; swallow to preserve return '' contract
      }
    }
  }
}
/* eslint-enable custom-rules/no-sync-fs */

export async function saveCustomTitle(
  sessionId: UUID,
  customTitle: string,
  fullPath?: string,
  source: 'user' | 'auto' = 'user',
) {
  // Fall back to computed path if fullPath is not provided
  const resolvedPath = fullPath ?? getTranscriptPathForSession(sessionId)
  appendEntryToFile(resolvedPath, {
    type: 'custom-title',
    customTitle,
    sessionId,
  })
  // Cache for current session only (for immediate visibility)
  if (sessionId === getSessionId()) {
    getProject().currentSessionTitle = customTitle
  }
  logEvent('tengu_session_renamed', {
    source:
      source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}

/**
 * Persist an AI-generated title to the JSONL as a distinct `ai-title` entry.
 *
 * Writing a separate entry type (vs. reusing `custom-title`) is load-bearing:
 * - Read preference: readers prefer `customTitle` field over `aiTitle`, so
 *   a user rename always wins regardless of append order.
 * - Resume safety: `loadTranscriptFile` only populates the `customTitles`
 *   Map from `custom-title` entries, so `restoreSessionMetadata` never
 *   caches an AI title and `reAppendSessionMetadata` never re-appends one
 *   at EOF — avoiding the clobber-on-resume bug where a stale AI title
 *   overwrites a mid-session user rename.
 * - CAS semantics: VS Code's `onlyIfNoCustomTitle` check scans for the
 *   `customTitle` field only, so AI can overwrite its own previous AI
 *   title but never a user title.
 * - Metrics: `tengu_session_renamed` is not fired for AI titles.
 *
 * Because the entry is never re-appended, it scrolls out of the 64KB tail
 * window once enough messages accumulate. Readers (`readLiteMetadata`,
 * `listSessionsImpl`, VS Code `fetchSessions`) fall back to scanning the
 * head buffer for `aiTitle` in that case. Both head and tail reads are
 * bounded (64KB each via `extractLastJsonStringField`), never a full scan.
 *
 * Callers with a stale-write guard (e.g., VS Code client) should prefer
 * passing `persist: false` to the SDK control request and persisting
 * through their own rename path after the guard passes, to avoid a race
 * where the AI title lands after a mid-flight user rename.
 */
export function saveAiGeneratedTitle(sessionId: UUID, aiTitle: string): void {
  appendEntryToFile(getTranscriptPathForSession(sessionId), {
    type: 'ai-title',
    aiTitle,
    sessionId,
  })
}

/**
 * Append a periodic task summary for `claude ps`. Unlike ai-title this is
 * not re-appended by reAppendSessionMetadata — it's a rolling snapshot of
 * what the agent is doing *now*, so staleness is fine; ps reads the most
 * recent one from the tail.
 */
export function saveTaskSummary(sessionId: UUID, summary: string): void {
  appendEntryToFile(getTranscriptPathForSession(sessionId), {
    type: 'task-summary',
    summary,
    sessionId,
    timestamp: new Date().toISOString(),
  })
}

export async function saveTag(sessionId: UUID, tag: string, fullPath?: string) {
  // Fall back to computed path if fullPath is not provided
  const resolvedPath = fullPath ?? getTranscriptPathForSession(sessionId)
  appendEntryToFile(resolvedPath, { type: 'tag', tag, sessionId })
  // Cache for current session only (for immediate visibility)
  if (sessionId === getSessionId()) {
    getProject().currentSessionTag = tag
  }
  logEvent('tengu_session_tagged', {})
}

/**
 * Link a session to a GitHub pull request.
 * This stores the PR number, URL, and repository for tracking and navigation.
 */
export async function linkSessionToPR(
  sessionId: UUID,
  prNumber: number,
  prUrl: string,
  prRepository: string,
  fullPath?: string,
): Promise<void> {
  const resolvedPath = fullPath ?? getTranscriptPathForSession(sessionId)
  appendEntryToFile(resolvedPath, {
    type: 'pr-link',
    sessionId,
    prNumber,
    prUrl,
    prRepository,
    timestamp: new Date().toISOString(),
  })
  // Cache for current session so reAppendSessionMetadata can re-write after compaction
  if (sessionId === getSessionId()) {
    const project = getProject()
    project.currentSessionPrNumber = prNumber
    project.currentSessionPrUrl = prUrl
    project.currentSessionPrRepository = prRepository
  }
  logEvent('tengu_session_linked_to_pr', { prNumber })
}

export function getCurrentSessionTag(sessionId: UUID): string | undefined {
  // Only returns tag for current session (the only one we cache)
  if (sessionId === getSessionId()) {
    return getProject().currentSessionTag
  }
  return undefined
}

export function getCurrentSessionTitle(
  sessionId: SessionId,
): string | undefined {
  // Only returns title for current session (the only one we cache)
  if (sessionId === getSessionId()) {
    return getProject().currentSessionTitle
  }
  return undefined
}

export function getCurrentSessionAgentColor(): string | undefined {
  return getProject().currentSessionAgentColor
}

/**
 * Restore session metadata into in-memory cache on resume.
 * Populates the cache so metadata is available for display (e.g. the
 * agent banner) and re-appended on session exit via reAppendSessionMetadata.
 */
export function restoreSessionMetadata(meta: {
  customTitle?: string
  tag?: string
  agentName?: string
  agentColor?: string
  agentSetting?: string
  mode?: 'coordinator' | 'normal'
  codeMode?: boolean
  worktreeSession?: PersistedWorktreeSession | null
  prNumber?: number
  prUrl?: string
  prRepository?: string
  goal?: GoalStateEntry['goal']
  sessionBranch?: SessionBranchEntry
}): void {
  const project = getProject()
  // ??= so --name (cacheSessionTitle) wins over the resumed
  // session's title. REPL.tsx clears before calling, so /resume is unaffected.
  if (meta.customTitle) project.currentSessionTitle ??= meta.customTitle
  if (meta.tag !== undefined) project.currentSessionTag = meta.tag || undefined
  if (meta.agentName) project.currentSessionAgentName = meta.agentName
  if (meta.agentColor) project.currentSessionAgentColor = meta.agentColor
  if (meta.agentSetting) project.currentSessionAgentSetting = meta.agentSetting
  if (meta.mode) project.currentSessionMode = meta.mode
  project.currentSessionCodeMode = meta.codeMode ?? false
  if (meta.worktreeSession !== undefined)
    project.currentSessionWorktree = meta.worktreeSession
  if (meta.prNumber !== undefined)
    project.currentSessionPrNumber = meta.prNumber
  if (meta.prUrl) project.currentSessionPrUrl = meta.prUrl
  if (meta.prRepository) project.currentSessionPrRepository = meta.prRepository
  // Unlike display-only metadata, absence of a goal-state entry means this
  // resumed session has no goal. Clear any cached goal so adopt/re-append
  // cannot persist a previous session's active goal into this transcript.
  // Keep an explicit null (the transcript's latest goal-state cleared it)
  // as null rather than deleting the field: the clear is evidence, and a
  // later snapshot merge must not resurrect the saved active goal over it.
  project.currentSessionGoal = meta.goal
  // Branch lineage is structural metadata. Absence means this session is not
  // a branch, so clear stale branch cache before it can be re-appended.
  project.currentSessionBranch = meta.sessionBranch ?? undefined
}

/**
 * Clear all cached session metadata (title, tag, agent name/color).
 * Called when /clear creates a new session so stale metadata
 * from the previous session does not leak into the new one.
 */
export function clearSessionMetadata(): void {
  getProject().clearSessionMetadata()
}

/**
 * Re-append cached session metadata (custom title, tag) to the end of the
 * transcript file. Call this after compaction so the metadata stays within
 * the bounded tail window (LITE_READ_BUF_SIZE) that readLiteMetadata scans
 * during progressive loading.
 * Without this, enough post-compaction messages can push the metadata entry
 * out of the window, causing `--resume` to show the auto-generated firstPrompt
 * instead of the user-set session name.
 */
export function reAppendSessionMetadata(): void {
  getProject().reAppendSessionMetadata()
}

export async function saveAgentName(
  sessionId: UUID,
  agentName: string,
  fullPath?: string,
  source: 'user' | 'auto' = 'user',
) {
  const resolvedPath = fullPath ?? getTranscriptPathForSession(sessionId)
  appendEntryToFile(resolvedPath, { type: 'agent-name', agentName, sessionId })
  // Cache for current session only (for immediate visibility)
  if (sessionId === getSessionId()) {
    getProject().currentSessionAgentName = agentName
    void updateSessionName(agentName)
  }
  logEvent('tengu_agent_name_set', {
    source:
      source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}

export async function saveAgentColor(
  sessionId: UUID,
  agentColor: string,
  fullPath?: string,
) {
  const resolvedPath = fullPath ?? getTranscriptPathForSession(sessionId)
  appendEntryToFile(resolvedPath, {
    type: 'agent-color',
    agentColor,
    sessionId,
  })
  // Cache for current session only (for immediate visibility)
  if (sessionId === getSessionId()) {
    getProject().currentSessionAgentColor = agentColor
  }
  logEvent('tengu_agent_color_set', {})
}

/**
 * Cache the session agent setting. Written to disk by materializeSessionFile
 * on the first user message, and re-stamped by reAppendSessionMetadata on exit.
 * Cache-only here to avoid creating metadata-only session files at startup.
 */
export function saveAgentSetting(agentSetting: string): void {
  getProject().currentSessionAgentSetting = agentSetting
}

/**
 * Cache a session title set at startup (--name). Written to disk by
 * materializeSessionFile on the first user message. Cache-only here so no
 * orphan metadata-only file is created before the session ID is finalized.
 */
export function cacheSessionTitle(customTitle: string): void {
  getProject().currentSessionTitle = customTitle
}

/**
 * Cache the session mode. Written to disk by materializeSessionFile on the
 * first user message, and re-stamped by reAppendSessionMetadata on exit.
 * Cache-only here to avoid creating metadata-only session files at startup.
 */
export function saveMode(mode: 'coordinator' | 'normal'): void {
  getProject().currentSessionMode = mode
}

/**
 * Record whether this interactive session uses Code Mode. The transcript
 * metadata is the resume contract: a session must be resumed in the same
 * orchestration mode that wrote it.
 */
export function saveCodeModeState(codeMode: boolean): void {
  getProject().currentSessionCodeMode = codeMode
}

/**
 * Record the session's worktree state for --resume. Written to disk by
 * materializeSessionFile on the first user message and re-stamped by
 * reAppendSessionMetadata on exit. Pass null when exiting a worktree
 * so --resume knows not to cd back into it.
 */
export function saveWorktreeState(
  worktreeSession: PersistedWorktreeSession | null,
): void {
  // Strip ephemeral fields (creationDurationMs, usedSparsePaths) that callers
  // may pass via full WorktreeSession objects — TypeScript structural typing
  // allows this, but we don't want them serialized to the transcript.
  const stripped: PersistedWorktreeSession | null = worktreeSession
    ? {
        originalCwd: worktreeSession.originalCwd,
        worktreePath: worktreeSession.worktreePath,
        worktreeName: worktreeSession.worktreeName,
        worktreeBranch: worktreeSession.worktreeBranch,
        originalBranch: worktreeSession.originalBranch,
        originalHeadCommit: worktreeSession.originalHeadCommit,
        sessionId: worktreeSession.sessionId,
        tmuxSessionName: worktreeSession.tmuxSessionName,
        hookBased: worktreeSession.hookBased,
        projectRootIsWorktree: worktreeSession.projectRootIsWorktree,
      }
    : null
  const project = getProject()
  project.currentSessionWorktree = stripped
  // Write eagerly when the file already exists (mid-session enter/exit).
  // For --worktree startup, sessionFile is null — materializeSessionFile
  // will write it on the first message via reAppendSessionMetadata.
  if (project.sessionFile) {
    appendEntryToFile(project.sessionFile, {
      type: 'worktree-state',
      worktreeSession: stripped,
      sessionId: getSessionId(),
    })
  }
}

/**
 * Extracts the session ID from a log.
 * For lite logs, uses the sessionId field directly.
 * For full logs, extracts from the first message.
 */
export function getSessionIdFromLog(log: LogOption): UUID | undefined {
  // For lite logs, use the direct sessionId field
  if (log.sessionId) {
    return log.sessionId as UUID
  }
  // Fall back to extracting from first message (full logs)
  return log.messages[0]?.sessionId as UUID | undefined
}

/**
 * Checks if a log is a lite log that needs full loading.
 * Lite logs have messages: [] and sessionId set.
 */
export function isLiteLog(log: LogOption): boolean {
  return log.messages.length === 0 && log.sessionId !== undefined
}

/**
 * Loads messages and resume metadata from a lite log or an explicit JSONL path.
 * Returns a new LogOption with populated messages array.
 * Explicit paths select the latest non-sidechain leaf and retain its session ID.
 * If the log is already full or loading fails, returns the original/empty log.
 * Set logParseContent to false to keep transcript bytes out of slow diagnostics.
 */
export async function loadFullLog(
  source: LogOption | string,
  opts?: { logParseContent?: boolean },
): Promise<LogOption> {
  // Explicit file resumes use the same metadata restoration as the picker.
  // The leaf supplies their identity; filenames may have been renamed.
  const fromPath = typeof source === 'string'
  const log: LogOption = fromPath
    ? {
        fullPath: source,
        date: '',
        messages: [],
        value: 0,
        created: new Date(0),
        modified: new Date(0),
        firstPrompt: '',
        messageCount: 0,
        isSidechain: false,
      }
    : source
  // If already full, return as-is
  if (!fromPath && !isLiteLog(log)) {
    return log
  }

  // Use the fullPath from the index entry directly
  const sessionFile = log.fullPath
  if (!sessionFile) {
    return log
  }

  try {
    const {
      messages,
      summaries,
      customTitles,
      tags,
      agentNames,
      agentColors,
      agentSettings,
      prNumbers,
      prUrls,
      prRepositories,
      modes,
      codeModes,
      worktreeStates,
      fileHistorySnapshots,
      attributionSnapshots,
      contentReplacements,
      goalStates,
      sessionBranches,
      contextCollapseCommits,
      contextCollapseSnapshot,
      leafUuids,
    } = await loadTranscriptFile(sessionFile, opts)

    if (messages.size === 0) {
      return log
    }

    // Keep explicit-path resume on the main chain; preserve picker selection.
    const mostRecentLeaf = findLatestMessage(
      messages.values(),
      msg =>
        leafUuids.has(msg.uuid) &&
        (fromPath
          ? !msg.isSidechain
          : msg.type === 'user' || msg.type === 'assistant'),
    )
    if (!mostRecentLeaf) {
      return log
    }

    // Build the conversation chain from this leaf
    const transcript = buildConversationChain(messages, mostRecentLeaf)
    // Leaf's sessionId — forked sessions copy chain[0] from the source, but
    // metadata entries (custom-title etc.) are keyed by the current session.
    const sessionId = mostRecentLeaf.sessionId as UUID | undefined
    return {
      ...log,
      sessionId: fromPath ? sessionId : log.sessionId,
      messages: removeExtraFields(transcript),
      firstPrompt: extractFirstPrompt(transcript),
      messageCount: countVisibleMessages(transcript),
      summary: mostRecentLeaf
        ? summaries.get(mostRecentLeaf.uuid)
        : log.summary,
      customTitle: sessionId ? customTitles.get(sessionId) : log.customTitle,
      tag: sessionId ? tags.get(sessionId) : log.tag,
      agentName: sessionId ? agentNames.get(sessionId) : log.agentName,
      agentColor: sessionId ? agentColors.get(sessionId) : log.agentColor,
      agentSetting: sessionId ? agentSettings.get(sessionId) : log.agentSetting,
      mode: sessionId ? (modes.get(sessionId) as LogOption['mode']) : log.mode,
      codeMode: sessionId ? codeModes.get(sessionId) : log.codeMode,
      worktreeSession:
        sessionId && worktreeStates.has(sessionId)
          ? worktreeStates.get(sessionId)
          : log.worktreeSession,
      prNumber: sessionId ? prNumbers.get(sessionId) : log.prNumber,
      prUrl: sessionId ? prUrls.get(sessionId) : log.prUrl,
      prRepository: sessionId
        ? prRepositories.get(sessionId)
        : log.prRepository,
      gitBranch: mostRecentLeaf?.gitBranch ?? log.gitBranch,
      isSidechain: transcript[0]?.isSidechain ?? log.isSidechain,
      teamName: transcript[0]?.teamName ?? log.teamName,
      leafUuid: mostRecentLeaf?.uuid ?? log.leafUuid,
      fileHistorySnapshots: buildFileHistorySnapshotChain(
        fileHistorySnapshots,
        transcript,
      ),
      attributionSnapshots: buildAttributionSnapshotChain(
        attributionSnapshots,
        transcript,
      ),
      contentReplacements: sessionId
        ? (contentReplacements.get(sessionId) ?? [])
        : log.contentReplacements,
      goal: sessionId ? goalStates.get(sessionId) : log.goal,
      sessionBranch: sessionId
        ? (sessionBranches.get(sessionId) ?? log.sessionBranch)
        : log.sessionBranch,
      // Filter to the resumed session's entries. loadTranscriptFile reads
      // the file sequentially so the array is already in commit order;
      // filter preserves that.
      contextCollapseCommits: sessionId
        ? contextCollapseCommits.filter(e => e.sessionId === sessionId)
        : undefined,
      contextCollapseSnapshot:
        sessionId && contextCollapseSnapshot?.sessionId === sessionId
          ? contextCollapseSnapshot
          : undefined,
    }
  } catch {
    // If loading fails, return the original log
    return log
  }
}

/**
 * Searches for sessions by custom title match.
 * Returns matches sorted by recency (newest first).
 * Uses case-insensitive matching for better UX.
 * Deduplicates by sessionId (keeps most recent per session).
 * Searches across same-repo worktrees by default.
 */
export async function searchSessionsByCustomTitle(
  query: string,
  options?: { limit?: number; exact?: boolean },
): Promise<LogOption[]> {
  const { limit, exact } = options || {}
  // Use worktree-aware loading to search across same-repo sessions
  const worktreePaths = await getWorktreePaths(getProjectRoot())
  const allStatLogs = await getStatOnlyLogsForWorktrees(worktreePaths)
  // Enrich all logs to access customTitle metadata
  const { logs } = await enrichLogs(allStatLogs, 0, allStatLogs.length)
  const normalizedQuery = query.toLowerCase().trim()

  const matchingLogs = logs.filter(log => {
    const title = log.customTitle?.toLowerCase().trim()
    if (!title) return false
    return exact ? title === normalizedQuery : title.includes(normalizedQuery)
  })

  // Deduplicate by sessionId - multiple logs can have the same sessionId
  // if they're different branches of the same conversation. Keep most recent.
  const sessionIdToLog = new Map<UUID, LogOption>()
  for (const log of matchingLogs) {
    const sessionId = getSessionIdFromLog(log)
    if (sessionId) {
      const existing = sessionIdToLog.get(sessionId)
      if (!existing || log.modified > existing.modified) {
        sessionIdToLog.set(sessionId, log)
      }
    }
  }
  const deduplicated = Array.from(sessionIdToLog.values())

  // Sort by recency
  deduplicated.sort((a, b) => b.modified.getTime() - a.modified.getTime())

  // Apply limit if specified
  if (limit) {
    return deduplicated.slice(0, limit)
  }

  return deduplicated
}

/**
 * Metadata entry types that can appear before a compact boundary but must
 * still be loaded (they're session-scoped, not message-scoped).
 * Kept as raw JSON string markers for cheap line filtering during streaming.
 */
const METADATA_TYPE_MARKERS = [
  '"type":"summary"',
  '"type":"custom-title"',
  '"type":"tag"',
  '"type":"agent-name"',
  '"type":"agent-color"',
  '"type":"agent-setting"',
  '"type":"mode"',
  '"type":"code-mode"',
  '"type":"worktree-state"',
  '"type":"pr-link"',
  '"type":"goal-state"',
  '"type":"session-branch"',
]
const METADATA_MARKER_BUFS = METADATA_TYPE_MARKERS.map(m => Buffer.from(m))
// Longest marker plus the leading `{` fits within this bound.
const METADATA_PREFIX_BOUND = 25

// null = carry spans whole chunk. Skips concat when carry provably isn't
// a metadata line (markers sit at byte 1 after `{`).
function resolveMetadataBuf(
  carry: Buffer | null,
  chunkBuf: Buffer,
): Buffer | null {
  if (carry === null || carry.length === 0) return chunkBuf
  if (carry.length < METADATA_PREFIX_BOUND) {
    return Buffer.concat([carry, chunkBuf])
  }
  if (carry[0] === 0x7b /* { */) {
    for (const m of METADATA_MARKER_BUFS) {
      if (carry.compare(m, 0, m.length, 1, 1 + m.length) === 0) {
        return Buffer.concat([carry, chunkBuf])
      }
    }
  }
  const firstNl = chunkBuf.indexOf(0x0a)
  return firstNl === -1 ? null : chunkBuf.subarray(firstNl + 1)
}

/**
 * Lightweight forward scan of [0, endOffset) collecting only metadata-entry lines.
 * Uses raw Buffer chunks and byte-level marker matching — no readline, no per-line
 * string conversion for the ~99% of lines that are message content.
 *
 * Fast path: if a chunk contains zero markers (the common case — metadata entries
 * are <50 per session), the entire chunk is skipped without line splitting.
 */
async function scanPreBoundaryMetadata(
  filePath: string,
  endOffset: number,
): Promise<string[]> {
  const { createReadStream } = await import('fs')
  const NEWLINE = 0x0a

  const stream = createReadStream(filePath, { end: endOffset - 1 })
  const metadataLines: string[] = []
  let carry: Buffer | null = null

  for await (const chunk of stream) {
    const chunkBuf = chunk as Buffer
    const buf = resolveMetadataBuf(carry, chunkBuf)
    if (buf === null) {
      carry = null
      continue
    }

    // Fast path: most chunks contain zero metadata markers. Skip line splitting.
    let hasAnyMarker = false
    for (const m of METADATA_MARKER_BUFS) {
      if (buf.includes(m)) {
        hasAnyMarker = true
        break
      }
    }

    if (hasAnyMarker) {
      let lineStart = 0
      let nl = buf.indexOf(NEWLINE)
      while (nl !== -1) {
        // Bounded marker check: only look within this line's byte range
        for (const m of METADATA_MARKER_BUFS) {
          const mIdx = buf.indexOf(m, lineStart)
          if (mIdx !== -1 && mIdx < nl) {
            metadataLines.push(buf.toString('utf-8', lineStart, nl))
            break
          }
        }
        lineStart = nl + 1
        nl = buf.indexOf(NEWLINE, lineStart)
      }
      carry = buf.subarray(lineStart)
    } else {
      // No markers in this chunk — just preserve the incomplete trailing line
      const lastNl = buf.lastIndexOf(NEWLINE)
      carry = lastNl >= 0 ? buf.subarray(lastNl + 1) : buf
    }

    // Guard against quadratic carry growth for pathological huge lines
    // (e.g., a 10 MB tool-output line with no newline). Real metadata entries
    // are <1 KB, so if carry exceeds this we're mid-message-content — drop it.
    if (carry.length > 64 * 1024) carry = null
  }

  // Final incomplete line (no trailing newline at endOffset)
  if (carry !== null && carry.length > 0) {
    for (const m of METADATA_MARKER_BUFS) {
      if (carry.includes(m)) {
        metadataLines.push(carry.toString('utf-8'))
        break
      }
    }
  }

  return metadataLines
}

/**
 * Byte-level pre-filter that excises dead fork branches before parseJSONL.
 *
 * Every rewind/ctrl-z leaves an orphaned chain branch in the append-only
 * JSONL forever. buildConversationChain walks parentUuid from the latest leaf
 * and discards everything else, but by then parseJSONL has already paid to
 * JSON.parse all of it. Measured on fork-heavy sessions:
 *
 *   41 MB, 99% dead: parseJSONL 56.0 ms -> 3.9 ms (-93%)
 *   151 MB, 92% dead: 47.3 ms -> 9.4 ms (-80%)
 *
 * Sessions with few dead branches (5-7%) see a small win from the overhead of
 * the index pass roughly canceling the parse savings, so this is gated on
 * buffer size (same threshold as SKIP_PRECOMPACT_THRESHOLD).
 *
 * Relies on two invariants verified across 25k+ message lines in local
 * sessions (0 violations):
 *
 *   1. Transcript messages always serialize with parentUuid as the first key.
 *      JSON.stringify emits keys in insertion order and recordTranscript's
 *      object literal puts parentUuid first. So `{"parentUuid":` is a stable
 *      line prefix that distinguishes transcript messages from metadata.
 *
 *   2. Top-level uuid detection is handled by a suffix check + depth check
 *      (see inline comment in the scan loop). toolUseResult/mcpMeta serialize
 *      AFTER uuid with arbitrary server-controlled objects, and agent_progress
 *      entries serialize a nested Message in data BEFORE uuid — both can
 *      produce nested `"uuid":"<36>","timestamp":"` bytes, so suffix alone
 *      is insufficient. When multiple suffix matches exist, a brace-depth
 *      scan disambiguates.
 *
 * The append-only write discipline guarantees parents appear at earlier file
 * offsets than children, so walking backward from EOF always finds them.
 */

/**
 * Disambiguate multiple `"uuid":"<36>","timestamp":"` matches in one line by
 * finding the one at JSON nesting depth 1. String-aware brace counter:
 * `{`/`}` inside string values don't count; `\"` and `\\` inside strings are
 * handled. Candidates is sorted ascending (the scan loop produces them in
 * byte order). Returns the first depth-1 candidate, or the last candidate if
 * none are at depth 1 (shouldn't happen for well-formed JSONL — depth-1 is
 * where the top-level object's fields live).
 *
 * Only called when ≥2 suffix matches exist (agent_progress with a nested
 * Message, or mcpMeta with a coincidentally-suffixed object). Cost is
 * O(max(candidates) - lineStart) — one forward byte pass, stopping at the
 * first depth-1 hit.
 */
function pickDepthOneUuidCandidate(
  buf: Buffer,
  lineStart: number,
  candidates: number[],
): number {
  const QUOTE = 0x22
  const BACKSLASH = 0x5c
  const OPEN_BRACE = 0x7b
  const CLOSE_BRACE = 0x7d
  let depth = 0
  let inString = false
  let escapeNext = false
  let ci = 0
  for (let i = lineStart; ci < candidates.length; i++) {
    if (i === candidates[ci]) {
      if (depth === 1 && !inString) return candidates[ci]!
      ci++
    }
    const b = buf[i]!
    if (escapeNext) {
      escapeNext = false
    } else if (inString) {
      if (b === BACKSLASH) escapeNext = true
      else if (b === QUOTE) inString = false
    } else if (b === QUOTE) inString = true
    else if (b === OPEN_BRACE) depth++
    else if (b === CLOSE_BRACE) depth--
  }
  return candidates.at(-1)!
}

function walkChainBeforeParse(buf: Buffer): Buffer {
  const NEWLINE = 0x0a
  const OPEN_BRACE = 0x7b
  const QUOTE = 0x22
  const PARENT_PREFIX = Buffer.from('{"parentUuid":')
  const UUID_KEY = Buffer.from('"uuid":"')
  const SIDECHAIN_TRUE = Buffer.from('"isSidechain":true')
  const UUID_LEN = 36
  const TS_SUFFIX = Buffer.from('","timestamp":"')
  const TS_SUFFIX_LEN = TS_SUFFIX.length
  const PREFIX_LEN = PARENT_PREFIX.length
  const KEY_LEN = UUID_KEY.length

  // Stride-3 flat index of transcript messages: [lineStart, lineEnd, parentStart].
  // parentStart is the byte offset of the parent uuid's first char, or -1 for null.
  // Metadata lines (summary, mode, file-history-snapshot, etc.) go in metaRanges
  // unfiltered - they lack the parentUuid prefix and downstream needs all of them.
  const msgIdx: number[] = []
  const metaRanges: number[] = []
  const uuidToSlot = new Map<string, number>()

  let pos = 0
  const len = buf.length
  while (pos < len) {
    const nl = buf.indexOf(NEWLINE, pos)
    const lineEnd = nl === -1 ? len : nl + 1
    if (
      lineEnd - pos > PREFIX_LEN &&
      buf[pos] === OPEN_BRACE &&
      buf.compare(PARENT_PREFIX, 0, PREFIX_LEN, pos, pos + PREFIX_LEN) === 0
    ) {
      // `{"parentUuid":null,` or `{"parentUuid":"<36 chars>",`
      const parentStart =
        buf[pos + PREFIX_LEN] === QUOTE ? pos + PREFIX_LEN + 1 : -1
      // The top-level uuid is immediately followed by `","timestamp":"` in
      // user/assistant/attachment entries (the create* helpers put them
      // adjacent; both always defined). But the suffix is NOT unique:
      //   - agent_progress entries carry a nested Message in data.message,
      //     serialized BEFORE top-level uuid — that inner Message has its
      //     own uuid,timestamp adjacent, so its bytes also satisfy the
      //     suffix check.
      //   - mcpMeta/toolUseResult come AFTER top-level uuid and hold
      //     server-controlled Record<string,unknown> — a server returning
      //     {uuid:"<36>",timestamp:"..."} would also match.
      // Collect all suffix matches; a single one is unambiguous (common
      // case), multiple need a brace-depth check to pick the one at
      // JSON nesting depth 1. Entries with NO suffix match (some progress
      // variants put timestamp BEFORE uuid → `"uuid":"<36>"}` at EOL)
      // have only one `"uuid":"` and the first-match fallback is sound.
      let firstAny = -1
      let suffix0 = -1
      let suffixN: number[] | undefined
      let from = pos
      for (;;) {
        const next = buf.indexOf(UUID_KEY, from)
        if (next < 0 || next >= lineEnd) break
        if (firstAny < 0) firstAny = next
        const after = next + KEY_LEN + UUID_LEN
        if (
          after + TS_SUFFIX_LEN <= lineEnd &&
          buf.compare(
            TS_SUFFIX,
            0,
            TS_SUFFIX_LEN,
            after,
            after + TS_SUFFIX_LEN,
          ) === 0
        ) {
          if (suffix0 < 0) suffix0 = next
          else (suffixN ??= [suffix0]).push(next)
        }
        from = next + KEY_LEN
      }
      const uk = suffixN
        ? pickDepthOneUuidCandidate(buf, pos, suffixN)
        : suffix0 >= 0
          ? suffix0
          : firstAny
      if (uk >= 0) {
        const uuidStart = uk + KEY_LEN
        // UUIDs are pure ASCII so latin1 avoids UTF-8 decode overhead.
        const uuid = buf.toString('latin1', uuidStart, uuidStart + UUID_LEN)
        uuidToSlot.set(uuid, msgIdx.length)
        msgIdx.push(pos, lineEnd, parentStart)
      } else {
        metaRanges.push(pos, lineEnd)
      }
    } else {
      metaRanges.push(pos, lineEnd)
    }
    pos = lineEnd
  }

  // Leaf = last non-sidechain entry. isSidechain is the 2nd or 3rd key
  // (after parentUuid, maybe logicalParentUuid) so indexOf from lineStart
  // finds it within a few dozen bytes when present; when absent it spills
  // into the next line, caught by the bounds check.
  let leafSlot = -1
  for (let i = msgIdx.length - 3; i >= 0; i -= 3) {
    const sc = buf.indexOf(SIDECHAIN_TRUE, msgIdx[i]!)
    if (sc === -1 || sc >= msgIdx[i + 1]!) {
      leafSlot = i
      break
    }
  }
  if (leafSlot < 0) return buf

  // Walk parentUuid to root. Collect kept-message line starts and sum their
  // byte lengths so we can decide whether the concat is worth it. A dangling
  // parent (uuid not in file) is the normal termination for forked sessions
  // and post-boundary chains -- same semantics as buildConversationChain.
  // Correctness against index poisoning rests on the timestamp suffix check
  // above: a nested `"uuid":"` match without the suffix never becomes uk.
  const seen = new Set<number>()
  const chain = new Set<number>()
  let chainBytes = 0
  let slot: number | undefined = leafSlot
  while (slot !== undefined) {
    if (seen.has(slot)) break
    seen.add(slot)
    chain.add(msgIdx[slot]!)
    chainBytes += msgIdx[slot + 1]! - msgIdx[slot]!
    const parentStart = msgIdx[slot + 2]!
    if (parentStart < 0) break
    const parent = buf.toString('latin1', parentStart, parentStart + UUID_LEN)
    slot = uuidToSlot.get(parent)
  }

  // parseJSONL cost scales with bytes, not entry count. A session can have
  // thousands of dead entries by count but only single-digit-% of bytes if
  // the dead branches are short turns and the live chain holds the fat
  // assistant responses (measured: 107 MB session, 69% dead entries, 30%
  // dead bytes - index+concat overhead exceeded parse savings). Gate on
  // bytes: only stitch if we would drop at least half the buffer. Metadata
  // is tiny so len - chainBytes approximates dead bytes closely enough.
  // Near break-even the concat memcpy (copying chainBytes into a fresh
  // allocation) dominates, so a conservative 50% gate stays safely on the
  // winning side.
  if (len - chainBytes < len >> 1) return buf

  // Merge chain entries with metadata in original file order. Both msgIdx and
  // metaRanges are already sorted by offset; interleave them into subarray
  // views and concat once.
  const parts: Buffer[] = []
  let m = 0
  for (let i = 0; i < msgIdx.length; i += 3) {
    const start = msgIdx[i]!
    while (m < metaRanges.length && metaRanges[m]! < start) {
      parts.push(buf.subarray(metaRanges[m]!, metaRanges[m + 1]!))
      m += 2
    }
    if (chain.has(start)) {
      parts.push(buf.subarray(start, msgIdx[i + 1]!))
    }
  }
  while (m < metaRanges.length) {
    parts.push(buf.subarray(metaRanges[m]!, metaRanges[m + 1]!))
    m += 2
  }
  return Buffer.concat(parts)
}

/**
 * Loads all messages, summaries, and file history snapshots from a transcript file.
 * Returns the messages, summaries, custom titles, tags, file history snapshots, and attribution snapshots.
 */
export async function loadTranscriptFile(
  filePath: string,
  opts?: { keepAllLeaves?: boolean; logParseContent?: boolean },
): Promise<{
  messages: Map<UUID, TranscriptMessage>
  summaries: Map<UUID, string>
  customTitles: Map<UUID, string>
  tags: Map<UUID, string>
  agentNames: Map<UUID, string>
  agentColors: Map<UUID, string>
  agentSettings: Map<UUID, string>
  prNumbers: Map<UUID, number>
  prUrls: Map<UUID, string>
  prRepositories: Map<UUID, string>
  modes: Map<UUID, string>
  codeModes: Map<UUID, boolean>
  worktreeStates: Map<UUID, PersistedWorktreeSession | null>
  fileHistorySnapshots: Map<UUID, FileHistorySnapshotMessage>
  attributionSnapshots: Map<UUID, AttributionSnapshotMessage>
  contentReplacements: Map<UUID, ContentReplacementRecord[]>
  agentContentReplacements: Map<AgentId, ContentReplacementRecord[]>
  goalStates: Map<UUID, GoalStateEntry['goal']>
  sessionBranches: Map<UUID, SessionBranchEntry>
  contextCollapseCommits: ContextCollapseCommitEntry[]
  contextCollapseSnapshot: ContextCollapseSnapshotEntry | undefined
  leafUuids: Set<UUID>
}> {
  const messages = new Map<UUID, TranscriptMessage>()
  const summaries = new Map<UUID, string>()
  const customTitles = new Map<UUID, string>()
  const tags = new Map<UUID, string>()
  const agentNames = new Map<UUID, string>()
  const agentColors = new Map<UUID, string>()
  const agentSettings = new Map<UUID, string>()
  const prNumbers = new Map<UUID, number>()
  const prUrls = new Map<UUID, string>()
  const prRepositories = new Map<UUID, string>()
  const modes = new Map<UUID, string>()
  const codeModes = new Map<UUID, boolean>()
  const worktreeStates = new Map<UUID, PersistedWorktreeSession | null>()
  const fileHistorySnapshots = new Map<UUID, FileHistorySnapshotMessage>()
  const attributionSnapshots = new Map<UUID, AttributionSnapshotMessage>()
  const contentReplacements = new Map<UUID, ContentReplacementRecord[]>()
  const agentContentReplacements = new Map<
    AgentId,
    ContentReplacementRecord[]
  >()
  const goalStates = new Map<UUID, GoalStateEntry['goal']>()
  const sessionBranches = new Map<UUID, SessionBranchEntry>()
  // Array, not Map — commit order matters (nested collapses).
  const contextCollapseCommits: ContextCollapseCommitEntry[] = []
  // Last-wins — later entries supersede.
  let contextCollapseSnapshot: ContextCollapseSnapshotEntry | undefined

  try {
    // For large transcripts, avoid materializing megabytes of stale content.
    // Single forward chunked read: attribution-snapshot lines are skipped at
    // the fd level (never buffered), compact boundaries truncate the
    // accumulator in-stream. Peak allocation is the OUTPUT size, not the
    // file size — a 151 MB session that is 84% stale attr-snaps allocates
    // ~32 MB instead of 159+64 MB. This matters because mimalloc does not
    // return those pages to the OS even after JS-level GC frees the backing
    // buffers (measured: arrayBuffers=0 after Bun.gc(true) but RSS stuck at
    // ~316 MB on the old scan+strip path vs ~155 MB here).
    //
    // Pre-boundary metadata (agent-setting, mode, pr-link, etc.) is recovered
    // via a cheap byte-level forward scan of [0, boundary).
    let buf: Buffer | null = null
    let metadataLines: string[] | null = null
    let hasPreservedSegment = false
    if (!isEnvTruthy(process.env.OPENCLAUDE_DISABLE_PRECOMPACT_SKIP)) {
      const { size } = await stat(filePath)
      if (size > SKIP_PRECOMPACT_THRESHOLD) {
        const scan = await readTranscriptForLoad(filePath, size)
        buf = scan.postBoundaryBuf
        hasPreservedSegment = scan.hasPreservedSegment
        // >0 means we truncated pre-boundary bytes and must recover
        // session-scoped metadata from that range. A preservedSegment
        // boundary does not truncate (preserved messages are physically
        // pre-boundary), so offset stays 0 unless an EARLIER non-preserved
        // boundary already truncated — in which case the preserved messages
        // for the later boundary are post-that-earlier-boundary and were
        // kept, and we still want the metadata scan.
        if (scan.boundaryStartOffset > 0) {
          metadataLines = await scanPreBoundaryMetadata(
            filePath,
            scan.boundaryStartOffset,
          )
        }
      }
    }
    buf ??= await readFile(filePath)
    // For large buffers (which here means readTranscriptForLoad output with
    // attr-snaps already stripped at the fd level — the <5MB readFile path
    // falls through the size gate below), the dominant cost is parsing dead
    // fork branches that buildConversationChain would discard anyway. Skip
    // when the caller needs all
    // leaves (loadAllLogsFromSessionFile for /insights picks the branch with
    // most user messages, not the latest), when the boundary has a
    // preservedSegment (those messages keep their pre-compact parentUuid on
    // disk -- applyPreservedSegmentRelinks splices them in-memory AFTER
    // parse, so a pre-parse chain walk would drop them as orphans), and when
    // OPENCLAUDE_DISABLE_PRECOMPACT_SKIP is set (that kill switch means
    // "load everything, skip nothing"; this is another skip-before-parse
    // optimization and the scan it depends on for hasPreservedSegment did
    // not run).
    if (
      !opts?.keepAllLeaves &&
      !hasPreservedSegment &&
      !isEnvTruthy(process.env.OPENCLAUDE_DISABLE_PRECOMPACT_SKIP) &&
      buf.length > SKIP_PRECOMPACT_THRESHOLD
    ) {
      buf = walkChainBeforeParse(buf)
    }

    // Resume path: once a tool_result has been replaced with a persisted
    // preview, loading the original toolUseResult blob back into memory is
    // wasted work and can OOM before the replacement re-hydration runs.
    buf = stripPersistedToolUseResultsFromJSONLBuffer(buf)

    // First pass: process metadata-only lines collected during the boundary scan.
    // These populate the session-scoped maps (agentSettings, modes, prNumbers,
    // etc.) for entries written before the compact boundary. Any overlap with
    // the post-boundary buffer is harmless — later values overwrite earlier ones.
    if (metadataLines && metadataLines.length > 0) {
      forEachParsedJSONLBufferEntry<Entry>(
        Buffer.from(metadataLines.join('\n')),
        entry => {
        if (entry.type === 'summary' && entry.leafUuid) {
          summaries.set(entry.leafUuid, entry.summary)
        } else if (entry.type === 'custom-title' && entry.sessionId) {
          customTitles.set(entry.sessionId, entry.customTitle)
        } else if (entry.type === 'tag' && entry.sessionId) {
          tags.set(entry.sessionId, entry.tag)
        } else if (entry.type === 'agent-name' && entry.sessionId) {
          agentNames.set(entry.sessionId, entry.agentName)
        } else if (entry.type === 'agent-color' && entry.sessionId) {
          agentColors.set(entry.sessionId, entry.agentColor)
        } else if (entry.type === 'agent-setting' && entry.sessionId) {
          agentSettings.set(entry.sessionId, entry.agentSetting)
        } else if (entry.type === 'mode' && entry.sessionId) {
          modes.set(entry.sessionId, entry.mode)
        } else if (entry.type === 'code-mode' && entry.sessionId) {
          codeModes.set(entry.sessionId, entry.codeMode)
        } else if (entry.type === 'worktree-state' && entry.sessionId) {
          worktreeStates.set(entry.sessionId, entry.worktreeSession)
        } else if (entry.type === 'pr-link' && entry.sessionId) {
          prNumbers.set(entry.sessionId, entry.prNumber)
          prUrls.set(entry.sessionId, entry.prUrl)
          prRepositories.set(entry.sessionId, entry.prRepository)
        } else if (entry.type === 'goal-state' && entry.sessionId) {
          goalStates.set(entry.sessionId, entry.goal)
        } else if (entry.type === 'session-branch' && entry.sessionId) {
          sessionBranches.set(entry.sessionId, entry)
        }
      }, opts?.logParseContent)
    }

    // Bridge map for legacy progress entries: progress_uuid → progress_parent_uuid.
    // PR #24099 removed progress from isTranscriptMessage, so old transcripts with
    // progress in the parentUuid chain would truncate at buildConversationChain
    // when messages.get(progressUuid) returns undefined. Since transcripts are
    // append-only (parents before children), we record each progress→parent link
    // as we see it, chain-resolving through consecutive progress entries, then
    // rewrite any subsequent message whose parentUuid lands in the bridge.
    const progressBridge = new Map<UUID, UUID | null>()

    forEachParsedJSONLBufferEntry<Entry>(buf, entry => {
      // Legacy progress check runs before the Entry-typed else-if chain —
      // progress is not in the Entry union, so checking it after TypeScript
      // has narrowed `entry` intersects to `never`.
      if (isLegacyProgressEntry(entry)) {
        // Chain-resolve through consecutive progress entries so a later
        // message pointing at the tail of a progress run bridges to the
        // nearest non-progress ancestor in one lookup.
        const parent = entry.parentUuid
        progressBridge.set(
          entry.uuid,
          parent && progressBridge.has(parent)
            ? (progressBridge.get(parent) ?? null)
            : parent,
        )
      } else if (isTranscriptMessage(entry)) {
        if (entry.parentUuid && progressBridge.has(entry.parentUuid)) {
          entry.parentUuid = progressBridge.get(entry.parentUuid) ?? null
        }
        messages.set(entry.uuid, entry)
        // Compact boundary: prior marble-origami-commit entries reference
        // messages that won't be in the post-boundary chain. The >5MB
        // backward-scan path discards them naturally by never reading the
        // pre-boundary bytes; the <5MB path reads everything, so discard
        // here. Without this, getStats().collapsedSpans in /context
        // overcounts (projectView silently skips the stale commits but
        // they're still in the log).
        if (isCompactBoundaryMessage(entry)) {
          contextCollapseCommits.length = 0
          contextCollapseSnapshot = undefined
        }
      } else if (entry.type === 'summary' && entry.leafUuid) {
        summaries.set(entry.leafUuid, entry.summary)
      } else if (entry.type === 'custom-title' && entry.sessionId) {
        customTitles.set(entry.sessionId, entry.customTitle)
      } else if (entry.type === 'tag' && entry.sessionId) {
        tags.set(entry.sessionId, entry.tag)
      } else if (entry.type === 'agent-name' && entry.sessionId) {
        agentNames.set(entry.sessionId, entry.agentName)
      } else if (entry.type === 'agent-color' && entry.sessionId) {
        agentColors.set(entry.sessionId, entry.agentColor)
      } else if (entry.type === 'agent-setting' && entry.sessionId) {
        agentSettings.set(entry.sessionId, entry.agentSetting)
      } else if (entry.type === 'mode' && entry.sessionId) {
        modes.set(entry.sessionId, entry.mode)
      } else if (entry.type === 'code-mode' && entry.sessionId) {
        codeModes.set(entry.sessionId, entry.codeMode)
      } else if (entry.type === 'worktree-state' && entry.sessionId) {
        worktreeStates.set(entry.sessionId, entry.worktreeSession)
      } else if (entry.type === 'pr-link' && entry.sessionId) {
        prNumbers.set(entry.sessionId, entry.prNumber)
        prUrls.set(entry.sessionId, entry.prUrl)
        prRepositories.set(entry.sessionId, entry.prRepository)
      } else if (entry.type === 'goal-state' && entry.sessionId) {
        goalStates.set(entry.sessionId, entry.goal)
      } else if (entry.type === 'session-branch' && entry.sessionId) {
        sessionBranches.set(entry.sessionId, entry)
      } else if (entry.type === 'file-history-snapshot') {
        fileHistorySnapshots.set(entry.messageId, entry)
      } else if (entry.type === 'attribution-snapshot') {
        attributionSnapshots.set(entry.messageId, entry)
      } else if (entry.type === 'content-replacement') {
        // Subagent decisions key by agentId (sidechain resume); main-thread
        // decisions key by sessionId (/resume).
        if (entry.agentId) {
          const existing = agentContentReplacements.get(entry.agentId) ?? []
          agentContentReplacements.set(entry.agentId, existing)
          existing.push(...entry.replacements)
        } else {
          const existing = contentReplacements.get(entry.sessionId) ?? []
          contentReplacements.set(entry.sessionId, existing)
          existing.push(...entry.replacements)
        }
      } else if (entry.type === 'marble-origami-commit') {
        contextCollapseCommits.push(entry)
      } else if (entry.type === 'marble-origami-snapshot') {
        contextCollapseSnapshot = entry
      }
    }, opts?.logParseContent)
  } catch {
    // File doesn't exist or can't be read
  }

  const { relinkFailed } = applyPreservedSegmentRelinks(messages)
  if (relinkFailed) {
    logForDiagnosticsNoPII('warn', 'resume_relink_fail_closed', {
      transcriptSize: messages.size,
    })
  }
  applySnipRemovals(messages)

  // Compute leaf UUIDs once at load time
  // Only user/assistant messages should be considered as leaves for anchoring resume.
  // Other message types (system, attachment) are metadata or auxiliary and shouldn't
  // anchor a conversation chain.
  //
  // We use standard parent relationship for main chain detection, but also need to
  // handle cases where the last message is a system/metadata message.
  // For each conversation chain (identified by following parent links), the leaf
  // is the most recent user/assistant message.
  const allMessages = [...messages.values()]

  // Standard leaf computation using parent relationships
  const parentUuids = new Set(
    allMessages
      .map(msg => msg.parentUuid)
      .filter((uuid): uuid is UUID => uuid !== null),
  )

  // Find all terminal messages (messages with no children)
  const terminalMessages = allMessages.filter(msg => !parentUuids.has(msg.uuid))
  const resolvedToolUseIds = new Set<string>()
  for (const msg of allMessages) {
    if (msg.type !== 'user' || !Array.isArray(msg.message.content)) continue
    for (const block of msg.message.content) {
      if (block.type === 'tool_result') resolvedToolUseIds.add(block.tool_use_id)
    }
  }
  const isResumeLeafCandidate = (msg: TranscriptMessage): boolean => {
    if ((msg.type !== 'user' && msg.type !== 'assistant') || msg.isVirtual === true) return false
    if (msg.type !== 'assistant' || !Array.isArray(msg.message.content)) return true
    return msg.message.content.every(block =>
      block.type !== 'tool_use' || resolvedToolUseIds.has(block.id),
    )
  }

  const leafUuids = new Set<UUID>()
  let hasCycle = false

  if (getFeatureValue_CACHED_MAY_BE_STALE('tengu_pebble_leaf_prune', false)) {
    // Build a set of UUIDs that have user/assistant children
    // (these are mid-conversation nodes, not dead ends)
    const hasUserAssistantChild = new Set<UUID>()
    for (const msg of allMessages) {
      if (msg.parentUuid && isResumeLeafCandidate(msg)) {
        hasUserAssistantChild.add(msg.parentUuid)
      }
    }

    // For each terminal message, walk back to find the nearest user/assistant ancestor.
    // Skip ancestors that already have user/assistant children - those are mid-conversation
    // nodes where the conversation continued (e.g., an assistant tool_use message whose
    // progress child is terminal, but whose tool_result child continues the conversation).
    for (const terminal of terminalMessages) {
      const seen = new Set<UUID>()
      let current: TranscriptMessage | undefined = terminal
      while (current) {
        if (seen.has(current.uuid)) {
          hasCycle = true
          break
        }
        seen.add(current.uuid)
        if (isResumeLeafCandidate(current)) {
          if (!hasUserAssistantChild.has(current.uuid)) {
            leafUuids.add(current.uuid)
          }
          break
        }
        current = current.parentUuid
          ? messages.get(current.parentUuid)
          : undefined
      }
    }
  } else {
    // Original leaf computation: walk back from terminal messages to find
    // the nearest user/assistant ancestor unconditionally
    for (const terminal of terminalMessages) {
      const seen = new Set<UUID>()
      let current: TranscriptMessage | undefined = terminal
      while (current) {
        if (seen.has(current.uuid)) {
          hasCycle = true
          break
        }
        seen.add(current.uuid)
        if (isResumeLeafCandidate(current)) {
          leafUuids.add(current.uuid)
          break
        }
        current = current.parentUuid
          ? messages.get(current.parentUuid)
          : undefined
      }
    }
  }

  if (hasCycle) {
    logEvent('tengu_transcript_parent_cycle', {})
  }

  return {
    messages,
    summaries,
    customTitles,
    tags,
    agentNames,
    agentColors,
    agentSettings,
    prNumbers,
    prUrls,
    prRepositories,
    modes,
    codeModes,
    worktreeStates,
    fileHistorySnapshots,
    attributionSnapshots,
    contentReplacements,
    agentContentReplacements,
    goalStates,
    sessionBranches,
    contextCollapseCommits,
    contextCollapseSnapshot,
    leafUuids,
  }
}

/**
 * Resolved transcript destination whose message UUIDs `getSessionMessages`
 * caches: the file a session's messages are read from and written to.
 * For the current session that is `getTranscriptPath()` — the pinned
 * pointer when one is established — so the dedup set always matches the
 * file `recordTranscript` and `appendEntry` write to. For any other
 * session it is the project-directory derivation `loadSessionFile` has
 * always used. One helper, so the memo key, the load, and the priming
 * can never drift apart: two sessions sharing an id in different
 * project directories resolve to different destinations and never
 * share a UUID set (#2489).
 */
function sessionMessagesDestination(sessionId: UUID): string {
  if (sessionId === getSessionId()) return getTranscriptPath()
  return join(
    getSessionProjectDir() ?? getProjectDir(getProjectRoot()),
    `${sessionId}.jsonl`,
  )
}

/**
 * Loads all messages, summaries, file history snapshots, and attribution snapshots from a specific session file.
 */
async function loadSessionFile(
  sessionId: UUID,
  // Callers that already resolved the destination pass it in so the load
  // reads exactly that file: a switchSession during the read must not move
  // the load (or the priming in getLastSessionLog) to another directory's
  // transcript. Defaults to the same resolution as before.
  destination: string = sessionMessagesDestination(sessionId),
): Promise<{
  messages: Map<UUID, TranscriptMessage>
  summaries: Map<UUID, string>
  customTitles: Map<UUID, string>
  tags: Map<UUID, string>
  agentSettings: Map<UUID, string>
  codeModes: Map<UUID, boolean>
  worktreeStates: Map<UUID, PersistedWorktreeSession | null>
  fileHistorySnapshots: Map<UUID, FileHistorySnapshotMessage>
  attributionSnapshots: Map<UUID, AttributionSnapshotMessage>
  contentReplacements: Map<UUID, ContentReplacementRecord[]>
  goalStates: Map<UUID, GoalStateEntry['goal']>
  sessionBranches: Map<UUID, SessionBranchEntry>
  contextCollapseCommits: ContextCollapseCommitEntry[]
  contextCollapseSnapshot: ContextCollapseSnapshotEntry | undefined
}> {
  return loadTranscriptFile(destination)
}

type SessionMessageIndex = {
  uuids: Set<UUID>
  parents: Map<UUID, UUID | null>
}

function buildSessionMessageIndex(
  messages: Map<UUID, TranscriptMessage>,
): SessionMessageIndex {
  const index: SessionMessageIndex = {
    uuids: new Set(messages.keys()),
    parents: new Map(),
  }
  for (const [uuid, message] of messages) {
    index.parents.set(uuid, message.parentUuid ?? null)
  }
  return index
}

/**
 * Gets message UUIDs and persisted parents for a specific session without
 * loading all sessions. Memoized per resolved transcript destination, not
 * per session id, to avoid re-reading the same session file multiple times.
 * The same id in two project directories is two destinations, so each keeps
 * its own index.
 */
const getSessionMessageIndex = memoize(
  async (sessionId: UUID): Promise<SessionMessageIndex> => {
    const { messages } = await loadSessionFile(sessionId)
    return buildSessionMessageIndex(messages)
  },
  (sessionId: UUID) => sessionMessagesDestination(sessionId),
)

async function getSessionMessages(sessionId: UUID): Promise<Set<UUID>> {
  return (await getSessionMessageIndex(sessionId)).uuids
}

/**
 * Clear the memoized session messages cache.
 * Call after compaction when old message UUIDs are no longer valid.
 */
export function clearSessionMessagesCache(): void {
  getSessionMessageIndex.cache.clear?.()
}

/**
 * Check if a message UUID exists in the session storage
 */
export async function doesMessageExistInSession(
  sessionId: UUID,
  messageUuid: UUID,
): Promise<boolean> {
  const messageSet = await getSessionMessages(sessionId)
  return messageSet.has(messageUuid)
}

export async function getLastSessionLog(
  sessionId: UUID,
): Promise<LogOption | null> {
  // Pin the destination before the load: a switchSession during the read
  // changes what sessionMessagesDestination resolves to, and priming under
  // the new directory's key would install this file's UUIDs there — a later
  // recordTranscript into the new directory would then skip entries its
  // transcript does not contain (#2489). The load, the priming, and the
  // returned fullPath all use this one value, so they can never drift apart:
  // resolving fullPath after the await would pair the old directory's
  // messages with the new directory's transcript path.
  const destination = sessionMessagesDestination(sessionId)
  // Single read: load all session data at once instead of reading the file twice
  const {
    messages,
    summaries,
    customTitles,
    tags,
    agentSettings,
    codeModes,
    worktreeStates,
    fileHistorySnapshots,
    attributionSnapshots,
    contentReplacements,
    goalStates,
    sessionBranches,
    contextCollapseCommits,
    contextCollapseSnapshot,
  } = await loadSessionFile(sessionId, destination)
  if (messages.size === 0) return null
  // Prime getSessionMessages cache so recordTranscript (called after REPL
  // mount on --resume) skips a second full file load. -170~227ms on large sessions.
  // Guard: only prime if cache is empty. Mid-session callers (e.g. IssueFeedback)
  // may call getLastSessionLog on the current session — overwriting a live cache
  // with a stale disk snapshot would lose unflushed UUIDs and break dedup.
  // The cache is keyed by resolved transcript destination, so prime under
  // the same destination the load read from.
  if (!getSessionMessageIndex.cache.has(destination)) {
    getSessionMessageIndex.cache.set(
      destination,
      Promise.resolve(buildSessionMessageIndex(messages)),
    )
  }

  // Find the most recent non-sidechain message
  const lastMessage = findLatestMessage(messages.values(), m => !m.isSidechain)
  if (!lastMessage) return null

  // Build the transcript chain from the last message
  const transcript = buildConversationChain(messages, lastMessage)

  const summary = summaries.get(lastMessage.uuid)
  const customTitle = customTitles.get(lastMessage.sessionId as UUID)
  const tag = tags.get(lastMessage.sessionId as UUID)
  const agentSetting = agentSettings.get(sessionId)
  return {
    ...convertToLogOption(
      transcript,
      0,
      summary,
      customTitle,
      buildFileHistorySnapshotChain(fileHistorySnapshots, transcript),
      tag,
      destination,
      buildAttributionSnapshotChain(attributionSnapshots, transcript),
      agentSetting,
      contentReplacements.get(sessionId) ?? [],
    ),
    worktreeSession: worktreeStates.get(sessionId),
    codeMode: codeModes.get(sessionId),
    goal: goalStates.get(sessionId),
    sessionBranch: sessionBranches.get(sessionId),
    contextCollapseCommits: contextCollapseCommits.filter(
      e => e.sessionId === sessionId,
    ),
    contextCollapseSnapshot:
      contextCollapseSnapshot?.sessionId === sessionId
        ? contextCollapseSnapshot
        : undefined,
  }
}

/**
 * Loads the list of message logs
 * @param limit Optional limit on number of session files to load
 * @returns List of message logs sorted by date
 */
export async function loadMessageLogs(limit?: number): Promise<LogOption[]> {
  const sessionLogs = await fetchLogs(limit)
  // fetchLogs returns lite (stat-only) logs — enrich them to get metadata.
  // enrichLogs already filters out sidechains, empty sessions, etc.
  const { logs: enriched } = await enrichLogs(
    sessionLogs,
    0,
    sessionLogs.length,
  )

  // enrichLogs returns fresh unshared objects — mutate in place to avoid
  // re-spreading every 30-field LogOption just to renumber the index.
  const sorted = assignSequentialLogValues(sortLogs(enriched))
  return sorted
}

/**
 * Loads message logs from all project directories.
 * @param limit Optional limit on number of session files to load per project (used when no index exists)
 * @returns List of message logs sorted by date
 */
export async function loadAllProjectsMessageLogs(
  limit?: number,
  options?: { skipIndex?: boolean; initialEnrichCount?: number },
): Promise<LogOption[]> {
  if (options?.skipIndex) {
    // Load all sessions with full message data (e.g. for /insights analysis)
    return loadAllProjectsMessageLogsFull(limit)
  }
  const result = await loadAllProjectsMessageLogsProgressive(
    limit,
    options?.initialEnrichCount ?? INITIAL_ENRICH_COUNT,
  )
  return result.logs
}

async function loadAllProjectsMessageLogsFull(
  limit?: number,
): Promise<LogOption[]> {
  const projectsDir = getProjectsDir()

  let dirents: Dirent[]
  try {
    dirents = await readdir(projectsDir, { withFileTypes: true })
  } catch {
    return []
  }

  const projectDirs = dirents
    .filter(dirent => dirent.isDirectory())
    .map(dirent => join(projectsDir, dirent.name))

  const logsPerProject = await Promise.all(
    projectDirs.map(projectDir => getLogsWithoutIndex(projectDir, limit)),
  )
  const allLogs = logsPerProject.flat()

  // Deduplicate — same session+leaf can appear in multiple project dirs.
  // This path creates one LogOption per leaf, so use sessionId+leafUuid key.
  const deduped = new Map<string, LogOption>()
  for (const log of allLogs) {
    const key = `${log.sessionId ?? ''}:${log.leafUuid ?? ''}`
    const existing = deduped.get(key)
    if (!existing || log.modified.getTime() > existing.modified.getTime()) {
      deduped.set(key, log)
    }
  }

  // deduped values are fresh from getLogsWithoutIndex — safe to mutate
  return assignSequentialLogValues(sortLogs([...deduped.values()]))
}

export async function loadAllProjectsMessageLogsProgressive(
  limit?: number,
  initialEnrichCount: number = INITIAL_ENRICH_COUNT,
): Promise<SessionLogResult> {
  const projectsDir = getProjectsDir()

  let dirents: Dirent[]
  try {
    dirents = await readdir(projectsDir, { withFileTypes: true })
  } catch {
    return { logs: [], allStatLogs: [], nextIndex: 0 }
  }

  const projectDirs = dirents
    .filter(dirent => dirent.isDirectory())
    .map(dirent => join(projectsDir, dirent.name))

  const rawLogs: LogOption[] = []
  for (const projectDir of projectDirs) {
    rawLogs.push(...(await getSessionFilesLite(projectDir, limit)))
  }
  // Deduplicate — same session can appear in multiple project dirs
  const sorted = deduplicateLogsBySessionId(rawLogs)

  const { logs, nextIndex } = await enrichLogs(sorted, 0, initialEnrichCount)

  // enrichLogs returns fresh unshared objects — safe to mutate in place
  assignSequentialLogValues(logs)
  return { logs, allStatLogs: sorted, nextIndex }
}

/**
 * Loads message logs from all worktrees of the same git repository.
 * Falls back to loadMessageLogs if no worktrees provided.
 *
 * Uses pure filesystem metadata for fast loading.
 *
 * @param worktreePaths Array of worktree paths (from getWorktreePaths)
 * @param limit Optional limit on number of session files to load per project
 * @returns List of message logs sorted by date
 */
/**
 * Result of loading session logs with progressive enrichment support.
 */
export type SessionLogResult = {
  /** Enriched logs ready for display */
  logs: LogOption[]
  /** Full stat-only list for progressive loading (call enrichLogs to get more) */
  allStatLogs: LogOption[]
  /** Index into allStatLogs where progressive loading should continue from */
  nextIndex: number
}

export async function loadSameRepoMessageLogs(
  worktreePaths: string[],
  limit?: number,
  initialEnrichCount: number = INITIAL_ENRICH_COUNT,
): Promise<LogOption[]> {
  const result = await loadSameRepoMessageLogsProgressive(
    worktreePaths,
    limit,
    initialEnrichCount,
  )
  return result.logs
}

export async function loadSameRepoMessageLogsProgressive(
  worktreePaths: string[],
  limit?: number,
  initialEnrichCount: number = INITIAL_ENRICH_COUNT,
): Promise<SessionLogResult> {
  logForDebugging(
    `/resume: loading sessions for cwd=${getOriginalCwd()}, worktrees=[${worktreePaths.join(', ')}]`,
  )
  const allStatLogs = await getStatOnlyLogsForWorktrees(worktreePaths, limit)
  logForDebugging(`/resume: found ${allStatLogs.length} session files on disk`)

  const { logs, nextIndex } = await enrichLogs(
    allStatLogs,
    0,
    initialEnrichCount,
  )

  // enrichLogs returns fresh unshared objects — safe to mutate in place
  assignSequentialLogValues(logs)
  return { logs, allStatLogs, nextIndex }
}

/**
 * Gets stat-only logs for worktree paths (no file reads).
 */
async function getStatOnlyLogsForWorktrees(
  worktreePaths: string[],
  limit?: number,
): Promise<LogOption[]> {
  const projectsDir = getProjectsDir()

  if (worktreePaths.length <= 1) {
    const cwd = getProjectRoot()
    const projectDir = getProjectDir(cwd)
    return getSessionFilesLite(projectDir, undefined, cwd)
  }

  // On Windows, drive letter case can differ between git worktree list
  // output (e.g. C:/Users/...) and how paths were stored in project
  // directories (e.g. c:/Users/...). Use case-insensitive comparison.
  const caseInsensitive = process.platform === 'win32'

  // Sort worktree paths by sanitized prefix length (longest first) so
  // more specific matches take priority over shorter ones. Without this,
  // a short prefix like -code-myrepo could match -code-myrepo-worktree1
  // before the longer, more specific prefix gets a chance.
  const indexed = worktreePaths.map(wt => {
    const sanitized = sanitizePath(wt)
    return {
      path: wt,
      prefix: caseInsensitive ? sanitized.toLowerCase() : sanitized,
    }
  })
  indexed.sort((a, b) => b.prefix.length - a.prefix.length)

  const allLogs: LogOption[] = []
  const seenDirs = new Set<string>()

  let allDirents: Dirent[]
  try {
    allDirents = await readdir(projectsDir, { withFileTypes: true })
  } catch (e) {
    // Fall back to current project
    logForDebugging(
      `Failed to read projects dir ${projectsDir}, falling back to current project: ${e}`,
    )
    const projectDir = getProjectDir(getProjectRoot())
    return getSessionFilesLite(projectDir, limit, getProjectRoot())
  }

  for (const dirent of allDirents) {
    if (!dirent.isDirectory()) continue
    const dirName = caseInsensitive ? dirent.name.toLowerCase() : dirent.name
    if (seenDirs.has(dirName)) continue

    for (const { path: wtPath, prefix } of indexed) {
      if (dirName === prefix || dirName.startsWith(prefix + '-')) {
        seenDirs.add(dirName)
        allLogs.push(
          ...(await getSessionFilesLite(
            join(projectsDir, dirent.name),
            undefined,
            wtPath,
          )),
        )
        break
      }
    }
  }

  // Deduplicate by sessionId — the same session can appear in multiple
  // worktree project dirs. Keep the entry with the newest modified time.
  return deduplicateLogsBySessionId(allLogs)
}

/**
 * Retrieves the transcript for a specific agent by agentId.
 * Directly loads the agent-specific transcript file.
 * @param agentId The agent ID to search for
 * @returns The conversation chain and budget replacement records for the agent,
 *          or null if not found
 */
export async function getAgentTranscript(agentId: AgentId): Promise<{
  messages: Message[]
  contentReplacements: ContentReplacementRecord[]
} | null> {
  try {
    const agentFile = await getAgentTranscriptReadPath(agentId)
    const { messages, agentContentReplacements } =
      await loadTranscriptFile(agentFile)

    // Find messages with matching agentId
    const agentMessages = Array.from(messages.values()).filter(
      msg => msg.agentId === agentId && msg.isSidechain,
    )

    if (agentMessages.length === 0) {
      return null
    }

    // Find the most recent leaf message with this agentId
    const parentUuids = new Set(agentMessages.map(msg => msg.parentUuid))
    const leafMessage = findLatestMessage(
      agentMessages,
      msg => !parentUuids.has(msg.uuid),
    )

    if (!leafMessage) {
      return null
    }

    // Build the conversation chain
    const transcript = buildConversationChain(messages, leafMessage)

    // Filter to only include messages with this agentId
    const agentTranscript = transcript.filter(msg => msg.agentId === agentId)

    return {
      // Convert TranscriptMessage[] to Message[]
      messages: agentTranscript.map(
        ({ isSidechain, parentUuid, ...msg }) => msg,
      ),
      contentReplacements: agentContentReplacements.get(agentId) ?? [],
    }
  } catch {
    return null
  }
}

/**
 * Extract agent IDs from progress messages in the conversation.
 * Agent/skill progress messages have type 'progress' with data.type
 * 'agent_progress' or 'skill_progress' and data.agentId.
 * This captures sync agents that emit progress messages during execution.
 */
export function extractAgentIdsFromMessages(messages: Message[]): string[] {
  const agentIds: string[] = []

  for (const message of messages) {
    if (
      message.type === 'progress' &&
      message.data &&
      typeof message.data === 'object' &&
      'type' in message.data &&
      (message.data.type === 'agent_progress' ||
        message.data.type === 'skill_progress') &&
      'agentId' in message.data &&
      typeof message.data.agentId === 'string'
    ) {
      agentIds.push(message.data.agentId)
    }
  }

  return uniq(agentIds)
}

/**
 * Extract teammate transcripts directly from AppState tasks.
 * In-process teammates store their messages in task.messages,
 * which is more reliable than loading from disk since each teammate turn
 * uses a random agentId for transcript storage.
 */
export function extractTeammateTranscriptsFromTasks(tasks: {
  [taskId: string]: {
    type: string
    identity?: { agentId: string }
    messages?: Message[]
  }
}): { [agentId: string]: Message[] } {
  const transcripts: { [agentId: string]: Message[] } = {}

  for (const task of Object.values(tasks)) {
    if (
      task.type === 'in_process_teammate' &&
      task.identity?.agentId &&
      task.messages &&
      task.messages.length > 0
    ) {
      transcripts[task.identity.agentId] = task.messages
    }
  }

  return transcripts
}

/**
 * Load subagent transcripts for the given agent IDs
 */
export async function loadSubagentTranscripts(
  agentIds: string[],
): Promise<{ [agentId: string]: Message[] }> {
  const results = await Promise.all(
    agentIds.map(async agentId => {
      try {
        const result = await getAgentTranscript(asAgentId(agentId))
        if (result && result.messages.length > 0) {
          return { agentId, transcript: result.messages }
        }
        return null
      } catch {
        // Skip if transcript can't be loaded
        return null
      }
    }),
  )

  const transcripts: { [agentId: string]: Message[] } = {}
  for (const result of results) {
    if (result) {
      transcripts[result.agentId] = result.transcript
    }
  }
  return transcripts
}

// Globs the session's subagents dir directly — unlike AppState.tasks, this survives task eviction.
export async function loadAllSubagentTranscriptsFromDisk(): Promise<{
  [agentId: string]: Message[]
}> {
  const subagentsDir = join(
    getSessionProjectDir() ?? getProjectDir(getProjectRoot()),
    getSessionId(),
    'subagents',
  )
  let entries: Dirent[]
  try {
    entries = await readdir(subagentsDir, { withFileTypes: true })
  } catch {
    return {}
  }
  // Filename format is the inverse of getAgentTranscriptPath() — keep in sync.
  const agentIds = entries
    .filter(
      d =>
        d.isFile() && d.name.startsWith('agent-') && d.name.endsWith('.jsonl'),
    )
    .map(d => d.name.slice('agent-'.length, -'.jsonl'.length))
  return loadSubagentTranscripts(agentIds)
}

// Exported so useLogMessages can sync-compute the last loggable uuid
// without awaiting recordTranscript's return value (race-free hint tracking).
export function isLoggableMessage(m: Message): boolean {
  if (m.type === 'progress') return false
  // IMPORTANT: We deliberately filter out most attachments for non-ants because
  // they have sensitive info for training that we don't want exposed to the public.
  // When enabled, we allow hook_additional_context through since it contains
  // user-configured hook output that is useful for session context on resume.
  if (m.type === 'attachment' && getUserType() !== 'ant') {
    if (
      m.attachment.type === 'hook_additional_context' &&
      isEnvTruthy(process.env.OPENCLAUDE_SAVE_HOOK_ADDITIONAL_CONTEXT)
    ) {
      return true
    }
    return false
  }
  return true
}

function collectReplIds(messages: readonly Message[]): Set<string> {
  const ids = new Set<string>()
  for (const m of messages) {
    if (m.type === 'assistant' && Array.isArray(m.message.content)) {
      for (const b of m.message.content) {
        if (b.type === 'tool_use' && b.name === REPL_TOOL_NAME) {
          ids.add(b.id)
        }
      }
    }
  }
  return ids
}

/**
 * Legacy upstream REPL transcripts were hidden from external users by
 * stripping REPL tool_use/tool_result pairs and promoting isVirtual messages
 * to real messages. Code Mode must not use that transform: its transcript is
 * the audit record, so the outer script and the virtual inner tool provenance
 * both persist unchanged. The legacy transform remains only for a non-Code
 * Mode session that somehow contains legacy REPL rows.
 *
 * replIds is pre-collected from the FULL session array, not the slice being
 * transformed. recordTranscript receives incremental slices where the REPL
 * tool_use (earlier render) and its tool_result (later render, after async
 * execution) land in separate calls. A fresh per-call Set would miss the id
 * and leave an orphaned tool_result on disk.
 */
function transformMessagesForExternalTranscript(
  messages: Transcript,
  replIds: Set<string>,
): Transcript {
  return messages.flatMap(m => {
    if (m.type === 'assistant' && Array.isArray(m.message.content)) {
      const content = m.message.content
      const hasRepl = content.some(
        b => b.type === 'tool_use' && b.name === REPL_TOOL_NAME,
      )
      const filtered = hasRepl
        ? content.filter(
            b => !(b.type === 'tool_use' && b.name === REPL_TOOL_NAME),
          )
        : content
      if (filtered.length === 0) return []
      if (m.isVirtual) {
        const { isVirtual: _omit, ...rest } = m
        return [{ ...rest, message: { ...m.message, content: filtered } }]
      }
      if (filtered !== content) {
        return [{ ...m, message: { ...m.message, content: filtered } }]
      }
      return [m]
    }
    if (m.type === 'user' && Array.isArray(m.message.content)) {
      const content = m.message.content
      const hasRepl = content.some(
        b => b.type === 'tool_result' && replIds.has(b.tool_use_id),
      )
      const filtered = hasRepl
        ? content.filter(
            b => !(b.type === 'tool_result' && replIds.has(b.tool_use_id)),
          )
        : content
      if (filtered.length === 0) return []
      if (m.isVirtual) {
        const { isVirtual: _omit, ...rest } = m
        return [{ ...rest, message: { ...m.message, content: filtered } }]
      }
      if (filtered !== content) {
        return [{ ...m, message: { ...m.message, content: filtered } }]
      }
      return [m]
    }
    // string-content user, system, attachment
    if ('isVirtual' in m && m.isVirtual) {
      const { isVirtual: _omit, ...rest } = m
      return [rest]
    }
    return [m]
  }) as Transcript
}

export function cleanMessagesForLogging(
  messages: Message[],
  allMessages: readonly Message[] = messages,
): Transcript {
  const filtered = messages.filter(isLoggableMessage) as Transcript
  return getUserType() !== 'ant' && !isReplModeEnabled()
    ? transformMessagesForExternalTranscript(
        filtered,
        collectReplIds(allMessages),
      )
    : filtered
}

/**
 * Gets a log by its index
 * @param index Index in the sorted list of logs (0-based)
 * @returns Log data or null if not found
 */
export async function getLogByIndex(index: number): Promise<LogOption | null> {
  const logs = await loadMessageLogs()
  return logs[index] || null
}

/**
 * Looks up unresolved tool uses in the transcript by tool_use_id.
 * Returns the assistant message containing the tool_use, or null if not found
 * or the tool call already has a tool_result.
 */
export async function findUnresolvedToolUse(
  toolUseId: string,
): Promise<AssistantMessage | null> {
  try {
    const transcriptPath = getTranscriptPath()
    const { messages } = await loadTranscriptFile(transcriptPath)

    let toolUseMessage: TranscriptMessage | null = null

    // Find the tool use but make sure there's not also a result
    for (const message of messages.values()) {
      if (message.type === 'assistant') {
        const content = message.message.content
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === 'tool_use' && block.id === toolUseId) {
              toolUseMessage = message
              break
            }
          }
        }
      } else if (message.type === 'user') {
        const content = message.message.content
        if (Array.isArray(content)) {
          for (const block of content) {
            if (
              block.type === 'tool_result' &&
              block.tool_use_id === toolUseId
            ) {
              // Found tool result, bail out
              return null
            }
          }
        }
      }
    }

    return toolUseMessage
  } catch {
    return null
  }
}

/**
 * Gets all session JSONL files in a project directory with their stats.
 * Returns a map of sessionId → {path, mtime, ctime, size}.
 * Stats are batched via Promise.all to avoid serial syscalls in the hot loop.
 */
export async function getSessionFilesWithMtime(
  projectDir: string,
): Promise<
  Map<string, { path: string; mtime: number; ctime: number; size: number }>
> {
  const sessionFilesMap = new Map<
    string,
    { path: string; mtime: number; ctime: number; size: number }
  >()

  let dirents: Dirent[]
  try {
    dirents = await readdir(projectDir, { withFileTypes: true })
  } catch {
    // Directory doesn't exist - return empty map
    return sessionFilesMap
  }

  const candidates: Array<{ sessionId: string; filePath: string }> = []
  for (const dirent of dirents) {
    if (!dirent.isFile() || !dirent.name.endsWith('.jsonl')) continue
    const sessionId = validateUuid(basename(dirent.name, '.jsonl'))
    if (!sessionId) continue
    candidates.push({ sessionId, filePath: join(projectDir, dirent.name) })
  }

  await Promise.all(
    candidates.map(async ({ sessionId, filePath }) => {
      try {
        const st = await stat(filePath)
        sessionFilesMap.set(sessionId, {
          path: filePath,
          mtime: st.mtime.getTime(),
          ctime: st.birthtime.getTime(),
          size: st.size,
        })
      } catch {
        logForDebugging(`Failed to stat session file: ${filePath}`)
      }
    }),
  )

  return sessionFilesMap
}

/**
 * Number of sessions to enrich on the initial load of the resume picker.
 * Each enrichment reads up to 128 KB per file (head + tail), so 50 sessions
 * means ~6.4 MB of I/O — fast on any modern filesystem while giving users
 * a much better initial view than the previous default of 10.
 */
const INITIAL_ENRICH_COUNT = 50

type LiteMetadata = {
  firstPrompt: string
  gitBranch?: string
  isSidechain: boolean
  projectPath?: string
  teamName?: string
  customTitle?: string
  summary?: string
  tag?: string
  agentSetting?: string
  prNumber?: number
  prUrl?: string
  prRepository?: string
  sessionBranch?: SessionBranchEntry
}

const SESSION_BRANCH_ENTRY_PREFIX = '{"type":"session-branch"'
const SESSION_BRANCH_ENTRY_PREFIX_SPACED = '{"type": "session-branch"'

function startsWithSessionBranchEntryPrefix(lineStart: string): boolean {
  return (
    lineStart.startsWith(SESSION_BRANCH_ENTRY_PREFIX) ||
    lineStart.startsWith(SESSION_BRANCH_ENTRY_PREFIX_SPACED)
  )
}

function isSessionBranchEntry(
  entry: unknown,
  sessionId?: string,
): entry is SessionBranchEntry {
  if (typeof entry !== 'object' || entry === null) return false
  const candidate = entry as Partial<SessionBranchEntry>
  return (
    candidate.type === 'session-branch' &&
    typeof candidate.sessionId === 'string' &&
    (sessionId === undefined || candidate.sessionId === sessionId) &&
    typeof candidate.parentSessionId === 'string' &&
    typeof candidate.rootSessionId === 'string' &&
    typeof candidate.branchedFromSessionId === 'string' &&
    typeof candidate.branchedAt === 'string' &&
    (candidate.branchName === undefined ||
      typeof candidate.branchName === 'string') &&
    (candidate.branchedAtMessageId === undefined ||
      typeof candidate.branchedAtMessageId === 'string')
  )
}

function parseSessionBranchMetadataLine(
  line: string,
  sessionId?: string,
): SessionBranchEntry | undefined {
  const trimmed = line.trim()
  if (!startsWithSessionBranchEntryPrefix(trimmed)) {
    return undefined
  }
  try {
    const entry = jsonParse(trimmed)
    return isSessionBranchEntry(entry, sessionId) ? entry : undefined
  } catch {
    return undefined
  }
}

function extractSessionBranchMetadataFromChunk(
  chunk: string,
  sessionId?: string,
): SessionBranchEntry | undefined {
  const lines = chunk.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const entry = parseSessionBranchMetadataLine(lines[i] ?? '', sessionId)
    if (entry) return entry
  }
  return undefined
}

function extractSessionBranchMetadata(
  head: string,
  tail: string,
  sessionId?: string,
): SessionBranchEntry | undefined {
  return (
    extractSessionBranchMetadataFromChunk(tail, sessionId) ??
    (head === tail
      ? undefined
      : extractSessionBranchMetadataFromChunk(head, sessionId))
  )
}

/**
 * Loads all logs from a single session file with full message data.
 * Builds a LogOption for each leaf message in the file.
 */
export async function loadAllLogsFromSessionFile(
  sessionFile: string,
  projectPathOverride?: string,
): Promise<LogOption[]> {
  const {
    messages,
    summaries,
    customTitles,
    tags,
    agentNames,
    agentColors,
    agentSettings,
    prNumbers,
    prUrls,
    prRepositories,
    modes,
    codeModes,
    fileHistorySnapshots,
    attributionSnapshots,
    contentReplacements,
    goalStates,
    sessionBranches,
    leafUuids,
  } = await loadTranscriptFile(sessionFile, { keepAllLeaves: true })

  if (messages.size === 0) return []

  const leafMessages: TranscriptMessage[] = []
  // Build parentUuid → children index once (O(n)), so trailing-message lookup is O(1) per leaf
  const childrenByParent = new Map<UUID, TranscriptMessage[]>()
  for (const msg of messages.values()) {
    if (leafUuids.has(msg.uuid)) {
      leafMessages.push(msg)
    } else if (msg.parentUuid) {
      const siblings = childrenByParent.get(msg.parentUuid)
      if (siblings) {
        siblings.push(msg)
      } else {
        childrenByParent.set(msg.parentUuid, [msg])
      }
    }
  }

  const logs: LogOption[] = []

  for (const leafMessage of leafMessages) {
    const chain = buildConversationChain(messages, leafMessage)
    if (chain.length === 0) continue

    // Append trailing messages that are children of the leaf
    const trailingMessages = childrenByParent.get(leafMessage.uuid)
    if (trailingMessages) {
      // ISO-8601 UTC timestamps are lexically sortable
      trailingMessages.sort((a, b) =>
        a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0,
      )
      chain.push(...trailingMessages)
    }

    const firstMessage = chain[0]!
    const sessionId = leafMessage.sessionId as UUID

    logs.push({
      date: leafMessage.timestamp,
      messages: removeExtraFields(chain),
      fullPath: sessionFile,
      value: 0,
      created: new Date(firstMessage.timestamp),
      modified: new Date(leafMessage.timestamp),
      firstPrompt: extractFirstPrompt(chain),
      messageCount: countVisibleMessages(chain),
      isSidechain: firstMessage.isSidechain ?? false,
      sessionId,
      leafUuid: leafMessage.uuid,
      summary: summaries.get(leafMessage.uuid),
      customTitle: customTitles.get(sessionId),
      tag: tags.get(sessionId),
      agentName: agentNames.get(sessionId),
      agentColor: agentColors.get(sessionId),
      agentSetting: agentSettings.get(sessionId),
      mode: modes.get(sessionId) as LogOption['mode'],
      codeMode: codeModes.get(sessionId),
      prNumber: prNumbers.get(sessionId),
      prUrl: prUrls.get(sessionId),
      prRepository: prRepositories.get(sessionId),
      gitBranch: leafMessage.gitBranch,
      projectPath: projectPathOverride ?? firstMessage.cwd,
      fileHistorySnapshots: buildFileHistorySnapshotChain(
        fileHistorySnapshots,
        chain,
      ),
      attributionSnapshots: buildAttributionSnapshotChain(
        attributionSnapshots,
        chain,
      ),
      contentReplacements: contentReplacements.get(sessionId) ?? [],
      goal: goalStates.get(sessionId),
      sessionBranch: sessionBranches.get(sessionId),
    })
  }

  return logs
}

/**
 * Gets logs by loading all session files fully, bypassing the session index.
 * Use this when you need full message data (e.g., for /insights analysis).

 */
async function getLogsWithoutIndex(
  projectDir: string,
  limit?: number,
): Promise<LogOption[]> {
  const sessionFilesMap = await getSessionFilesWithMtime(projectDir)
  if (sessionFilesMap.size === 0) return []

  // If limit specified, only load N most recent files by mtime
  let filesToProcess: Array<{ path: string; mtime: number }>
  if (limit && sessionFilesMap.size > limit) {
    filesToProcess = [...sessionFilesMap.values()]
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, limit)
  } else {
    filesToProcess = [...sessionFilesMap.values()]
  }

  const logs: LogOption[] = []
  for (const fileInfo of filesToProcess) {
    try {
      const fileLogOptions = await loadAllLogsFromSessionFile(fileInfo.path)
      logs.push(...fileLogOptions)
    } catch {
      logForDebugging(`Failed to load session file: ${fileInfo.path}`)
    }
  }

  return logs
}

/**
 * Reads the first and last ~64KB of a JSONL file and extracts lite metadata.
 *
 * Head (first 64KB): isSidechain, projectPath, teamName, firstPrompt.
 * Tail (last 64KB): customTitle, tag, PR link, latest gitBranch.
 *
 * Accepts a shared buffer to avoid per-file allocation overhead.
 */
// exported for testing
export async function readLiteMetadata(
  filePath: string,
  fileSize: number,
  buf: Buffer,
  sessionId?: string,
): Promise<LiteMetadata> {
  const { head, tail } = await readHeadAndTail(filePath, fileSize, buf)
  if (!head) return { firstPrompt: '', isSidechain: false }

  // Extract stable metadata from the first line via string search.
  // Works even when the first line is truncated (>64KB message).
  const isSidechain =
    head.includes('"isSidechain":true') || head.includes('"isSidechain": true')
  const projectPath = extractJsonStringField(head, 'cwd')
  const teamName = extractJsonStringField(head, 'teamName')
  const agentSetting = extractJsonStringField(head, 'agentSetting')

  // Prefer the last-prompt tail entry — captured by extractFirstPrompt at
  // write time (filtered, authoritative) and shows what the user was most
  // recently doing. Head scan is the fallback for sessions written before
  // last-prompt entries existed. Raw string scrapes of head are last resort
  // and catch array-format content blocks (VS Code <ide_selection> metadata).
  const firstPrompt =
    extractLastJsonStringField(tail, 'lastPrompt') ||
    extractFirstPromptFromChunk(head) ||
    extractJsonStringFieldPrefix(head, 'content', 200) ||
    extractJsonStringFieldPrefix(head, 'text', 200) ||
    ''

  // Extract tail metadata via string search (last occurrence wins).
  // User titles (customTitle field, from custom-title entries) win over
  // AI titles (aiTitle field, from ai-title entries). The distinct field
  // names mean extractLastJsonStringField naturally disambiguates.
  const customTitle =
    extractLastJsonStringField(tail, 'customTitle') ??
    extractLastJsonStringField(head, 'customTitle') ??
    extractLastJsonStringField(tail, 'aiTitle') ??
    extractLastJsonStringField(head, 'aiTitle')
  const summary = extractLastJsonStringField(tail, 'summary')
  // Type-scope tag extraction to the {"type":"tag"} JSONL line to avoid
  // collision with tool_use inputs containing a `tag` parameter (git tag,
  // Docker tags, cloud resource tags). Those are nested inside an assistant
  // entry appended after the tag entry, so an unscoped tail scan returns the
  // tool's value. Mirrors listSessionsImpl.ts:132 and sessionStorage.ts:782.
  const tagLine = tail.split('\n').findLast(l => l.startsWith('{"type":"tag"'))
  const tag = tagLine
    ? extractLastJsonStringField(tagLine, 'tag') || undefined
    : undefined
  const gitBranch =
    extractLastJsonStringField(tail, 'gitBranch') ??
    extractJsonStringField(head, 'gitBranch')

  // PR link fields — prNumber is a number not a string, so try both
  const prUrl = extractLastJsonStringField(tail, 'prUrl')
  const prRepository = extractLastJsonStringField(tail, 'prRepository')
  let prNumber: number | undefined
  const prNumStr = extractLastJsonStringField(tail, 'prNumber')
  if (prNumStr) {
    prNumber = parseInt(prNumStr, 10) || undefined
  }
  if (!prNumber) {
    const prNumMatch = tail.lastIndexOf('"prNumber":')
    if (prNumMatch >= 0) {
      const afterColon = tail.slice(prNumMatch + 11, prNumMatch + 25)
      const num = parseInt(afterColon.trim(), 10)
      if (num > 0) prNumber = num
    }
  }
  const sessionBranch = extractSessionBranchMetadata(head, tail, sessionId)

  return {
    firstPrompt,
    gitBranch,
    isSidechain,
    projectPath,
    teamName,
    customTitle,
    summary,
    tag,
    agentSetting,
    prNumber,
    prUrl,
    prRepository,
    sessionBranch,
  }
}

/**
 * Scans a chunk of text for the first meaningful user prompt.
 */
function extractFirstPromptFromChunk(chunk: string): string {
  let start = 0
  let hasTickMessages = false
  let firstCommandFallback = ''
  while (start < chunk.length) {
    const newlineIdx = chunk.indexOf('\n', start)
    const line =
      newlineIdx >= 0 ? chunk.slice(start, newlineIdx) : chunk.slice(start)
    start = newlineIdx >= 0 ? newlineIdx + 1 : chunk.length

    if (!line.includes('"type":"user"') && !line.includes('"type": "user"')) {
      continue
    }
    if (line.includes('"tool_result"')) continue
    if (line.includes('"isMeta":true') || line.includes('"isMeta": true'))
      continue

    try {
      const entry = jsonParse(line) as Record<string, unknown>
      if (entry.type !== 'user') continue

      const message = entry.message as Record<string, unknown> | undefined
      if (!message) continue

      const content = message.content
      // Collect all text values from the message content. For array content
      // (common in VS Code where IDE metadata tags come before the user's
      // actual prompt), iterate all text blocks so we don't miss the real
      // prompt hidden behind <ide_selection>/<ide_opened_file> blocks.
      const texts: string[] = []
      if (typeof content === 'string') {
        texts.push(content)
      } else if (Array.isArray(content)) {
        for (const block of content) {
          const b = block as Record<string, unknown>
          if (b.type === 'text' && typeof b.text === 'string') {
            texts.push(b.text as string)
          }
        }
      }

      for (const text of texts) {
        if (!text) continue

        let result = text.replace(/\n/g, ' ').trim()

        // Skip command messages (slash commands) but remember the first one
        // as a fallback title. Matches skip logic in
        // getFirstMeaningfulUserMessageTextContent, but instead of discarding
        // command messages entirely, we format them cleanly (e.g. "/clear")
        // so the session still appears in the resume picker.
        const commandNameTag = extractTag(result, COMMAND_NAME_TAG)
        if (commandNameTag) {
          const name = commandNameTag.replace(/^\//, '')
          const commandArgs = extractTag(result, 'command-args')?.trim() || ''
          if (getBuiltInCommandNames().has(name) || !commandArgs) {
            if (!firstCommandFallback) {
              firstCommandFallback = commandNameTag
            }
            continue
          }
          // Custom command with meaningful args — use clean display
          return commandArgs
            ? `${commandNameTag} ${commandArgs}`
            : commandNameTag
        }

        // Format bash input with ! prefix before the generic XML skip
        const bashInput = extractTag(result, 'bash-input')
        if (bashInput) return `! ${bashInput}`

        if (SKIP_FIRST_PROMPT_PATTERN.test(result)) {
          if (
            (feature('PROACTIVE') || feature('KAIROS')) &&
            result.startsWith(`<${TICK_TAG}>`)
          )
            hasTickMessages = true
          continue
        }
        if (result.length > 200) {
          result = result.slice(0, 200).trim() + '…'
        }
        return result
      }
    } catch {
      continue
    }
  }
  // Session started with a slash command but had no subsequent real message —
  // use the clean command name so the session still appears in the resume picker
  if (firstCommandFallback) return firstCommandFallback
  // Proactive sessions have only tick messages — give them a synthetic prompt
  // so they're not filtered out by enrichLogs
  if ((feature('PROACTIVE') || feature('KAIROS')) && hasTickMessages)
    return 'Proactive session'
  return ''
}

/**
 * Like extractJsonStringField but returns the first `maxLen` characters of the
 * value even when the closing quote is missing (truncated buffer). Newline
 * escapes are replaced with spaces and the result is trimmed.
 */
function extractJsonStringFieldPrefix(
  text: string,
  key: string,
  maxLen: number,
): string {
  const patterns = [`"${key}":"`, `"${key}": "`]
  for (const pattern of patterns) {
    const idx = text.indexOf(pattern)
    if (idx < 0) continue

    const valueStart = idx + pattern.length
    // Grab up to maxLen characters from the value, stopping at closing quote
    let i = valueStart
    let collected = 0
    while (i < text.length && collected < maxLen) {
      if (text[i] === '\\') {
        i += 2 // skip escaped char
        collected++
        continue
      }
      if (text[i] === '"') break
      i++
      collected++
    }
    const raw = text.slice(valueStart, i)
    return raw.replace(/\\n/g, ' ').replace(/\\t/g, ' ').trim()
  }
  return ''
}

/**
 * Reassigns each log's display index after filtering, enrichment, or sorting.
 * The input logs are fresh or caller-owned, so this avoids copying their
 * complete metadata objects just to update the index.
 */
function assignSequentialLogValues(logs: LogOption[]): LogOption[] {
  logs.forEach((log, index) => {
    log.value = index
  })
  return logs
}

/**
 * Deduplicates logs by sessionId, keeping the entry with the newest
 * modified time. Returns sorted logs with sequential value indices.
 */
function deduplicateLogsBySessionId(logs: LogOption[]): LogOption[] {
  const deduped = new Map<string, LogOption>()
  for (const log of logs) {
    if (!log.sessionId) continue
    const existing = deduped.get(log.sessionId)
    if (!existing || log.modified.getTime() > existing.modified.getTime()) {
      deduped.set(log.sessionId, log)
    }
  }
  return sortLogs([...deduped.values()]).map((log, i) => ({
    ...log,
    value: i,
  }))
}

/**
 * Returns lite LogOption[] from pure filesystem metadata (stat only).
 * No file reads — instant. Call `enrichLogs` to enrich
 * visible sessions with firstPrompt, gitBranch, customTitle, etc.
 */
export async function getSessionFilesLite(
  projectDir: string,
  limit?: number,
  projectPath?: string,
): Promise<LogOption[]> {
  const sessionFilesMap = await getSessionFilesWithMtime(projectDir)

  // Sort by mtime descending and apply limit
  let entries = [...sessionFilesMap.entries()].sort(
    (a, b) => b[1].mtime - a[1].mtime,
  )
  if (limit && entries.length > limit) {
    entries = entries.slice(0, limit)
  }

  const logs: LogOption[] = []

  for (const [sessionId, fileInfo] of entries) {
    logs.push({
      date: new Date(fileInfo.mtime).toISOString(),
      messages: [],
      isLite: true,
      fullPath: fileInfo.path,
      value: 0,
      created: new Date(fileInfo.ctime),
      modified: new Date(fileInfo.mtime),
      firstPrompt: '',
      messageCount: 0,
      fileSize: fileInfo.size,
      isSidechain: false,
      sessionId,
      projectPath,
    })
  }

  // logs are freshly pushed above — safe to mutate in place
  return assignSequentialLogValues(sortLogs(logs))
}

/**
 * Enriches a lite log with metadata from its JSONL file.
 * Returns the enriched log, or null if the log has no meaningful content
 * (no firstPrompt, no customTitle — e.g., metadata-only session files).
 */
async function enrichLog(
  log: LogOption,
  readBuf: Buffer,
): Promise<LogOption | null> {
  if (!log.isLite || !log.fullPath) return log

  const meta = await readLiteMetadata(
    log.fullPath,
    log.fileSize ?? 0,
    readBuf,
    log.sessionId,
  )

  const enriched: LogOption = {
    ...log,
    isLite: false,
    firstPrompt: meta.firstPrompt,
    gitBranch: meta.gitBranch,
    isSidechain: meta.isSidechain,
    teamName: meta.teamName,
    customTitle: meta.customTitle,
    summary: meta.summary,
    tag: meta.tag,
    agentSetting: meta.agentSetting,
    prNumber: meta.prNumber,
    prUrl: meta.prUrl,
    prRepository: meta.prRepository,
    sessionBranch: meta.sessionBranch,
    projectPath: meta.projectPath ?? log.projectPath,
  }

  // Provide a fallback title for sessions where we couldn't extract the first
  // prompt (e.g., large first messages that exceed the 16KB read buffer).
  // Previously these sessions were silently dropped, making them inaccessible
  // via /resume after crashes or large-context sessions.
  if (!enriched.firstPrompt && !enriched.customTitle) {
    enriched.firstPrompt = '(session)'
  }
  // Filter: skip sidechains and agent sessions
  if (enriched.isSidechain) {
    logForDebugging(
      `Session ${log.sessionId} filtered from /resume: isSidechain=true`,
    )
    return null
  }
  if (enriched.teamName) {
    logForDebugging(
      `Session ${log.sessionId} filtered from /resume: teamName=${enriched.teamName}`,
    )
    return null
  }

  return enriched
}

/**
 * Enriches enough lite logs from `allLogs` (starting at `startIndex`) to
 * produce `count` valid results. Returns the valid enriched logs and the
 * index where scanning stopped (for progressive loading to continue from).
 */
export async function enrichLogs(
  allLogs: LogOption[],
  startIndex: number,
  count: number,
): Promise<{ logs: LogOption[]; nextIndex: number }> {
  const result: LogOption[] = []
  const readBuf = Buffer.alloc(LITE_READ_BUF_SIZE)
  let i = startIndex

  while (i < allLogs.length && result.length < count) {
    const log = allLogs[i]!
    i++

    const enriched = await enrichLog(log, readBuf)
    if (enriched) {
      result.push(enriched)
    }
  }

  const scanned = i - startIndex
  const filtered = scanned - result.length
  if (filtered > 0) {
    logForDebugging(
      `/resume: enriched ${scanned} sessions, ${filtered} filtered out, ${result.length} visible (${allLogs.length - i} remaining on disk)`,
    )
  }

  return { logs: result, nextIndex: i }
}
