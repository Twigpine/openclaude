import { describe, expect, test } from 'bun:test'
import { Stream } from '../stream.js'

describe('Stream producer errors', () => {
  test('delivers queued progress before a tool failure, even after cleanup', async () => {
    const stream = new Stream<string>()
    const failure = new Error('tool failed')
    stream.enqueue('started')
    stream.enqueue('working')

    // Tool execution reports its rejection and then calls done() in finally.
    // Both can happen while the consumer is processing a progress update.
    expect(await stream.next()).toEqual({ done: false, value: 'started' })
    stream.error(failure)
    stream.done()

    expect(await stream.next()).toEqual({ done: false, value: 'working' })
    await expect(stream.next()).rejects.toBe(failure)
    expect((await stream.next()).done).toBe(true)
  })

  test('rejects an outstanding read only once', async () => {
    const stream = new Stream<string>()
    const read = stream.next()
    const failure = new Error('tool failed')
    stream.error(failure)
    stream.done()

    await expect(read).rejects.toBe(failure)
    expect((await stream.next()).done).toBe(true)
  })

  test('preserves a falsy rejection reason until the next read', async () => {
    const stream = new Stream<string>()
    stream.error(undefined)
    stream.done()
    await expect(stream.next()).rejects.toBeUndefined()
    expect((await stream.next()).done).toBe(true)
  })

  test('normal completion drains buffered values without rejecting', async () => {
    const stream = new Stream<string>()
    stream.enqueue('result')
    stream.done()
    expect(await stream.next()).toEqual({ done: false, value: 'result' })
    expect((await stream.next()).done).toBe(true)
  })
})
