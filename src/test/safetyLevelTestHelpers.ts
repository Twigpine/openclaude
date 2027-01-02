import { afterEach, beforeEach } from 'bun:test'

import { snapshotEnv } from './envSnapshot.js'
import { resetSafetyLevelCache } from '../utils/permissions/safetyLevel.js'

export function resetSafetyLevelForTest(): void {
  delete process.env.OPENCLAUDE_SAFETY_LEVEL
  resetSafetyLevelCache()
}

export function installSafetyLevelTestCleanup(): void {
  let restoreEnv: (() => void) | undefined
  beforeEach(() => {
    restoreEnv = snapshotEnv(['OPENCLAUDE_SAFETY_LEVEL'])
  })
  afterEach(() => {
    restoreEnv?.()
    restoreEnv = undefined
    resetSafetyLevelCache()
  })
}
