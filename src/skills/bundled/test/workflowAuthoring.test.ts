import { afterEach, beforeEach, expect, test } from 'bun:test'

import { clearBundledSkills, getBundledSkills } from '../../bundledSkills.js'
import { registerWorkflowAuthoringSkill } from '../workflowAuthoring.js'

const savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  savedEnv.WORKFLOW_SCRIPTS = process.env.WORKFLOW_SCRIPTS
})

afterEach(() => {
  clearBundledSkills()
  if (savedEnv.WORKFLOW_SCRIPTS === undefined) {
    delete process.env.WORKFLOW_SCRIPTS
  } else {
    process.env.WORKFLOW_SCRIPTS = savedEnv.WORKFLOW_SCRIPTS
  }
})

test('workflow-authoring skill is registered and disabled by default', () => {
  delete process.env.WORKFLOW_SCRIPTS
  registerWorkflowAuthoringSkill()

  const skill = getBundledSkills().find(
    command => command.name === 'workflow-authoring',
  )
  expect(skill).toBeDefined()
  expect(skill?.isEnabled?.()).toBe(false)
})

test('workflow-authoring skill is enabled with WORKFLOW_SCRIPTS=1', () => {
  process.env.WORKFLOW_SCRIPTS = '1'
  registerWorkflowAuthoringSkill()

  const skill = getBundledSkills().find(
    command => command.name === 'workflow-authoring',
  )
  expect(skill).toBeDefined()
  expect(skill?.isEnabled?.()).toBe(true)
})

test('workflow-authoring prompt documents the script API and journaling', async () => {
  process.env.WORKFLOW_SCRIPTS = '1'
  registerWorkflowAuthoringSkill()

  const skill = getBundledSkills().find(
    command => command.name === 'workflow-authoring',
  )
  expect(skill).toBeDefined()
  if (skill?.type !== 'prompt') {
    throw new Error(`expected prompt command, got ${skill?.type}`)
  }

  const blocks = await skill.getPromptForCommand('', {} as never)
  expect(blocks.length).toBeGreaterThan(0)
  expect(blocks[0]).toMatchObject({ type: 'text' })
  const prompt = (blocks[0] as { text: string }).text

  // Script API surface.
  expect(prompt).toContain('agent(prompt')
  expect(prompt).toContain('parallel(')
  expect(prompt).toContain('pipeline(')
  expect(prompt).toContain('phase(')
  // Journal/resume guidance.
  expect(prompt).toContain('resumeFromRunId')
  expect(prompt).toContain('idempotent')
  // Authoring rules.
  expect(prompt).toContain('budget')
  expect(prompt).toContain('Never launch a workflow inside')
})