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
  feed(chunk: string): string
  flush(): string
  flushLiteral(): string
  takeHeld(): string
  isInsideBlock(): boolean
}

/**
 * Streaming state machine. Feed deltas, emits visible (non-reasoning) text.
 * Handles tags split across chunk boundaries by holding back a short tail buffer
 * whenever the current buffer ends with what looks like a partial tag.
 */
export function createThinkTagFilter(): ThinkTagFilter {
  let inside = false
  let buffer = ''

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

  function feed(chunk: string): string {
    if (!chunk) return ''
    buffer += chunk
    let out = ''

    while (buffer.length > 0) {
      if (!inside) {
        const open = OPEN_TAG_RE.exec(buffer)
        if (open) {
          out += buffer.slice(0, open.index)
          buffer = buffer.slice(open.index + open[0].length)
          inside = true
          continue
        }

        const partialStart = findPartialTagStart(buffer)
        if (partialStart === -1) {
          out += buffer
          buffer = ''
        } else {
          out += buffer.slice(0, partialStart)
          buffer = buffer.slice(partialStart)
        }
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
    const held = buffer
    const wasInside = inside
    buffer = ''
    inside = false

    if (wasInside) return ''
    if (!held) return ''

    if (NAMED_TAG_PREFIX_RE.test(held)) return ''
    return held
  }

  // Releases held literal text but keeps an unfinished named tag or open block.
  function flushLiteral(): string {
    return NAMED_TAG_PREFIX_RE.test(buffer) ? '' : takeHeld()
  }

  // Hands back visible text held as a possible tag so it can be fed again later.
  function takeHeld(): string {
    if (inside) return ''
    const held = buffer
    buffer = ''
    return held
  }

  return { feed, flush, flushLiteral, takeHeld, isInsideBlock: () => inside }
}

/** Reply text in arrival order. Content and refusals are separate channels. */
export type ReplySegment = { refusal: boolean; text: string }
export type CompleteReplySegment = ReplySegment & { isLast: boolean }

/**
 * A refusal can arrive in the middle of a reasoning tag or a tool call. Moves
 * the rest of that tag or call in front of whatever interrupted it, so each
 * segment can be read on its own. `isLast` marks the end of a channel's text.
 */
export function completeSplitSegments(
  segments: ReplySegment[],
  findToolCalls: (content: string) => Array<[number, number]> = () => [],
): CompleteReplySegment[] {
  const readChannel = (refusal: boolean) => {
    const text = segments
      .filter(segment => segment.refusal === refusal)
      .map(segment => segment.text)
      .join('')
    const ranges = [...text.matchAll(ANY_TAG_RE_G)].map(
      (tag): [number, number] => [tag.index, tag.index + tag[0].length],
    )
    if (!refusal) ranges.push(...findToolCalls(text))
    ranges.sort((left, right) => left[0] - right[0])
    return { text, ranges, arrived: 0, taken: 0 }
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
  const visible = filter.feed(text)
  if (filter.isInsideBlock()) return visible
  return visible + (isLast ? filter.flush() : filter.takeHeld())
}
