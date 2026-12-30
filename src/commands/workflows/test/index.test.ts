import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import workflows from '../index.js'

const savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  savedEnv.WORKFLOW_SCRIPTS = process.env.WORKFLOW_SCRIPTS
})

afterEach(async () => {
  if (savedEnv.WORKFLOW_SCRIPTS === undefined) {
    delete process.env.WORKFLOW_SCRIPTS
  } else {
    process.env.WORKFLOW_SCRIPTS = savedEnv.WORKFLOW_SCRIPTS
  }
  // Review 6555357611: clear the memoized gate so no test observes a value
  // computed under another test's env.
  const { isWorkflowScriptsEnabled } = await import(
    '../../../utils/workflowScripts.js'
  )
  isWorkflowScriptsEnabled.cache.clear()
})

describe('/workflows command', () => {
  test('is disabled by default', () => {
    delete process.env.WORKFLOW_SCRIPTS
    expect(workflows.isEnabled?.()).toBe(false)
  })

  test('is enabled with WORKFLOW_SCRIPTS=1', async () => {
    process.env.WORKFLOW_SCRIPTS = '1'
    // Clear the memoized gate so the test observes the fresh env value.
    const { isWorkflowScriptsEnabled } = await import(
      '../../../utils/workflowScripts.js'
    )
    isWorkflowScriptsEnabled.cache.clear()
    expect(workflows.isEnabled?.()).toBe(true)
  })

  test('call() reports opt-in guidance when no workflow tasks exist', async () => {
    delete process.env.WORKFLOW_SCRIPTS
    const { call } = await workflows.load()
    const result = await call('', {
      getAppState: () => ({ tasks: {} }),
    } as never)
    expect(result.type).toBe('text')
    expect(result.type === 'text' && result.value).toContain(
      'not implemented yet',
    )
  })

  test('call() lists local_workflow tasks from app state', async () => {
    process.env.WORKFLOW_SCRIPTS = '1'
    const { call } = await workflows.load()
    const result = await call('', {
      getAppState: () => ({
        tasks: {
          'task-1': {
            id: 'task-1',
            type: 'local_workflow',
            status: 'running',
            workflowName: 'spec',
            summary: 'drafting the spec',
            agentCount: 3,
          },
          'task-2': {
            id: 'task-2',
            type: 'local_shell',
            status: 'running',
            command: 'echo hi',
          },
        },
      }),
    } as never)
    expect(result.type).toBe('text')
    expect(result.type === 'text' && result.value).toContain('spec')
    expect(result.type === 'text' && result.value).toContain('3 agents')
    expect(result.type === 'text' && result.value).not.toContain('task-2')
  })
})