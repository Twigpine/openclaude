
// Cached microcompact (cache editing) — remove old tool results from the
// cached prefix without invalidating the prompt cache.
//
// How it works:
//   The Anthropic API's cache-editing beta (cache-editing-2025-12-01) lets a
//   request delete already-cached content via `cache_edits` blocks, keeping
//   the rest of the prefix cache-warm. This module decides WHICH tool results
//   to delete; the API layer (addCacheBreakpoints in services/api/claude.ts)
//   splices the resulting `cache_edits` blocks into the request and tags
//   tool_result blocks with `cache_reference`.
//
// State machine:
//   registerToolResult / registerToolMessage — record compactable tool_use ids
//     seen in the conversation (in encounter order).
//   getToolResultsToDelete — once the registered count crosses
//     triggerThreshold, return the oldest (count - keepRecent) tool ids.
//   createCacheEditsBlock — build the `cache_edits` block for the API layer.
//   markToolsSentToAPI — advance the "already sent" cursor after a response.
//
// Gated by feature('CACHED_MICROCOMPACT') at build time and by
// isCachedMicrocompactEnabled() at runtime (env/config opt-in), so external
// builds and users who haven't opted in keep the previous behavior.

import { getCanonicalName } from '../../utils/model/model.js'
import { isClaude5ModelId } from '../../utils/model/modelIdMatch.js'
import { getGlobalConfig } from '../../utils/config.js'
import {
  getAPIProvider,
  isFirstPartyAnthropicBaseUrl,
  isGithubNativeAnthropicMode,
} from '../../utils/model/providers.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import {
  getDefaultOpusModel,
  getDefaultSonnetModel,
  getSmallFastModel,
} from '../../utils/model/model.js'

export type CacheEditsBlock = {
  type: 'cache_edits'
  edits: { type: 'delete'; cache_reference: string }[]
}

/**
 * A pending cache_edits block paired with the state generation it was
 * created in. Restores (mergePendingCacheEdits) validate this against the
 * current generation so a reset cannot resurrect deletions whose pinned
 * state is already gone; fresh selections carry the current generation and
 * are always accepted.
 */
export type PendingCacheEditsBlock = {
  block: CacheEditsBlock
  /** State generation at the time this block was queued. */
  generation: number
}

export type PinnedCacheEdits = {
  /**
   * Position captured at pin time, used only as a fallback when the pinned
   * message's uuid is absent (messages whose uuid is unavailable cannot be
   * re-resolved). The authoritative identity is `messageUuid`.
   */
  userMessageIndex: number
  /**
   * Stable uuid of the user message the block was pinned to. Replay resolves
   * the current position by uuid instead of trusting the captured index, so a
   * request-only message inserted or removed between requests (e.g. the
   * per-request deferred-tools meta message) cannot make the captured index
   * point at a different message.
   */
  messageUuid?: string
  block: CacheEditsBlock
}

export type CachedMCState = {
  registeredTools: Set<string>
  pinnedEdits: PinnedCacheEdits[]
  toolOrder: string[]
  deletedRefs: Set<string>
  /** tool ids already sent to the API and eligible for deletion. */
  sentCursor: number
  /**
   * Set of tool ids that actually appeared in a dispatched payload.
   * A tool registered on an earlier turn but dropped from every request
   * (hybrid selection, pairing repair, media strip) never entered a cache
   * entry, so its result must never be selected for cache_edits deletion
   * even when it falls inside the sent cursor prefix.
   */
  sentToolIds: Set<string>
  /**
   * Incremented on every reset so restore paths (mergePendingCacheEdits) can
   * reject consumed blocks whose generation is older than the current state.
   * Fresh selections carry the current generation and are never rejected.
   */
  generation: number
}

export type CachedMCConfig = {
  enabled: boolean
  triggerThreshold: number
  keepRecent: number
  supportedModels?: string[]
  systemPromptSuggestSummaries?: boolean
}

// Runtime defaults. The cache-editing beta is available on first-party
// Anthropic; we only enable it for the main REPL thread on models we know
// support the beta header. Conservative trigger/keep thresholds keep the
// recent working set intact while reclaiming the oldest bulk tool output.
const DEFAULT_TRIGGER_THRESHOLD = 12
const DEFAULT_KEEP_RECENT = 4

function isEnvOptIn(): boolean {
  const v =
    typeof process !== 'undefined' ? process.env.OPENCLAUDE_CACHED_MICROCOMPACT : undefined
  return v === '1' || v === 'true'
}

function isConfigOptIn(): boolean {
  try {
    return getGlobalConfig().cachedMicrocompactEnabled === true
  } catch {
    return false
  }
}

export function isCachedMicrocompactEnabled(): boolean {
  // Read the opt-in fresh on every call — the global config watcher can flip
  // cachedMicrocompactEnabled mid-session, and the gate must reflect the
  // current value (turning it off must stop deletions without a restart).
  return isEnvOptIn() || isConfigOptIn()
}

export function isModelSupportedForCacheEditing(model: string): boolean {
  if (!isCachedMicrocompactEnabled()) {
    return false
  }
  const canonical = getCanonicalName(model)
  // The cache-editing beta is only advertised for Claude 5+ on first-party.
  // Claude 4.x families are left out until the beta is confirmed for them.
  return isClaude5ModelId(canonical)
}

// Transport/base-URL gate. The cache-editing beta only exists on the
// first-party Anthropic API. Without this check, Bedrock/Vertex/custom
// base-URL endpoints would register tool results and queue deletions whose
// cache_edits blocks can never be sent or retried. Kept here (rather than
// only in the API layer) so every entry point that feeds cachedMCState —
// registration, selection, consumption — sees the same gate.
export function isCacheEditingTransportEnabled(): boolean {
  return (
    getAPIProvider() === 'firstParty' && isFirstPartyAnthropicBaseUrl()
  )
}

// Prompt-caching gate. Cache-editing only makes sense while prompt caching
// is active — the cache_edits delete blocks reference tool_result blocks
// tagged with cache_reference, which only exist when prompt caching is on.
// Mirrors getPromptCachingEnabled() in services/api/claude.ts (provider
// allowlist, global + per-model DISABLE_PROMPT_CACHING_* overrides, and the
// native-GitHub exception) so a session running with prompt caching disabled
// never queues or consumes deletions.
export function isPromptCachingActive(model: string): boolean {
  const provider = getAPIProvider()
  const isNativeGithub = isGithubNativeAnthropicMode(model)
  if (
    (provider !== 'firstParty' || !isFirstPartyAnthropicBaseUrl()) &&
    provider !== 'bedrock' &&
    provider !== 'vertex' &&
    !isNativeGithub
  ) {
    return false
  }
  // Global disable takes precedence
  if (isEnvTruthy(process.env.DISABLE_PROMPT_CACHING)) return false
  if (isEnvTruthy(process.env.DISABLE_PROMPT_CACHING_HAIKU)) {
    const smallFastModel = getSmallFastModel()
    if (model === smallFastModel) return false
  }
  if (isEnvTruthy(process.env.DISABLE_PROMPT_CACHING_SONNET)) {
    const defaultSonnet = getDefaultSonnetModel()
    if (model === defaultSonnet) return false
  }
  if (isEnvTruthy(process.env.DISABLE_PROMPT_CACHING_OPUS)) {
    const defaultOpus = getDefaultOpusModel()
    if (model === defaultOpus) return false
  }
  return true
}

export function getCachedMCConfig(): CachedMCConfig | null {
  if (!isCachedMicrocompactEnabled()) {
    return null
  }
  return {
    enabled: true,
    triggerThreshold: DEFAULT_TRIGGER_THRESHOLD,
    keepRecent: DEFAULT_KEEP_RECENT,
    supportedModels: ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-5', 'claude-fable-5'],
    systemPromptSuggestSummaries: true,
  }
}

export function createCachedMCState(): CachedMCState {
  return {
    registeredTools: new Set(),
    pinnedEdits: [],
    toolOrder: [],
    deletedRefs: new Set(),
    sentCursor: 0,
    sentToolIds: new Set(),
    generation: 0,
  }
}

export function markToolsSentToAPI(state: CachedMCState, dispatchedToolIds?: string[]): void {
  // Advance the cursor so newly-registered tools become eligible once they
  // cross the keepRecent boundary in a later turn. When the caller supplies
  // the tool ids actually present in the dispatched payload, advance only
  // over those — a tool registered on an earlier turn but dropped from this
  // request (hybrid selection, pairing repair, media strip) must not be
  // marked sent or made deletable against a cache entry that was never
  // established. The cursor advances to the highest toolOrder index present
  // in the dispatched set (or the full toolOrder when no set is given).
  if (dispatchedToolIds === undefined) {
    state.sentCursor = state.toolOrder.length
    // No dispatched set: treat all registered tools as sent (legacy path).
    for (const id of state.toolOrder) {
      state.sentToolIds.add(id)
    }
    return
  }
  const dispatched = new Set(dispatchedToolIds)
  let cursor = 0
  for (let i = 0; i < state.toolOrder.length; i++) {
    if (dispatched.has(state.toolOrder[i]!)) {
      cursor = i + 1
      state.sentToolIds.add(state.toolOrder[i]!)
    }
  }
  state.sentCursor = cursor
}

export function resetCachedMCState(state: CachedMCState): void {
  state.registeredTools.clear()
  state.pinnedEdits = []
  state.toolOrder = []
  state.deletedRefs.clear()
  state.sentCursor = 0
  state.sentToolIds.clear()
  state.generation += 1
}

export function registerToolResult(state: CachedMCState, toolUseId: string): void {
  if (state.registeredTools.has(toolUseId)) {
    return
  }
  state.registeredTools.add(toolUseId)
  state.toolOrder.push(toolUseId)
}

export function registerToolMessage(state: CachedMCState, toolUseIds: string[]): void {
  for (const id of toolUseIds) {
    registerToolResult(state, id)
  }
}

export function getToolResultsToDelete(
  state: CachedMCState,
  configOverride?: CachedMCConfig,
): string[] {
  // configOverride lets tests (and callers with a resolved config) exercise
  // the deletion logic without depending on the runtime opt-in. Mirrors the
  // configOverride pattern used by maybeTimeBasedMicrocompact in
  // microCompact.ts.
  const config = configOverride ?? getCachedMCConfig()
  if (!config) {
    return []
  }

  // Only consider tools already sent to the API (cursor advanced AND present
  // in at least one dispatched payload) and not already marked for deletion.
  // A tool dropped from every dispatch stays inside the cursor prefix but is
  // never deletable — its result never entered a cache entry.
  const eligible = state.toolOrder
    .slice(0, state.sentCursor)
    .filter(id => state.sentToolIds.has(id) && !state.deletedRefs.has(id))

  if (eligible.length < config.triggerThreshold) {
    return []
  }

  const toDelete = eligible.slice(0, eligible.length - config.keepRecent)
  return toDelete
}

export function createCacheEditsBlock(
  state: CachedMCState,
  toolUseIds: string[],
): CacheEditsBlock | null {
  if (toolUseIds.length === 0) {
    return null
  }
  const edits = toolUseIds.map(id => ({ type: 'delete' as const, cache_reference: id }))
  // Record the queued deletions so getToolResultsToDelete stops counting
  // them toward the trigger threshold and re-selects them on later turns.
  // Dedup at the API layer drops already-deleted refs; this keeps the
  // compact path's own bookkeeping consistent.
  for (const id of toolUseIds) {
    state.deletedRefs.add(id)
  }
  return { type: 'cache_edits', edits }
}

