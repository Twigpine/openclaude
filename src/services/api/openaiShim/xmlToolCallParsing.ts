import { CLOSE_TAG_RE, createThinkTagFilter } from '../thinkTagSanitizer.js'
import { extractBalancedJson } from './rawToolCallParsing.js'

const HY3_PARAMETER_RE = /<parameter\s+name=["']([^"'>\s]+)["']\s*>([\s\S]*?)<\/parameter>/g
const HY3_NAMED_ARGUMENT_LINE_RE = /^\s*([A-Za-z_][\w-]*)\s*:\s*(.+?)\s*$/gm
const HY3_ARG_PAIR_RE = /<arg_key(?::[^>\s]+)?>([\s\S]*?)<\/arg_key(?::[^>\s]+)?>\s*<arg_value(?::[^>\s]+)?>([\s\S]*?)<\/arg_value(?::[^>\s]+)?>/g

export function coerceXmlToolValue(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  try {
    return JSON.parse(trimmed)
  } catch {
    return raw
  }
}

export function parseHy3ToolCallInner(inner: string): {
  name?: string
  args: Record<string, unknown>
} {
  const args: Record<string, unknown> = {}
  const trimmed = inner.trim()
  const name = trimmed.split(/[\n<]/, 1)[0]?.trim().replace(/[\s`*_]+$/, '')
  let hasStructuredArguments = false
  for (const parameter of inner.matchAll(HY3_PARAMETER_RE)) {
    const key = parameter[1]
    if (key) { hasStructuredArguments = true; args[key] = coerceXmlToolValue(parameter[2] ?? '') }
  }
  for (const line of inner.matchAll(HY3_NAMED_ARGUMENT_LINE_RE)) {
    const key = line[1]
    if (key) { hasStructuredArguments = true; args[key] = coerceXmlToolValue(line[2] ?? '') }
  }
  for (const pair of inner.matchAll(HY3_ARG_PAIR_RE)) {
    const key = pair[1]?.trim()
    if (key) { hasStructuredArguments = true; args[key] = coerceXmlToolValue(pair[2] ?? '') }
  }
  return {
    name: name && /^[A-Za-z_][\w.-]*$/.test(name) && (hasStructuredArguments || trimmed === name) ? name : undefined,
    args,
  }
}

export interface ParsedXmlToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
}

const XML_TOOL_CALL_OPEN = '<tool_call>'
const HY3_TOOL_CALLS_OPEN = '<tool_calls:'
const HY3_TOOL_CALL_OPEN = '<tool_call:'
const XML_TOOL_CALL_OPENERS = [
  XML_TOOL_CALL_OPEN,
  HY3_TOOL_CALLS_OPEN,
  HY3_TOOL_CALL_OPEN,
]
const XML_TOOL_CALL_CLOSE = '</tool_call>'
const XML_ARG_KEY_OPEN = '<arg_key>'
const HY3_TOOL_CALLS_BLOCK_RE = /<tool_calls:[^>\s]+>([\s\S]*?)(?:<\/tool_calls(?::[^>\s]+)?>|$)/g
const HY3_TOOL_CALL_BLOCK_RE = /<tool_call:[^>\s]+>([\s\S]*?)(?:<\/tool_call(?::[^>\s]+)?>|$)/g
const XML_FUNCTION_NAME_RE = /<function=([^>\s]+)\s*>/
const XML_PARAMETER_RE = /<parameter=([^>\s]+)\s*>([\s\S]*?)<\/parameter>/g
const XML_ARG_PAIR_RE = /<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/g
const XML_TOOL_CALL_TAG_RE = /<\/?tool_call>/

export function isHy3Model(model: string): boolean {
  return model.split('?', 1)[0]?.toLowerCase() === 'tencent/hy3'
}

/**
 * Returns the length of the longest suffix of `s` that is a (proper) prefix of
 * the `<tool_call>` opener. Used by the stream to hold back a trailing partial
 * opener split across SSE deltas so it is never emitted as visible text.
 */
export function trailingXmlOpenerPrefixLen(s: string, allowHy3: boolean): number {
  let longest = 0
  const openers = allowHy3 ? XML_TOOL_CALL_OPENERS : [XML_TOOL_CALL_OPEN]
  for (const opener of openers) {
    const max = Math.min(s.length, opener.length - 1)
    for (let len = max; len > 0; len--) {
      if (opener.startsWith(s.slice(s.length - len))) {
        longest = Math.max(longest, len)
        break
      }
    }
  }
  return longest
}

export function findXmlToolCallOpener(text: string, allowHy3: boolean): number {
  const openers = allowHy3 ? XML_TOOL_CALL_OPENERS : [XML_TOOL_CALL_OPEN]
  return openers.reduce((first, opener) => {
    const index = text.indexOf(opener)
    return index === -1 ? first : first === -1 ? index : Math.min(first, index)
  }, -1)
}

function isJsonText(raw: string): boolean {
  try {
    JSON.parse(raw)
    return true
  } catch {
    return false
  }
}

/**
 * Locates the JSON envelope (dialect C) of the body starting at `bodyStart`:
 * the first `{` before the closing tag, with no dialect A/B markup before it,
 * starting a valid JSON object. A label or Markdown fence may surround the
 * object (`json\n{…}`, ```` ```json\n{…}\n``` ````). The body ends at the first
 * closing tag after the object, or at the end of the text.
 */
function findJsonEnvelopeBody(
  text: string,
  bodyStart: number,
): { json: [number, number]; bodyEnd: number; end: number } | null {
  const firstClose = text.indexOf(XML_TOOL_CALL_CLOSE, bodyStart)
  const jsonStart = text.indexOf('{', bodyStart)
  if (jsonStart === -1 || (firstClose !== -1 && jsonStart > firstClose)) return null
  const lead = text.slice(bodyStart, jsonStart)
  if (XML_FUNCTION_NAME_RE.test(lead) || lead.includes(XML_ARG_KEY_OPEN)) return null
  const json = extractBalancedJson(text, jsonStart)
  if (!json || !isJsonText(json)) return null
  const jsonEnd = jsonStart + json.length
  const closeIndex = text.indexOf(XML_TOOL_CALL_CLOSE, jsonEnd)
  return closeIndex === -1
    ? { json: [jsonStart, jsonEnd], bodyEnd: text.length, end: text.length }
    : { json: [jsonStart, jsonEnd], bodyEnd: closeIndex, end: closeIndex + XML_TOOL_CALL_CLOSE.length }
}

// A placeholder such as {"name": ...} can be balanced without being JSON.
// Mask quoted strings only within the object, preserving all tag offsets.
function unparsedJsonBody(body: string) {
  const start = body.indexOf('{')
  if (start === -1) return
  const lead = body.slice(0, start)
  if (
    XML_TOOL_CALL_TAG_RE.test(lead) ||
    XML_FUNCTION_NAME_RE.test(lead) ||
    lead.includes(XML_ARG_KEY_OPEN)
  ) return
  const object = extractBalancedJson(body, start)
  const end = object ? start + object.length : undefined
  const quoted = /"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)/g
  const masked = body.slice(start, end).replace(quoted, s => ' '.repeat(s.length))
  return { markup: lead + masked + body.slice(end ?? body.length), end }
}

/** Exclude JSON data when checking a tool block for reasoning markup. */
export function xmlToolCallBlockMarkup(block: string, isMention = false): string {
  if (!block.startsWith(XML_TOOL_CALL_OPEN)) return block
  const envelope = findJsonEnvelopeBody(block, XML_TOOL_CALL_OPEN.length)
  if (!envelope && isMention && !block.endsWith(XML_TOOL_CALL_CLOSE)) {
    const body = unparsedJsonBody(block.slice(XML_TOOL_CALL_OPEN.length))
    if (body) return XML_TOOL_CALL_OPEN + body.markup
  }
  if (envelope?.end !== block.length) return block
  return block.slice(0, envelope.json[0]) + block.slice(envelope.json[1])
}

// A stream holds everything after the first possible opener. A bare mention
// must not claim the rest of the stream or the closing tag of a later call.
function isLiteralOpener(rest: string): boolean {
  const next = XML_TOOL_CALL_TAG_RE.exec(rest)
  if (next?.[0] === XML_TOOL_CALL_CLOSE) return false

  // Only consider the text before the next opener or reasoning close.
  const prefix = rest.slice(0, next?.index)
  const body = prefix.slice(0, CLOSE_TAG_RE.exec(prefix)?.index)
  // Once a body starts, later tags may be argument data. Keep truncated
  // objects and JSON after a label or Markdown fence opaque too.
  const hasObject = /^\s*\{|\{\s*["}]/.test(body)
  return !hasObject && !XML_FUNCTION_NAME_RE.test(body) && !body.includes(XML_ARG_KEY_OPEN)
}

// A JSON example without its own closing tag must not absorb the reasoning
// close or borrow the closing tag of a later call. Keep the example opaque,
// including tag-like text in a complete or truncated JSON string.
function heldJsonMentionEnd(
  text: string,
  bodyStart: number,
  envelope: ReturnType<typeof findJsonEnvelopeBody>,
  insideReasoning: boolean,
): number | undefined {
  const from = envelope?.json[1] ?? bodyStart
  const rest = text.slice(from)
  const unparsed = envelope ? undefined : unparsedJsonBody(rest)
  const markup = envelope ? rest : unparsed?.markup
  if (markup === undefined) return
  const next = XML_TOOL_CALL_TAG_RE.exec(markup)
  if (next?.[0] === XML_TOOL_CALL_CLOSE) return
  const close = insideReasoning && CLOSE_TAG_RE.exec(markup)
  if (close) {
    // A second opener may precede the reasoning close. Leave both delimiters
    // for the scanner instead of absorbing the rest of the reply.
    return from + Math.min(close.index, next?.index ?? close.index)
  }

  // A visible, balanced example cannot borrow a later call's closer.
  // End at the object so any intervening reasoning is filtered as prose.
  if (!next) return
  if (envelope) {
    const object = JSON.parse(text.slice(...envelope.json)) as { name?: unknown }
    return typeof object.name === 'string' ? undefined : from
  }
  if (unparsed?.end !== undefined && unparsed.end <= next.index) return from + unparsed.end
}

export type HeldXmlContext = {
  insideReasoning: boolean
  hiddenBlocks?: Array<[number, number]>
}

/**
 * Finds standard `<tool_call>` blocks. A JSON-envelope body (dialect C) is
 * bounded by its balanced JSON object, so a `</tool_call>` inside a JSON string
 * is data and cannot end the block early. Other bodies end at the first closing
 * tag. Missing closing tags run to the end of the text, except for unpaired
 * mentions before a reasoning close or another opener in a held stream.
 */
function findStandardXmlToolCallBlocks(
  text: string,
  held?: HeldXmlContext,
): Array<{ range: [number, number]; inner: string; json?: string }> {
  const blocks: Array<{ range: [number, number]; inner: string; json?: string }> = []
  const reasoning = held && createThinkTagFilter(held.insideReasoning)
  let position = 0
  let start = text.indexOf(XML_TOOL_CALL_OPEN)
  while (start !== -1) {
    const bodyStart = start + XML_TOOL_CALL_OPEN.length
    if (held && isLiteralOpener(text.slice(bodyStart))) {
      start = text.indexOf(XML_TOOL_CALL_OPEN, bodyStart)
      continue
    }
    const envelope = findJsonEnvelopeBody(text, bodyStart)
    // Only a mention inside reasoning can end at a reasoning close. Scan
    // the intervening prose, skipping earlier blocks and their quoted tags.
    reasoning?.feed(text.slice(position, bodyStart))
    const mentionEnd = reasoning
      ? heldJsonMentionEnd(text, bodyStart, envelope, reasoning.isInsideBlock())
      : undefined
    let end: number
    if (mentionEnd !== undefined) {
      end = mentionEnd
      blocks.push({ range: [start, end], inner: '' })
    } else if (envelope) {
      end = envelope.end
      blocks.push({
        range: [start, end],
        inner: text.slice(bodyStart, envelope.bodyEnd),
        json: text.slice(envelope.json[0], envelope.json[1]),
      })
    } else {
      const closeIndex = text.indexOf(XML_TOOL_CALL_CLOSE, bodyStart)
      const bodyEnd = closeIndex === -1 ? text.length : closeIndex
      end = closeIndex === -1 ? text.length : closeIndex + XML_TOOL_CALL_CLOSE.length
      blocks.push({ range: [start, end], inner: text.slice(bodyStart, bodyEnd) })
    }
    position = end
    start = text.indexOf(XML_TOOL_CALL_OPEN, end)
  }
  return blocks
}

/**
 * Ranges of every tool-call block in `text`, whether or not it parses as a
 * call, in source order. HY3 wrappers come before the blocks they contain.
 */
export function findXmlToolCallBlockRanges(
  text: string,
  allowHy3 = false,
  held?: HeldXmlContext,
): Array<[number, number]> {
  const ranges = findStandardXmlToolCallBlocks(text, held).map(block => block.range)
  if (allowHy3) {
    for (const blockRe of [HY3_TOOL_CALLS_BLOCK_RE, HY3_TOOL_CALL_BLOCK_RE]) {
      for (const block of text.matchAll(blockRe)) {
        ranges.push([block.index!, block.index! + block[0].length])
      }
    }
  }
  return ranges.sort((left, right) => left[0] - right[0] || right[1] - left[1])
}

/**
 * Parse XML / HY3 tool-call markup from assistant text.
 * Callers must inject the session sequencer so XML and raw-text fallbacks
 * share one id space (see openaiShim façade `nextTextToolCallSequence`).
 */
function parseStandardXmlToolCallInner(inner: string, envelopeJson?: string): {
  name?: string
  args: Record<string, unknown>
} {
  let name: string | undefined
  const args: Record<string, unknown> = {}

  const trimmedInner = inner.trim()
  // A JSON envelope (dialect C) owns the block: XML-looking text inside its
  // argument strings is data, not dialect A/B markup.
  const isJsonEnvelope = envelopeJson !== undefined
  const fnMatch = isJsonEnvelope ? null : inner.match(XML_FUNCTION_NAME_RE)
  if (fnMatch) {
    // Dialect A: <function=NAME><parameter=KEY>VALUE</parameter>…
    name = fnMatch[1]
    for (const p of inner.matchAll(XML_PARAMETER_RE)) {
      const key = p[1]
      if (key) args[key] = coerceXmlToolValue(p[2] ?? '')
    }
  } else {
    const argPairs = [...inner.matchAll(XML_ARG_PAIR_RE)]
    if (argPairs.length > 0 && !isJsonEnvelope && !trimmedInner.startsWith('{')) {
      // Dialect B: leading token is the function name, then arg_key/arg_value.
      const nameTok = trimmedInner.split(/[\n<]/, 1)[0]?.trim()
      if (nameTok) name = nameTok
      for (const p of argPairs) {
        const key = (p[1] ?? '').trim()
        if (key) args[key] = coerceXmlToolValue(p[2] ?? '')
      }
    } else if (isJsonEnvelope) {
      // Dialect C: the JSON tool-call object located by findJsonEnvelopeBody.
      const obj = JSON.parse(envelopeJson) as Record<string, unknown>
      if (typeof obj['name'] === 'string') {
        name = obj['name'] as string
        const rawArgs = obj['arguments']
        if (typeof rawArgs === 'string') {
          try {
            Object.assign(args, JSON.parse(rawArgs))
          } catch {}
        } else if (rawArgs && typeof rawArgs === 'object') {
          Object.assign(args, rawArgs as Record<string, unknown>)
        }
      }
    }
  }

  return { name, args }
}

export function parseXmlToolCalls(
  text: string,
  allowHy3: boolean,
  nextSequence: () => number,
  held?: HeldXmlContext,
): {
  calls: ParsedXmlToolCall[]
  toolCallRanges: Array<[number, number]>
} {
  const results: ParsedXmlToolCall[] = []
  const seen = new Set<string>()
  const ranges: Array<[number, number]> = []

  const addCall = (name: string, args: Record<string, unknown>) => {
    const dedupKey = `${name}:${JSON.stringify(args)}`
    if (seen.has(dedupKey)) return
    seen.add(dedupKey)
    results.push({ id: `xml_tc_${nextSequence()}`, name, arguments: args })
  }

  type RangeTaggedCandidate = {
    range: [number, number]
    name: string
    args: Record<string, unknown>
    coveredByWrapper: boolean
  }

  const hy3Blocks = allowHy3
    ? [...text.matchAll(HY3_TOOL_CALL_BLOCK_RE)].map(block => ({
      range: [block.index!, block.index! + block[0].length] as [number, number],
      parsed: parseHy3ToolCallInner(block[1] ?? ''),
    }))
    : []
  const hy3WrapperRanges = allowHy3
    ? [...text.matchAll(HY3_TOOL_CALLS_BLOCK_RE)]
      .filter(wrapper => {
        const range: [number, number] = [
          wrapper.index!,
          wrapper.index! + wrapper[0].length,
        ]
        return hy3Blocks.some(
          block => block.parsed.name && range[0] <= block.range[0] && block.range[1] <= range[1],
        )
      })
      .map(wrapper => [
        wrapper.index!,
        wrapper.index! + wrapper[0].length,
      ] as [number, number])
    : []

  const candidates: RangeTaggedCandidate[] = []

  for (const block of hy3Blocks) {
    const { name, args } = block.parsed
    if (!name) continue
    const range = block.range
    candidates.push({
      range,
      name,
      args,
      coveredByWrapper: hy3WrapperRanges.some(
        wrapper => wrapper[0] <= range[0] && range[1] <= wrapper[1],
      ),
    })
  }

  for (const { range, inner, json } of findStandardXmlToolCallBlocks(text, held)) {
    const { name, args } = parseStandardXmlToolCallInner(inner, json)
    if (!name) continue
    candidates.push({
      range,
      name,
      args,
      coveredByWrapper: false,
    })
  }

  // Preserve provider source order across HY3 and standard XML dialects so
  // multi-tool turns execute (and mint xml_tc_* IDs) in markup order.
  candidates.sort((left, right) => left.range[0] - right.range[0])

  for (const candidate of candidates) {
    // Exclude hidden occurrences before deduplication and ID assignment.
    // Keep their ranges for prose filtering, including nested HY3 calls.
    const hidden = held?.hiddenBlocks?.some(
      ([start, end]) => start <= candidate.range[0] && candidate.range[1] <= end,
    )
    if (!hidden) addCall(candidate.name, candidate.args)
    if (!candidate.coveredByWrapper) {
      ranges.push(candidate.range)
    }
  }

  ranges.push(...hy3WrapperRanges)
  ranges.sort((left, right) => left[0] - right[0])

  return { calls: results, toolCallRanges: ranges }
}
