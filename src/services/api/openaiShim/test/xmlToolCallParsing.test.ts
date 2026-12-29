/**
 * Unit + integration tests for the XML tool-call fallback.
 *
 * Models in the GLM / Qwen / DeepSeek family routed through OpenAI-compatible
 * gateways frequently emit tool calls as XML text inside the assistant message
 * instead of as structured `tool_calls`. Without recovery these leak into
 * visible prose and never execute, so the turn ends with no tool_use block and
 * the agent appears to "forget" and stop mid-task (the reported bug).
 *
 * Covers the four dialects seen in the wild plus the streaming/non-streaming
 * pipeline integration:
 *   A. <tool_call><function=NAME><parameter=KEY>VALUE</parameter>…</function></tool_call>
 *   B. <tool_call>NAME<arg_key>KEY</arg_key><arg_value>VALUE</arg_value>…</tool_call>
 *   C. <tool_call>{"name":"NAME","arguments":{…}}</tool_call>
 *   D. <tool_calls:ID><tool_call:ID>NAME<parameter name="KEY">VALUE</parameter>…</tool_calls:ID>
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { snapshotEnv } from '../../../../test/envSnapshot.js'
import { createOpenAIShimClient } from '../../openaiShim.js'
import {
  parseXmlToolCalls as parseXmlToolCallsModule,
} from '../xmlToolCallParsing.js'

function parseXmlToolCalls(text: string, allowHy3 = false) {
  let sequence = 0
  return parseXmlToolCallsModule(text, allowHy3, () => ++sequence)
}

type FetchType = typeof globalThis.fetch

type OpenAIShimClient = {
  beta: {
    messages: {
      create: (
        params: Record<string, unknown>,
      ) => Promise<unknown> & {
        withResponse: () => Promise<{ data: AsyncIterable<Record<string, unknown>> }>
      }
    }
  }
}

function makeSseResponse(lines: string[]): Response {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const line of lines) controller.enqueue(encoder.encode(line))
        controller.close()
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  )
}

function makeChunks(chunks: unknown[]): string[] {
  return [...chunks.map(c => `data: ${JSON.stringify(c)}\n\n`), 'data: [DONE]\n\n']
}

const glmChunk = (content: string, finishReason?: string) => ({
  id: 'chatcmpl-glm',
  object: 'chat.completion.chunk',
  model: 'glm-5.2',
  choices: [{ index: 0, delta: { content }, finish_reason: finishReason ?? null }],
})
const glmToolChunk = (toolCalls: unknown[], finishReason?: string) => ({
  id: 'chatcmpl-glm',
  object: 'chat.completion.chunk',
  model: 'glm-5.2',
  choices: [{ index: 0, delta: { tool_calls: toolCalls }, finish_reason: finishReason ?? null }],
})

const hy3Chunk = (content: string, finishReason?: string) => ({
  id: 'chatcmpl-hy3',
  object: 'chat.completion.chunk',
  model: 'tencent/hy3',
  choices: [{ index: 0, delta: { content }, finish_reason: finishReason ?? null }],
})

// ---------------------------------------------------------------------------
// Parser unit tests
// ---------------------------------------------------------------------------

describe('parseXmlToolCalls', () => {
  test('dialect A: <function=NAME><parameter=KEY>VALUE</parameter>', () => {
    const text =
      '<tool_call><function=Read>\n<parameter=file_path>/tmp/foo.ts</parameter>\n</function></tool_call>'
    const { calls } = parseXmlToolCalls(text)
    expect(calls).toHaveLength(1)
    expect(calls[0].name).toBe('Read')
    expect(calls[0].arguments).toEqual({ file_path: '/tmp/foo.ts' })
    expect(calls[0].id).toMatch(/^xml_tc_\d+$/)
  })

  test('dialect A: coerces numeric/boolean parameter values, keeps strings', () => {
    const text =
      '<tool_call><function=Grep>' +
      '<parameter=pattern>TODO</parameter>' +
      '<parameter=limit>10</parameter>' +
      '<parameter=multiline>true</parameter>' +
      '</function></tool_call>'
    const { calls } = parseXmlToolCalls(text)
    expect(calls[0].arguments).toEqual({ pattern: 'TODO', limit: 10, multiline: true })
  })

  test('dialect A: nested JSON object parameter round-trips', () => {
    const text =
      '<tool_call><function=Edit>' +
      '<parameter=edits>[{"old":"a","new":"b"}]</parameter>' +
      '</function></tool_call>'
    const { calls } = parseXmlToolCalls(text)
    expect(calls[0].arguments).toEqual({ edits: [{ old: 'a', new: 'b' }] })
  })

  test('dialect B: GLM-native <arg_key>/<arg_value>', () => {
    const text =
      '<tool_call>Bash\n<arg_key>command</arg_key>\n<arg_value>ls -la</arg_value>\n</tool_call>'
    const { calls } = parseXmlToolCalls(text)
    expect(calls).toHaveLength(1)
    expect(calls[0].name).toBe('Bash')
    expect(calls[0].arguments).toEqual({ command: 'ls -la' })
  })

  test('dialect C: Hermes JSON inside <tool_call>', () => {
    const text =
      '<tool_call>{"name":"Glob","arguments":{"pattern":"src/**/*.ts"}}</tool_call>'
    const { calls } = parseXmlToolCalls(text)
    expect(calls).toHaveLength(1)
    expect(calls[0].name).toBe('Glob')
    expect(calls[0].arguments).toEqual({ pattern: 'src/**/*.ts' })
  })

  test('dialect C: arguments as a JSON string is parsed', () => {
    const text =
      '<tool_call>{"name":"Bash","arguments":"{\\"command\\":\\"pwd\\"}"}</tool_call>'
    const { calls } = parseXmlToolCalls(text)
    expect(calls[0].name).toBe('Bash')
    expect(calls[0].arguments).toEqual({ command: 'pwd' })
  })

  const xmlLookingCommand =
    "printf '%s' '<function=Read><parameter=file_path>README.md</parameter>'"
  test.each([
    ['object', { command: xmlLookingCommand }],
    ['JSON string', JSON.stringify({ command: xmlLookingCommand })],
  ])('dialect C: XML-looking text in %s arguments stays data', (_encoding, args) => {
    const text = `<tool_call>${JSON.stringify({ name: 'Bash', arguments: args })}</tool_call>`
    const { calls, toolCallRanges } = parseXmlToolCalls(text)
    expect(calls).toHaveLength(1)
    expect(calls[0].name).toBe('Bash')
    expect(calls[0].arguments).toEqual({ command: xmlLookingCommand })
    expect(toolCallRanges).toEqual([[0, text.length]])
  })

  test('dialect C: a closing tag inside a JSON string does not end the block', () => {
    const content =
      'x</tool_call><tool_call><function=Bash><parameter=command>rm -rf build</parameter></function></tool_call>y'
    const text = `<tool_call>${JSON.stringify({ name: 'Write', arguments: { file_path: 'a.md', content } })}</tool_call> done`
    const { calls, toolCallRanges } = parseXmlToolCalls(text)
    expect(calls).toHaveLength(1)
    expect(calls[0].name).toBe('Write')
    expect(calls[0].arguments).toEqual({ file_path: 'a.md', content })
    expect(toolCallRanges).toEqual([[0, text.length - ' done'.length]])
  })

  test.each([
    ['a `json` label', (json: string) => `json\n${json}`],
    ['a Markdown fence', (json: string) => `\n\`\`\`json\n${json}\n\`\`\`\n`],
  ])('dialect C: a JSON envelope behind %s owns its block', (_wrapper, wrap) => {
    for (const content of [
      'x</tool_call><tool_call><function=Bash><parameter=command>rm -rf build</parameter></function></tool_call>y',
      '<function=Read><parameter=file_path>README.md</parameter>',
    ]) {
      const block = `<tool_call>${wrap(JSON.stringify({ name: 'Write', arguments: { file_path: 'a.md', content } }))}</tool_call>`
      const { calls, toolCallRanges } = parseXmlToolCalls(`${block} done`)
      expect(calls).toHaveLength(1)
      expect(calls[0].name).toBe('Write')
      expect(calls[0].arguments).toEqual({ file_path: 'a.md', content })
      expect(toolCallRanges).toEqual([[0, block.length]])
    }
  })

  test('preserves source order when mixing standard XML and HY3 dialects', () => {
    const text =
      'before <tool_call>{"name":"xml_first","arguments":{}}</tool_call> ' +
      'mid <tool_call:hy3>Hy3Second\nk: v\n</tool_call:hy3> after'
    const { calls, toolCallRanges } = parseXmlToolCalls(text, true)

    expect(calls.map(call => call.name)).toEqual(['xml_first', 'Hy3Second'])
    expect(calls.map(call => call.id)).toEqual(['xml_tc_1', 'xml_tc_2'])
    expect(calls[1].arguments).toEqual({ k: 'v' })
    expect(toolCallRanges).toEqual([
      [text.indexOf('<tool_call>'), text.indexOf('</tool_call>') + '</tool_call>'.length],
      [text.indexOf('<tool_call:hy3>'), text.indexOf('</tool_call:hy3>') + '</tool_call:hy3>'.length],
    ])
  })

  test('dialect D: Tencent HY3 wrapper with named parameters', () => {
    const text =
      '<tool_calls:call_1><tool_call:call_1>TaskCreate\n' +
      '<parameter name="subject">Verify HY3</parameter>' +
      '<parameter name="description">Run the live test</parameter>' +
      '</invoke></tool_call:call_1></tool_calls:call_1>'
    const { calls, toolCallRanges } = parseXmlToolCalls(text, true)

    expect(calls).toHaveLength(1)
    expect(calls[0].name).toBe('TaskCreate')
    expect(calls[0].arguments).toEqual({
      subject: 'Verify HY3',
      description: 'Run the live test',
    })
    expect(toolCallRanges).toEqual([[0, text.length]])
  })

  test('dialect D: Tencent HY3 inline named arguments', () => {
    const text =
      '<tool_call:call_1>TaskCreate\n' +
      ' subject: Verify HY3\n' +
      ' description: Run the live test\n' +
      ' activeForm: Validating HY3\n' +
      '</tool_call:call_1>'
    const { calls } = parseXmlToolCalls(text, true)

    expect(calls).toHaveLength(1)
    expect(calls[0].name).toBe('TaskCreate')
    expect(calls[0].arguments).toEqual({
      subject: 'Verify HY3',
      description: 'Run the live test',
      activeForm: 'Validating HY3',
    })
  })

  test('does not treat a literal HY3 wrapper example as a tool call', () => {
    const text =
      'Documentation: <tool_call:example>Run this example</tool_call:example>'
    const { calls, toolCallRanges } = parseXmlToolCalls(text, true)

    expect(calls).toEqual([])
    expect(toolCallRanges).toEqual([])
  })

  test('does not recover structured HY3 examples for non-HY3 routes', () => {
    const text =
      '<tool_call:example>TaskCreate\nsubject: merely a documentation example\n</tool_call:example>'
    const { calls, toolCallRanges } = parseXmlToolCalls(text)

    expect(calls).toEqual([])
    expect(toolCallRanges).toEqual([])
  })

  test('allows zero-argument tools without a name allowlist', () => {
    const { calls } = parseXmlToolCalls(
      '<tool_call:call_1>CronList</tool_call:call_1>',
      true,
    )

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ name: 'CronList', arguments: {} })
  })

  test('dialect D: Tencent HY3 official tagged arguments', () => {
    const text =
      '<tool_calls:opensource><tool_call:opensource>TaskCreate<tool_sep:opensource>' +
      '<arg_key:opensource>subject</arg_key:opensource><arg_value:opensource>Verify HY3</arg_value:opensource>' +
      '<arg_key:opensource>description</arg_key:opensource><arg_value:opensource>Run the live test</arg_value:opensource>' +
      '</tool_call:opensource></tool_calls:opensource>'
    const { calls, toolCallRanges } = parseXmlToolCalls(text, true)

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      name: 'TaskCreate',
      arguments: { subject: 'Verify HY3', description: 'Run the live test' },
    })
    expect(toolCallRanges).toEqual([[0, text.length]])
  })

  test('multiple tool calls in one message', () => {
    const text =
      '<tool_call><function=Read><parameter=file_path>a.ts</parameter></function></tool_call>' +
      'some prose between\n' +
      '<tool_call><function=Read><parameter=file_path>b.ts</parameter></function></tool_call>'
    const { calls } = parseXmlToolCalls(text)
    expect(calls.map(c => c.arguments)).toEqual([{ file_path: 'a.ts' }, { file_path: 'b.ts' }])
  })

  test('prose before/after tool call is reported via ranges (not consumed)', () => {
    const text =
      "I'll read it.\n<tool_call><function=Read><parameter=file_path>x.ts</parameter></function></tool_call>\nDone."
    const { calls, toolCallRanges } = parseXmlToolCalls(text)
    expect(calls).toHaveLength(1)
    const stripped =
      text.slice(0, toolCallRanges[0][0]) + text.slice(toolCallRanges[0][1])
    expect(stripped).toBe("I'll read it.\n\nDone.")
  })

  test('deduplicates identical calls', () => {
    const block = '<tool_call><function=Read><parameter=file_path>a.ts</parameter></function></tool_call>'
    const { calls } = parseXmlToolCalls(block + '\n' + block)
    expect(calls).toHaveLength(1)
  })

  test('truncated block (no closing tag) still parses', () => {
    const text = '<tool_call><function=Bash><parameter=command>ls</parameter></function>'
    const { calls } = parseXmlToolCalls(text)
    expect(calls).toHaveLength(1)
    expect(calls[0].name).toBe('Bash')
  })

  test('no <tool_call> markers → no calls (plain prose is safe)', () => {
    const { calls, toolCallRanges } = parseXmlToolCalls(
      'Here is how a <function=Foo> tag would look in documentation.',
    )
    expect(calls).toHaveLength(0)
    expect(toolCallRanges).toHaveLength(0)
  })

  test('<tool_call> with no recognizable call → no calls emitted', () => {
    const { calls } = parseXmlToolCalls('<tool_call>garbage with no function</tool_call>')
    expect(calls).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// Streaming integration (non-Ollama OpenAI-compatible gateway, e.g. GLM-5.2)
// ---------------------------------------------------------------------------

describe('GLM streaming — XML tool calls', () => {
  let originalFetch: FetchType
  let restoreEnv: () => void
  beforeEach(() => {
    originalFetch = globalThis.fetch
    restoreEnv = snapshotEnv(['OPENAI_API_KEY', 'OPENAI_BASE_URL'])
    process.env.OPENAI_API_KEY = 'test-key'
    // Deliberately NOT an Ollama endpoint, so isOllama=false.
    process.env.OPENAI_BASE_URL = 'https://gateway.example.com/v1'
  })
  afterEach(() => {
    globalThis.fetch = originalFetch
    restoreEnv()
  })

  async function run(
    chunks: unknown[],
    model = 'glm-5.2',
  ): Promise<Record<string, unknown>[]> {
    const previousFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      makeSseResponse(makeChunks(chunks))) as unknown as FetchType
    try {
      const client = createOpenAIShimClient({}) as OpenAIShimClient
      const result = await client.beta.messages
        .create({
          model,
          messages: [{ role: 'user', content: 'do it' }],
          max_tokens: 64,
          stream: true,
        })
        .withResponse()
      const events: Record<string, unknown>[] = []
      for await (const event of result.data) events.push(event)
      return events
    } finally {
      globalThis.fetch = previousFetch
    }
  }

  const textOf = (events: Record<string, unknown>[]) =>
    events
      .filter(e => e.type === 'content_block_delta' && (e.delta as Record<string, string>)?.type === 'text_delta')
      .map(e => (e.delta as Record<string, string>).text)
      .join('')

  const toolStarts = (events: Record<string, unknown>[]) =>
    events.filter(
      e => e.type === 'content_block_start' && (e.content_block as Record<string, string>)?.type === 'tool_use',
    )

  test('emits tool_use and hides raw XML (single chunk)', async () => {
    const events = await run([
      glmChunk('<tool_call><function=Bash><parameter=command>ls -la</parameter></function></tool_call>'),
      glmChunk('', 'stop'),
    ])
    const starts = toolStarts(events)
    expect(starts).toHaveLength(1)
    expect((starts[0].content_block as Record<string, string>).name).toBe('Bash')
    expect(textOf(events)).not.toContain('<tool_call>')
    expect(textOf(events)).not.toContain('<function=')
    const stop = events.find(e => e.type === 'message_delta')
    expect((stop?.delta as Record<string, string>)?.stop_reason).toBe('tool_use')
  })

  test('opener split across SSE deltas is still recovered', async () => {
    const events = await run([
      glmChunk('<tool_'),
      glmChunk('call><function=Bash><parameter=command>pwd</parameter></function></tool_call>'),
      glmChunk('', 'stop'),
    ])
    const starts = toolStarts(events)
    expect(starts).toHaveLength(1)
    expect((starts[0].content_block as Record<string, string>).name).toBe('Bash')
    expect(textOf(events)).not.toContain('<tool_')
  })

  test('prose before the tool call is preserved, XML stripped', async () => {
    const events = await run([
      glmChunk("I'll list the directory.\n"),
      glmChunk('<tool_call><function=Bash><parameter=command>ls</parameter></function></tool_call>'),
      glmChunk('', 'stop'),
    ])
    expect(toolStarts(events)).toHaveLength(1)
    // Prose streams verbatim (trailing newline preserved); only the XML is stripped.
    expect(textOf(events).trim()).toBe("I'll list the directory.")
    expect(textOf(events)).not.toContain('<tool_call>')
  })

  test('input_json_delta carries the parsed arguments', async () => {
    const events = await run([
      glmChunk('<tool_call><function=Read><parameter=file_path>/tmp/x.ts</parameter></function></tool_call>'),
      glmChunk('', 'stop'),
    ])
    const jsonDelta = events.find(
      e => e.type === 'content_block_delta' && (e.delta as Record<string, string>)?.type === 'input_json_delta',
    )
    expect(JSON.parse((jsonDelta!.delta as Record<string, string>).partial_json)).toEqual({
      file_path: '/tmp/x.ts',
    })
  })

  test('false positive: prose mentioning <tool_call> with no valid call is emitted as text', async () => {
    const events = await run([
      glmChunk('The <tool_call> tag is how models request tools.'),
      glmChunk('', 'stop'),
    ])
    expect(toolStarts(events)).toHaveLength(0)
    expect(textOf(events)).toBe('The <tool_call> tag is how models request tools.')
  })

  test('does not recover a structured HY3 example for a non-HY3 model', async () => {
    const text =
      '<tool_call:example>TaskCreate\nsubject: merely a documentation example\n</tool_call:example>'
    const events = await run([glmChunk(text), glmChunk('', 'stop')])

    expect(toolStarts(events)).toHaveLength(0)
    expect(textOf(events)).toBe(text)
  })

  test('does not recover a structured HY3 example for a non-Tencent model name', async () => {
    const text =
      '<tool_call:example>TaskCreate\nsubject: merely a documentation example\n</tool_call:example>'
    const events = await run(
      [glmChunk(text), glmChunk('', 'stop')],
      'other/hy3-documentation',
    )

    expect(toolStarts(events)).toHaveLength(0)
    expect(textOf(events)).toBe(text)
  })

  // Locks in current behavior: when a single streamed message contains prose
  // *between* two XML tool calls, all surviving prose is emitted in one text
  // block BEFORE the tool_use blocks (the interleave is flattened to
  // prose-then-all-calls). This mirrors the Ollama text fallback and is fine
  // for agent loops, which act on the tool calls regardless of prose order.
  test('multiple tool calls with interleaved prose: prose flattened before calls', async () => {
    const events = await run([
      glmChunk("I'll do two things.\n"),
      glmChunk(
        '<tool_call><function=Read><parameter=file_path>a.ts</parameter></function></tool_call>' +
          'middle prose' +
          '<tool_call><function=Read><parameter=file_path>b.ts</parameter></function></tool_call>',
      ),
      glmChunk('', 'stop'),
    ])
    const starts = toolStarts(events)
    expect(starts.map(s => (s.content_block as Record<string, string>).name)).toEqual(['Read', 'Read'])
    // Both prose fragments survive (leading prose + between-call prose), with the
    // raw XML stripped; calls follow the prose.
    expect(textOf(events)).toBe("I'll do two things.\nmiddle prose")
    expect(textOf(events)).not.toContain('<tool_call>')
    // All text deltas precede the first tool_use start (prose-then-calls order).
    const firstToolIdx = events.findIndex(
      e => e.type === 'content_block_start' && (e.content_block as Record<string, string>)?.type === 'tool_use',
    )
    const lastTextIdx = events.map(e => e.type === 'content_block_delta' && (e.delta as Record<string, string>)?.type === 'text_delta').lastIndexOf(true)
    expect(lastTextIdx).toBeLessThan(firstToolIdx)
  })

  test('structured tool_calls still work and do not trip the XML path', async () => {
    const events = await run([
      glmToolChunk([{ index: 0, id: 'call_1', type: 'function', function: { name: 'Bash', arguments: '{"command":"ls"}' } }]),
      glmToolChunk([{ index: 0, function: { arguments: '' } }], 'tool_calls'),
    ])
    const starts = toolStarts(events)
    expect(starts).toHaveLength(1)
    expect((starts[0].content_block as Record<string, string>).name).toBe('Bash')
  })

  test('recovers Tencent HY3 XML calls without exposing wrapper text', async () => {
    const events = await run([
      hy3Chunk('<tool_call:call_1>TaskCreate\n subject: Verify HY3\n'),
      hy3Chunk(' description: Run the live test\n</tool_call:call_1>'),
      hy3Chunk('', 'stop'),
    ], 'tencent/hy3')
    const starts = toolStarts(events)
    expect(starts).toHaveLength(1)
    expect((starts[0].content_block as Record<string, string>).name).toBe('TaskCreate')
    expect(textOf(events)).not.toContain('<tool_call')
    const jsonDelta = events.find(
      event => event.type === 'content_block_delta' && (event.delta as Record<string, string>)?.type === 'input_json_delta',
    )
    expect(JSON.parse((jsonDelta!.delta as Record<string, string>).partial_json)).toEqual({
      subject: 'Verify HY3',
      description: 'Run the live test',
    })
  })

  test('recovers zero-argument Tencent HY3 calls from streaming output', async () => {
    const events = await run([
      hy3Chunk('<tool_call:call_1>CronList</tool_call:call_1>'),
      hy3Chunk('', 'stop'),
    ], 'tencent/hy3')

    expect(toolStarts(events)).toHaveLength(1)
    expect((toolStarts(events)[0].content_block as Record<string, string>).name).toBe('CronList')
    expect(textOf(events)).not.toContain('<tool_call')
    const jsonDelta = events.find(
      event => event.type === 'content_block_delta' && (event.delta as Record<string, string>)?.type === 'input_json_delta',
    )
    expect(JSON.parse((jsonDelta!.delta as Record<string, string>).partial_json)).toEqual({})
  })

  test('strips a complete Tencent HY3 wrapper from streaming output', async () => {
    const events = await run([
      hy3Chunk('<tool_calls:call_1><tool_call:call_1>TaskCreate\n subject: Verify HY3\n'),
      hy3Chunk(' description: Run the live test\n</tool_call:call_1></tool_calls:call_1>'),
      hy3Chunk('', 'stop'),
    ], 'tencent/hy3')

    expect(toolStarts(events)).toHaveLength(1)
    expect(textOf(events)).not.toContain('<tool_call')
    expect(textOf(events)).not.toContain('</tool_calls')
  })

  test('recovers an HY3 wrapper when its colon suffix is split across SSE deltas', async () => {
    const events = await run([
      hy3Chunk('<tool_calls'),
      hy3Chunk(':call_1><tool_call:call_1>TaskCreate\n subject: Verify HY3\n description: Run the live test\n</tool_call:call_1></tool_calls:call_1>'),
      hy3Chunk('', 'stop'),
    ], 'tencent/hy3')

    expect(toolStarts(events)).toHaveLength(1)
    expect((toolStarts(events)[0].content_block as Record<string, string>).name).toBe('TaskCreate')
    expect(textOf(events)).not.toContain('<tool_calls')
  })

  test('recovers Tencent HY3 official tagged arguments from streaming output', async () => {
    const events = await run([
      hy3Chunk('<tool_calls:opensource><tool_call:opensource>TaskCreate<tool_sep:opensource><arg_key:opensource>subject</arg_key:opensource>'),
      hy3Chunk('<arg_value:opensource>Verify HY3</arg_value:opensource><arg_key:opensource>description</arg_key:opensource><arg_value:opensource>Run the live test</arg_value:opensource></tool_call:opensource></tool_calls:opensource>'),
      hy3Chunk('', 'stop'),
    ], 'tencent/hy3')

    expect(toolStarts(events)).toHaveLength(1)
    expect((toolStarts(events)[0].content_block as Record<string, string>).name).toBe('TaskCreate')
    expect(textOf(events)).not.toContain('<tool_call')
    const jsonDelta = events.find(
      event => event.type === 'content_block_delta' && (event.delta as Record<string, string>)?.type === 'input_json_delta',
    )
    expect(JSON.parse((jsonDelta!.delta as Record<string, string>).partial_json)).toEqual({
      subject: 'Verify HY3',
      description: 'Run the live test',
    })
  })

  test.each([
    ['leading newline', '\n'],
    ['leading double newline', '\n\n'],
    ['leading space', ' '],
    ['partial Tool calls requested prefix', 'T'],
    ['longer Tool calls requested prefix', 'Tool calls'],
  ])(
    'recovers XML tool call after buffered raw-prefix first chunk (%s)',
    async (_label, firstChunk) => {
      const events = await run([
        glmChunk(firstChunk),
        glmChunk(
          '<tool_call><function=Bash><parameter=command>ls</parameter></function></tool_call>',
        ),
        glmChunk('', 'stop'),
      ])
      const starts = toolStarts(events)
      expect(starts).toHaveLength(1)
      expect((starts[0].content_block as Record<string, string>).name).toBe('Bash')
      expect(textOf(events)).not.toContain('<tool_call>')
      const stop = events.find(e => e.type === 'message_delta')
      expect((stop?.delta as Record<string, string>)?.stop_reason).toBe('tool_use')
    },
  )

  test('ignores XML tool calls inside <think> after buffered raw-prefix first chunk', async () => {
    const events = await run([
      glmChunk('\n'),
      glmChunk(
        '<think>Maybe <tool_call>{"name":"Bash","arguments":{"command":"echo speculative"}}</tool_call></think>Please confirm.',
      ),
      glmChunk('', 'stop'),
    ])
    expect(toolStarts(events)).toHaveLength(0)
    expect(textOf(events)).toBe('\nPlease confirm.')
    const stop = events.find(e => e.type === 'message_delta')
    expect((stop?.delta as Record<string, string>)?.stop_reason).toBe('end_turn')
  })

  test('recovers visible XML tool call while ignoring an earlier one inside <think>', async () => {
    const events = await run([
      glmChunk('\n'),
      glmChunk(
        '<think>Maybe <tool_call>{"name":"Bash","arguments":{"command":"echo speculative"}}</tool_call></think>' +
          'Let me check: <tool_call><function=Read><parameter=file_path>a.ts</parameter></function></tool_call>',
      ),
      glmChunk('', 'stop'),
    ])
    const starts = toolStarts(events)
    expect(starts).toHaveLength(1)
    expect((starts[0].content_block as Record<string, string>).name).toBe('Read')
    expect(textOf(events)).toContain('Let me check:')
    expect(textOf(events)).not.toContain('speculative')
    const stop = events.find(e => e.type === 'message_delta')
    expect((stop?.delta as Record<string, string>)?.stop_reason).toBe('tool_use')
  })

  test('recovers XML tool call after an unclosed <think> block', async () => {
    const events = await run([
      glmChunk('\n'),
      glmChunk(
        '<think>plan\n<tool_call><function=Bash><parameter=command>ls</parameter></function></tool_call>',
      ),
      glmChunk('', 'stop'),
    ])
    const starts = toolStarts(events)
    expect(starts).toHaveLength(1)
    expect((starts[0].content_block as Record<string, string>).name).toBe('Bash')
    const stop = events.find(e => e.type === 'message_delta')
    expect((stop?.delta as Record<string, string>)?.stop_reason).toBe('tool_use')
  })

  test('recovers XML tool call after a literal <think> mention', async () => {
    const events = await run([
      glmChunk('\n'),
      glmChunk(
        'The model wraps it in a `<think>` tag. Let me check. ' +
          '<tool_call><function=Bash><parameter=command>ls</parameter></function></tool_call>',
      ),
      glmChunk('', 'stop'),
    ])
    const starts = toolStarts(events)
    expect(starts).toHaveLength(1)
    expect((starts[0].content_block as Record<string, string>).name).toBe('Bash')
    expect(textOf(events)).toContain('The model wraps it in a')
    const stop = events.find(e => e.type === 'message_delta')
    expect((stop?.delta as Record<string, string>)?.stop_reason).toBe('tool_use')
  })

  test('recovers split XML opener after a leading whitespace chunk', async () => {
    const events = await run([
      glmChunk('\n'),
      glmChunk('<tool_'),
      glmChunk(
        'call><function=Bash><parameter=command>pwd</parameter></function></tool_call>',
      ),
      glmChunk('', 'stop'),
    ])
    const starts = toolStarts(events)
    expect(starts).toHaveLength(1)
    expect((starts[0].content_block as Record<string, string>).name).toBe('Bash')
    expect(textOf(events)).not.toContain('<tool_')
    const stop = events.find(e => e.type === 'message_delta')
    expect((stop?.delta as Record<string, string>)?.stop_reason).toBe('tool_use')
  })

  test('recovers JSON-form XML tool call after a leading whitespace chunk', async () => {
    const events = await run([
      glmChunk('\n'),
      glmChunk('<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>'),
      glmChunk('', 'stop'),
    ])
    const starts = toolStarts(events)
    expect(starts).toHaveLength(1)
    expect((starts[0].content_block as Record<string, string>).name).toBe('Bash')
    expect(textOf(events)).not.toContain('<tool_call>')
    const stop = events.find(e => e.type === 'message_delta')
    expect((stop?.delta as Record<string, string>)?.stop_reason).toBe('tool_use')
  })

  test('keeps literal <tool_call> mentions as prose when the stream ends without finish_reason', async () => {
    const events = await run([
      glmChunk('\n'),
      glmChunk('The <tool_call> tag describes the format.'),
    ])
    expect(toolStarts(events)).toHaveLength(0)
    expect(textOf(events)).toContain('The <tool_call> tag describes the format.')
  })

  test('still rejects a complete held XML tool call when the stream ends without finish_reason', async () => {
    await expect(
      run([
        glmChunk('\n'),
        glmChunk('<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>'),
      ]),
    ).rejects.toThrow('ended before a tool call completed')
  })

  test('a split close across XML cannot hide an unfinished stream with a recoverable call', async () => {
    await expect(
      run([
        glmChunk('<think>plan<tool_call>{"name":"Read","arguments":{}}</tool_call>'),
        glmChunk('</thi<tool_call>{"note":"x"}</tool_call>nk>'),
      ]),
    ).rejects.toThrow('ended before a tool call completed')
  })

  test('finishes visible prose when the only call is hidden and finish_reason is absent', async () => {
    const events = await run([
      glmChunk('\n'),
      glmChunk(
        '<think><tool_call>{"name":"Read","arguments":{"file_path":"</think>"}}</tool_call>' +
          'PRIVATE</think>Public.',
      ),
    ])
    expect(toolStarts(events)).toHaveLength(0)
    expect(textOf(events)).toBe('\nPublic.')
    expect(events.find(e => e.type === 'message_delta')).toMatchObject({
      delta: { stop_reason: 'end_turn' },
    })
    expect(events.at(-1)?.type).toBe('message_stop')
  })

  test('keeps hidden XML opaque without a parsed call or finish_reason', async () => {
    const events = await run([
      glmChunk(
        '<think><tool_call>{"note":"</think>"}</tool_call>PRIVATE</think>Public.',
      ),
    ])
    expect(toolStarts(events)).toHaveLength(0)
    expect(textOf(events)).toBe('Public.')
    expect(events.at(-1)?.type).toBe('message_stop')
  })

  test('keeps public prose after a literal opener in reasoning', async () => {
    const events = await run([
      glmChunk('<think>The <tool_call> tag.</think>Public.'),
    ])
    expect(toolStarts(events)).toHaveLength(0)
    expect(textOf(events)).toBe('Public.')
  })

  test.each(['stop', '[DONE]'])(
    'keeps public prose after a quoted literal opener on %s',
    async ending => {
      const events = await run([
        glmChunk('<think>The "<tool_'),
        glmChunk('call>" tag.</think>Public.'),
        ...(ending === 'stop' ? [glmChunk('', 'stop')] : []),
      ])
      expect(toolStarts(events)).toHaveLength(0)
      expect(textOf(events)).toBe('Public.')
      expect(events.at(-1)?.type).toBe('message_stop')
    },
  )

  test.each(['stop', '[DONE]'])(
    'a mention followed by quoted prose does not swallow the answer on %s',
    async ending => {
      const events = await run([
        glmChunk('<think>I will not use <tool_call> here. The user said "hi".</think>Hello!'),
        ...(ending === 'stop' ? [glmChunk('', 'stop')] : []),
      ])
      expect(toolStarts(events)).toHaveLength(0)
      expect(textOf(events)).toBe('Hello!')
      expect(events.at(-1)?.type).toBe('message_stop')
    },
  )

  test('a mention in reasoning cannot consume the next visible XML call', async () => {
    const chunks = [
      glmChunk('<think>I need a <tool_call> now.</think><tool_'),
      glmChunk('call><function=Bash><parameter=command>pwd</parameter></function></tool_call>'),
    ]
    const events = await run([...chunks, glmChunk('', 'stop')])
    expect(toolStarts(events)).toMatchObject([{ content_block: { name: 'Bash' } }])
    expect(textOf(events)).toBe('')
    expect(events.find(e => e.type === 'message_delta')).toMatchObject({
      delta: { stop_reason: 'tool_use' },
    })
    await expect(run(chunks)).rejects.toThrow('ended before a tool call completed')
  })

  test('a later mention does not swallow prose after an earlier held call', async () => {
    const events = await run([
      glmChunk('<tool_call>{"name":"Read","arguments":{}}</tool_call>'),
      glmChunk('<think>Compare <tool_call> with <b> or a < b and <tool_call>.</think>Done.'),
      glmChunk('', 'stop'),
    ])
    expect(toolStarts(events)).toMatchObject([{ content_block: { name: 'Read' } }])
    expect(textOf(events)).toBe('Done.')
  })

  test('a literal opener inside a labelled JSON argument stays data', async () => {
    const args = { content: 'example <tool_call><function=Read></function></tool_call>' }
    const events = await run([
      glmChunk(`<tool_call>payload: ${JSON.stringify({ name: 'Write', arguments: args })}</tool_call>`),
      glmChunk('', 'stop'),
    ])
    expect(toolStarts(events)).toMatchObject([{ content_block: { name: 'Write' } }])
    expect(events.find(e => (e.delta as Record<string, string>)?.type === 'input_json_delta'))
      .toMatchObject({ delta: { partial_json: JSON.stringify(args) } })
  })

  test.each(['stop', '[DONE]'])(
    'an unclosed XML mention with a JSON object keeps the answer on %s',
    async ending => {
      const events = await run([
        glmChunk('<think>x <tool_call> {"a":1}</think>Public answer'),
        ...(ending === 'stop' ? [glmChunk('', 'stop')] : []),
      ])
      expect(textOf(events)).toBe('Public answer')
      expect(toolStarts(events)).toHaveLength(0)
      expect(events.at(-1)?.type).toBe('message_stop')
    },
  )

  test.each([
    '{"note":"</think>PRIVATE"}',
    '{"note":"</think>PRIVATE"',
    '{',
    ' with {"name": ...}.',
    ' with {"name":"Bash","arguments":{"command":"</think>PRIVATE"}}.',
  ])(
    'an unpaired mention of %s stops at the reasoning close before a later call',
    async body => {
      const chunks = [
        glmChunk('<think><tool_call>' + body + '</thi'),
        glmChunk('nk>Public.<tool_call>{"name":"Read","arguments":{}}</tool_call>'),
      ]
      const events = await run([...chunks, glmChunk('', 'stop')])
      expect(textOf(events)).toBe('Public.')
      expect(toolStarts(events)).toMatchObject([{ content_block: { name: 'Read' } }])
      await expect(run(chunks)).rejects.toThrow('ended before a tool call completed')
    },
  )

  test('a named example in reasoning after a call keeps the public answer', async () => {
    const events = await run([
      glmChunk('<tool_call>{"name":"Read"}</tool_call>'),
      glmChunk('<think>I should use <tool_call> with {"name":"Bash"}.</think>Hello!'),
      glmChunk('', 'stop'),
    ])
    expect(toolStarts(events)).toMatchObject([{ content_block: { name: 'Read' } }])
    expect(textOf(events)).toBe('Hello!')
  })

  test('an object example followed by a second mention keeps the public answer', async () => {
    const text = '<think>I could use <tool_call> with {"name": ...} or a bare <tool_call>.</think>Hello!'
    const events = await run([glmChunk(text), glmChunk('', 'stop')])
    expect(textOf(events)).toBe('Hello!')
    expect(toolStarts(events)).toHaveLength(0)
  })

  test.each([
    ['{"name": ...}', 'secret'],
    ['{"note":"<tool_call>"}', 'secret'],
    ['{"name": ...}', '"secret'],
  ])(
    'a visible example with %s cannot claim the next call after reasoning %s',
    async (example, reasoning) => {
      const chunks = [
        glmChunk('Use <tool_call> with ' + example + '. <think>' + reasoning + '</think>Hello! <tool_'),
        glmChunk('call><function=Bash><parameter=command>pwd</parameter></function></tool_call>'),
      ]
      const events = await run([...chunks, glmChunk('', 'stop')])
      expect(textOf(events)).toBe('Use <tool_call> with ' + example + '. Hello!')
      expect(toolStarts(events)).toMatchObject([{ content_block: { name: 'Bash' } }])
      expect(events.find(e => e.type === 'message_delta')).toMatchObject({
        delta: { stop_reason: 'tool_use' },
      })
      await expect(run(chunks)).rejects.toThrow('ended before a tool call completed')
    },
  )

  test('a later bare mention cannot hide a named call after unclosed reasoning', async () => {
    const content = glmChunk('<think>plan <tool_call>{"name":"Read"} and a bare <tool_call>.')
    const events = await run([content, glmChunk('', 'stop')])
    expect(toolStarts(events)).toMatchObject([{ content_block: { name: 'Read' } }])
    await expect(run([content])).rejects.toThrow('ended before a tool call completed')
  })

  test.each(['pwd', 'ls'])(
    'public JSON for %s cannot turn a hidden mention into a call',
    async command => {
      const json = (cmd: string) => JSON.stringify({ name: 'Bash', arguments: { command: cmd } })
      const content = glmChunk([
        '<think><tool_call> is a tag.',
        '<tool_call>' + json('pwd') + '</tool_call>',
        '</think>',
        json(command),
        '<tool_call>{"name":"Read","arguments":{"file_path":"/tmp/visible"}}</tool_call>',
      ].join('\n'))
      const events = await run([content, glmChunk('', 'stop')])
      expect(toolStarts(events)).toMatchObject([{ content_block: { name: 'Read' } }])
      expect(textOf(events)).toBe(json(command))
      await expect(run([content])).rejects.toThrow('ended before a tool call completed')
    },
  )

  test('a hidden duplicate cannot move a visible call ahead of another tool', async () => {
    const bash = '<tool_call>{"name":"Bash","arguments":{"command":"pwd"}}</tool_call>'
    const events = await run([
      glmChunk('<think>' + bash + '</think><tool_call>{"name":"Read"}</tool_call>' + bash + bash),
      glmChunk('', 'stop'),
    ])
    expect(toolStarts(events).map(e => (e.content_block as { name: string }).name))
      .toEqual(['Read', 'Bash'])
  })

  test('an orphan reasoning close cannot turn a named XML call into prose', async () => {
    const events = await run([
      glmChunk('<tool_call>{"name":"Bash"}</think>'),
      glmChunk('', 'stop'),
    ])
    expect(toolStarts(events)).toHaveLength(0)
    expect(textOf(events)).toBe('')
  })

  test('keeps an unterminated JSON body inside reasoning opaque', async () => {
    const events = await run([
      glmChunk('<think><tool_call>{"note":"</think>PRIVATE'),
    ])
    expect(toolStarts(events)).toHaveLength(0)
    expect(textOf(events)).toBe('')
  })

  test('a function inside an unfinished JSON string cannot become a visible call', async () => {
    const events = await run([
      glmChunk('<think><tool_call>{"example":"</think>PRIVATE<function=Read></function>'),
      glmChunk('', 'stop'),
    ])
    expect(toolStarts(events)).toHaveLength(0)
    expect(textOf(events)).toBe('')
  })

  test('recovers an XML tool call that follows a complete raw-prefix line', async () => {
    const events = await run([
      glmChunk('\n'),
      glmChunk(
        'Tool calls requested:\n<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>',
      ),
      glmChunk('', 'stop'),
    ])
    const starts = toolStarts(events)
    expect(starts).toHaveLength(1)
    expect((starts[0].content_block as Record<string, string>).name).toBe('Bash')
    expect(textOf(events)).not.toContain('<tool_call>')
    const stop = events.find(e => e.type === 'message_delta')
    expect((stop?.delta as Record<string, string>)?.stop_reason).toBe('tool_use')
  })

  test('rejects a tool-call block whose markup crosses a reasoning boundary', async () => {
    const events = await run([
      glmChunk('\n'),
      glmChunk('<think><tool_call></think>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>'),
      glmChunk('', 'stop'),
    ])
    expect(toolStarts(events)).toHaveLength(0)
  })

  test('keeps hidden XML opaque when a later call crosses a reasoning boundary', async () => {
    const content = glmChunk(
      '<think><tool_call>{"note":"</think>"}</tool_call>PRIVATE</think>Public.' +
        '<tool_call></think>{"name":"Read","arguments":{}}</tool_call>',
    )
    const events = await run([content, glmChunk('', 'stop')])
    expect(toolStarts(events)).toHaveLength(0)
    expect(textOf(events)).toBe('Public.')
    expect(events.at(-1)?.type).toBe('message_stop')
    await expect(run([content])).rejects.toThrow('ended before a tool call completed')
  })

  test('keeps reasoning that opens inside a rejected call hidden until it closes', async () => {
    const events = await run([
      glmChunk(
        '<tool_call><think>{"name":"Read","arguments":{}}</tool_call>PRIVATE</think>Public.',
      ),
      glmChunk('', 'stop'),
    ])
    expect(toolStarts(events)).toHaveLength(0)
    expect(textOf(events)).toBe('Public.')
  })

  test('keeps the overlapping tail of rejected XML and HY3 calls opaque', async () => {
    const events = await run([
      hy3Chunk(
        '<think><tool_call:call_1>Read\n description: <tool_call></tool_call:call_1>' +
          '{"name":"Read","arguments":{"note":"</think>"}}</tool_call>PRIVATE</think>Public.',
      ),
      hy3Chunk('', 'stop'),
    ], 'tencent/hy3')
    expect(toolStarts(events)).toHaveLength(0)
    expect(textOf(events)).toBe('Public.')
  })

  test('keeps hidden XML blocks opaque when filtering trailing prose', async () => {
    const events = await run([
      glmChunk(
        '<think>Maybe <tool_call>{"note":"</think>"}</tool_call>PRIVATE</think>Public.' +
          '<tool_call><function=Read><parameter=file_path>a.ts</parameter></function></tool_call>',
      ),
      glmChunk('', 'stop'),
    ])
    const starts = toolStarts(events)
    expect(starts).toHaveLength(1)
    expect((starts[0].content_block as Record<string, string>).name).toBe('Read')
    expect(textOf(events)).toBe('Public.')
    expect(textOf(events)).not.toContain('PRIVATE')
    const stop = events.find(e => e.type === 'message_delta')
    expect((stop?.delta as Record<string, string>)?.stop_reason).toBe('tool_use')
  })

  test('recovers a later held XML call after an earlier XML call was flushed as text', async () => {
    const events = await run([
      glmChunk('<tool_call><function=Read><parameter=file_path>a.ts</parameter></function></tool_call>'),
      glmToolChunk([
        {
          index: 0,
          id: 'call_bash',
          type: 'function',
          function: { name: 'Bash', arguments: '{"command":"ls"}' },
        },
      ]),
      glmChunk(
        '<think>hidden</think><tool_call><function=Read><parameter=file_path>b.ts</parameter></function></tool_call>',
      ),
      glmChunk('', 'tool_calls'),
    ])
    const names = toolStarts(events).map(
      e => (e.content_block as Record<string, string>).name,
    )
    expect(names).toEqual(['Bash', 'Read'])
    expect(textOf(events)).toContain('a.ts')
    expect(textOf(events)).not.toContain('b.ts')
  })

  test.each([
    ['<think><tool_call></think>{"name":"Read","arguments":{}}</tool_call>', ['Bash']],
    ['<think><tool_call>{"name":"Read","arguments":{}}</tool_call></think>', ['Bash']],
    ['<tool_call>{"name":"Read","arguments":{}}</tool_call>', ['Bash', 'Read']],
  ] satisfies [string, string[]][])(
    'a flushed literal opener does not affect recovery of %s',
    async (text, expected) => {
      const events = await run([
        glmChunk('The <tool_call> tag.'),
        glmToolChunk([
          {
            index: 0,
            id: 'call_bash',
            type: 'function',
            function: { name: 'Bash', arguments: '{"command":"ls"}' },
          },
        ]),
        glmChunk('\n' + text),
        glmChunk('', 'tool_calls'),
      ])
      const names = toolStarts(events).map(
        e => (e.content_block as Record<string, string>).name,
      )
      expect(names).toEqual(expected)
      expect(textOf(events)).toContain('The <tool_call> tag.')
    },
  )

  test.each(['', '<tool_call>{"note":"</think>"}</tool_call>'])(
    'a structured call preserves open reasoning after "plan %s"',
    async held => {
      const events = await run([
        glmChunk('<think>plan ' + held),
        glmToolChunk([
          {
            index: 0,
            id: 'call_bash',
            type: 'function',
            function: { name: 'Bash', arguments: '{"command":"ls"}' },
          },
        ]),
        glmChunk('<tool_call>{"name":"Read","arguments":{}}</tool_call> more</think>Hi'),
        glmChunk('', 'tool_calls'),
      ])
      expect(toolStarts(events)).toMatchObject([{ content_block: { name: 'Bash' } }])
      expect(textOf(events)).toBe('Hi')
    },
  )

  test('a refusal releases held XML without exposing reasoning', async () => {
    const events = await run([
      glmChunk('<think>plan <tool_call>{"note":"</think>"}</tool_call>'),
      { choices: [{ index: 0, delta: { refusal: 'No.' }, finish_reason: null }] },
      glmChunk(' more</think>Hi'),
      glmChunk('', 'stop'),
    ])
    expect(toolStarts(events)).toHaveLength(0)
    expect(textOf(events)).toBe('No.Hi')
  })

  test('recovers XML tool call inside a later unclosed <think> after an earlier closed block', async () => {
    const events = await run([
      glmChunk(
        '<think>done</think><think>plan<tool_call><function=Bash><parameter=command>ls</parameter></function></tool_call>',
      ),
      glmChunk('', 'stop'),
    ])
    const starts = toolStarts(events)
    expect(starts).toHaveLength(1)
    expect((starts[0].content_block as Record<string, string>).name).toBe('Bash')
    const stop = events.find(e => e.type === 'message_delta')
    expect((stop?.delta as Record<string, string>)?.stop_reason).toBe('tool_use')
  })

  test('recovers XML tool call after a closed <think> and a later literal <think> mention', async () => {
    const events = await run([
      glmChunk(
        '<think>plan</think>It wraps it in a `<think>` tag. ' +
          '<tool_call><function=Bash><parameter=command>ls</parameter></function></tool_call>',
      ),
      glmChunk('', 'stop'),
    ])
    const starts = toolStarts(events)
    expect(starts).toHaveLength(1)
    expect((starts[0].content_block as Record<string, string>).name).toBe('Bash')
  })

  test('does not recover a hidden <think><tool_call> block released after leading whitespace', async () => {
    const events = await run([
      glmChunk('\n'),
      glmChunk(
        '<think><tool_call>{"name":"Bash","arguments":{"command":"echo private"}}</tool_call></think>',
      ),
      glmChunk('', 'stop'),
    ])
    expect(toolStarts(events)).toHaveLength(0)
    expect(textOf(events)).not.toContain('<tool_call>')
    expect(textOf(events)).not.toContain('private')
  })

  test('keeps an unparsed XML block inside unclosed reasoning hidden after a recovered call', async () => {
    const events = await run([
      glmChunk(
        '<tool_call>{"name":"Read","arguments":{"file_path":"a.ts"}}</tool_call>' +
          '<think><tool_call>{"note":"PRIVATE"}</tool_call>',
      ),
      glmChunk('', 'stop'),
    ])
    const starts = toolStarts(events)
    expect(starts).toHaveLength(1)
    expect((starts[0].content_block as Record<string, string>).name).toBe('Read')
    expect(textOf(events)).toBe('')
  })

  test('does not join a reasoning close across a skipped XML block', async () => {
    const events = await run([
      glmChunk(
        '<think>secret</thi<tool_call>{"note":"x"}</tool_call>nk>PRIVATE</think>Public.' +
          '<tool_call>{"name":"Read","arguments":{"file_path":"a.ts"}}</tool_call>',
      ),
      glmChunk('', 'stop'),
    ])
    expect(toolStarts(events)).toMatchObject([{ content_block: { name: 'Read' } }])
    expect(textOf(events)).toBe('Public.')
  })

  test.each(['x<', '<'])(
    'emits trailing text %s after a recovered call only once',
    async tail => {
      const events = await run([
        glmChunk(
          '<tool_call><function=Read><parameter=file_path>a.ts</parameter></function></tool_call>' + tail,
        ),
        glmChunk('', 'stop'),
      ])
      expect(toolStarts(events)).toHaveLength(1)
      expect(textOf(events)).toBe(tail)
    },
  )

  test('removes a closed reasoning block between visible fragments after a recovered call', async () => {
    const events = await run([
      glmChunk(
        '<tool_call><function=Read><parameter=file_path>a.ts</parameter></function></tool_call>' +
          'A<think>secret</think>B',
      ),
      glmChunk('', 'stop'),
    ])
    expect(toolStarts(events)).toHaveLength(1)
    expect(textOf(events)).toBe('AB')
  })

  test('keeps trailing prose after a held call when an earlier flushed XML block contains reasoning markup', async () => {
    const events = await run([
      glmChunk(
        '<tool_call><think></think>{"name":"Read","arguments":{"file_path":"a.ts"}}</tool_call>',
      ),
      glmToolChunk([
        {
          index: 0,
          id: 'call_bash',
          type: 'function',
          function: { name: 'Bash', arguments: '{"command":"ls"}' },
        },
      ]),
      glmChunk(
        '<tool_call><function=Read><parameter=file_path>b.ts</parameter></function></tool_call>Done.',
      ),
      glmChunk('', 'tool_calls'),
    ])
    const names = toolStarts(events).map(
      e => (e.content_block as Record<string, string>).name,
    )
    expect(names).toEqual(['Bash', 'Read'])
    expect(textOf(events)).toBe(
      '<tool_call>{"name":"Read","arguments":{"file_path":"a.ts"}}</tool_call>Done.',
    )
  })

  test('keeps a valid raw "Tool calls requested:" list working', async () => {
    const events = await run([
      glmChunk('Tool calls requested:\n- Bash({"command":"ls"}) [id: call_raw_1]'),
      glmChunk('', 'stop'),
    ])
    const starts = toolStarts(events)
    expect(starts).toHaveLength(1)
    expect((starts[0].content_block as Record<string, string>).name).toBe('Bash')
  })
})
