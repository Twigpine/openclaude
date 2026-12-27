import { beforeEach, describe, expect, test } from 'bun:test'

import { ResponseProgressTracker } from '../responseProgress.js'

type Event = Parameters<ResponseProgressTracker['onEvent']>[0]

const stream = (event: object) => ({ type: 'stream_event', event }) as Event
const messageStart = stream({ type: 'message_start', message: {} })
const messageStop = stream({ type: 'message_stop' })
const delta = (fields: object) =>
  stream({ type: 'content_block_delta', index: 0, delta: fields })
const text = (length: number) =>
  delta({ type: 'text_delta', text: 'x'.repeat(length) })
const assistant = (stop_reason: string | null) =>
  ({ type: 'assistant', message: { content: [], stop_reason } }) as unknown as Event

describe('ResponseProgressTracker', () => {
  let now = 0
  let tracker: ResponseProgressTracker
  const startAt = (time: number, queryId = 1) => {
    now = time
    tracker.start(queryId)
  }
  const at = (time: number, event: Event, queryId = 1) => {
    now = time
    tracker.onEvent(event, queryId)
  }

  beforeEach(() => {
    now = 0
    tracker = new ResponseProgressTracker(() => now)
  })

  test('reports nothing before the first request', () => {
    at(5, text(4))
    tracker.finish(1)
    expect(tracker.get()).toBeUndefined()
  })

  test('waits until the first output, not until the stream opens', () => {
    startAt(1000)
    at(1200, messageStart)
    now = 46_000
    expect(tracker.get()).toEqual({
      state: 'waiting',
      elapsed_ms: 45_000,
      time_to_first_token_ms: null,
      estimated_output_tokens: 0,
      estimated_tokens_per_second: null,
    })
  })

  test('counts text, thinking and tool input while streaming', () => {
    startAt(0)
    at(0, messageStart)
    at(3000, delta({ type: 'thinking_delta', thinking: 'x'.repeat(40) }))
    at(3500, delta({ type: 'signature_delta', signature: 'x'.repeat(400) }))
    at(4000, text(40))
    at(4500, delta({ type: 'input_json_delta', partial_json: 'x'.repeat(80) }))
    now = 5000
    expect(tracker.get()).toEqual({
      state: 'streaming',
      elapsed_ms: 5000,
      time_to_first_token_ms: 3000,
      estimated_output_tokens: 40,
      estimated_tokens_per_second: 20,
    })
  })

  test('keeps the last response while idle, until the next request', () => {
    startAt(0)
    at(1000, text(40))
    at(2000, text(40))
    at(2500, assistant(null))
    expect(tracker.get()?.state).toBe('streaming')
    at(2600, messageStop)
    now = 60_000
    tracker.finish(1)
    expect(tracker.get()).toEqual({
      state: 'idle',
      elapsed_ms: 2600,
      time_to_first_token_ms: 1000,
      estimated_output_tokens: 20,
      estimated_tokens_per_second: 20,
    })
    startAt(61_000)
    expect(tracker.get()).toMatchObject({
      state: 'waiting',
      elapsed_ms: 0,
      estimated_output_tokens: 0,
    })
  })

  test('starts counting again when the stream is retried', () => {
    startAt(0)
    at(1000, text(400))
    at(5000, messageStart)
    expect(tracker.get()).toMatchObject({
      state: 'waiting',
      elapsed_ms: 5000,
      estimated_output_tokens: 0,
    })
  })

  test('has no speed for an answer that replaced a broken stream', () => {
    startAt(0)
    at(1000, text(400))
    at(9000, assistant('end_turn'))
    expect(tracker.get()).toEqual({
      state: 'idle',
      elapsed_ms: 9000,
      time_to_first_token_ms: null,
      estimated_output_tokens: 0,
      estimated_tokens_per_second: null,
    })
  })

  test('stops when the request is interrupted', () => {
    startAt(0)
    at(1000, text(4))
    now = 3000
    tracker.finish(1)
    now = 9000
    expect(tracker.get()).toMatchObject({ state: 'idle', elapsed_ms: 3000 })
  })

  test('announces the end of each request once', () => {
    let ends = 0
    const unsubscribe = tracker.onFinish(() => ends++)
    tracker.finish(1)
    expect(ends).toBe(0)
    startAt(0)
    at(1000, text(4))
    at(2000, messageStop)
    tracker.finish(1)
    expect(ends).toBe(1)
    startAt(3000)
    tracker.finish(1)
    expect(ends).toBe(2)
    unsubscribe()
    startAt(4000)
    tracker.finish(1)
    expect(ends).toBe(2)
  })

  test('ignores an interrupted query that ends after the next one started', () => {
    startAt(0)
    startAt(1000, 2)
    at(1100, text(400))
    at(1200, messageStop)
    tracker.finish(1)
    now = 1500
    expect(tracker.get()).toMatchObject({
      state: 'waiting',
      elapsed_ms: 500,
      estimated_output_tokens: 0,
    })
    at(2000, text(4), 2)
    expect(tracker.get()?.state).toBe('streaming')
  })

  test('has no speed when the whole reply arrives at once', () => {
    startAt(0)
    at(1000, text(4000))
    at(1010, messageStop)
    expect(tracker.get()?.estimated_tokens_per_second).toBeNull()
  })
})
