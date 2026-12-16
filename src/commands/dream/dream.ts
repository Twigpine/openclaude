import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import type { Command } from '../../commands.js'
import type { ToolUseContext } from '../../Tool.js'
import type { Message } from '../../types/message.js'
import { isAutoMemoryEnabled, getAutoMemPath } from '../../memdir/paths.js'
import { getProjectDir } from '../../utils/sessionStorage.js'
import { getProjectRoot, getSessionId } from '../../bootstrap/state.js'
import { buildConsolidationPrompt } from '../../services/autoDream/consolidationPrompt.js'
import {
  readLastConsolidatedAt,
  listSessionsTouchedSince,
} from '../../services/autoDream/consolidationLock.js'

// Slash commands and SkillTool both pass the generated block through as a
// meta message. Only a fresh expansion can start a dream, never a transcript
// replay or user text that happens to match the prompt.
const pendingDreams = new WeakMap<ContentBlockParam, number>()

export function takeManualDream(messages: Message[]): number | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.type === 'assistant') break
    if (m.type !== 'user') continue
    const content = m.message.content
    if (Array.isArray(content)) {
      for (const block of content) {
        const selectedAt = pendingDreams.get(block)
        if (selectedAt !== undefined) {
          pendingDreams.delete(block)
          return selectedAt
        }
      }
      if (content.some(b => b.type === 'tool_result')) continue
    }
    if (!m.isMeta) break
  }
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
    _context: ToolUseContext,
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

    const block: ContentBlockParam = {
      type: 'text',
      text: buildConsolidationPrompt(memoryRoot, transcriptDir, extra),
    }
    pendingDreams.set(block, selectedAt)
    return [block]
  },
} satisfies Command

export default command
