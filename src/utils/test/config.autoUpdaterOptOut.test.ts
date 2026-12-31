import { expect, test } from 'bun:test'
import { snapshotEnv } from '../../test/envSnapshot.js'
import { getAutoUpdaterOptOutReason } from '../config.js'

test('development builds still report updater and nonessential traffic opt-outs', () => {
  const traffic = 'OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC'
  const restore = snapshotEnv(['NODE_ENV', 'DISABLE_AUTOUPDATER', traffic], { clear: true })
  try {
    Object.assign(process.env, { NODE_ENV: 'development', DISABLE_AUTOUPDATER: '1' })
    expect(getAutoUpdaterOptOutReason()).toEqual({ type: 'env', envVar: 'DISABLE_AUTOUPDATER' })
    delete process.env.DISABLE_AUTOUPDATER
    process.env[traffic] = '1'
    expect(getAutoUpdaterOptOutReason()).toEqual({ type: 'env', envVar: traffic })
  } finally {
    restore()
  }
})
