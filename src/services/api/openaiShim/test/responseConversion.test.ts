import { expect, test } from 'bun:test'
import { buildAnthropicUsageFromRawUsage } from '../../cacheMetrics.js'
import { normalizeToolArguments } from '../../toolArgumentNormalization.js'
import { stripThinkTags } from '../../thinkTagSanitizer.js'
import {
  geminiThoughtSignatureFromExtraContent,
  mergeGeminiThoughtSignature,
} from '../providerCompatibility.js'
import {
  parseRawToolCallsRequestedText,
  stripRanges,
} from '../rawToolCallParsing.js'
import {
  isHy3Model,
  parseXmlToolCalls as parseXmlToolCallsModule,
} from '../xmlToolCallParsing.js'
import {
  convertNonStreamingResponseToAnthropicMessage,
  type NonStreamingOpenAIResponse,
} from '../responseConversion.js'

// Same notice the streaming path appends when the provider stops with finish_reason 'length'.
const TRUNCATION_NOTICE =
  '\n\n[Response truncated — reached length limit or upstream stalled. Ask the model to continue.]'

const parseXmlToolCalls = (text: string, allowHy3: boolean) => {
  let sequence = 0
  return parseXmlToolCallsModule(text, allowHy3, () => ++sequence)
}

const dependencies = {
  makeMessageId: () => 'msg-test',
  buildUsage: (usage: Record<string, unknown> | undefined) =>
    buildAnthropicUsageFromRawUsage(usage),
  stripThinkTags,
  parseXmlToolCalls,
  isHy3Model,
  stripRanges,
  parseRawToolCalls: parseRawToolCallsRequestedText,
  normalizeToolArguments,
  getGeminiThoughtSignature: geminiThoughtSignatureFromExtraContent,
  mergeGeminiThoughtSignature,
}

function convert(data: NonStreamingOpenAIResponse, model = 'fallback-model') {
  return convertNonStreamingResponseToAnthropicMessage(data, model, dependencies)
}

test('recovers a non-streaming Gemini raw tool call without exposing provider text', () => {
  const message = convert({
    id: 'chatcmpl-raw-tool',
    model: 'google/gemini-3.1-flash-lite',
    choices: [{
      message: {
        role: 'assistant',
        content:
          'Tool calls requested:\n- Agent({"description":"Verify the todo list application functionality.","prompt":"Check files.","subagent_type":"verification"}) [id: call9a8b7c6d5e4f3a2b1c0d9e8f]',
      },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
  })

  expect(message.content).toEqual([{
    type: 'tool_use',
    id: 'call9a8b7c6d5e4f3a2b1c0d9e8f',
    name: 'Agent',
    input: {
      description: 'Verify the todo list application functionality.',
      prompt: 'Check files.',
      subagent_type: 'verification',
    },
  }])
  expect(message.stop_reason).toBe('tool_use')
  expect(message.usage).toEqual({
    input_tokens: 12,
    output_tokens: 4,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  })
})

test('keeps complete raw tool calls on either side of an array refusal', () => {
  const first = 'Tool calls requested:\n- Read({"file_path":"README.md"}) [id: a]'
  const second = '- Grep({"pattern":"hello"}) [id: b]'
  const refusal = '- Glob({"pattern":"*"}) [id: ignored]'
  const read = (tail: string) => convert({
    choices: [{
      message: {
        content: [
          { type: 'text', text: first },
          { type: 'refusal', refusal },
          { type: 'text', text: tail },
        ],
      },
      finish_reason: 'stop',
    }],
  })

  const complete = read(second)
  expect(complete.content).toEqual([
    { type: 'tool_use', id: 'a', name: 'Read', input: { file_path: 'README.md' } },
    { type: 'text', text: refusal },
    { type: 'tool_use', id: 'b', name: 'Grep', input: { pattern: 'hello' } },
  ])
  expect(complete.stop_reason).toBe('tool_use')

  for (const tail of [second.slice(0, -1), 'malformed']) {
    const incomplete = read(tail)
    expect(incomplete.content).toEqual([
      { type: 'text', text: first },
      { type: 'text', text: refusal },
      { type: 'text', text: tail },
    ])
    expect(incomplete.stop_reason).toBe('end_turn')
  }
})

test('reads a raw tool list after leading whitespace and an array refusal', () => {
  const message = convert({
    choices: [{
      message: {
        content: [
          { type: 'text', text: '\n' },
          { type: 'refusal', refusal: 'No.' },
          { type: 'text', text: 'Tool calls requested:\n- Read({"file_path":"a"}) [id: a]' },
        ],
      },
      finish_reason: 'stop',
    }],
  })
  expect(message.content).toEqual([
    { type: 'text', text: 'No.' },
    { type: 'tool_use', id: 'a', name: 'Read', input: { file_path: 'a' } },
  ])
  expect(message.stop_reason).toBe('tool_use')
})

test('emits reasoning_content as thinking when content is null', () => {
  const message = convert({
    choices: [{
      message: {
        role: 'assistant',
        content: null,
        reasoning_content: 'Let me think about this step by step.',
      },
      finish_reason: 'stop',
    }],
  }, 'glm-5')

  expect(message.content).toEqual([{
    type: 'thinking',
    thinking: 'Let me think about this step by step.',
  }])
})

test('does not convert empty content into visible reasoning text', () => {
  const message = convert({
    choices: [{
      message: {
        role: 'assistant',
        content: '',
        reasoning_content: 'Chain of thought here.',
      },
      finish_reason: 'stop',
    }],
  }, 'glm-5')

  expect(message.content).toEqual([{
    type: 'thinking',
    thinking: 'Chain of thought here.',
  }])
})

test('preserves real content alongside reasoning_content', () => {
  const message = convert({
    choices: [{
      message: {
        role: 'assistant',
        content: 'The answer is 42.',
        reasoning_content: 'I need to calculate this.',
      },
      finish_reason: 'stop',
    }],
  }, 'glm-5')

  expect(message.content).toEqual([
    { type: 'thinking', thinking: 'I need to calculate this.' },
    { type: 'text', text: 'The answer is 42.' },
  ])
})

test('strips think tags from non-streaming assistant content', () => {
  const message = convert({
    choices: [{
      message: {
        role: 'assistant',
        content: '<think>respond briefly</think>Hey! How can I help you today?',
      },
      finish_reason: 'stop',
    }],
  }, 'gpt-5-mini')

  expect(message.content).toEqual([{
    type: 'text',
    text: 'Hey! How can I help you today?',
  }])
})

test('recovers Tencent HY3 XML calls in the JSON fallback conversion', () => {
  const message = convert({
    id: 'chatcmpl-json-hy3',
    model: 'tencent/hy3',
    choices: [{
      message: {
        role: 'assistant',
        content:
          '<tool_call:call_hy3>TaskCreate\n subject: Verify HY3\n description: Run the live test\n</tool_call:call_hy3>',
      },
      finish_reason: 'stop',
    }],
  }, 'tencent/hy3')

  expect(message.content).toEqual([{
    type: 'tool_use',
    id: expect.stringMatching(/^xml_tc_\d+$/),
    name: 'TaskCreate',
    input: {
      subject: 'Verify HY3',
      description: 'Run the live test',
    },
  }])
  expect(message.stop_reason).toBe('tool_use')
})

test('preserves structured Gemini signatures and safety terminal responses', () => {
  const message = convert({
    model: 'gemini',
    choices: [{
      finish_reason: 'safety',
      message: {
        tool_calls: [{
          id: 'call-2',
          function: { name: 'Write', arguments: '{"path":"a.ts"}' },
          extra_content: { google: { thought_signature: 'sig-2' } },
        }],
      },
    }],
  })

  expect(message.content).toEqual([
    {
      type: 'tool_use',
      id: 'call-2',
      name: 'Write',
      input: { path: 'a.ts' },
      extra_content: { google: { thought_signature: 'sig-2' } },
      signature: 'sig-2',
    },
    { type: 'text', text: '\n\n[Content blocked by provider safety filter]' },
  ])
  expect(message.model).toBe('gemini')
  expect(message.stop_reason).toBe('tool_use')
})

test('normalizes array content and length stop reasons', () => {
  const functionPart = Object.assign(() => {}, {
    type: 'text' as const,
    text: 'ignored-fn',
  })
  const message = convert({
    choices: [{
      message: {
        content: [
          { type: 'text', text: 'first' },
          { type: 'image' },
          functionPart,
          { type: 'text', text: 'second' },
        ],
      },
      finish_reason: 'length',
    }],
  })

  expect(message.content).toEqual([
    { type: 'text', text: 'first\nsecond' },
    { type: 'text', text: TRUNCATION_NOTICE },
  ])
  expect(message.stop_reason).toBe('max_tokens')
  expect(message.id).toBe('msg-test')
})

test('marks a length-truncated non-streaming reply like the streaming path does', () => {
  const message = convert({
    choices: [{
      message: { content: 'partial answer' },
      finish_reason: 'length',
    }],
  })

  expect(message.stop_reason).toBe('max_tokens')
  expect(message.content).toEqual([
    { type: 'text', text: 'partial answer' },
    { type: 'text', text: TRUNCATION_NOTICE },
  ])
})

test('does not add a truncation notice for a normal stop', () => {
  const message = convert({
    choices: [{ message: { content: 'done' }, finish_reason: 'stop' }],
  })

  expect(message.content).toEqual([{ type: 'text', text: 'done' }])
})

test('emits message.refusal as text when content is null', () => {
  const message = convert({
    choices: [{
      message: {
        role: 'assistant',
        content: null,
        refusal: "I'm sorry, I can't assist with that.",
      },
      finish_reason: 'stop',
    }],
  })

  expect(message.content).toEqual([
    { type: 'text', text: "I'm sorry, I can't assist with that." },
  ])
  expect(message.stop_reason).toBe('end_turn')
})

test('emits array refusal content parts as text', () => {
  const message = convert({
    choices: [{
      message: {
        role: 'assistant',
        content: [{ type: 'refusal', refusal: 'Cannot comply with this request.' }],
      },
      finish_reason: 'stop',
    }],
  })

  expect(message.content).toEqual([
    { type: 'text', text: 'Cannot comply with this request.' },
  ])
})

test('preserves source order for mixed refusal and text content parts', () => {
  const message = convert({
    choices: [{
      message: {
        role: 'assistant',
        content: [
          { type: 'refusal', refusal: 'I cannot provide that.' },
          { type: 'text', text: 'I can offer a safe alternative.' },
        ],
      },
      finish_reason: 'stop',
    }],
  })

  expect(message.content).toEqual([
    { type: 'text', text: 'I cannot provide that.' },
    { type: 'text', text: 'I can offer a safe alternative.' },
  ])
})

test('strips think tags spanning across a refusal part in array content', () => {
  const message = convert({
    choices: [{
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: '<think>plan' },
          { type: 'refusal', refusal: 'I cannot help.' },
          { type: 'text', text: ' secret</think>Safe answer.' },
        ],
      },
      finish_reason: 'stop',
    }],
  })

  expect(message.content).toEqual([
    { type: 'text', text: 'I cannot help.' },
    { type: 'text', text: 'Safe answer.' },
  ])
})

test.each([
  { content: null, refusal: '<think>x</think>No.' },
  { content: [{ type: 'refusal', refusal: '<think>x</think>No.' }] },
  { content: null, refusal: '</think>No.' },
  { content: [{ type: 'refusal', refusal: '</think>No.' }] },
] as Array<NonNullable<NonStreamingOpenAIResponse['choices']>[number]['message']>)('strips think tags from non-streaming refusals', message => {
  expect(
    convert({
      choices: [
        { message: { role: 'assistant', ...message }, finish_reason: 'stop' },
      ],
    }).content,
  ).toEqual([{ type: 'text', text: 'No.' }])
})

test('keeps a held-back "<" at its position around a refusal part', () => {
  const message = convert({
    choices: [{
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'prefix <' },
          { type: 'refusal', refusal: 'No.' },
          { type: 'text', text: ' suffix' },
        ],
      },
      finish_reason: 'stop',
    }],
  })

  expect(message.content).toEqual([
    { type: 'text', text: 'prefix <' },
    { type: 'text', text: 'No.' },
    { type: 'text', text: ' suffix' },
  ])
})

test('preserves incomplete think tags across text/refusal part switches', () => {
  const textAroundRefusal = convert({
    choices: [{
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: '<think' },
          { type: 'refusal', refusal: 'No.' },
          { type: 'text', text: '>secret</think>Safe' },
        ],
      },
      finish_reason: 'stop',
    }],
  })
  expect(textAroundRefusal.content).toEqual([
    { type: 'text', text: 'No.' },
    { type: 'text', text: 'Safe' },
  ])

  const refusalAroundText = convert({
    choices: [{
      message: {
        role: 'assistant',
        content: [
          { type: 'refusal', refusal: '<think' },
          { type: 'text', text: 'Safe' },
          { type: 'refusal', refusal: '>secret</think>No.' },
        ],
      },
      finish_reason: 'stop',
    }],
  })
  expect(refusalAroundText.content).toEqual([
    { type: 'text', text: 'Safe' },
    { type: 'text', text: 'No.' },
  ])
})

test.each([
  { refusal: '[Tool results received]', expected: [] as string[] },
  { refusal: '[Tool results received]No.', expected: ['No.'] },
])('strips an echoed tool-results marker from refusals', ({ refusal, expected }) => {
  for (const message of [
    { content: null, refusal },
    { content: [{ type: 'refusal', refusal }] },
  ]) {
    expect(convert({ choices: [{ message }] }).content).toEqual(
      expected.map(text => ({ type: 'text', text })),
    )
  }
})

test('reads array content the same wherever a refusal part splits it', () => {
  const read = (parts: Array<{ type: string; text?: string; refusal?: string }>) => {
    const { content, stop_reason } = convert({
      choices: [{ message: { content: parts }, finish_reason: 'stop' }],
    })
    return {
      tools: content.flatMap(block =>
        block.type === 'tool_use' ? [[block.name, block.input]] : [],
      ),
      text: content
        .map(block => (block.type === 'text' ? String(block.text) : ''))
        .join('')
        .replace(/\s/g, ''),
      stop_reason,
    }
  }
  for (const text of [
    'a<think>hidden</think>b < c',
    'Before. <tool_call><function=Bash><parameter=command>ls</parameter></function></tool_call> After.',
  ]) {
    const whole = read([{ type: 'text', text }])
    for (let at = 1; at < text.length; at++) {
      const split = read([
        { type: 'text', text: text.slice(0, at) },
        { type: 'refusal', refusal: '{NO}' },
        { type: 'text', text: text.slice(at) },
      ])
      const where = text.slice(0, at)
      expect(split.text).toContain('{NO}')
      expect({ where, ...split, text: split.text.replace('{NO}', '') }).toEqual({
        where,
        ...whole,
      })
    }
  }
})
