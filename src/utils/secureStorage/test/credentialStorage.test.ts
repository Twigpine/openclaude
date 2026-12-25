import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  test,
} from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'

const nonce = `${Date.now()}-${Math.random()}`
const realSlowOperations = {
  ...(await import(`../../slowOperations.js?real=${nonce}`)),
}

type WriteCall = {
  mode: number
  optionMode: unknown
}

describe('plainTextStorage file permissions', () => {
  const originalUmask = process.umask()
  let plainTextStorage: typeof import('../plainTextStorage.js').plainTextStorage
  let setClaudeConfigHomeDirForTesting: typeof import('../../envUtils.js').setClaudeConfigHomeDirForTesting
  let writeCalls: WriteCall[] = []
  let tempDir: string | undefined

  beforeAll(async () => {
    await acquireSharedMutationLock('secureStorage/credentialStorage.test.ts')
    mock.module('../../slowOperations.js', () => ({
      ...realSlowOperations,
      writeFileSync_DEPRECATED: (
        ...args: Parameters<
          typeof realSlowOperations.writeFileSync_DEPRECATED
        >
      ) => {
        realSlowOperations.writeFileSync_DEPRECATED(...args)
        const [filePath, , options] = args as unknown as [
          string,
          unknown,
          unknown,
        ]
        writeCalls.push({
          mode: statSync(filePath).mode & 0o777,
          optionMode:
            options && typeof options === 'object' && 'mode' in options
              ? options.mode
              : undefined,
        })
      },
    }))
    ;({ plainTextStorage } = await import(
      `../plainTextStorage.js?credentialStorageTest=${nonce}`
    ))
    ;({ setClaudeConfigHomeDirForTesting } = await import('../../envUtils.js'))
  })

  afterEach(() => {
    process.umask(originalUmask)
    setClaudeConfigHomeDirForTesting?.(undefined)
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true })
      tempDir = undefined
    }
    writeCalls = []
  })

  afterAll(() => {
    try {
      mock.module('../../slowOperations.js', () => realSlowOperations)
    } finally {
      releaseSharedMutationLock()
    }
  })

  test('creates a new credentials file with 0600 permissions', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'openclaude-credentials-'))
    setClaudeConfigHomeDirForTesting(tempDir)
    process.umask(0)

    const result = plainTextStorage.update({ trustedDeviceToken: 'secret' })

    expect(result.success).toBe(true)
    expect(writeCalls).toHaveLength(1)
    expect(writeCalls[0]?.mode).toBe(0o600)
    expect(writeCalls[0]?.optionMode).toBe(0o600)
    expect(
      statSync(join(tempDir, '.credentials.json')).mode & 0o777,
    ).toBe(0o600)
  })

  test('tightens an existing permissive file before overwriting it', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'openclaude-credentials-'))
    setClaudeConfigHomeDirForTesting(tempDir)
    const storagePath = join(tempDir, '.credentials.json')
    plainTextStorage.update({ trustedDeviceToken: 'old' })
    chmodSync(storagePath, 0o644)
    writeCalls = []

    const result = plainTextStorage.update({ trustedDeviceToken: 'new' })

    expect(result.success).toBe(true)
    expect(writeCalls).toHaveLength(1)
    expect(writeCalls[0]?.mode).toBe(0o600)
    expect(statSync(storagePath).mode & 0o777).toBe(0o600)
  })
})
