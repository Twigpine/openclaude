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

const realFs = { ...(await import('node:fs')) }

// Windows has no POSIX permission bits, so stat() can't show 0600 there.
const hasPosixModes = process.platform !== 'win32'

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
  let denyChmod = false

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
    mock.module('fs', () => ({
      ...realFs,
      chmodSync: (...args: Parameters<typeof realFs.chmodSync>) => {
        if (denyChmod) {
          throw Object.assign(new Error('EPERM: operation not permitted'), {
            code: 'EPERM',
          })
        }
        realFs.chmodSync(...args)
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
    denyChmod = false
  })

  afterAll(() => {
    try {
      mock.module('fs', () => realFs)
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
    expect(writeCalls[0]?.optionMode).toBe(0o600)
    if (hasPosixModes) {
      expect(writeCalls[0]?.mode).toBe(0o600)
      expect(
        statSync(join(tempDir, '.credentials.json')).mode & 0o777,
      ).toBe(0o600)
    }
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
    if (hasPosixModes) {
      expect(writeCalls[0]?.mode).toBe(0o600)
      expect(statSync(storagePath).mode & 0o777).toBe(0o600)
    }
  })

  test('writes new credentials even when the file mode cannot be changed', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'openclaude-credentials-'))
    setClaudeConfigHomeDirForTesting(tempDir)
    plainTextStorage.update({ trustedDeviceToken: 'old' })
    denyChmod = true

    const result = plainTextStorage.update({ trustedDeviceToken: 'new' })

    expect(plainTextStorage.read()).toEqual({ trustedDeviceToken: 'new' })
    // The chmod after the write still reports that the mode is not 0600.
    expect(result.success).toBe(false)
  })
})
