import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { isWorkflowScriptsEnabled } from '../workflowScripts.js'

const savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  savedEnv.WORKFLOW_SCRIPTS = process.env.WORKFLOW_SCRIPTS
})

afterEach(() => {
  if (savedEnv.WORKFLOW_SCRIPTS === undefined) {
    delete process.env.WORKFLOW_SCRIPTS
  } else {
    process.env.WORKFLOW_SCRIPTS = savedEnv.WORKFLOW_SCRIPTS
  }
  // Review 6555357611: clear the memoized gate so no test observes a value
  // computed under another test's env.
  isWorkflowScriptsEnabled.cache.clear()
})

describe('isWorkflowScriptsEnabled', () => {
  test('is off by default', () => {
    delete process.env.WORKFLOW_SCRIPTS
    expect(isWorkflowScriptsEnabled()).toBe(false)
  })

  test('is on with WORKFLOW_SCRIPTS=1', () => {
    process.env.WORKFLOW_SCRIPTS = '1'
    // The helper memoizes once per process; clear the cache so the test
    // observes the fresh env value.
    isWorkflowScriptsEnabled.cache.clear()
    expect(isWorkflowScriptsEnabled()).toBe(true)
  })

  test('is off with WORKFLOW_SCRIPTS=0', () => {
    process.env.WORKFLOW_SCRIPTS = '0'
    isWorkflowScriptsEnabled.cache.clear()
    expect(isWorkflowScriptsEnabled()).toBe(false)
  })
})