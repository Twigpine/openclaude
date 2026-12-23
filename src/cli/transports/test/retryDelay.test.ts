import { afterEach, describe, expect, jest, test } from 'bun:test'
import { SerialBatchEventUploader } from '../SerialBatchEventUploader.js'
import { WorkerStateUploader } from '../WorkerStateUploader.js'

afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
})

describe('transport retry delays', () => {
  test('WorkerStateUploader applies exponential delay and jitter after a failed send', async () => {
    jest.useFakeTimers()
    jest.spyOn(Math, 'random').mockReturnValue(0.5)
    const send = jest.fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
    const uploader = new WorkerStateUploader({
      send,
      baseDelayMs: 100,
      maxDelayMs: 250,
      jitterMs: 20,
    })

    uploader.enqueue({ worker_status: 'starting' })
    await Promise.resolve()
    expect(send).toHaveBeenCalledTimes(1)

    jest.advanceTimersByTime(109)
    await Promise.resolve()
    expect(send).toHaveBeenCalledTimes(1)

    jest.advanceTimersByTime(1)
    await Promise.resolve()
    await Promise.resolve()
    expect(send).toHaveBeenCalledTimes(2)
    uploader.close()
  })

  test('SerialBatchEventUploader applies exponential delay and jitter after a failed send', async () => {
    jest.useFakeTimers()
    jest.spyOn(Math, 'random').mockReturnValue(0.5)
    const send = jest.fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValueOnce(undefined)
    const uploader = new SerialBatchEventUploader({
      send,
      maxBatchSize: 1,
      maxQueueSize: 10,
      baseDelayMs: 100,
      maxDelayMs: 250,
      jitterMs: 20,
    })

    await uploader.enqueue({ event: 'test' })
    const flushed = uploader.flush()
    await Promise.resolve()
    expect(send).toHaveBeenCalledTimes(1)

    jest.advanceTimersByTime(109)
    await Promise.resolve()
    expect(send).toHaveBeenCalledTimes(1)

    jest.advanceTimersByTime(1)
    await Promise.resolve()
    await Promise.resolve()
    await expect(flushed).resolves.toBeUndefined()
    expect(send).toHaveBeenCalledTimes(2)
  })
})
