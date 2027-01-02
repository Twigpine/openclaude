import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { snapshotEnv } from '../../test/envSnapshot.js'
import { isSentryEnabled } from '../sentry.js'

test('privacy opt-outs take precedence over a configured Sentry destination', () => {
  const traffic = 'OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC'
  const restore = snapshotEnv(['SENTRY_DSN', 'DISABLE_TELEMETRY', traffic], { clear: true })
  try {
    process.env.SENTRY_DSN = 'https://example@127.0.0.1:1/0'
    expect(isSentryEnabled()).toBe(true)
    process.env.DISABLE_TELEMETRY = '1'
    expect(isSentryEnabled()).toBe(false)
    delete process.env.DISABLE_TELEMETRY
    process.env[traffic] = '1'
    expect(isSentryEnabled()).toBe(false)
  } finally {
    restore()
  }
})

test('reportErrorToSentry only reports sanitized messages without stacks using the real SDK', async () => {
  // A fresh process avoids shared SDK state and module mocks from other tests.
  const env: NodeJS.ProcessEnv = { ...process.env, SENTRY_DSN: 'https://example@127.0.0.1:1/0' }
  delete env.DISABLE_TELEMETRY
  delete env.OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC
  const child = Bun.spawn([process.execPath, '--eval', `
    import * as Sentry from '@sentry/node'
    import { flushSentry, initializeSentry, reportErrorToSentry } from '${new URL('../sentry.ts', import.meta.url).href}'
    import { TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS as TelemetrySafeError } from '${new URL('../errors.ts', import.meta.url).href}'

    await initializeSentry()
    const client = Sentry.getClient()
    if (!client) throw new Error('SDK was not initialized')
    const transport = client.getTransport()
    if (!transport) throw new Error('SDK transport was not initialized')
    const events = []
    // Inspect outgoing envelopes without sending any network requests.
    transport.send = async envelope => {
      for (const [header, event] of envelope[1]) {
        if (header.type === 'event') events.push(event)
      }
      return { statusCode: 200 }
    }
    reportErrorToSentry(new Error('raw error with /some/file/path'))
    reportErrorToSentry(new TelemetrySafeError('full message with /some/file/path', 'sanitized message'))
    await flushSentry()
    console.log(JSON.stringify(events))
    await Sentry.close(1000)
  `], {
    cwd: fileURLToPath(new URL('../../../', import.meta.url)),
    env,
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 10_000,
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(exitCode, stderr).toBe(0)
  const events = JSON.parse(stdout)
  expect(events).toHaveLength(1)
  expect(events[0].message).toBe('sanitized message')
  expect(events[0].level).toBe('error')
  expect(events[0].exception).toBeUndefined()
  expect(events[0].stacktrace).toBeUndefined()
  expect(events[0].user).toBeUndefined()
  expect(events[0].request).toBeUndefined()
  expect(events[0].server_name).toBeUndefined()
  expect(events[0].hostname).toBeUndefined()
  expect(stdout).not.toContain('/some/file/path')
}, 15_000)
