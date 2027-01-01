import { expect, spyOn, test } from 'bun:test'
import type { ToolUseContext } from '../../../Tool.js'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import * as attachments from '../../../utils/attachments.js'
import { createFileStateCacheWithSizeLimit } from '../../../utils/fileStateCache.js'
import * as hooks from '../../../utils/hooks.js'
import {
  createAssistantAPIErrorMessage,
  createAssistantMessage,
  createUserMessage,
} from '../../../utils/messages.js'
import { asSystemPrompt } from '../../../utils/systemPromptType.js'
import * as api from '../../api/claude.js'
import { compactConversation, createPostCompactFileAttachments, partialCompactConversation } from '../compact.js'

function context() {
  return {
    options: { mainLoopModel: 'gpt-4o', tools: [], agentDefinitions: { activeAgents: [] } },
    abortController: new AbortController(),
    getAppState: () => ({ toolPermissionContext: { mode: 'default' } }),
    readFileState: createFileStateCacheWithSizeLimit(10),
  } as unknown as ToolUseContext
}

test.each(['full', 'partial'])('%s compaction trims overflow and rejects a provider error as a summary', async kind => {
  const restore = snapshotEnv(['OPENCLAUDE_USE_OPENAI', 'OPENCLAUDE_COMPACT_MODEL'])
  process.env.OPENCLAUDE_USE_OPENAI = '1'
  delete process.env.OPENCLAUDE_COMPACT_MODEL
  const pre = spyOn(hooks, 'executePreCompactHooks').mockResolvedValue({})
  const requests: string[] = []
  const query = spyOn(api, 'queryModelWithStreaming').mockImplementation(async function* ({ messages }) {
    requests.push(JSON.stringify(messages))
    yield requests.length === 1
      ? createAssistantAPIErrorMessage({ content: 'Too much history', apiError: 'context_overflow' })
      : createAssistantAPIErrorMessage({ content: 'Selected model unavailable' })
  })
  try {
    const history = [
      createUserMessage({ content: 'oldest prompt' }),
      createAssistantMessage({ content: 'reply' }),
      createUserMessage({ content: 'recent prompt' }),
      createAssistantMessage({ content: 'last reply' }),
    ]
    const ctx = context()
    const cache = {
      toolUseContext: ctx, forkContextMessages: history,
      systemPrompt: asSystemPrompt([]), userContext: {}, systemContext: {},
    }
    const result = kind === 'full'
      ? compactConversation(history, ctx, cache, false)
      : partialCompactConversation(history, 3, ctx, cache, undefined, 'up_to')
    const [outcome] = await Promise.allSettled([result])
    expect(requests).toHaveLength(2)
    expect(requests[0]).toContain('oldest prompt')
    expect(requests[1]).not.toContain('oldest prompt')
    expect(requests[1]).toContain('recent prompt')
    expect(outcome).toMatchObject({
      status: 'rejected',
      reason: { message: 'Selected model unavailable' },
    })
  } finally {
    query.mockRestore()
    pre.mockRestore()
    restore()
  }
})

test('post-compact file reads shrink to fit a small context window', async () => {
  const restore = snapshotEnv(['OPENCLAUDE_AUTO_COMPACT_WINDOW'])
  const read = spyOn(attachments, 'generateFileAttachment').mockResolvedValue(null)
  try {
    const files = { 'example.ts': { content: 'source', timestamp: 1 } }
    for (const window of ['24000', '200000']) {
      process.env.OPENCLAUDE_AUTO_COMPACT_WINDOW = window
      await createPostCompactFileAttachments(files, context(), 1)
    }
    expect(read.mock.calls.map(([, ctx]) => ctx.fileReadingLimits?.maxTokens)).toEqual([3000, 5000])
  } finally {
    read.mockRestore()
    restore()
  }
})
