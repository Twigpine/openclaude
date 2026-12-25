import { getSessionId, onSessionSwitch } from '../bootstrap/state.js'
import type { StatusLineCommandInput } from '../types/statusLine.js'
import type { handleMessageFromStream } from './messages.js'

type ResponseProgress = NonNullable<StatusLineCommandInput['response']>

// Same estimate as the spinner's token counter.
const CHARS_PER_TOKEN = 4
// A reply that arrives in one burst has no meaningful speed.
const MIN_SPEED_WINDOW_MS = 100

/**
 * Timing of the main conversation's model request, current or last. Subagents
 * and side requests (titles, summaries) are not part of it.
 *
 * `queryId` is the query that sends the request. An interrupted query can still
 * deliver events or clean up after the next one has started; those are ignored.
 */
export class ResponseProgressTracker {
  private startedAt: number | undefined
  private firstTokenAt: number | undefined
  private lastTokenAt: number | undefined
  private endedAt: number | undefined
  private chars = 0
  private queryId: number | undefined
  private sessionId: string | undefined
  private stopWatchingSession: (() => void) | undefined
  private readonly finishListeners = new Set<() => void>()

  constructor(private readonly now: () => number = Date.now) {}

  /** Call right before the request goes out, not for a query already cancelled. */
  start(queryId: number): void {
    this.queryId = queryId
    this.sessionId = getSessionId()
    this.startedAt = this.now()
    this.endedAt = undefined
    this.clearTokens()
    // The session check in get() is not enough when /resume returns here later.
    this.stopWatchingSession?.()
    this.stopWatchingSession = onSessionSwitch(() => {
      this.startedAt = undefined
    })
  }

  /** Calls back whenever a request ends. Returns the unsubscribe function. */
  onFinish(listener: () => void): () => void {
    this.finishListeners.add(listener)
    return () => {
      this.finishListeners.delete(listener)
    }
  }

  onEvent(
    message: Parameters<typeof handleMessageFromStream>[0],
    queryId: number,
  ): void {
    if (!this.isRunning(queryId)) return

    if (message.type === 'assistant') {
      // Streamed messages arrive before their stop reason. One that already
      // has it is a whole answer: the non-streaming fallback or an API error.
      if (message.message.stop_reason !== null) {
        this.clearTokens()
        this.finish(queryId)
      }
      return
    }
    if (message.type !== 'stream_event') return

    switch (message.event.type) {
      case 'message_start':
        // Not the first token: OpenAI-compatible streams send this as soon as
        // the response headers arrive. After a retry it drops the old tokens.
        this.clearTokens()
        return
      case 'content_block_delta': {
        const delta = message.event.delta
        const text =
          delta.type === 'text_delta'
            ? delta.text
            : delta.type === 'thinking_delta'
              ? delta.thinking
              : delta.type === 'input_json_delta'
                ? delta.partial_json
                : ''
        if (!text) return
        this.lastTokenAt = this.now()
        this.firstTokenAt ??= this.lastTokenAt
        this.chars += text.length
        return
      }
      case 'message_stop':
        this.finish(queryId)
        return
    }
  }

  /** Ends the current request, also when it was interrupted. */
  finish(queryId: number): void {
    if (!this.isRunning(queryId)) return
    this.endedAt = this.now()
    for (const listener of this.finishListeners) listener()
  }

  /** Undefined until the session's first request, also after /clear or /resume. */
  get(): ResponseProgress | undefined {
    if (
      this.startedAt === undefined ||
      this.sessionId !== getSessionId()
    ) {
      return undefined
    }
    const ended = this.endedAt !== undefined
    const end = this.endedAt ?? this.now()
    const tokens = Math.round(this.chars / CHARS_PER_TOKEN)
    const decodeMs =
      this.firstTokenAt === undefined
        ? 0
        : (ended ? this.lastTokenAt! : end) - this.firstTokenAt
    return {
      state: ended
        ? 'idle'
        : this.firstTokenAt === undefined
          ? 'waiting'
          : 'streaming',
      elapsed_ms: end - this.startedAt,
      time_to_first_token_ms:
        this.firstTokenAt === undefined
          ? null
          : this.firstTokenAt - this.startedAt,
      estimated_output_tokens: tokens,
      estimated_tokens_per_second:
        decodeMs < MIN_SPEED_WINDOW_MS
          ? null
          : Math.round((tokens / decodeMs) * 10_000) / 10,
    }
  }

  private isRunning(queryId: number): boolean {
    return (
      this.startedAt !== undefined &&
      this.endedAt === undefined &&
      this.queryId === queryId
    )
  }

  private clearTokens(): void {
    this.firstTokenAt = undefined
    this.lastTokenAt = undefined
    this.chars = 0
  }
}

export const mainResponseProgress = new ResponseProgressTracker()
