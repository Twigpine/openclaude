import { expect, test } from 'bun:test'
import type { AnthropicStreamEvent } from '../../codexShim.js'
import {
  convertOpenAIStreamUsage,
  openaiStreamToAnthropic,
  type StreamConversionDependencies,
} from '../streamConversion.js'
import {
  geminiSseToAnthropic,
  type GeminiStreamDependencies,
} from '../geminiStreamConversion.js'
import { createProviderStreamTrace } from '../streamControl.js'
import {
  openaiStreamToAnthropic as adaptedStreamToAnthropic,
  parseTextToolCalls,
  parseXmlToolCalls,
} from '../responseAdapters.js'

function makeSseResponse(frames: unknown[]): Response {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) {
          const data = frame === '[DONE]' ? frame : JSON.stringify(frame)
          controller.enqueue(encoder.encode(`data: ${data}\n\n`))
        }
        controller.close()
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

function makeOpenAIChunk(
  delta: Record<string, unknown>,
  finishReason: string | null = null,
  usage?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  }
}

// Every message_delta carries a usage object — SDK consumers read
// event.usage unguarded, matching real Claude Code's protocol.
const ZERO_USAGE = {
  input_tokens: 0,
  output_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
}

async function collect(
  generator: AsyncGenerator<AnthropicStreamEvent>,
): Promise<AnthropicStreamEvent[]> {
  const events: AnthropicStreamEvent[] = []
  for await (const event of generator) events.push(event)
  return events
}

function createReaderCanceller(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal,
) {
  let cancelled = false
  const cancel = (error: unknown = new DOMException('Aborted', 'AbortError')) => {
    if (cancelled) return
    cancelled = true
    void reader.cancel(error).catch(() => {})
  }
  const onAbort = () => cancel(new DOMException('Aborted', 'AbortError'))
  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) onAbort()
  return {
    cancel,
    cleanup: () => signal?.removeEventListener('abort', onAbort),
  }
}

async function readWithSignal(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  _timeoutMs: number,
  options: {
    signal?: AbortSignal
    cancelReader?: (error?: unknown) => void
  } = {},
) {
  if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  return await reader.read()
}

const commonControlDependencies: GeminiStreamDependencies = {
  createProviderStreamTrace,
  createReaderCanceller,
  createStreamAbortError: () => new DOMException('Aborted', 'AbortError'),
  getStreamIdleTimeoutMs: () => 1_000,
  makeMessageId: () => 'msg_test',
  readWithIdleTimeout: readWithSignal,
  throwIfStreamAborted(signal) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  },
}

function createStreamDependencies(
  overrides: Partial<StreamConversionDependencies> = {},
): StreamConversionDependencies {
  return {
    ...commonControlDependencies,
    convertNonStreamingResponseToAnthropicMessage: () => ({
      content: [{ type: 'text', text: 'fallback' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 2, output_tokens: 3 },
    }),
    couldBeRawToolCallsRequestedPrefix: text =>
      'Tool calls requested:'.startsWith(text) ||
      text.startsWith('Tool calls requested:'),
    findXmlToolCallOpener: () => -1,
    geminiThoughtSignatureFromExtraContent: extra => {
      if (!extra || typeof extra !== 'object') return undefined
      const google = (extra as Record<string, unknown>).google
      if (!google || typeof google !== 'object') return undefined
      const signature = (google as Record<string, unknown>).thought_signature
      return typeof signature === 'string' ? signature : undefined
    },
    headersWithRequestUrl: headers => new Headers(headers),
    isHy3Model: () => false,
    mergeGeminiThoughtSignature: (extra, signature) =>
      signature
        ? { ...extra, google: { thought_signature: signature } }
        : extra,
    parseRawToolCallsRequestedText: () => null,
    parseTextToolCalls: () => ({ calls: [], toolCallRanges: [] }),
    parseXmlToolCalls: () => ({ calls: [], toolCallRanges: [] }),
    repairPossiblyTruncatedObjectJson(raw) {
      for (const suffix of ['', '}', '"}', '}}']) {
        try {
          const candidate = raw + suffix
          JSON.parse(candidate)
          return candidate
        } catch {}
      }
      return null
    },
    stripRanges: text => text,
    trailingXmlOpenerPrefixLen: () => 0,
    ...overrides,
  }
}

test('converts final OpenAI stream usage, including cached input tokens', () => {
  expect(
    convertOpenAIStreamUsage({
      prompt_tokens: 12,
      completion_tokens: 5,
      prompt_tokens_details: { cached_tokens: 4 },
    }),
  ).toEqual({
    input_tokens: 8,
    output_tokens: 5,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 4,
  })
})

test('omits usage when the OpenAI chunk did not include it', () => {
  expect(convertOpenAIStreamUsage(undefined)).toBeUndefined()
})

test('converts text, thinking, finish reason, and terminal usage events', async () => {
  const response = makeSseResponse([
    makeOpenAIChunk({ reasoning_content: 'considering' }),
    makeOpenAIChunk({ content: 'answer' }),
    makeOpenAIChunk(
      {},
      'stop',
      { prompt_tokens: 7, completion_tokens: 2 },
    ),
    '[DONE]',
  ])
  const events = await collect(
    openaiStreamToAnthropic(
      response,
      'test-model',
      undefined,
      false,
      undefined,
      createStreamDependencies(),
    ),
  )

  expect(events.map(event => event.type)).toContain('message_start')
  expect(events).toContainEqual({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'thinking_delta', thinking: 'considering' },
  })
  expect(events).toContainEqual({
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'text_delta', text: 'answer' },
  })
  expect(events).toContainEqual({
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: {
      input_tokens: 7,
      output_tokens: 2,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  })
  expect(events.at(-1)).toEqual({ type: 'message_stop' })
})

test.each([
  ['plain string', 'echo hello', '{"command":"echo hello"}'],
  ['whitespace-only input', '   ', '{}'],
  [
    'bracket syntax',
    '[ -f package.json ] && pwd',
    '{"command":"[ -f package.json ] && pwd"}',
  ],
])('normalizes %s Bash tool arguments at stream stop', async (_label, raw, expected) => {
  const response = makeSseResponse([
    makeOpenAIChunk({
      tool_calls: [{
        index: 0,
        id: 'call_1',
        function: { name: 'Bash', arguments: raw },
      }],
    }),
    makeOpenAIChunk({}, 'tool_calls'),
    '[DONE]',
  ])
  const events = await collect(
    openaiStreamToAnthropic(
      response,
      'test-model',
      undefined,
      false,
      undefined,
      createStreamDependencies(),
    ),
  )
  const partials = events
    .filter(event => event.type === 'content_block_delta')
    .map(event => {
      const delta = event.delta as
        | { type?: string; partial_json?: string }
        | undefined
      return delta?.type === 'input_json_delta'
        ? delta.partial_json
        : undefined
    })
    .filter(Boolean)
  expect(partials.at(-1)).toBe(expected)
})

test('preserves incomplete structured Bash arguments at max_tokens', async () => {
  const raw = '{"command":"unfinished'
  const events = await collect(
    openaiStreamToAnthropic(
      makeSseResponse([
        makeOpenAIChunk({
          tool_calls: [{
            index: 0,
            id: 'call_1',
            function: { name: 'Bash', arguments: raw },
          }],
        }),
        makeOpenAIChunk({}, 'length'),
      ]),
      'test-model',
      undefined,
      false,
      undefined,
      createStreamDependencies(),
    ),
  )
  expect(JSON.stringify(events)).toContain(raw.replaceAll('"', '\\"'))
  expect(events).toContainEqual({
    type: 'message_delta',
    delta: { stop_reason: 'max_tokens', stop_sequence: null },
    usage: ZERO_USAGE,
  })
})

test('emits usage supplied by a final empty-choices chunk', async () => {
  const events = await collect(
    openaiStreamToAnthropic(
      makeSseResponse([
        makeOpenAIChunk({ content: 'done' }),
        makeOpenAIChunk({}, 'stop'),
        {
          choices: [],
          usage: { prompt_tokens: 123, completion_tokens: 45 },
        },
      ]),
      'test-model',
      undefined,
      false,
      undefined,
      createStreamDependencies(),
    ),
  )
  const usageEvents = events.filter(
    event => event.type === 'message_delta' && event.usage !== undefined,
  )
  expect(usageEvents).toEqual([{
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: {
      input_tokens: 123,
      output_tokens: 45,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  }])

  const textIndex = events.findIndex(
    event =>
      event.type === 'content_block_delta' &&
      (event.delta as { type?: string; text?: string } | undefined)?.type ===
        'text_delta' &&
      (event.delta as { text?: string } | undefined)?.text === 'done',
  )
  const deltaIndex = events.findIndex(event => event.type === 'message_delta')
  const messageStopIndex = events.findIndex(event => event.type === 'message_stop')
  expect(textIndex).toBeLessThan(deltaIndex)
  expect(deltaIndex).toBeLessThan(messageStopIndex)
  // Single terminal delta: no usage-less message_delta before it.
  expect(events.filter(event => event.type === 'message_delta')).toHaveLength(1)
})

test('emits terminal usage when the provider repeats finish_reason', async () => {
  // Some providers end a stream twice: one chunk carrying the finish_reason,
  // then a second, identical but for the usage, with choices still populated.
  // The loop ignores a repeated finish_reason, so that usage was dropped and
  // every assistant message stored zeros — which is what anything reading the
  // size or the cost of a conversation reads.
  const events = await collect(
    openaiStreamToAnthropic(
      makeSseResponse([
        makeOpenAIChunk({ content: 'done' }),
        makeOpenAIChunk({}, 'stop'),
        makeOpenAIChunk({ content: '' }, 'stop', {
          prompt_tokens: 84,
          completion_tokens: 1,
        }),
      ]),
      'test-model',
      undefined,
      false,
      undefined,
      createStreamDependencies(),
    ),
  )

  expect(events).toContainEqual({
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: {
      input_tokens: 84,
      output_tokens: 1,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  })
  expect(
    events.filter(
      event => event.type === 'message_delta' && event.usage !== undefined,
    ),
  ).toHaveLength(1)
})

test('emits terminal usage once when both terminal chunks report it', async () => {
  const usage = { prompt_tokens: 10, completion_tokens: 2 }
  const events = await collect(
    openaiStreamToAnthropic(
      makeSseResponse([
        makeOpenAIChunk({ content: 'done' }),
        makeOpenAIChunk({}, 'stop', usage),
        { choices: [], usage },
      ]),
      'test-model',
      undefined,
      false,
      undefined,
      createStreamDependencies(),
    ),
  )

  expect(
    events.filter(
      event => event.type === 'message_delta' && event.usage !== undefined,
    ),
  ).toHaveLength(1)
})

test('completes normally when a stream does not report usage', async () => {
  const events = await collect(
    openaiStreamToAnthropic(
      makeSseResponse([
        makeOpenAIChunk({ content: 'done' }),
        makeOpenAIChunk({}, 'stop'),
      ]),
      'test-model',
      undefined,
      false,
      undefined,
      createStreamDependencies(),
    ),
  )

  expect(
    events.filter(
      event => event.type === 'message_delta' && event.usage !== undefined,
    ),
  ).toHaveLength(1)
  expect(events).toContainEqual({
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: ZERO_USAGE,
  })
  expect(events.at(-1)).toEqual({ type: 'message_stop' })
})

test('strips think tags split across content chunks without phrase heuristics', async () => {
  const events = await collect(
    openaiStreamToAnthropic(
      makeSseResponse([
        makeOpenAIChunk({ content: '<thi' }),
        makeOpenAIChunk({ content: 'nk>secret</think>Visible prose' }),
        makeOpenAIChunk({}, 'stop'),
      ]),
      'test-model',
      undefined,
      false,
      undefined,
      createStreamDependencies(),
    ),
  )
  const serialized = JSON.stringify(events)
  expect(serialized).not.toContain('secret')
  expect(serialized).toContain('Visible prose')
})

test('converts buffered raw tool-call text into tool_use events', async () => {
  const rawText = 'Tool calls requested: demo'
  const events = await collect(
    openaiStreamToAnthropic(
      makeSseResponse([
        makeOpenAIChunk({ content: rawText }),
        makeOpenAIChunk({}, 'stop'),
      ]),
      'gemini-test',
      undefined,
      false,
      undefined,
      createStreamDependencies({
        parseRawToolCallsRequestedText: text =>
          text === rawText
            ? [{ id: 'call_raw', name: 'Read', argumentsJson: '{"path":"a"}' }]
            : null,
      }),
    ),
  )
  expect(events).toContainEqual({
    type: 'content_block_start',
    index: 0,
    content_block: {
      type: 'tool_use',
      id: 'call_raw',
      name: 'Read',
      input: {},
    },
  })
  expect(events).toContainEqual({
    type: 'message_delta',
    delta: { stop_reason: 'tool_use', stop_sequence: null },
    usage: ZERO_USAGE,
  })
  const emittedText = events
    .filter(event =>
      event.type === 'content_block_delta' &&
      (event.delta as { type?: string }).type === 'text_delta',
    )
    .map(event => (event.delta as { text?: string }).text ?? '')
    .join('')
  expect(emittedText).not.toContain(rawText)
})

test('routes provider JSON stream fallback through non-streaming conversion', async () => {
  const response = new Response(JSON.stringify({ choices: [] }), {
    headers: { 'content-type': 'application/json' },
  })
  const events = await collect(
    openaiStreamToAnthropic(
      response,
      'test-model',
      undefined,
      false,
      undefined,
      createStreamDependencies(),
    ),
  )
  expect(events).toContainEqual({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: 'fallback' },
  })
  expect(
    events.filter(
      event => event.type === 'message_delta' && event.usage !== undefined,
    ),
  ).toEqual([{
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { input_tokens: 2, output_tokens: 3 },
  }])
  expect(events.at(-1)).toEqual({ type: 'message_stop' })
})

test('generic converter cancels its reader when the parent signal aborts', async () => {
  const encoder = new TextEncoder()
  const cancelReasons: unknown[] = []
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(makeOpenAIChunk({ content: 'partial' }))}\n\n`))
    },
    cancel(reason) {
      cancelReasons.push(reason)
    },
  }), { headers: { 'content-type': 'text/event-stream' } })
  const controller = new AbortController()
  const iterator = openaiStreamToAnthropic(
    response,
    'test-model',
    controller.signal,
    false,
    undefined,
    createStreamDependencies(),
  )[Symbol.asyncIterator]()
  await iterator.next()
  controller.abort()
  await iterator.return?.(undefined as never)
  expect(cancelReasons).toHaveLength(1)
})

test('generic converter cancels an unread body after the [DONE] protocol marker', async () => {
  const encoder = new TextEncoder()
  const cancelReasons: unknown[] = []
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('data: [DONE]\n'))
    },
    cancel(reason) {
      cancelReasons.push(reason)
    },
  }), { headers: { 'content-type': 'text/event-stream' } })
  await collect(openaiStreamToAnthropic(
    response,
    'test-model',
    undefined,
    false,
    undefined,
    createStreamDependencies(),
  ))
  expect(cancelReasons).toHaveLength(1)
})

test('generic converter finalizes content before a [DONE] marker without finish_reason', async () => {
  const events = await collect(openaiStreamToAnthropic(
    makeSseResponse([makeOpenAIChunk({ content: 'partial' }), '[DONE]']),
    'test-model',
    undefined,
    false,
    undefined,
    createStreamDependencies(),
  ))
  expect(events.map(event => event.type)).toEqual([
    'message_start',
    'content_block_start',
    'content_block_delta',
    'content_block_stop',
    'message_delta',
    'message_stop',
  ])
  expect(events).toContainEqual({
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: ZERO_USAGE,
  })
})

test('generic converter rejects an incomplete tool call before a [DONE] marker', async () => {
  await expect(collect(openaiStreamToAnthropic(
    makeSseResponse([
      makeOpenAIChunk({
        tool_calls: [{
          index: 0,
          id: 'call_partial',
          function: { name: 'Bash', arguments: '{"command":"rm' },
        }],
      }),
      '[DONE]',
    ]),
    'test-model',
    undefined,
    false,
    undefined,
    createStreamDependencies(),
  ))).rejects.toThrow('stream ended before a tool call completed')
})

test('converts Gemini SSE text, tools, usage, and finish reason', async () => {
  const events = await collect(
    geminiSseToAnthropic(
      makeSseResponse([
        {
          usageMetadata: {
            promptTokenCount: 4,
            candidatesTokenCount: 2,
            thoughtsTokenCount: 1,
          },
          candidates: [{
            content: {
              role: 'model',
              parts: [
                { text: 'hello' },
                { functionCall: { name: 'Read', args: { path: 'a' } } },
              ],
            },
            finishReason: 'STOP',
          }],
        },
        '[DONE]',
      ]),
      'gemini-test',
      undefined,
      commonControlDependencies,
    ),
  )
  expect(events).toContainEqual({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: 'hello' },
  })
  expect(events).toContainEqual({
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'input_json_delta', partial_json: '{"path":"a"}' },
  })
  expect(events).toContainEqual({
    type: 'message_delta',
    delta: { stop_reason: 'tool_use' },
    usage: {
      input_tokens: 4,
      output_tokens: 3,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  })
  expect(events.at(-1)).toEqual({ type: 'message_stop' })
})

test('Gemini converter cancels its reader when the parent signal aborts', async () => {
  const cancelReasons: unknown[] = []
  const response = new Response(new ReadableStream<Uint8Array>({
    cancel(reason) {
      cancelReasons.push(reason)
    },
  }), { headers: { 'content-type': 'text/event-stream' } })
  const controller = new AbortController()
  const iterator = geminiSseToAnthropic(
    response,
    'gemini-test',
    controller.signal,
    commonControlDependencies,
  )[Symbol.asyncIterator]()
  controller.abort()
  await expect(iterator.next()).rejects.toMatchObject({ name: 'AbortError' })
  expect(cancelReasons).toHaveLength(1)
})

test('Gemini converter accepts CRLF frames, closes consecutive tools, and retains tool_use after text', async () => {
  const encoder = new TextEncoder()
  const frames = [
    { candidates: [{ content: { parts: [
      { functionCall: { name: 'Read', args: {} } },
      { functionCall: { name: 'Write', args: {} } },
      { text: 'done' },
    ] }, finishReason: 'STOP' }] },
    '[DONE]',
  ]
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        const data = frame === '[DONE]' ? frame : JSON.stringify(frame)
        controller.enqueue(encoder.encode(`data: ${data}\r\n\r\n`))
      }
      controller.close()
    },
  }), { headers: { 'content-type': 'text/event-stream' } })
  const events = await collect(geminiSseToAnthropic(
    response,
    'gemini-test',
    undefined,
    commonControlDependencies,
  ))
  expect(events.filter(event => event.type === 'content_block_start')).toHaveLength(3)
  expect(events.filter(event => event.type === 'content_block_stop')).toHaveLength(3)
  expect(events).toContainEqual({
    type: 'message_delta',
    delta: { stop_reason: 'tool_use' },
    usage: {},
  })
})

test('Gemini converter starts an empty message and maps blocked finishes', async () => {
  const doneEvents = await collect(geminiSseToAnthropic(
    makeSseResponse(['[DONE]']),
    'gemini-test',
    undefined,
    commonControlDependencies,
  ))
  expect(doneEvents.map(event => event.type)).toEqual([
    'message_start',
    'message_delta',
    'message_stop',
  ])

  const safetyEvents = await collect(geminiSseToAnthropic(
    makeSseResponse([{
      candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }],
    }]),
    'gemini-test',
    undefined,
    commonControlDependencies,
  ))
  expect(safetyEvents).toContainEqual({
    type: 'message_delta',
    delta: { stop_reason: 'end_turn' },
    usage: {},
  })
})

test('reads SSE data fields that omit the space after the colon', async () => {
  const chunk = JSON.stringify(makeOpenAIChunk({ content: 'hi' }, 'stop'))
  const events = await collect(
    openaiStreamToAnthropic(
      new Response(`data:${chunk}\n\ndata:[DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      }),
      'test-model',
      undefined,
      false,
      undefined,
      createStreamDependencies(),
    ),
  )

  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'content_block_delta',
      delta: { type: 'text_delta', text: 'hi' },
    }),
  )
  expect(events.at(-1)).toMatchObject({ type: 'message_stop' })
})

test('emits delta.refusal chunks as text deltas and closes thinking block first', async () => {
  const events = await collect(
    openaiStreamToAnthropic(
      makeSseResponse([
        makeOpenAIChunk({ reasoning_content: 'Evaluating request.' }),
        makeOpenAIChunk({ refusal: "I'm sorry, " }),
        makeOpenAIChunk({ refusal: "I can't assist with that." }, 'stop'),
        '[DONE]',
      ]),
      'test-model',
      undefined,
      false,
      undefined,
      createStreamDependencies(),
    ),
  )

  expect(events).toEqual([
    {
      type: 'message_start',
      message: {
        id: 'msg_test',
        type: 'message',
        role: 'assistant',
        content: [],
        model: 'test-model',
        stop_reason: null,
        stop_sequence: null,
        usage: ZERO_USAGE,
      },
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'thinking', thinking: '' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'Evaluating request.' },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'text', text: '' },
    },
    {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'text_delta', text: "I'm sorry, " },
    },
    {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'text_delta', text: "I can't assist with that." },
    },
    { type: 'content_block_stop', index: 1 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: ZERO_USAGE,
    },
    { type: 'message_stop' },
  ])
})

test('keeps Ollama delta.refusal out of tool-call recovery', async () => {
  const refusal = 'I cannot run: {"name":"Bash","arguments":{"command":"echo example"}}'
  const events = await collect(
    openaiStreamToAnthropic(
      makeSseResponse([
        makeOpenAIChunk({ refusal }, 'stop'),
        '[DONE]',
      ]),
      'llama3.2',
      undefined,
      true,
      undefined,
      createStreamDependencies({ parseTextToolCalls }),
    ),
  )

  expect(events.some(e => e.type === 'content_block_start' && e.content_block?.type === 'tool_use')).toBe(false)
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'content_block_delta',
      delta: { type: 'text_delta', text: refusal },
    }),
  )
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
    }),
  )
})

test('drains buffered content before emitting delta.refusal in non-Ollama streams', async () => {
  const events = await collect(
    openaiStreamToAnthropic(
      makeSseResponse([
        makeOpenAIChunk({ content: 'prefix <' }),
        makeOpenAIChunk({ refusal: 'No.' }, 'stop'),
        '[DONE]',
      ]),
      'test-model',
      undefined,
      false,
      undefined,
      createStreamDependencies({
        trailingXmlOpenerPrefixLen: text => (text.endsWith('<') ? 1 : 0),
      }),
    ),
  )

  const text = events
    .filter(e => e.type === 'content_block_delta' && e.delta?.type === 'text_delta')
    .map(e => (e.type === 'content_block_delta' && e.delta?.type === 'text_delta' ? e.delta.text : ''))
    .join('')

  expect(text).toBe('prefix <No.')
})

test('strips think tags from Ollama delta.refusal', async () => {
  const events = await collect(
    openaiStreamToAnthropic(
      makeSseResponse([
        makeOpenAIChunk({ refusal: '<think>hidden</think>No.' }, 'stop'),
        '[DONE]',
      ]),
      'test-model',
      undefined,
      true,
      undefined,
      createStreamDependencies(),
    ),
  )

  const text = events
    .filter(e => e.type === 'content_block_delta' && e.delta?.type === 'text_delta')
    .map(e => (e.type === 'content_block_delta' && e.delta?.type === 'text_delta' ? e.delta.text : ''))
    .join('')

  expect(text).toBe('No.')
})

test('preserves complete buffered XML tool call when followed by delta.refusal', async () => {
  const events = await collect(
    openaiStreamToAnthropic(
      makeSseResponse([
        makeOpenAIChunk({ content: '<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>' }),
        makeOpenAIChunk({ refusal: 'Additional note.' }, 'stop'),
        '[DONE]',
      ]),
      'test-model',
      undefined,
      false,
      undefined,
      createStreamDependencies({
        findXmlToolCallOpener: text => text.indexOf('<tool_call>'),
        parseXmlToolCalls: text => {
          const match = text.match(/<tool_call>([\s\S]*?)<\/tool_call>/)
          if (!match) return { calls: [], toolCallRanges: [] }
          const parsed = JSON.parse(match[1]!)
          return {
            calls: [{ id: 'xml-1', name: parsed.name, arguments: parsed.arguments }],
            toolCallRanges: [[match.index!, match.index! + match[0].length]],
          }
        },
        stripRanges: (text, ranges) => {
          let out = ''
          let cursor = 0
          for (const [start, end] of ranges) {
            out += text.slice(cursor, start)
            cursor = end
          }
          return out + text.slice(cursor)
        },
      }),
    ),
  )

  const toolStarts = events.filter(
    e => e.type === 'content_block_start' && e.content_block?.type === 'tool_use',
  )
  const text = events
    .filter(e => e.type === 'content_block_delta' && e.delta?.type === 'text_delta')
    .map(e => (e.type === 'content_block_delta' && e.delta?.type === 'text_delta' ? e.delta.text : ''))
    .join('')

  expect(toolStarts).toHaveLength(1)
  expect(text).toBe('Additional note.')
})

const XML_CALL =
  '<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>'

const XML_DEPS: Partial<StreamConversionDependencies> = {
  findXmlToolCallOpener: text => text.indexOf('<tool_call>'),
  parseXmlToolCalls: text => {
    const match = text.match(/<tool_call>([\s\S]*?)<\/tool_call>/)
    if (!match) return { calls: [], toolCallRanges: [] }
    const parsed = JSON.parse(match[1]!)
    return {
      calls: [{ id: 'xml-1', name: parsed.name, arguments: parsed.arguments }],
      toolCallRanges: [[match.index!, match.index! + match[0].length]],
    }
  },
  stripRanges: (text, ranges) =>
    ranges.reduceRight((out, [a, b]) => out.slice(0, a) + out.slice(b), text),
}

async function visibleBlocks(
  deltas: Array<Record<string, unknown>>,
  options: { ollama?: boolean; finish?: string | null } = {},
): Promise<string[]> {
  const finish = options.finish === undefined ? 'stop' : options.finish
  const events = await collect(
    openaiStreamToAnthropic(
      makeSseResponse([
        ...deltas.map((delta, i) =>
          makeOpenAIChunk(delta, i === deltas.length - 1 ? finish : null),
        ),
        '[DONE]',
      ]),
      'test-model',
      undefined,
      options.ollama ?? false,
      undefined,
      createStreamDependencies(options.ollama ? { parseTextToolCalls } : XML_DEPS),
    ),
  )
  const blocks: string[] = []
  for (const event of events) {
    const index = event.index ?? 0
    if (event.type === 'content_block_start') {
      blocks[index] =
        event.content_block?.type === 'tool_use'
          ? `tool:${event.content_block.name}`
          : ''
    } else if (event.delta?.type === 'text_delta') {
      blocks[index] += String(event.delta.text)
    }
  }
  return blocks
}

test.each([false, true])(
  'content think tags do not hide a later refusal (ollama: %p)',
  async ollama => {
    expect(
      await visibleBlocks([{ content: '<think>plan' }, { refusal: 'No.' }], {
        ollama,
      }),
    ).toEqual(['No.'])
  },
)

test('keeps refusal text when Ollama ends without a finish reason', async () => {
  expect(
    await visibleBlocks([{ refusal: 'No.<think>hidden' }], {
      ollama: true,
      finish: null,
    }),
  ).toEqual(['No.'])
})

test('keeps content that follows a refusal deferred behind a tool call in order', async () => {
  expect(
    await visibleBlocks([
      { content: XML_CALL },
      { refusal: 'First.' },
      { content: 'Second.' },
    ]),
  ).toEqual(['tool:Bash', 'First.Second.'])
})

test('keeps the Ollama refusal when a text tool call is recovered', async () => {
  const blocks = await visibleBlocks(
    [
      { content: '{"name":"Bash","arguments":{"command":"ls"}}' },
      { refusal: 'No.' },
    ],
    { ollama: true },
  )

  expect(blocks).toContain('tool:Bash')
  expect(blocks).toContain('No.')
})

test.each(['tool_calls', 'stop'])(
  'keeps Ollama refusal received after a structured tool starts (finish: %s)',
  async finish => {
    const blocks = await visibleBlocks(
      [
        {
          tool_calls: [
            {
              index: 0,
              id: 'call-1',
              type: 'function',
              function: { name: 'Bash', arguments: '{"command":"ls"}' },
            },
          ],
        },
        { refusal: 'No.' },
      ],
      { ollama: true, finish },
    )

    expect(blocks).toEqual(['tool:Bash', 'No.'])
  },
)

test('keeps held content before a tool call deferred ahead of a refusal', async () => {
  expect(
    await visibleBlocks([
      { content: 'a < ' + XML_CALL },
      { refusal: 'No.' },
    ]),
  ).toEqual(['a < ', 'tool:Bash', 'No.'])
})

test.each([false, true])(
  'preserves incomplete think tags across content/refusal switches (ollama: %p)',
  async ollama => {
    expect(
      await visibleBlocks(
        [
          { content: '<thi' },
          { refusal: 'No.' },
          { content: 'nk>hidden</think>Visible' },
        ],
        { ollama },
      ),
    ).toEqual(['No.Visible'])

    expect(
      await visibleBlocks(
        [
          { refusal: '<thi' },
          { content: 'Visible' },
          { refusal: 'nk>hidden</think>No.' },
        ],
        { ollama },
      ),
    ).toEqual(['VisibleNo.'])
  },
)

test('preserves held content before a subsequent deferred refusal', async () => {
  expect(
    await visibleBlocks([
      { content: XML_CALL },
      { refusal: 'First.' },
      { content: 'Second <' },
      { refusal: 'Last.' },
    ]),
  ).toEqual(['tool:Bash', 'First.Second <Last.'])
})

test.each([false, true])(
  'preserves whitespace-only think-tag openers across content/refusal switches (ollama: %p)',
  async ollama => {
    expect(
      await visibleBlocks(
        [
          { content: '< ' },
          { refusal: 'No.' },
          { content: 'think>hidden</think>Visible' },
        ],
        { ollama },
      ),
    ).toEqual(['No.Visible'])
  },
)

test('recovers deferred XML tool calls after an empty refusal boundary without parsing refusal text', async () => {
  const BASH_CALL =
    '<tool_call><function=Bash><parameter=command>ls</parameter></function></tool_call>'
  const READ_CALL =
    '<tool_call><function=Read><parameter=file_path>README.md</parameter></function></tool_call>'
  const events = await collect(
    openaiStreamToAnthropic(
      makeSseResponse([
        makeOpenAIChunk({ content: BASH_CALL }),
        makeOpenAIChunk({ refusal: '<' }),
        makeOpenAIChunk({ content: READ_CALL }, 'stop'),
        '[DONE]',
      ]),
      'test-model',
      undefined,
      false,
      undefined,
      createStreamDependencies({
        ...XML_DEPS,
        parseXmlToolCalls,
      }),
    ),
  )
  const blocks: string[] = []
  let text = ''
  const flush = () => {
    if (text) {
      blocks.push(text)
      text = ''
    }
  }
  for (const event of events) {
    if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
      flush()
      blocks.push(`tool:${event.content_block.name}`)
    } else if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
      text += event.delta.text
    }
  }
  flush()
  expect(blocks).toEqual(['tool:Bash', '<', 'tool:Read'])
})

test.each([
  ['<', '<'],
  ['No. < ', 'No. < '],
  ['No. </', 'No. </'],
  ['No. <thi', 'No. '],
])('emits held refusal text before starting a structured tool call (%p)', async (refusal, visible) => {
  expect(
    await visibleBlocks([
      { refusal },
      {
        tool_calls: [
          {
            index: 0,
            id: 'call-1',
            type: 'function',
            function: { name: 'Bash', arguments: '{"command":"ls"}' },
          },
        ],
      },
    ]),
  ).toEqual([visible, 'tool:Bash'])
})

test.each([
  { name: 'whole', tail: '<', rest: [{ refusal: 'think>hidden</think>End.' }], after: 'End.' },
  { name: 'space', tail: '< ', rest: [{ refusal: 'think>hidden</think>End.' }], after: 'End.' },
  { name: 'newline', tail: '<\n', rest: [{ refusal: 'think>hidden</think>End.' }], after: 'End.' },
  {
    name: 'in pieces around content',
    tail: '<',
    rest: [{ refusal: 'thi' }, { content: 'Text.' }, { refusal: 'nk>hidden</think>End.' }],
    after: 'Text.End.',
  },
  { name: 'literal', tail: '<', rest: [{ refusal: ' b < c' }], after: ' b < c' },
  {
    name: 'literal around content',
    tail: '<',
    rest: [{ refusal: 'thi' }, { content: 'Text.' }, { refusal: 'mble>' }],
    after: 'thiText.mble>',
  },
])(
  'hides reasoning and keeps order when a tool call splits a refusal tag ($name)',
  async ({ tail, rest, after }) => {
    const { blocks } = await readReply(
      [{ refusal: `No. ${tail}` }, GLOB_DELTA, ...rest],
      'tool_calls',
    )
    expect(blocks).toEqual([`No. ${tail}`, 'tool:Glob {"pattern":"*"}', after])
  },
)

test('keeps refusal reasoning hidden when content and a tool call split its tag', async () => {
  const { blocks } = await readReply(
    [
      { refusal: 'No.<th' },
      { content: 'Text.' },
      { refusal: 'in' },
      GLOB_DELTA,
      { refusal: 'k>hidden</think>End.' },
    ],
    'tool_calls',
  )
  expect(blocks).toEqual(['No.Text.', 'tool:Glob {"pattern":"*"}', 'End.'])
})

test.each([null, 'Second.'])(
  'keeps a held refusal tail behind a deferred tool call (then: %p)',
  async content => {
    expect(
      await visibleBlocks([
        { content: XML_CALL },
        { refusal: '<' },
        ...(content ? [{ content }] : [{}]),
      ]),
    ).toEqual(['tool:Bash', `<${content ?? ''}`])
  },
)

test('flushes literal refusal tail at terminal and incomplete stream ends', async () => {
  expect(await visibleBlocks([{ refusal: 'No. < ' }])).toEqual(['No. < '])

  const events = await collect(
    openaiStreamToAnthropic(
      makeSseResponse([makeOpenAIChunk({ refusal: 'No. < ' }), '[DONE]']),
      'test-model',
      undefined,
      false,
      undefined,
      createStreamDependencies(),
    ),
  )
  const text = events
    .filter(e => e.type === 'content_block_delta' && e.delta?.type === 'text_delta')
    .map(e => (e.delta?.type === 'text_delta' ? e.delta.text : ''))
    .join('')
  expect(text).toBe('No. < ')
})

test('preserves pending XML tool call split across a refusal boundary', async () => {
  const BASH_CALL =
    '<tool_call><function=Bash><parameter=command>ls</parameter></function></tool_call>'
  const events = await collect(
    openaiStreamToAnthropic(
      makeSseResponse([
        makeOpenAIChunk({ content: BASH_CALL }),
        makeOpenAIChunk({ refusal: 'First.' }),
        makeOpenAIChunk({
          content: '<tool_call><function=Read><parameter=file_path>READ',
        }),
        makeOpenAIChunk({ refusal: 'Last.' }),
        makeOpenAIChunk(
          { content: 'ME.md</parameter></function></tool_call>' },
          'stop',
        ),
        '[DONE]',
      ]),
      'test-model',
      undefined,
      false,
      undefined,
      createStreamDependencies({
        ...XML_DEPS,
        parseXmlToolCalls,
      }),
    ),
  )
  const toolInputs: Array<{ name: string; json: string }> = []
  let currentName = ''
  for (const event of events) {
    if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
      currentName = String(event.content_block.name)
    } else if (
      event.type === 'content_block_delta' &&
      event.delta?.type === 'input_json_delta'
    ) {
      toolInputs.push({ name: currentName, json: String(event.delta.partial_json) })
    }
  }
  expect(toolInputs).toEqual([
    { name: 'Bash', json: '{"command":"ls"}' },
    { name: 'Read', json: '{"file_path":"README.md"}' },
  ])
})

test('excludes reasoning-wrapped XML tool calls and unclosed think prose in deferred replay', async () => {
  const BASH_CALL =
    '<tool_call><function=Bash><parameter=command>ls</parameter></function></tool_call>'
  const READ_CALL =
    '<tool_call><function=Read><parameter=file_path>README.md</parameter></function></tool_call>'
  const events = await collect(
    openaiStreamToAnthropic(
      makeSseResponse([
        makeOpenAIChunk({ content: BASH_CALL }),
        makeOpenAIChunk({ refusal: 'No.' }),
        makeOpenAIChunk({
          content: `<think>${BASH_CALL}</think>${READ_CALL}prefix <think>secret`,
        }, 'stop'),
        '[DONE]',
      ]),
      'test-model',
      undefined,
      false,
      undefined,
      createStreamDependencies({
        ...XML_DEPS,
        parseXmlToolCalls,
      }),
    ),
  )
  const toolNames = events
    .filter(e => e.type === 'content_block_start' && e.content_block?.type === 'tool_use')
    .map(e => (e.content_block?.type === 'tool_use' ? e.content_block.name : ''))
  const text = events
    .filter(e => e.type === 'content_block_delta' && e.delta?.type === 'text_delta')
    .map(e => (e.delta?.type === 'text_delta' ? e.delta.text : ''))
    .join('')
  expect(toolNames).toEqual(['Bash', 'Read'])
  expect(text).toContain('No.')
  expect(text).toContain('prefix')
  expect(text).not.toContain('secret')
})

const BASH_CALL =
  '<tool_call><function=Bash><parameter=command>ls</parameter></function></tool_call>'
const READ_CALL =
  '<tool_call><function=Read><parameter=file_path>README.md</parameter></function></tool_call>'
const GLOB_DELTA = {
  tool_calls: [
    {
      index: 0,
      id: 'call-c',
      type: 'function',
      function: { name: 'Glob', arguments: '{"pattern":"*"}' },
    },
  ],
}

async function readReply(
  deltas: Array<Record<string, unknown>>,
  finish: string | null = 'stop',
  ollama = false,
) {
  const blocks: string[] = []
  const closed: number[] = []
  let stopReason: unknown
  let error = ''
  try {
    for await (const event of adaptedStreamToAnthropic(
      makeSseResponse([
        ...deltas.map(delta => makeOpenAIChunk(delta)),
        ...(finish ? [makeOpenAIChunk({}, finish)] : []),
        '[DONE]',
      ]),
      'test-model',
      undefined,
      ollama,
    )) {
      const index = event.index ?? 0
      if (event.type === 'content_block_start') {
        blocks[index] =
          event.content_block?.type === 'tool_use'
            ? `tool:${event.content_block.name} `
            : ''
      } else if (event.type === 'content_block_delta') {
        blocks[index] += String(event.delta?.text ?? event.delta?.partial_json)
      } else if (event.type === 'content_block_stop') {
        closed.push(index)
      } else if (event.type === 'message_delta') {
        stopReason = event.delta?.stop_reason
      }
    }
  } catch (caught) {
    error = (caught as Error).message
  }
  return { blocks, closed, stopReason, error }
}

test('validates the whole raw tool list before emitting calls around a refusal', async () => {
  const first = 'Tool calls requested:\n- Read({"file_path":"README.md"}) [id: a]'
  const second = '\n- Grep({"pattern":"hello"}) [id: b]'
  const deltas = [
    { content: first },
    { refusal: '<think>hidden</think>No.' },
    { content: second.slice(0, 5) },
    { content: second.slice(5) },
  ]
  expect(await readReply(deltas)).toEqual({
    blocks: ['tool:Read {"file_path":"README.md"}', 'No.', 'tool:Grep {"pattern":"hello"}'],
    closed: [0, 1, 2],
    stopReason: 'tool_use',
    error: '',
  })
  for (const tail of [second.slice(0, 5), second.slice(1), '\nmalformed']) {
    const incomplete = await readReply([
      { content: first },
      { refusal: 'No.' },
      { content: tail },
    ])
    expect(incomplete.blocks).toEqual([first + 'No.' + tail])
    expect(incomplete.stopReason).toBe('end_turn')
  }
  const interrupted = await readReply(deltas, null)
  expect(interrupted.blocks).toEqual([])
  expect(interrupted.error).toContain('before a tool call completed')
})

const RAW_LIST = 'Tool calls requested:\n- Read({"file_path":"a"}) [id: a]'

test.each([
  { name: 'malformed row', list: RAW_LIST + '\nmalformed' },
  { name: 'incomplete row', list: 'Tool calls requested:\n- Read({"file_path":"a"})' },
  { name: 'no rows', list: 'Tool calls requested:\n' },
])(
  'keeps XML after a rejected raw tool list as text wherever a refusal arrives ($name)',
  async ({ list }) => {
    const content = list + BASH_CALL
    for (let at = 0; at < content.length; at++) {
      const reply = await readReply([
        { content: content.slice(0, at) },
        { refusal: 'No.' },
        { content: content.slice(at) },
      ])
      // A tag the refusal splits is completed first, so only its place can move.
      const blocks = reply.blocks.map(block => block.replace('No.', ''))
      expect(reply.blocks.join('')).toContain('No.')
      expect({ at, ...reply, blocks }).toEqual({
        at,
        blocks: [content],
        closed: [0],
        stopReason: 'end_turn',
        error: '',
      })
    }
  },
)

test.each(['\n', 'T', 'Tool calls ', 'Tool calls requested'])(
  'recovers XML after a refusal that follows only a partial raw list header (%j)',
  async prefix => {
    expect(
      await readReply([{ content: prefix }, { refusal: 'No.' }, { content: BASH_CALL }]),
    ).toEqual({
      blocks: [prefix + 'No.', 'tool:Bash {"command":"ls"}'],
      closed: [0, 1],
      stopReason: 'tool_use',
      error: '',
    })
  },
)

test.each(['', '\n'])('reads a raw tool list that starts after %j and a refusal', async lead => {
  const { blocks, stopReason } = await readReply([
    { content: lead },
    { refusal: 'No.' },
    { content: RAW_LIST },
    { refusal: 'Sorry.' },
    { content: '\n- Read({"file_path":"b"}) [id: b]' },
  ])
  expect(blocks).toEqual([
    lead + 'No.',
    'tool:Read {"file_path":"a"}',
    'Sorry.',
    'tool:Read {"file_path":"b"}',
  ])
  expect(stopReason).toBe('tool_use')
})

test('judges content on each side of a structured tool call separately', async () => {
  const rejected = RAW_LIST + '\nmalformed'
  const glob = 'tool:Glob {"pattern":"*"}'
  const before = await readReply([
    { content: rejected },
    { refusal: 'No.' },
    GLOB_DELTA,
    { content: BASH_CALL },
  ])
  expect(before.blocks).toEqual([rejected + 'No.', glob, 'tool:Bash {"command":"ls"}'])
  const after = await readReply([
    { content: 'Hi.' },
    GLOB_DELTA,
    { refusal: 'No.' },
    { content: rejected },
    { content: BASH_CALL },
  ])
  expect(after.blocks).toEqual(['Hi.', glob, 'No.' + rejected + BASH_CALL])
})

test('keeps a raw list intact when two refusals surround the line break', async () => {
  const reply = await readReply([
    { content: 'Tool calls requested:\n- Read({"file_path":"a"}) [id: a]' },
    { refusal: 'No.' },
    { content: '\n' },
    { refusal: ' Sorry.' },
    { content: '- Read({"file_path":"b"}) [id: b]' },
  ])
  expect(reply.blocks).toEqual(['tool:Read {"file_path":"a"}', 'No. Sorry.', 'tool:Read {"file_path":"b"}'])
  expect(reply.stopReason).toBe('tool_use')
})

test('keeps XML examples inside unfinished reasoning inert without a refusal', async () => {
  expect(await readReply([
    { content: 'Please confirm. <think>I could call ' },
    { content: BASH_CALL },
  ])).toEqual({
    blocks: ['Please confirm. '],
    closed: [0],
    stopReason: 'end_turn',
    error: '',
  })
  const closed = await readReply([
    { content: 'Please confirm. <think>I could call ' },
    { content: BASH_CALL },
    { content: '</think>' + READ_CALL },
  ])
  expect(closed.blocks).toEqual(['Please confirm. ', 'tool:Read {"file_path":"README.md"}'])
  expect(closed.stopReason).toBe('tool_use')
})

test('keeps a visible XML call when held refusal text interrupts a closing think tag', async () => {
  expect(
    await readReply([
      { content: '<think>hidden</thi' },
      { refusal: 'No. <' },
      { content: 'nk>Visible.' + READ_CALL },
    ]),
  ).toEqual({
    blocks: ['No. <Visible.', 'tool:Read {"file_path":"README.md"}'],
    closed: [0, 1],
    stopReason: 'tool_use',
    error: '',
  })
})

test('keeps visible prose between a reasoning example and a real XML call', async () => {
  const content = `<think>Example: ${BASH_CALL}</think>Visible.${READ_CALL}`
  const { blocks } = await readReply([{ refusal: 'No.' }, { content }])
  expect(blocks).toEqual(['No.Visible.', 'tool:Read {"file_path":"README.md"}'])
})

test('shows XML calls around refusals as text when a structured call arrives', async () => {
  expect(
    await readReply(
      [
        { content: BASH_CALL },
        { refusal: 'First.' },
        { content: READ_CALL },
        { refusal: 'Last.' },
        GLOB_DELTA,
      ],
      'tool_calls',
    ),
  ).toEqual({
    blocks: [
      `${BASH_CALL}First.${READ_CALL}Last.`,
      'tool:Glob {"pattern":"*"}',
    ],
    closed: [0, 1],
    stopReason: 'tool_use',
    error: '',
  })
})

test('keeps prose before a tool call split by a refusal in order', async () => {
  const { blocks, closed } = await readReply([
    { content: BASH_CALL },
    { refusal: 'First.' },
    { content: 'Second.' + READ_CALL.slice(0, 30) },
    { refusal: 'Last.' },
    { content: READ_CALL.slice(30) },
  ])
  expect(blocks).toEqual([
    'tool:Bash {"command":"ls"}',
    'First.Second.',
    'tool:Read {"file_path":"README.md"}',
    'Last.',
  ])
  expect(closed).toEqual([0, 1, 2, 3])
})

test.each([
  { name: 'stop', finish: 'stop', ollama: false, tail: [] },
  { name: 'structured call', finish: 'tool_calls', ollama: false, tail: [GLOB_DELTA] },
  { name: 'no finish reason', finish: null, ollama: false, tail: [] },
  { name: 'Ollama', finish: 'stop', ollama: true, tail: [] },
])(
  'reads content the same wherever a refusal splits it ($name)',
  async ({ finish, ollama, tail }) => {
    const read = async (deltas: Array<Record<string, unknown>>) => {
      const reply = await readReply([...deltas, ...tail], finish, ollama)
      const isTool = (block: string) => block.startsWith('tool:')
      return {
        tools: reply.blocks.filter(isTool),
        text: reply.blocks.filter(block => !isTool(block)).join('').replace(/\s/g, ''),
        stopReason: reply.stopReason,
        error: reply.error,
      }
    }
    for (const content of [
      'a<think>hidden</think>b < c',
      `Before. ${BASH_CALL} After.`,
    ]) {
      const whole = await read([{ content }])
      for (let at = 1; at < content.length; at++) {
        const split = await read([
          { content: content.slice(0, at) },
          { refusal: '{NO}' },
          { content: content.slice(at) },
        ])
        const where = content.slice(0, at)
        expect({ where, ...split, text: split.text.replace('{NO}', '') }).toEqual({
          where,
          ...whole,
        })
        if (!whole.error) expect(split.text).toContain('{NO}')
      }
    }
  },
)

test('preserves visible XML tool calls whose arguments contain think tags', async () => {
  const cases = [
    {
      xml: '<tool_call><function=Bash><parameter=command>grep "<think>" src</parameter></function></tool_call>',
      name: 'Bash',
      expectedInput: { command: 'grep "<think>" src' },
    },
    {
      xml: '<tool_call><function=Write><parameter=file_path>notes.txt</parameter><parameter=content>a <think>b</think> c</parameter></function></tool_call>',
      name: 'Write',
      expectedInput: { file_path: 'notes.txt', content: 'a <think>b</think> c' },
    },
  ]

  for (const { xml, name, expectedInput } of cases) {
    const events = await collect(
      openaiStreamToAnthropic(
        makeSseResponse([
          makeOpenAIChunk({ content: xml }, 'stop'),
          '[DONE]',
        ]),
        'test-model',
        undefined,
        false,
        undefined,
        createStreamDependencies({
          ...XML_DEPS,
          parseXmlToolCalls,
        }),
      ),
    )
    const toolStarts = events.filter(
      e => e.type === 'content_block_start' && e.content_block?.type === 'tool_use',
    )
    expect(toolStarts).toHaveLength(1)
    expect(
      toolStarts[0]?.content_block?.type === 'tool_use'
        ? toolStarts[0].content_block.name
        : undefined,
    ).toBe(name)
    const inputJson = events
      .filter(
        e => e.type === 'content_block_delta' && e.delta?.type === 'input_json_delta',
      )
      .map(e => (e.delta?.type === 'input_json_delta' ? e.delta.partial_json : ''))
      .join('')
    expect(JSON.parse(inputJson)).toEqual(expectedInput)
    const messageDelta = events.find(e => e.type === 'message_delta')
    expect(
      messageDelta?.type === 'message_delta'
        ? messageDelta.delta?.stop_reason
        : undefined,
    ).toBe('tool_use')
  }
})

test('executes visible XML tool calls after reasoning mentions a <tool_call> opener', async () => {
  const cases = [
    '<think>I will use a <tool_call> block</think> <tool_call><function=Bash><parameter=command>ls</parameter></function></tool_call>',
    '<think>I will use a <tool_call> block</think> <tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>',
  ]

  for (const content of cases) {
    const events = await collect(
      openaiStreamToAnthropic(
        makeSseResponse([
          makeOpenAIChunk({ content }, 'stop'),
          '[DONE]',
        ]),
        'test-model',
        undefined,
        false,
        undefined,
        createStreamDependencies({
          ...XML_DEPS,
          parseXmlToolCalls,
        }),
      ),
    )
    const toolStarts = events.filter(
      e => e.type === 'content_block_start' && e.content_block?.type === 'tool_use',
    )
    expect(toolStarts).toHaveLength(1)
    expect(
      toolStarts[0]?.content_block?.type === 'tool_use'
        ? toolStarts[0].content_block.name
        : undefined,
    ).toBe('Bash')
    const inputJson = events
      .filter(
        e => e.type === 'content_block_delta' && e.delta?.type === 'input_json_delta',
      )
      .map(e => (e.delta?.type === 'input_json_delta' ? e.delta.partial_json : ''))
      .join('')
    expect(JSON.parse(inputJson)).toEqual({ command: 'ls' })
    const messageDelta = events.find(e => e.type === 'message_delta')
    expect(
      messageDelta?.type === 'message_delta'
        ? messageDelta.delta?.stop_reason
        : undefined,
    ).toBe('tool_use')
  }
})

test('preserves trailing < in stripped prose for terminal XML tool calls', async () => {
  const events = await collect(
    openaiStreamToAnthropic(
      makeSseResponse([
        makeOpenAIChunk(
          {
            content:
              '<tool_call><function=Bash><parameter=command>ls</parameter></function></tool_call> a <',
          },
          'stop',
        ),
        '[DONE]',
      ]),
      'test-model',
      undefined,
      false,
      undefined,
      createStreamDependencies({
        ...XML_DEPS,
        parseXmlToolCalls,
      }),
    ),
  )
  const text = events
    .filter(
      e => e.type === 'content_block_delta' && e.delta?.type === 'text_delta',
    )
    .map(e => (e.delta?.type === 'text_delta' ? e.delta.text : ''))
    .join('')
  expect(text).toBe('a <')
})
