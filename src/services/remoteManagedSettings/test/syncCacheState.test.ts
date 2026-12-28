import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import { getConfiguredApiKeyHelper } from '../../../utils/auth.js'
import {
  getClaudeConfigHomeDirOverrideForTesting,
  setClaudeConfigHomeDirForTesting,
} from '../../../utils/envUtils.js'
import {
  getSettings_DEPRECATED,
  getSettingsForSource,
} from '../../../utils/settings/settings.js'
import { resetSettingsCache } from '../../../utils/settings/settingsCache.js'
import { resetSyncCache, setEligibility } from '../syncCacheState.js'

let configHome: string
let previousConfigHome: ReturnType<
  typeof getClaudeConfigHomeDirOverrideForTesting
>

beforeEach(async () => {
  await acquireSharedMutationLock('remoteManagedSettings/syncCacheState.test.ts')
  previousConfigHome = getClaudeConfigHomeDirOverrideForTesting()
  configHome = mkdtempSync(join(tmpdir(), 'openclaude-remote-settings-'))
  setClaudeConfigHomeDirForTesting(configHome)
  resetSyncCache()
  resetSettingsCache()
})

afterEach(() => {
  try {
    setClaudeConfigHomeDirForTesting(previousConfigHome)
    resetSyncCache()
    resetSettingsCache()
    rmSync(configHome, { recursive: true, force: true })
  } finally {
    releaseSharedMutationLock()
  }
})

test('settings read while eligibility is worked out do not hide remote managed settings', () => {
  const managed = { env: { MANAGED: 'yes' }, allowManagedHooksOnly: true }
  writeFileSync(
    join(configHome, 'remote-settings.json'),
    JSON.stringify(managed),
  )

  // What the eligibility check does through the auth code.
  expect(getConfiguredApiKeyHelper()).toBeUndefined()
  expect(getSettings_DEPRECATED().allowManagedHooksOnly).toBeUndefined()

  setEligibility(true)

  expect(getSettingsForSource('policySettings')).toEqual(managed)
  expect(getSettings_DEPRECATED().allowManagedHooksOnly).toBe(true)
})
