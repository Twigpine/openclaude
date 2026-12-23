/**
 * Think-tag sanitizer for reasoning content leaks.
 *
 * Some OpenAI-compatible reasoning models (MiniMax M2.7, GLM-4.5/5, DeepSeek, Kimi K2,
 * self-hosted vLLM builds) emit chain-of-thought inline inside the `content` field using
 * XML-like tags instead of the separate `reasoning_content` channel. Example:
 *
 *   <think>the user wants foo, let me check bar</think>Here is the answer: ...
 *
 * This module strips those blocks structurally (tag-based), independent of English
 * phrasings. Three layers:
 *
 *   1. `createThinkTagFilter()` — streaming state machine. Feeds deltas, emits only
 *      the visible (non-reasoning) portion, and buffers partial tags across chunk
 *      boundaries so `</th` + `ink>` still parses correctly.
 *
 *   2. `stripThinkTags()` — whole-text cleanup. Removes closed pairs, unterminated
 *      opens at block boundaries, and orphan open/close tags. Used for non-streaming
 *      responses and as a safety net after stream close.
 *
 *   3. Flush discards buffered partial tags at stream end (false-negative bias —
 *      prefer losing a partial reasoning fragment over leaking it).
 */

const TAG_NAMES = [
  'think',
  'thinking',
  'reasoning',
  'thought',
  'reasoning_scratchpad',
] as const

const TAG_ALT = TAG_NAMES.join('|')

const OPEN_TAG_RE = new RegExp(`<\\s*(?:${TAG_ALT})\\b[^>]*>`, 'i')
const CLOSE_TAG_RE = new RegExp(`<\\s*/\\s*(?:${TAG_ALT})\\s*>`, 'i')

const ANY_TAG_RE_G = new RegExp(`${OPEN_TAG_RE.source}|${CLOSE_TAG_RE.source}`, 'gi')

const CLOSED_PAIR_RE_G = new RegExp(
  `<\\s*(${TAG_ALT})\\b[^>]*>[\\s\\S]*?<\\s*/\\s*\\1\\s*>`,
  'gi',
)
const UNTERMINATED_OPEN_RE = new RegExp(
  `(?:^|\\n)[ \\t]*<\\s*(?:${TAG_ALT})\\b[^>]*>[\\s\\S]*$`,
  'i',
)
const ORPHAN_TAG_RE_G = new RegExp(
  `<\\s*/?\\s*(?:${TAG_ALT})\\b[^>]*>\\s*`,
  'gi',
)

// Held text that may be an unfinished named tag, unlike a literal '<' or '</'.
const NAMED_TAG_PREFIX_RE = /^<\s*\/?\s*[a-zA-Z_]/

const MAX_PARTIAL_TAG = 64

/**
 * Remove reasoning/thinking blocks from a complete text body.
 *
 * Handles:
 *   - Closed pairs: <think>...</think> (lazy match, anywhere in text)
 *   - Unterminated open tags at a block boundary: strips from the tag to end of string
 *   - Orphan open or close tags (no matching partner)
 *
 * False-negative bias: prefers leaving a few tag characters in rare edge cases over
 * stripping legitimate content.
 */
export function stripThinkTags(text: string): string {
  if (!text) return text
  let out = text
  out = out.replace(CLOSED_PAIR_RE_G, '')
  out = out.replace(UNTERMINATED_OPEN_RE, '')
  out = out.replace(ORPHAN_TAG_RE_G, '')
  return out
}

export interface ThinkTagFilter {
  clone(): ThinkTagFilter
  feed(chunk: string): string
  flush(): string
  flushLiteral(): string
  takeHeld(): string
  shownPrefix(): string
  isInsideBlock(): boolean
}

/** Start of an unfinished tag at the end of the text, or -1. */
function findPartialTagStart(s: string): number {
  const lastLt = s.lastIndexOf('<')
  if (lastLt === -1) return -1
  if (s.indexOf('>', lastLt) !== -1) return -1
  const tail = s.slice(lastLt)
  if (tail.length > MAX_PARTIAL_TAG) return -1

  const m = /^<\s*\/?\s*([a-zA-Z_]\w*)?\s*$/.exec(tail)
  if (!m) return -1
  const partialName = (m[1] ?? '').toLowerCase()
  if (!partialName) return lastLt
  if (TAG_NAMES.some(name => name.startsWith(partialName))) return lastLt
  return -1
}

/**
 * Streaming state machine. Feed deltas, emits visible (non-reasoning) text.
 * Handles tags split across chunk boundaries by holding back a short tail buffer
 * whenever the current buffer ends with what looks like a partial tag.
 */
export function createThinkTagFilter(): ThinkTagFilter {
  return makeFilter(false, '', 0)
}

function makeFilter(inside: boolean, buffer: string, shown: number): ThinkTagFilter {
  // `shown` is the length of the prefix that flushLiteral() has already shown.
  // Removes the buffer up to `end` and returns the part not shown yet.
  function take(end: number): string {
    const text = buffer.slice(shown, end)
    buffer = buffer.slice(end)
    if (end > 0) shown = 0
    return text
  }

  function feed(chunk: string): string {
    if (!chunk) return ''
    buffer += chunk
    let out = ''

    while (buffer.length > 0) {
      if (!inside) {
        const open = OPEN_TAG_RE.exec(buffer)
        if (open) {
          out += take(open.index)
          buffer = buffer.slice(open[0].length)
          shown = 0
          inside = true
          continue
        }

        const partialStart = findPartialTagStart(buffer)
        out += take(partialStart === -1 ? buffer.length : partialStart)
        return out
      }

      const close = CLOSE_TAG_RE.exec(buffer)
      if (close) {
        buffer = buffer.slice(close.index + close[0].length)
        inside = false
        continue
      }

      const partialStart = findPartialTagStart(buffer)
      if (partialStart === -1) {
        buffer = ''
      } else {
        buffer = buffer.slice(partialStart)
      }
      return out
    }

    return out
  }

  function flush(): string {
    const hidden = inside || NAMED_TAG_PREFIX_RE.test(buffer)
    const held = take(buffer.length)
    inside = false
    return hidden ? '' : held
  }

  // Shows held text such as '<' now, but remembers it: a later chunk can still
  // complete the tag. Unfinished named tags and open blocks stay hidden.
  function flushLiteral(): string {
    if (inside || NAMED_TAG_PREFIX_RE.test(buffer)) return ''
    const held = buffer.slice(shown)
    shown = buffer.length
    return held
  }

  // Hands back text held as a possible tag so it can be fed again later. The
  // part that was already shown stays, because it may be the start of the tag.
  function takeHeld(): string {
    if (inside) return ''
    const held = buffer.slice(shown)
    buffer = buffer.slice(0, shown)
    return held
  }

  return {
    clone: () => makeFilter(inside, buffer, shown),
    feed,
    flush,
    flushLiteral,
    takeHeld,
    shownPrefix: () => buffer.slice(0, shown),
    isInsideBlock: () => inside,
  }
}

/** Reply text in arrival order. Content and refusals are separate channels. */
export type ReplySegment = { refusal: boolean; text: string }
export type CompleteReplySegment = ReplySegment & { isLast: boolean }

/**
 * A refusal can arrive in the middle of a reasoning tag or a tool call. Moves
 * the rest of that tag or call in front of whatever interrupted it, so each
 * segment can be read on its own. `isLast` marks the end of a channel's text.
 * `shownRefusal` is refusal text already shown that may start a tag.
 */
export function completeSplitSegments(
  segments: ReplySegment[],
  findToolCalls: (content: string) => Array<[number, number]> = () => [],
  shownRefusal = '',
): CompleteReplySegment[] {
  const readChannel = (refusal: boolean) => {
    const before = refusal ? shownRefusal : ''
    const text = segments
      .filter(segment => segment.refusal === refusal)
      .reduce((joined, segment) => joined + segment.text, before)
    const ranges = [...text.matchAll(ANY_TAG_RE_G)].map(
      (tag): [number, number] => [tag.index, tag.index + tag[0].length],
    )
    const unfinishedTag = findPartialTagStart(text)
    if (unfinishedTag !== -1) ranges.push([unfinishedTag, text.length])
    if (!refusal) ranges.push(...findToolCalls(text))
    ranges.sort((left, right) => left[0] - right[0])
    return { text, ranges, arrived: before.length, taken: before.length }
  }
  const content = readChannel(false)
  const refusals = readChannel(true)

  return segments
    .map(segment => {
      const channel = segment.refusal ? refusals : content
      channel.arrived += segment.text.length
      const start = channel.taken
      let end = Math.max(start, channel.arrived)
      for (const [rangeStart, rangeEnd] of channel.ranges) {
        if (rangeStart < end && end < rangeEnd) end = rangeEnd
      }
      channel.taken = end
      return {
        refusal: segment.refusal,
        text: channel.text.slice(start, end),
        isLast: end === channel.text.length,
      }
    })
    .filter(segment => segment.text)
}

/** Visible text of a complete segment, including a literal tail such as '<'. */
export function filterSegment(
  filter: ThinkTagFilter,
  { text, isLast }: Pick<CompleteReplySegment, 'text' | 'isLast'>,
): string {
  return filter.feed(text) + (isLast ? filter.flushLiteral() : filter.takeHeld())
}
