import {
  completeSplitSegments,
  createThinkTagFilter,
  filterSegment,
  type ReplySegment,
} from '../thinkTagSanitizer.js'
import {
  TOOL_RESULTS_RECEIVED_MARKER,
  stripEchoedToolResultsMarker,
} from './markerEchoGuard.js'
import { parseRawToolCallGroups, type ParsedRawToolCall } from './rawToolCallParsing.js'

export type NonStreamingOpenAIResponse = {
  id?: string
  model?: string
  choices?: Array<{
    message?: {
      role?: string
      content?: string | null | Array<{ type?: string; text?: string; refusal?: string }>
      refusal?: string | null
      reasoning_content?: string | null
      extra_content?: Record<string, unknown>
      tool_calls?: Array<{
        id: string
        function: { name: string; arguments: string }
        extra_content?: Record<string, unknown>
      }>
    }
    finish_reason?: string
  }>
  usage?: Record<string, unknown>
}

type Dependencies = {
  makeMessageId: () => string
  buildUsage: (usage: Record<string, unknown> | undefined) => Record<string, unknown>
  stripThinkTags: (text: string) => string
  parseXmlToolCalls: (text: string, allowHy3: boolean) => {
    calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>
    toolCallRanges: Array<[number, number]>
  }
  isHy3Model: (model: string) => boolean
  stripRanges: (text: string, ranges: Array<[number, number]>) => string
  parseRawToolCalls: (text: string) => ParsedRawToolCall[] | null
  normalizeToolArguments: (name: string, argumentsJson: string) => unknown
  getGeminiThoughtSignature: (extraContent: unknown) => string | undefined
  mergeGeminiThoughtSignature: (
    extraContent: Record<string, unknown> | undefined,
    signature: string | undefined,
  ) => Record<string, unknown> | undefined
}

export function convertNonStreamingResponseToAnthropicMessage(
  data: NonStreamingOpenAIResponse,
  model: string,
  deps: Dependencies,
) {
  const choice = data.choices?.[0]
  const content: Array<Record<string, unknown>> = []
  const hasStructuredToolCalls = (choice?.message?.tool_calls?.length ?? 0) > 0
  const reasoning = choice?.message?.reasoning_content
  if (typeof reasoning === 'string' && reasoning) content.push({ type: 'thinking', thinking: reasoning })

  const visibleContent = (rawText: string) => {
    const stripped = stripEchoedToolResultsMarker(deps.stripThinkTags(rawText))
    // A reply that only echoes the shim's old tool-results placeholder carries
    // no information — emit nothing rather than an empty terminal message.
    const echoedMarkerOnly =
      rawText.includes(TOOL_RESULTS_RECEIVED_MARKER) && !stripped.trim()
    return echoedMarkerOnly ? null : stripped
  }

  const appendTextOrRecoveredToolCalls = (
    stripped: string | null,
    listCalls?: ParsedRawToolCall[] | null,
  ) => {
    if (stripped === null) return
    if (!hasStructuredToolCalls) {
      const { calls, toolCallRanges } = deps.parseXmlToolCalls(stripped, deps.isHy3Model(model))
      if (calls.length) {
        const visibleText = deps.stripRanges(stripped, toolCallRanges).trim()
        if (visibleText) content.push({ type: 'text', text: visibleText })
        for (const call of calls) content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments })
        return
      }
    }
    const rawToolCalls = listCalls === undefined && !hasStructuredToolCalls
      ? deps.parseRawToolCalls(stripped)
      : listCalls
    if (rawToolCalls) {
      for (const call of rawToolCalls) content.push({ type: 'tool_use', id: call.id, name: call.name, input: JSON.parse(call.argumentsJson) })
    } else content.push({ type: 'text', text: stripped })
  }

  const appendRefusal = (refusalText: string) => {
    const visible = deps.stripThinkTags(refusalText)
    const text = stripEchoedToolResultsMarker(visible)
    // As above: a marker-only echo is dropped.
    if (text.trim() || (text && text === visible)) content.push({ type: 'text', text })
  }

  const rawContent = choice?.message?.content !== '' && choice?.message?.content != null
    ? choice.message.content : null
  if (typeof rawContent === 'string' && rawContent) appendTextOrRecoveredToolCalls(visibleContent(rawContent))
  else if (Array.isArray(rawContent)) {
    const hasRefusalParts = rawContent.some(
      part =>
        part &&
        typeof part === 'object' &&
        part.type === 'refusal' &&
        typeof part.refusal === 'string' &&
        part.refusal.length > 0,
    )
    if (!hasRefusalParts) {
      const joined = rawContent
        .filter((part): part is { type: 'text'; text: string } => Boolean(part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string'))
        .map(part => part.text)
        .join('\n')
      if (joined) appendTextOrRecoveredToolCalls(visibleContent(joined))
    } else {
      const segments: ReplySegment[] = []
      for (const part of rawContent) {
        if (!part || typeof part !== 'object') continue
        const refusal = part.type === 'refusal'
        const text = refusal ? part.refusal : part.type === 'text' ? part.text : undefined
        if (typeof text !== 'string' || !text) continue
        const previous = segments.at(-1)
        if (previous?.refusal === refusal) previous.text += '\n' + text
        else segments.push({ refusal, text })
      }
      const thinkFilter = createThinkTagFilter()
      const refusalFilter = createThinkTagFilter()
      const completed = completeSplitSegments(segments, text =>
        hasStructuredToolCalls ? [] : deps.parseXmlToolCalls(text, deps.isHy3Model(model)).toolCallRanges,
      )
      for (const segment of completed) {
        const visible = filterSegment(segment.refusal ? refusalFilter : thinkFilter, segment)
        segment.text = segment.refusal ? visible : visibleContent(visible) ?? ''
      }
      const groups = hasStructuredToolCalls
        ? null
        : parseRawToolCallGroups(completed, deps.parseRawToolCalls, '\n')
      for (const segment of completed) {
        if (!segment.text) continue
        if (segment.refusal) appendRefusal(segment.text)
        else appendTextOrRecoveredToolCalls(segment.text, groups?.get(segment) ?? null)
      }
    }
  }

  const refusal = choice?.message?.refusal
  if (typeof refusal === 'string' && refusal) appendRefusal(refusal)

  if (hasStructuredToolCalls && choice?.message?.tool_calls) {
    for (const toolCall of choice.message.tool_calls) {
      const extraContent = toolCall.extra_content ?? choice.message.extra_content
      const signature = deps.getGeminiThoughtSignature(toolCall.extra_content) ??
        deps.getGeminiThoughtSignature(choice.message.extra_content)
      const merged = deps.mergeGeminiThoughtSignature(extraContent, signature)
      content.push({
        type: 'tool_use', id: toolCall.id, name: toolCall.function.name,
        input: deps.normalizeToolArguments(toolCall.function.name, toolCall.function.arguments),
        ...(merged ? { extra_content: merged } : {}),
        ...(signature ? { signature } : {}),
      })
    }
  }

  const stopReason = choice?.finish_reason === 'tool_calls' || content.some(block => block.type === 'tool_use')
    ? 'tool_use' : choice?.finish_reason === 'length' ? 'max_tokens' : 'end_turn'
  if (choice?.finish_reason === 'content_filter' || choice?.finish_reason === 'safety') {
    content.push({ type: 'text', text: '\n\n[Content blocked by provider safety filter]' })
  } else if (choice?.finish_reason === 'length') {
    // Keep parity with the streaming path: tell the user the reply was cut off.
    content.push({
      type: 'text',
      text: '\n\n[Response truncated — reached length limit or upstream stalled. Ask the model to continue.]',
    })
  }
  return {
    id: data.id ?? deps.makeMessageId(), type: 'message', role: 'assistant', content,
    model: data.model ?? model, stop_reason: stopReason, stop_sequence: null,
    usage: deps.buildUsage(data.usage),
  }
}
