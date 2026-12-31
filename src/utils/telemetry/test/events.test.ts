import { expect, test } from 'bun:test'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import { redactIfDisabled, resetOTelEventsForTesting } from '../events.js'

test('logging prompts requires both telemetry and prompt consent', () => {
  const restore = snapshotEnv([
    'OPENCLAUDE_ENABLE_TELEMETRY', 'OTEL_LOGS_EXPORTER', 'OTEL_LOG_USER_PROMPTS',
  ], { clear: true })
  try {
    process.env.OTEL_LOGS_EXPORTER = 'console'
    process.env.OTEL_LOG_USER_PROMPTS = '1'
    resetOTelEventsForTesting()
    expect(redactIfDisabled('private')).toBe('<REDACTED>')

    process.env.OPENCLAUDE_ENABLE_TELEMETRY = '1'
    delete process.env.OTEL_LOG_USER_PROMPTS
    resetOTelEventsForTesting()
    expect(redactIfDisabled('private')).toBe('<REDACTED>')
    process.env.OTEL_LOG_USER_PROMPTS = '1'
    expect(redactIfDisabled('private')).toBe('private')
  } finally {
    restore()
    resetOTelEventsForTesting()
  }
})
