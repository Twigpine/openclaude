type QueryEvent = ReturnType<typeof query> extends AsyncGenerator<infer Event> ? Event : never
import { expect, test } from 'bun:test'
import { APIError } from '@anthropic-ai/sdk'
import { z } from 'zod/v4'

import { query, type QueryParams } from '../../query.js'
import { buildTool, type Tools } from '../../Tool.js'
import type { QueryDeps } from '../deps.js'
import {
  createAssistantAPIErrorMessage,
  createAssistantMessage,
  createCompactBoundaryMessage,
  createUserMessage,
} from '../../utils/messages.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import { getAssistantMessageFromError } from '../../services/api/errors.js'

const echoTool = buildTool({
  name: 'Echo',
  inputSchema: z.object({ text: z.string() }),
  maxResultSizeChars: Infinity,
  async description() {
    return 'Echo input text'
  },
  async prompt() {
    return ''
  },
  async call(input) {
    return { data: `echo:${input.text}` }
  },
  mapToolResultToToolResultBlockParam(content, toolUseID) {
    return {
      type: 'tool_result',
      tool_use_id: toolUseID,
      content: String(content),
    }
  },
  renderToolUseMessage() {
    return null
  },
  renderToolResultMessage() {
    return null
  },
})

function makeToolUseContext(tools: Tools = []): QueryParams['toolUseContext'] {
  const abortController = new AbortController()
  let inProgressToolUseIDs = new Set<string>()

  return {
    abortController,
    getAppState: () => ({
      fastMode: false,
      mcp: { tools: {}, clients: [] },
      toolPermissionContext: { mode: 'default' },
      sessionHooks: new Map(),
      mainLoopModel: 'gpt-4o',
      effortValue: undefined,
      advisorModel: undefined,
    }),
    options: {
      commands: [],
      debug: false,
      thinkingConfig: { type: 'disabled' },
      tools,
      verbose: false,
      mcpClients: [],
      mcpResources: {},
      isNonInteractiveSession: false,
      agentDefinitions: { activeAgents: [], allowedAgentTypes: undefined },
      appendSystemPrompt: undefined,
      providerOverride: undefined,
      mainLoopModel: 'gpt-4o',
    },
    addNotification: () => {},
    messages: [],
    setInProgressToolUseIDs: updater => {
      inProgressToolUseIDs = updater(inProgressToolUseIDs)
    },
    setResponseLength: () => {},
    updateFileHistoryState: () => {},
    updateAttributionState: () => {},
  } as unknown as QueryParams['toolUseContext']
}

function makeParams(
  callModel: QueryDeps['callModel'],
  tools: Tools = [],
): QueryParams {
  return {
    messages: [createUserMessage({ content: 'hello' })],
    systemPrompt: asSystemPrompt([]),
    userContext: {},
    systemContext: {},
    canUseTool: async () => ({ behavior: 'allow' }),
    toolUseContext: makeToolUseContext(tools),
    querySource: 'sdk',
    deps: {
      callModel,
      microcompact: async messages => ({ messages }),
      autocompact: async () => ({
        compactionResult: null,
        consecutiveFailures: undefined,
      }),
      uuid: () => '00000000-0000-4000-8000-000000000000',
    } as unknown as QueryDeps,
  }
}

// Preserve the yielded event union so assertions narrow each message variant.
async function collect(params: QueryParams): Promise<QueryEvent[]> {
  const previousSimple = process.env.OPENCLAUDE_SIMPLE
  process.env.OPENCLAUDE_SIMPLE = '1'
  const messages: QueryEvent[] = []
  try {
    for await (const message of query(params)) {
      messages.push(message)
    }
  } finally {
    if (previousSimple === undefined) {
      delete process.env.OPENCLAUDE_SIMPLE
    } else {
      process.env.OPENCLAUDE_SIMPLE = previousSimple
    }
  }
  return messages
}

test('retries once with provider maximum output token cap', async () => {
  const seenOverrides: Array<number | undefined> = []
  const callModel: QueryDeps['callModel'] = async function* ({ options }) {
    seenOverrides.push(options.maxOutputTokensOverride)

    if (seenOverrides.length === 1) {
      yield getAssistantMessageFromError(
        APIError.generate(
          400,
          undefined,
          'OpenAI API error 400: max_tokens exceeds maximum output tokens for this model: 27342. [openai_category=unknown]',
          new Headers(),
        ),
        'openrouter/model',
      )
      return
    }

    yield createAssistantMessage({ content: 'ok after retry' })
  }

  const messages = await collect(makeParams(callModel))

  expect(seenOverrides).toEqual([undefined, 27_342])
  expect(
    messages.some(
      message =>
        message?.type === 'system' &&
        message?.content?.includes(
          'Provider maximum output tokens limit is 27,342; retrying with that cap.',
        ),
    ),
  ).toBe(true)
  expect(
    messages.some(
      message =>
        message?.type === 'assistant' &&
        (message?.message?.content?.[0]?.type === 'text' ? message.message.content[0].text : undefined) === 'Provider max_tokens limit was lower than requested.',
    ),
  ).toBe(false)
})

test('keeps provider maximum output token cap for follow-up calls after tool use', async () => {
  const seenOverrides: Array<number | undefined> = []
  const callModel: QueryDeps['callModel'] = async function* ({ options }) {
    seenOverrides.push(options.maxOutputTokensOverride)

    if (seenOverrides.length === 1) {
      yield getAssistantMessageFromError(
        APIError.generate(
          400,
          undefined,
          'OpenAI API error 400: max_tokens exceeds maximum output tokens for this model: 27342. [openai_category=unknown]',
          new Headers(),
        ),
        'openrouter/model',
      )
      return
    }

    if (seenOverrides.length === 2) {
      yield createAssistantMessage({
        content: [
          {
            type: 'tool_use',
            id: 'toolu_echo',
            name: 'Echo',
            input: { text: 'ping' },
          },
        ],
      })
      return
    }

    yield createAssistantMessage({ content: 'ok after tool' })
  }

  const messages = await collect(makeParams(callModel, [echoTool]))

  expect(seenOverrides).toEqual([undefined, 27_342, 27_342])
  expect(
    messages.filter(
      message =>
        message?.type === 'system' &&
        message?.content?.includes(
          'Provider maximum output tokens limit is 27,342; retrying with that cap.',
        ),
    ),
  ).toHaveLength(1)
  expect(
    messages.some(
      message =>
        message?.type === 'assistant' &&
        (message?.message?.content?.[0]?.type === 'text' ? message.message.content[0].text : undefined) === 'Provider max_tokens limit was lower than requested.',
    ),
  ).toBe(false)
})

test('does not loop if the reduced-cap retry fails', async () => {
  const seenOverrides: Array<number | undefined> = []
  const callModel: QueryDeps['callModel'] = async function* ({ options }) {
    seenOverrides.push(options.maxOutputTokensOverride)
    const cap = seenOverrides.length === 1 ? 27_342 : 16_384
    yield createAssistantAPIErrorMessage({
      content: 'Provider max_tokens limit was lower than requested.',
      apiError: 'max_tokens_too_high',
      error: 'invalid_request',
      errorDetails: `max_tokens exceeds maximum output tokens for this model: ${cap}`,
    })
  }

  const messages = await collect(makeParams(callModel))

  expect(seenOverrides).toEqual([undefined, 27_342])
  expect(
    messages.filter(
      message =>
        message?.type === 'assistant' &&
        (message?.message?.content?.[0]?.type === 'text' ? message.message.content[0].text : undefined) === 'Provider max_tokens limit was lower than requested.',
    ),
  ).toHaveLength(1)
})

test('does not retry OpenRouter affordability errors handled by withRetry', async () => {
  const seenOverrides: Array<number | undefined> = []
  const callModel: QueryDeps['callModel'] = async function* ({ options }) {
    seenOverrides.push(options.maxOutputTokensOverride)
    yield getAssistantMessageFromError(
      APIError.generate(
        402,
        undefined,
        'This request requires more credits, or fewer max_tokens. You requested up to 32000 tokens, but can only afford 27342.',
        new Headers(),
      ),
      'openrouter/model',
    )
  }

  const messages = await collect(makeParams(callModel))

  expect(seenOverrides).toEqual([undefined])
  expect(
    messages.some(
      message =>
        message?.type === 'system' &&
        message?.content?.includes('retrying with that cap'),
    ),
  ).toBe(false)
  expect(
    messages.some(
      message =>
        message?.type === 'assistant' &&
        (message?.message?.content?.[0]?.type === 'text' ? message.message.content[0].text : undefined)?.includes('can only afford 27342'),
    ),
  ).toBe(true)
})

test('OpenAI-compatible context overflow messages are tagged for recovery', () => {
  const message = getAssistantMessageFromError(
    APIError.generate(
      400,
      undefined,
      'OpenAI API error 400: Bad Request [openai_category=context_overflow,host=api.z.ai] too many tokens',
      new Headers(),
    ),
    'zai/model',
  )

  expect(message.apiError).toBe('context_overflow')
  expect(message.error).toBe('invalid_request')
})

function overflowFrom(body: string, status = 400) {
  return getAssistantMessageFromError(
    APIError.generate(
      status,
      undefined,
      `OpenAI API error ${status}: ${body} [openai_category=context_overflow,host=localhost] Hint: Prompt context exceeded model/server limits. Reduce context or increase provider context length.`,
      new Headers(),
    ),
    'local/model',
  )
}

function textOf(message: ReturnType<typeof overflowFrom> | undefined): string {
  const block = message?.message.content[0]
  return typeof block === 'object' && block.type === 'text' ? block.text : ''
}

const OVERFLOW_TEXT =
  "This model's maximum context length is 40960 tokens. However, you requested 44729 tokens (12729 in the messages, 32000 in the completion)."

test.each([
  ['JSON body', JSON.stringify({ error: { message: OVERFLOW_TEXT, code: 400 } })],
  ['flat JSON body', JSON.stringify({ object: 'error', message: OVERFLOW_TEXT })],
  ['plain text', OVERFLOW_TEXT],
])('a context overflow shows the text of the provider: %s', (_name, body) => {
  const message = overflowFrom(body)
  expect(message.apiError).toBe('context_overflow')
  expect(textOf(message)).toContain('exceeded the provider context limit.')
  expect(textOf(message)).toEndWith(`Provider message: ${OVERFLOW_TEXT}`)
})

test('provider text in a context overflow is safe to print', () => {
  const key = `sk-${'a1B2'.repeat(10)}`
  const text = textOf(
    overflowFrom(`too many tokens for ${key}\u001b[2J\n${'x'.repeat(2000)}`),
  )
  expect(text).toContain('Provider message: too many tokens')
  expect(text).not.toContain(key)
  expect(text).not.toContain('\u001b')
  expect(text.length).toBeLessThan(600)
  expect(textOf(overflowFrom('<html><h1>413</h1></html>', 413))).not.toContain(
    'Provider message',
  )
})

const CONFIGURED_KEY = 'plain/gateway/key+without+prefix'

async function withConfiguredKey(run: () => void | Promise<void>) {
  const previous = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = CONFIGURED_KEY
  try {
    await run()
  } finally {
    if (previous === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = previous
  }
}

function expectMaskedKey(text: string) {
  expect(text).toContain('Provider message: too many tokens for pla...fix')
  expect(text).not.toContain(CONFIGURED_KEY)
  expect(text).not.toContain(encodeURIComponent(CONFIGURED_KEY))
}

test.each([
  ['plain text', `too many tokens for ${CONFIGURED_KEY}`],
  [
    'JSON body with escaped slashes',
    JSON.stringify({
      error: { message: `too many tokens for ${CONFIGURED_KEY}` },
    }).replaceAll('/', '\\/'),
  ],
  [
    'percent-encoded',
    `too many tokens for ${encodeURIComponent(CONFIGURED_KEY)}`,
  ],
  [
    'percent-encoded in a JSON body',
    JSON.stringify({
      error: {
        message: `too many tokens for ${encodeURIComponent(CONFIGURED_KEY)}`,
      },
    }),
  ],
])('provider text never shows a configured key: %s', async (_name, body) => {
  await withConfiguredKey(() => {
    for (const status of [400, 500]) {
      expectMaskedKey(textOf(overflowFrom(body, status)))
    }
  })
})

test('the compaction failure text never shows a percent-encoded key', async () => {
  await withConfiguredKey(async () => {
    const messages = await collect(
      makeParams(async function* () {
        yield overflowFrom(
          `too many tokens for ${encodeURIComponent(CONFIGURED_KEY)}`,
        )
      }),
    )
    const text = textOf(
      messages.findLast(message => message?.type === 'assistant'),
    )
    expect(text).toContain('automatic compaction could not reduce')
    expectMaskedKey(text)
  })
})

test('the compaction failure text never shows the key of a provider override', async () => {
  const params = makeParams(async function* () {
    yield overflowFrom('too many tokens for agent/route/key+without+prefix')
  })
  params.toolUseContext.options.providerOverride = {
    model: 'local/model',
    baseURL: 'http://localhost/v1',
    apiKey: 'agent/route/key+without+prefix',
  }
  const messages = await collect(params)
  const text = textOf(
    messages.findLast(message => message?.type === 'assistant'),
  )
  expect(text).toContain('automatic compaction could not reduce')
  expect(text).toContain('Provider message: too many tokens for age...fix')
  expect(text).not.toContain('without+prefix')
})

test('a server error without a category never shows the key of the request', () => {
  const key = 'agent/route/key+without+prefix'
  const message = getAssistantMessageFromError(
    APIError.generate(
      500,
      undefined,
      `too many tokens for ${encodeURIComponent(key)}`,
      new Headers(),
    ),
    'local/model',
    { requestApiKey: key },
  )
  expect(textOf(message)).toEndWith(
    'Provider message: too many tokens for age...fix',
  )
})

test('provider text leaves out every category marker', () => {
  for (const status of [400, 500]) {
    const text = textOf(
      overflowFrom(
        'too many [openai_category=context_overflow] tokens [openai_category=unknown,host=localhost] here',
        status,
      ),
    )
    expect(text).toEndWith('Provider message: too many tokens here')
  }
})

test.each([
  "This model's maximum context length is 16384 tokens. However, you requested 44729 tokens (12729 in the messages, 32000 in the completion).",
  "'max_tokens' or 'max_completion_tokens' is too large: 32000. This model's maximum context length is 16384 tokens and your request has 12729 input tokens (32000 > 16384 - 12729).",
])('output larger than the whole context is not a compaction case: %s', body => {
  const message = overflowFrom(body)
  expect(message.apiError).toBeUndefined()
  expect(textOf(message)).toContain('OPENCLAUDE_MAX_OUTPUT_TOKENS')
  expect(textOf(message)).toContain(body)
})

test('output that fits a smaller conversation still compacts', () => {
  expect(
    overflowFrom(
      "'max_tokens' or 'max_completion_tokens' is too large: 21333. This model's maximum context length is 196608 tokens and your request has 175808 input tokens (21333 > 196608 - 175808).",
    ).apiError,
  ).toBe('context_overflow')
})

test('shows the provider text when compaction could not reduce the conversation', async () => {
  let calls = 0
  const messages = await collect(
    makeParams(async function* () {
      calls += 1
      yield overflowFrom(OVERFLOW_TEXT)
    }),
  )
  expect(calls).toBe(1)
  const last = messages.findLast(message => message?.type === 'assistant')
  expect(textOf(last)).toContain('automatic compaction could not reduce')
  expect(textOf(last)).toEndWith(`Provider message: ${OVERFLOW_TEXT}`)
})

test('compacts and retries once for context overflow errors', async () => {
  let callCount = 0
  const seenRequestMessages: QueryParams['messages'][] = []
  const callModel: QueryDeps['callModel'] = async function* ({ messages }) {
    seenRequestMessages.push(messages)
    callCount += 1
    if (callCount === 1) {
      yield createAssistantAPIErrorMessage({
        content: 'The conversation exceeded the provider context limit.',
        apiError: 'context_overflow',
        error: 'invalid_request',
      })
      return
    }

    yield createAssistantMessage({ content: 'ok after compact' })
  }
  const params = makeParams(callModel)
  const seenForceReasons: Array<string | undefined> = []
  let autocompactCalls = 0
  params.deps = {
    ...params.deps,
    autocompact: async (
      _messages,
      _toolUseContext,
      _cacheSafeParams,
      _querySource,
      tracking,
    ) => {
      autocompactCalls += 1
      seenForceReasons.push(tracking?.forceReason)
      if (autocompactCalls === 1) {
        return { wasCompacted: false }
      }

      return {
        wasCompacted: true,
        consecutiveFailures: 0,
        compactionResult: {
          boundaryMarker: createCompactBoundaryMessage('auto', 10_000),
          summaryMessages: [
            createUserMessage({ content: 'compacted context summary' }),
          ],
          messagesToKeep: [],
          attachments: [],
          hookResults: [],
          preCompactTokenCount: 10_000,
          postCompactTokenCount: 500,
          truePostCompactTokenCount: 500,
        },
      }
    },
  } as unknown as QueryDeps

  const messages = await collect(params)

  expect(callCount).toBe(2)
  expect(seenForceReasons).toEqual([undefined, 'context-overflow'])
  const retryMessages = seenRequestMessages[1] ?? []
  expect(
    retryMessages.some(
      message =>
        message.type === 'user' &&
        message.isMeta === true &&
        typeof message.message.content === 'string' &&
        message.message.content.includes('exceeded the context window') &&
        message.message.content.includes('retrying this turn once'),
    ),
  ).toBe(true)
  expect(
    messages.some(message => message?.apiError === 'context_overflow'),
  ).toBe(false)
  expect(
    messages.some(
      message =>
        message?.type === 'system' &&
        message?.content?.includes('compacting conversation and retrying'),
    ),
  ).toBe(true)
  expect(
    messages.some(
      message =>
        message?.type === 'assistant' &&
        (message?.message?.content?.[0]?.type === 'text' ? message.message.content[0].text : undefined) === 'ok after compact',
    ),
  ).toBe(true)
})

test('does not retry malformed provider cap errors', async () => {
  const seenOverrides: Array<number | undefined> = []
  const callModel: QueryDeps['callModel'] = async function* ({ options }) {
    seenOverrides.push(options.maxOutputTokensOverride)
    yield createAssistantAPIErrorMessage({
      content: 'Provider max_tokens limit was lower than requested.',
      apiError: 'max_tokens_too_high',
      error: 'invalid_request',
      errorDetails: 'max_tokens exceeds maximum output tokens',
    })
  }

  const messages = await collect(makeParams(callModel))

  expect(seenOverrides).toEqual([undefined])
  expect(
    messages.filter(
      message =>
        message?.type === 'assistant' &&
        (message?.message?.content?.[0]?.type === 'text' ? message.message.content[0].text : undefined) === 'Provider max_tokens limit was lower than requested.',
    ),
  ).toHaveLength(1)
})

test('does not retry when provider cap is not lower than the current override', async () => {
  const seenOverrides: Array<number | undefined> = []
  const callModel: QueryDeps['callModel'] = async function* ({ options }) {
    seenOverrides.push(options.maxOutputTokensOverride)
    yield createAssistantAPIErrorMessage({
      content: 'Provider max_tokens limit was lower than requested.',
      apiError: 'max_tokens_too_high',
      error: 'invalid_request',
      errorDetails: 'max_tokens exceeds maximum output tokens for this model: 16384',
    })
  }

  const params = makeParams(callModel)
  params.maxOutputTokensOverride = 8_192

  const messages = await collect(params)

  expect(seenOverrides).toEqual([8_192])
  expect(
    messages.some(
      message =>
        message?.type === 'system' &&
        message?.content?.includes('retrying with that cap'),
    ),
  ).toBe(false)
  expect(
    messages.filter(
      message =>
        message?.type === 'assistant' &&
        (message?.message?.content?.[0]?.type === 'text' ? message.message.content[0].text : undefined) === 'Provider max_tokens limit was lower than requested.',
    ),
  ).toHaveLength(1)
})
