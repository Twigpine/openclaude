import { expect, test } from 'bun:test'
import type { ToolUseContext } from '../../../Tool.js'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import { buildSafetyEventAttributes } from '../toolEvents.js'

test('permission telemetry hides the MCP server name in both the tool and rule', () => {
  const restore = snapshotEnv(['OTEL_LOG_TOOL_DETAILS'], { clear: true })
  const toolName = 'mcp__private_server__search'
  const attributes = () => buildSafetyEventAttributes({
    toolName,
    decision: {
      behavior: 'deny',
      message: 'blocked',
      decisionReason: {
        type: 'rule',
        rule: { source: 'userSettings', ruleBehavior: 'deny', ruleValue: { toolName } },
      },
    },
    toolUseContext: {} as ToolUseContext,
    durationMs: 1,
  })
  try {
    expect(attributes()).toMatchObject({ tool_name: 'mcp_tool', reason: 'userSettings:mcp_tool' })
    process.env.OTEL_LOG_TOOL_DETAILS = '1'
    expect(attributes()).toMatchObject({ tool_name: toolName, reason: `userSettings:${toolName}` })
  } finally {
    restore()
  }
})
