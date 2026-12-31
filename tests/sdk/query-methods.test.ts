import { queryInternals } from './helpers/query-test-doubles.js'
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { query } from '../../src/entrypoints/sdk/index.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../src/test/sharedMutationLock.js'

const AUTH_KEY = 'ANTHROPIC_API_KEY'
let savedApiKey: string | undefined

beforeAll(async () => {
  await acquireSharedMutationLock('tests/sdk/query-methods.test.ts')
  savedApiKey = process.env[AUTH_KEY]
  if (!savedApiKey) process.env[AUTH_KEY] = 'sk-test-query-methods-stub'
})

afterAll(() => {
  try {
    if (savedApiKey === undefined) delete process.env[AUTH_KEY]
    else process.env[AUTH_KEY] = savedApiKey
  } finally {
    releaseSharedMutationLock()
  }
})

describe('QueryImpl.respondToPermission', () => {
  test('resolves pending allow, updatedInput, and deny decisions', async () => {
    const q = query({ prompt: 'test', options: { cwd: process.cwd() } })
    try {
      const allowPromise = queryInternals(q).registerPendingPermission('tool-123')
      q.respondToPermission('tool-123', {
        behavior: 'allow',
        updatedInput: { path: '/safe/dir' },
      })
      const allowed = await allowPromise
      expect(allowed.behavior).toBe('allow')
      expect('updatedInput' in allowed ? allowed.updatedInput : undefined).toEqual({
        path: '/safe/dir',
      })

      const denyPromise = queryInternals(q).registerPendingPermission('tool-456')
      q.respondToPermission('tool-456', {
        behavior: 'deny',
        message: 'Blocked by policy',
      })
      const denied = await denyPromise
      expect(denied.behavior).toBe('deny')
      expect('message' in denied ? denied.message : undefined).toBe('Blocked by policy')

      const defaultDenyPromise = queryInternals(q).registerPendingPermission('tool-789')
      q.respondToPermission('tool-789', { behavior: 'deny' })
      const defaultDenied = await defaultDenyPromise
      expect('message' in defaultDenied ? defaultDenied.message : undefined).toBe(
        'Permission denied',
      )

      expect(() =>
        q.respondToPermission('nonexistent', { behavior: 'allow' }),
      ).not.toThrow()
    } finally {
      q.interrupt()
    }
  })
})
