import { expect, test } from 'bun:test'
import { AGENT_TOOL_NAME } from '../../tools/AgentTool/constants.js'
import { filterSwarmFieldsFromSchema } from '../api.js'

test('swarm filtering removes Agent fields but preserves a tool named constructor', () => {
  const text = { type: 'string' }
  const schema = {
    type: 'object' as const,
    properties: { name: text, prompt: text },
    required: ['name', 'prompt'],
  }
  const other = filterSwarmFieldsFromSchema('constructor', schema)
  expect(other.properties).toEqual({ name: text, prompt: text })
  expect(other.required).toEqual(['name', 'prompt'])

  const agent = filterSwarmFieldsFromSchema(AGENT_TOOL_NAME, schema)
  expect(agent.properties).toEqual({ prompt: text })
  expect(agent.required).toEqual(['prompt'])
})
