import { describe, test, expect } from 'bun:test'
import { query, queryAsync } from '../../src/entrypoints/sdk/index.js'
import { getSessionId, runWithSdkContext } from '../../src/bootstrap/state.js'
import { init } from '../../src/entrypoints/init.js'
import { snapshotEnv } from '../../src/test/envSnapshot.js'
import type { SessionId } from '../../src/types/ids.js'
import { collectMessages, drainQuery, queryInternals } from './helpers/query-test-doubles.js'
import { MockQueryEngine } from './helpers/mock-engine.js'

// Query iteration takes the SDK env mutex itself. Do not hold it around these tests.
describe.serial('SEC-1: env override isolation', () => {
  const inherited = 'SDK_TEST_SEC1_RESTORE'
  const absent = 'SDK_TEST_SEC1_CONCURRENT'

  test('interrupt before iteration leaves existing and absent variables alone', async () => {
    const restore = snapshotEnv([inherited, absent], { clear: true })
    process.env[inherited] = 'original'
    const q = query({
      prompt: 'never submit',
      options: { cwd: process.cwd(), env: { [inherited]: 'override', [absent]: 'new' } },
    })
    try {
      q.interrupt()
      // Interrupt the real engine. A missed abort must fail without contacting a provider.
      queryInternals(q).setEngine(new MockQueryEngine())
      expect(await collectMessages(q)).toEqual([])
      expect(process.env[inherited]).toBe('original')
      expect(absent in process.env).toBe(false)
    } finally {
      q.close()
      restore()
    }
  })

  test('overlapping queries see only their own overrides and restore the host', async () => {
    const restore = snapshotEnv([inherited, absent], { clear: true })
    process.env[inherited] = 'original'
    const seen: string[] = []
    class EnvEngine extends MockQueryEngine {
      override async *submitMessage(prompt: string) {
        for await (const message of super.submitMessage(prompt)) {
          expect(process.env[inherited]).toBe(prompt)
          expect(process.env[absent]).toBe(prompt)
          seen.push(prompt)
          yield message
          await new Promise<void>(resolve => setImmediate(resolve))
        }
      }
    }

    const run = async (value: string) => {
      const q = query({
        prompt: value,
        options: { cwd: process.cwd(), env: { [inherited]: value, [absent]: value } },
      })
      queryInternals(q).setEngine(new EnvEngine())
      try {
        await collectMessages(q)
      } finally {
        q.close()
      }
    }
    try {
      await Promise.all([run('one'), run('two')])
      const [a, b] = seen[0] === 'one' ? ['one', 'two'] : ['two', 'one']
      expect(seen).toEqual([a, a, b, b])
      expect(process.env[inherited]).toBe('original')
      expect(absent in process.env).toBe(false)
    } finally {
      restore()
    }
  })
})

describe('CON-1: CWD and session isolation between concurrent queries', () => {
  test('queryAsync keeps eager process-global initialization detached', async () => {
    const globalId = getSessionId()
    const sdkSession = '00000000-0000-4000-8000-0000000000aa' as SessionId
    const memoizedInit = init as typeof init & {
      cache: { has(key: unknown): boolean; get(key: unknown): Promise<void> }
    }
    const originalCache = memoizedInit.cache
    let observedDuringInit: SessionId | undefined
    const probeCache = {
      has: () => true,
      get: () => {
        observedDuringInit = getSessionId()
        return Promise.resolve()
      },
      set() {
        return this
      },
      delete() {
        return true
      },
      clear() {},
    }
    memoizedInit.cache = probeCache as typeof originalCache

    let created: ReturnType<typeof query> | undefined
    try {
      await runWithSdkContext(
        {
          sessionId: sdkSession,
          sessionProjectDir: null,
          cwd: process.cwd(),
          originalCwd: process.cwd(),
        },
        async () => {
          created = await queryAsync({
            prompt: 'init-scope',
            options: { cwd: process.cwd() },
          })
        },
      )

      expect(observedDuringInit).toBe(globalId)
      expect(observedDuringInit).not.toBe(sdkSession)
      expect(getSessionId()).toBe(globalId)
    } finally {
      created?.close()
      memoizedInit.cache = originalCache
    }
  })

  test('lazy query iteration keeps each query session scoped to its engine work', async () => {
    const globalId = getSessionId()
    let arrivals = 0
    let release!: () => void
    const bothStarted = new Promise<void>(resolve => { release = resolve })

    class ContextCapturingEngine extends MockQueryEngine {
      observedSessionId: SessionId | undefined

      override async *submitMessage(): AsyncGenerator<never, void, unknown> {
        arrivals += 1
        if (arrivals === 2) release()
        await bothStarted
        this.observedSessionId = getSessionId()
      }
    }

    const q1 = query({ prompt: 'context-a', options: { cwd: process.cwd() } })
    const q2 = query({ prompt: 'context-b', options: { cwd: process.cwd() } })
    const engine1 = new ContextCapturingEngine()
    const engine2 = new ContextCapturingEngine()
    queryInternals(q1).setEngine(engine1)
    queryInternals(q2).setEngine(engine2)

    await Promise.all([drainQuery(q1), drainQuery(q2)])

    expect(engine1.observedSessionId).toBe(q1.sessionId)
    expect(engine2.observedSessionId).toBe(q2.sessionId)
    expect(engine1.observedSessionId).not.toBe(engine2.observedSessionId)
    expect(getSessionId()).toBe(globalId)
  })
})
