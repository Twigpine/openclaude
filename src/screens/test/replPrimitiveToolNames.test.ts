import { describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { createToolFixture } from '../../test/toolFixtures.js'
import type { AgentDefinition } from '../../tools/AgentTool/loadAgentsDir.js'
import { resolveReplPrimitiveNames } from '../../tools/REPLTool/toolWrappers.js'

const primitives = ['Bash', 'Read', 'Edit', 'Write'].map(name =>
  createToolFixture(z.object({}), { name }),
)
const pool = { primitiveTools: primitives, sessionTools: [] }
const agent: AgentDefinition = {
  agentType: 'restricted-main',
  whenToUse: 'Test the main agent tool contract',
  source: 'userSettings',
  getSystemPrompt: () => '',
  disallowedTools: ['Edit'],
}

describe('resolveReplPrimitiveNames', () => {
  test('applies both simple mode and the agent ban', () => {
    expect(resolveReplPrimitiveNames({ ...pool, simpleMode: true, mainThreadAgent: agent })).toEqual(['Bash', 'Read'])
    expect(resolveReplPrimitiveNames({ ...pool, simpleMode: false, mainThreadAgent: agent })).toEqual(['Bash', 'Read', 'Write'])
  })

  test('keeps the simple-mode boundary with an explicit agent allowlist', () => {
    expect(resolveReplPrimitiveNames({
      ...pool,
      simpleMode: true,
      mainThreadAgent: { ...agent, tools: ['Read', 'Edit', 'Write'] },
    })).toEqual(['Read'])
  })

  test('keeps the default simple primitives without agent restrictions', () => {
    expect(resolveReplPrimitiveNames({ ...pool, simpleMode: true })).toEqual(['Bash', 'Read', 'Edit'])
    expect(resolveReplPrimitiveNames({
      ...pool,
      simpleMode: true,
      mainThreadAgent: { ...agent, disallowedTools: undefined },
    })).toEqual(['Bash', 'Read', 'Edit'])
  })
})
