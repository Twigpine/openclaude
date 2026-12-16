import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import type { Command } from '../../commands.js'
import type { ToolUseContext } from '../../Tool.js'
import type { Message } from '../../types/message.js'
import {
  addFunctionHook,
  removeFunctionHook,
} from '../../utils/hooks/sessionHooks.js'
import {
  shouldAllowManagedHooksOnly,
  shouldDisableAllHooksIncludingManaged,
} from '../../utils/hooks/hooksConfigSnapshot.js'
import { shouldSkipHookDueToTrust } from '../../utils/hooks.js'
import { isAutoMemoryEnabled, getAutoMemPath } from '../../memdir/paths.js'
import { getProjectDir } from '../../utils/sessionStorage.js'
import { getProjectRoot, getSessionId } from '../../bootstrap/state.js'
import { buildConsolidationPrompt } from '../../services/autoDream/consolidationPrompt.js'
import {
  readLastConsolidatedAt,
  listSessionsTouchedSince,
  recordConsolidation,
} from '../../services/autoDream/consolidationLock.js'

const STAMP_HOOK_ID = 'dream-record-consolidation'

/**
 * True while the /dream prompt is still the turn being answered. Walks back
 * over tool results and meta messages; reaching another prompt (or the
 * interruption marker) first means the dream turn was abandoned.
 */
export function isDreamTurnCurrent(
  messages: Message[],
  prompt: string,
): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.type !== 'user') continue
    const content = m.message.content
    if (typeof content === 'string') {
      if (content === prompt) return true
    } else {
      if (content.some(b => b.type === 'text' && b.text === prompt)) return true
      if (content.some(b => b.type === 'tool_result')) continue
    }
    if (m.isMeta || m.isCompactSummary) continue
    return false
  }
  // Prompt compacted away and nothing newer was asked: still the dream turn.
  return true
}

/**
 * Stamp lastConsolidatedAt when the /dream turn completes. Stop hooks do not
 * run for aborted turns or API errors, so a cancelled or failed manual run
 * leaves the auto-dream clock alone. One-shot: a hook left behind by an
 * aborted run removes itself on the next completed turn without stamping.
 */
/**
 * Session function hooks are skipped when hooks are disabled by policy,
 * restricted to managed hooks, or the workspace is untrusted (see
 * getMatchingHooks / executeHooks). The completion stamp cannot fire then.
 */
function sessionStopHooksRun(): boolean {
  return (
    !shouldDisableAllHooksIncludingManaged() &&
    !shouldAllowManagedHooksOnly() &&
    !shouldSkipHookDueToTrust()
  )
}

async function stampOnTurnComplete(
  context: ToolUseContext,
  prompt: string,
  selectedAt: number,
): Promise<void> {
  if (!sessionStopHooksRun()) {
    // No completion signal available: stamp optimistically at prompt-build
    // time so a manual run still resets the auto-dream clock.
    await recordConsolidation(selectedAt)
    return
  }
  const sessionId = getSessionId()
  removeFunctionHook(context.setAppState, sessionId, 'Stop', STAMP_HOOK_ID)
  addFunctionHook(
    context.setAppState,
    sessionId,
    'Stop',
    '',
    async messages => {
      removeFunctionHook(context.setAppState, sessionId, 'Stop', STAMP_HOOK_ID)
      if (isDreamTurnCurrent(messages, prompt)) {
        // Backdate to when the sessions were selected: the stamp is also
        // the watermark for the next run's session list, so sessions touched
        // while this dream ran must stay eligible.
        await recordConsolidation(selectedAt)
      }
      return true // Never block the Stop
    },
    'Failed to record memory consolidation',
    { id: STAMP_HOOK_ID },
  )
}

const command = {
  type: 'prompt',
  name: 'dream',
  description:
    'Run memory consolidation — synthesize recent sessions into durable memories',
  isEnabled: () => isAutoMemoryEnabled(),
  progressMessage: 'consolidating memories',
  contentLength: 0,
  source: 'builtin',
  async getPromptForCommand(
    _args: string,
    context: ToolUseContext,
  ): Promise<ContentBlockParam[]> {
    const memoryRoot = getAutoMemPath()
    const transcriptDir = getProjectDir(getProjectRoot())

    let lastAt: number
    try {
      lastAt = await readLastConsolidatedAt()
    } catch {
      lastAt = 0
    }

    const selectedAt = Date.now()
    let sessionIds: string[]
    try {
      sessionIds = await listSessionsTouchedSince(lastAt)
    } catch {
      sessionIds = []
    }

    const currentSession = getSessionId()
    sessionIds = sessionIds.filter(id => id !== currentSession)

    if (sessionIds.length === 0) {
      sessionIds = [currentSession]
    }

    const hoursSince =
      lastAt > 0
        ? `${((Date.now() - lastAt) / 3_600_000).toFixed(1)}h ago`
        : 'never'

    const extra = `
**Manually triggered by user via /dream.**

Sessions since last consolidation (${sessionIds.length}, last run: ${hoursSince}):
${sessionIds.map(id => `- ${id}`).join('\n')}`

    const prompt = buildConsolidationPrompt(memoryRoot, transcriptDir, extra)

    // Record the consolidation timestamp once the turn completes (or now,
    // when session hooks cannot run), so auto-dream knows when the last
    // manual run happened.
    await stampOnTurnComplete(context, prompt, selectedAt)

    return [{ type: 'text', text: prompt }]
  },
} satisfies Command

export default command
