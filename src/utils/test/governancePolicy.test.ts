import { expect, test } from 'bun:test'
import {
  isMemoryWriteApprovalRequired,
  setGovernancePolicySettingsForSourceForTesting,
} from '../governancePolicy.js'

test('a local opt-out cannot override a managed memory approval requirement', () => {
  let requireApproval = false
  setGovernancePolicySettingsForSourceForTesting(source => {
    if (source === 'policySettings' && requireApproval) {
      return { memory: { requireApprovalBeforeWrite: true } }
    }
    return { memory: { requireApprovalBeforeWrite: false } }
  })
  try {
    expect(isMemoryWriteApprovalRequired()).toBe(false)
    requireApproval = true
    expect(isMemoryWriteApprovalRequired()).toBe(true)
  } finally {
    setGovernancePolicySettingsForSourceForTesting(null)
  }
})
