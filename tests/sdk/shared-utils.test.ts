import { afterEach, describe, test, expect, jest } from 'bun:test'
import {
  assertValidSessionId,
  mapMessageToSDK,
  createEnvMutexForTesting,
} from '../../src/entrypoints/sdk/shared.js'

describe('assertValidSessionId', () => {
  test('accepts valid UUID v4', () => {
    expect(() => assertValidSessionId('00000000-0000-0000-0000-000000000000')).not.toThrow()
    expect(() => assertValidSessionId('550e8400-e29b-41d4-a716-446655440000')).not.toThrow()
  })

  test('rejects non-UUID string', () => {
    expect(() => assertValidSessionId('not-a-uuid')).toThrow('Invalid session ID')
  })

  test('rejects empty string', () => {
    expect(() => assertValidSessionId('')).toThrow('Invalid session ID')
  })

  test('rejects UUID with wrong format', () => {
    expect(() => assertValidSessionId('00000000-0000-0000-0000')).toThrow('Invalid session ID')
  })

  test('rejects path traversal attempts', () => {
    expect(() => assertValidSessionId('../../etc/passwd')).toThrow('Invalid session ID')
  })
})

describe('mapMessageToSDK', () => {
  test('rejects invalid input shapes with TypeError', () => {
    expect(() => mapMessageToSDK(null as unknown as Record<string, unknown>)).toThrow(TypeError)
    expect(() => mapMessageToSDK('string' as unknown as Record<string, unknown>)).toThrow(TypeError)
    expect(() => mapMessageToSDK(42 as unknown as Record<string, unknown>)).toThrow(TypeError)
    expect(() => mapMessageToSDK({ type: 123 })).toThrow("'type' field must be string")
  })
})

describe.serial('env mutex timeout', () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  test('acquireEnvMutex returns timeout result when mutex is locked', async () => {
    jest.useFakeTimers()
    const { acquireEnvMutex, releaseEnvMutex } = createEnvMutexForTesting()
    const firstResult = await acquireEnvMutex({ timeoutMs: 5_000 })
    expect(firstResult.acquired).toBe(true)

    try {
      const pending = acquireEnvMutex({ timeoutMs: 100 })
      jest.advanceTimersByTime(100)
      const secondResult = await pending
      expect(secondResult.acquired).toBe(false)
      expect(secondResult.reason).toBe('timeout')
    } finally {
      releaseEnvMutex()
    }
  })

  test('acquireEnvMutex succeeds before timeout', async () => {
    jest.useFakeTimers()
    const { acquireEnvMutex, releaseEnvMutex } = createEnvMutexForTesting()
    const firstResult = await acquireEnvMutex({ timeoutMs: 5_000 })
    expect(firstResult.acquired).toBe(true)

    let acquiredSecond = false
    try {
      const pending = acquireEnvMutex({ timeoutMs: 200 })
      jest.advanceTimersByTime(50)
      releaseEnvMutex()
      const result = await pending
      acquiredSecond = result.acquired
      expect(result.acquired).toBe(true)
    } finally {
      if (acquiredSecond) {
        releaseEnvMutex()
      }
    }
  })

  test('acquireEnvMutex without timeout waits indefinitely (default behavior)', async () => {
    const { acquireEnvMutex, releaseEnvMutex } = createEnvMutexForTesting()
    const firstResult = await acquireEnvMutex({ timeoutMs: 5_000 })
    expect(firstResult.acquired).toBe(true)

    let acquiredSecond = false
    try {
      const pending = acquireEnvMutex()
      releaseEnvMutex()
      const result = await pending
      acquiredSecond = result.acquired
      expect(result.acquired).toBe(true)
    } finally {
      if (acquiredSecond) {
        releaseEnvMutex()
      }
    }
  })

  test('mutex remains functional after timeout', async () => {
    jest.useFakeTimers()
    const { acquireEnvMutex, releaseEnvMutex } = createEnvMutexForTesting()
    const firstResult = await acquireEnvMutex({ timeoutMs: 5_000 })
    expect(firstResult.acquired).toBe(true)

    try {
      const pending = acquireEnvMutex({ timeoutMs: 50 })
      jest.advanceTimersByTime(50)
      const result2 = await pending
      expect(result2.acquired).toBe(false)
    } finally {
      releaseEnvMutex()
    }

    const result3 = await acquireEnvMutex({ timeoutMs: 100 })
    try {
      expect(result3.acquired).toBe(true)
    } finally {
      if (result3.acquired) {
        releaseEnvMutex()
      }
    }
  })
})
