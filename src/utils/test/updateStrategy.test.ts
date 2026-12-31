import { expect, test } from 'bun:test'
import { planUpdate } from '../updateStrategy.js'

test('an npm-only build cannot update itself to the first-party native binary', () => {
  const install = {
    installationType: 'native',
    packageManager: 'unknown',
    localInstallExists: false,
    nativeDistributionAvailable: false,
    thirdPartyBlocked: false,
  } as const
  expect(planUpdate(install)).toEqual({ action: 'npm', method: 'global' })
  expect(planUpdate({ ...install, nativeDistributionAvailable: true })).toEqual({ action: 'native' })
  expect(planUpdate({ ...install, thirdPartyBlocked: true })).toEqual({
    action: 'blocked',
    reason: 'third-party-build',
  })
})
