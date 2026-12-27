import { expect, test } from 'bun:test'
import {
  createProviderStreamTrace,
  createReaderCanceller,
  createStreamAbortError,
  readWithIdleTimeout,
  throwIfStreamAborted,
} from '../streamControl.js'
import { geminiSseToAnthropic } from '../geminiStreamConversion.js'

const dependencies = {
  createProviderStreamTrace,
  createReaderCanceller,
  createStreamAbortError,
  getStreamIdleTimeoutMs: () => 1_000,
  makeMessageId: () => 'msg_gemini_test',
  readWithIdleTimeout,
  throwIfStreamAborted,
}

function responseFor(...payloads: Array<Record<string, unknown>>): Response {
  return buildResponse(payloads, true)
}

function buildResponse(
  payloads: Array<Record<string, unknown>>,
  withDone: boolean,
): Response {
  const frames = [
    ...payloads.map(payload => `data: ${JSON.stringify(payload)}\n\n`),
    ...(withDone ? ['data: [DONE]\n\n'] : []),
  ].join('')
  return new Response(new TextEncoder().encode(frames), {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

async function collectEvents(
  response: Response,
  signal?: AbortSignal,
): Promise<Array<Record<string, unknown>>> {
  const events: Array<Record<string, unknown>> = []
  for await (const event of geminiSseToAnthropic(
    response,
    'gemini-test',
    signal,
    dependencies,
  )) {
    events.push(event as unknown as Record<string, unknown>)
  }
  return events
}

test('converts Gemini text, tool calls, usage, and finish state', async () => {
  const events = await collectEvents(responseFor({
    candidates: [{
      content: {
        parts: [
          { text: 'Inspecting.' },
          { functionCall: { name: 'Read', args: { file_path: 'a.ts' } } },
        ],
      },
      finishReason: 'STOP',
    }],
    usageMetadata: {
      promptTokenCount: 4,
      candidatesTokenCount: 2,
      thoughtsTokenCount: 1,
    },
  }))

  expect(events[0]).toMatchObject({
    type: 'message_start',
    message: { id: 'msg_gemini_test', model: 'gemini-test' },
  })
  expect(events.some(event =>
    event.type === 'content_block_delta' &&
    (event.delta as { text?: string })?.text === 'Inspecting.',
  )).toBe(true)

  const toolStartIndex = events.findIndex(event =>
    event.type === 'content_block_start' &&
    (event.content_block as { name?: string })?.name === 'Read',
  )
  expect(toolStartIndex).toBeGreaterThan(-1)
  expect(events[toolStartIndex + 1]).toMatchObject({
    type: 'content_block_delta',
    delta: {
      type: 'input_json_delta',
      partial_json: '{"file_path":"a.ts"}',
    },
  })
  expect(events[toolStartIndex + 2]).toEqual({
    type: 'content_block_stop',
    index: (events[toolStartIndex] as { index: number }).index,
  })
  expect(events.at(-2)).toMatchObject({
    type: 'message_delta',
    delta: { stop_reason: 'tool_use' },
    usage: { input_tokens: 4, output_tokens: 3 },
  })
  expect(events.at(-1)).toEqual({ type: 'message_stop' })
})

test('maps STOP to end_turn when no tool call is present', async () => {
  const events = await collectEvents(responseFor({
    candidates: [{
      content: { parts: [{ text: 'Done.' }] },
      finishReason: 'STOP',
    }],
  }))

  expect(events.at(-2)).toMatchObject({
    type: 'message_delta',
    delta: { stop_reason: 'end_turn' },
  })
  expect(events.at(-1)).toEqual({ type: 'message_stop' })
})

test.each(['', '\n', '\r\n', '\n\ndata: [DONE]'])(
  'preserves the final Gemini payload with EOF suffix %j',
  async suffix => {
    const bytes = new TextEncoder().encode(`data: ${JSON.stringify({
      candidates: [{
        content: { parts: [{ text: 'Finished café.' }] },
        finishReason: 'MAX_TOKENS',
      }],
      usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3 },
    })}${suffix}`)
    const split = bytes.indexOf(0xc3) + 1
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, split))
        controller.enqueue(bytes.slice(split))
        controller.close()
      },
    }))
    const events = await collectEvents(response)

    expect(events.find(event => event.type === 'content_block_delta')).toMatchObject({
      delta: { type: 'text_delta', text: 'Finished café.' },
    })
    expect(events.at(-2)).toMatchObject({
      type: 'message_delta',
      delta: { stop_reason: 'max_tokens' },
      usage: { input_tokens: 7, output_tokens: 3 },
    })
    expect(events.filter(event => event.type === 'message_stop')).toHaveLength(1)
  },
)

test.each([null, false, 42, 'text', []])(
  'ignores non-object Gemini JSON %j and continues to the next payload',
  async value => {
    const response = responseFor({
      candidates: [{ content: { parts: [{ text: 'Still valid.' }] }, finishReason: 'STOP' }],
    })
    const body = `data: ${JSON.stringify(value)}\n\n${await response.text()}`
    const events = await collectEvents(new Response(body))

    expect(events.find(event => event.type === 'content_block_delta')).toMatchObject({
      delta: { type: 'text_delta', text: 'Still valid.' },
    })
    expect(events.at(-1)).toEqual({ type: 'message_stop' })
  },
)

test('maps MAX_TOKENS to max_tokens when no tool call is present', async () => {
  const events = await collectEvents(responseFor({
    candidates: [{
      content: { parts: [{ text: 'Truncated.' }] },
      finishReason: 'MAX_TOKENS',
    }],
  }))

  expect(events.at(-2)).toMatchObject({
    type: 'message_delta',
    delta: { stop_reason: 'max_tokens' },
  })
  expect(events.at(-1)).toEqual({ type: 'message_stop' })
})

test('rejects an already-aborted Gemini stream without yielding events', async () => {
  const cancelReasons: unknown[] = []
  const response = new Response(new ReadableStream<Uint8Array>({
    cancel(reason) {
      cancelReasons.push(reason)
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } })
  const controller = new AbortController()
  controller.abort()
  const stream = geminiSseToAnthropic(
    response,
    'gemini-test',
    controller.signal,
    dependencies,
  )

  await expect(stream.next()).rejects.toMatchObject({ name: 'AbortError' })
  expect(cancelReasons).toHaveLength(1)
})

test('reports Gemini cachedContentTokenCount as cache_read_input_tokens', async () => {
  const events = await collectEvents(responseFor({
    candidates: [{
      content: { parts: [{ text: 'hi' }] },
      finishReason: 'STOP',
    }],
    usageMetadata: {
      promptTokenCount: 100,
      cachedContentTokenCount: 80,
      candidatesTokenCount: 2,
    },
  }))

  expect(events.at(-2)).toMatchObject({
    type: 'message_delta',
    usage: {
      input_tokens: 20,
      output_tokens: 2,
      cache_read_input_tokens: 80,
    },
  })
})

test('counts Gemini toolUsePromptTokenCount in input_tokens', async () => {
  const events = await collectEvents(responseFor({
    candidates: [{
      content: { parts: [{ text: 'hi' }] },
      finishReason: 'STOP',
    }],
    usageMetadata: {
      promptTokenCount: 100,
      toolUsePromptTokenCount: 25,
      cachedContentTokenCount: 80,
      candidatesTokenCount: 2,
    },
  }))

  expect(events.at(-2)).toMatchObject({
    type: 'message_delta',
    usage: {
      input_tokens: 45,
      output_tokens: 2,
      cache_read_input_tokens: 80,
    },
  })
})

test.each(
  ['SAFETY', 'RECITATION'].flatMap(reason =>
    [true, false].map(withDone => [reason, withDone] as const),
  ),
)(
  'reports %s as a blocked reply instead of max_tokens (withDone=%s)',
  async (finishReason, withDone) => {
    const events = await collectEvents(buildResponse([{
      candidates: [{
        content: { parts: [{ text: 'Partial answer' }] },
        finishReason,
      }],
    }], withDone))

    const texts = events
      .filter(event => event.type === 'content_block_delta')
      .map(event => (event.delta as { text: string }).text)
    expect(texts).toEqual([
      'Partial answer',
      '\n\n[Content blocked by provider safety filter]',
    ])
    expect(events.at(-2)).toMatchObject({
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
    })
  },
)

test('reports SAFETY with no content as a blocked reply', async () => {
  const events = await collectEvents(responseFor({
    candidates: [{ finishReason: 'SAFETY' }],
  }))

  expect(events.find(event => event.type === 'content_block_delta')).toMatchObject({
    delta: { text: '\n\n[Content blocked by provider safety filter]' },
  })
  expect(events.at(-2)).toMatchObject({
    type: 'message_delta',
    delta: { stop_reason: 'end_turn' },
  })
})

// Requests with a reasoning effort set `includeThoughts`, so Gemini returns its
// thought summaries as text parts flagged `thought: true`.
test('streams Gemini thought parts as thinking blocks', async () => {
  const events = await collectEvents(responseFor(
    { candidates: [{ content: { parts: [{ text: 'Let me ', thought: true }] } }] },
    { candidates: [{ content: { parts: [{ text: 'check.', thought: true }] } }] },
    { candidates: [{ content: { parts: [{ text: 'Reading it.' }] } }] },
    {
      candidates: [{
        content: {
          parts: [
            { text: 'Need the file.', thought: true },
            { functionCall: { name: 'Read', args: {} } },
          ],
        },
        finishReason: 'STOP',
      }],
    },
  ))

  const blockEvents = events.filter(event =>
    String(event.type).startsWith('content_block'),
  )
  expect(blockEvents).toMatchObject([
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Let me ' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'check.' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Reading it.' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'thinking_delta', thinking: 'Need the file.' } },
    { type: 'content_block_stop', index: 2 },
    { type: 'content_block_start', index: 3, content_block: { type: 'tool_use', name: 'Read' } },
    { type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: '{}' } },
    { type: 'content_block_stop', index: 3 },
  ])
})

test.each([true, false])(
  'puts the blocked notice in its own text block after a thought (DONE frame: %p)',
  async withDone => {
    const events = await collectEvents(buildResponse([{
      candidates: [{
        content: { parts: [{ text: 'Considering.', thought: true }] },
        finishReason: 'SAFETY',
      }],
    }], withDone))

    expect(events.slice(1, -2)).toEqual([
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Considering.' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: '\n\n[Content blocked by provider safety filter]' },
      },
      { type: 'content_block_stop', index: 1 },
    ])
  },
)

test.each([true, false])(
  'closes a thinking block when Gemini returns only thoughts (DONE frame: %p)',
  async withDone => {
    const events = await collectEvents(buildResponse([{
      candidates: [{
        content: { parts: [{ text: 'Still thinking.', thought: true }] },
        finishReason: 'MAX_TOKENS',
      }],
    }], withDone))

    expect(events.slice(1, -2)).toEqual([
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Still thinking.' } },
      { type: 'content_block_stop', index: 0 },
    ])
    expect(events.at(-2)).toMatchObject({ delta: { stop_reason: 'max_tokens' } })
  },
)

test('reads SSE data fields that omit the space after the colon', async () => {
  const payload = JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
  })
  const events = await collectEvents(
    new Response(`data:${payload}\n\ndata:[DONE]\n\n`, {
      headers: { 'Content-Type': 'text/event-stream' },
    }),
  )

  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'content_block_delta',
      delta: { type: 'text_delta', text: 'hi' },
    }),
  )
})

test('completes on a [DONE] frame that starts with an empty data: line', async () => {
  const payload = JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
  })
  let cancelled = false
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            `data: ${payload}\n\ndata:\ndata: [DONE]\n\n`,
          ),
        )
      },
      cancel() {
        cancelled = true
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  )

  const events = await collectEvents(response)

  expect(events.at(-1)).toMatchObject({ type: 'message_stop' })
  expect(cancelled).toBe(true)
})
