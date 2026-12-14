import type { Tool, ToolPermissionContext, Tools } from '../../Tool.js'
import { getMainThreadAgentType } from '../../bootstrap/state.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { filterToolsByDenyRules } from '../../tools.js'
import { resolveAgentTools } from '../AgentTool/agentToolUtils.js'
import type { AgentDefinition } from '../AgentTool/loadAgentsDir.js'
import { BASH_TOOL_NAME } from '../BashTool/toolName.js'
import { POWERSHELL_TOOL_NAME } from '../PowerShellTool/toolName.js'
import { getReplPrimitiveTools } from './primitiveTools.js'

export const REPL_NON_PRIMITIVE_ALLOWLIST = new Set([
  'WebFetch',
  'WebSearch',
  'ToolSearch',
  'ListMcpResourcesTool',
  'ListMcpResourceTemplatesTool',
  'ReadMcpResourceTool',
  'LSP',
  'RepoMap',
])

export const REPL_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
  'REPL',
  'Skill',
  'TodoWrite',
  'TaskCreate',
  'TaskGet',
  'TaskUpdate',
  'TaskList',
  'TaskOutput',
  'TaskStop',
  'EnterPlanMode',
  'ExitPlanMode',
  'EnterWorktree',
  'ExitWorktree',
  'AskUserQuestion',
])

function addToolOnce(tools: Tool[], seen: Set<string>, tool: Tool): void {
  if (seen.has(tool.name)) return
  seen.add(tool.name)
  tools.push(tool)
}

export function resolveReplPrimitiveNames(input: {
  primitiveTools: Tools
  sessionTools: Tools
  simpleMode: boolean
} & (
  | { mainThreadAgent?: AgentDefinition; subagent?: never }
  | { mainThreadAgent?: never; subagent: { definition: AgentDefinition; isAsync: boolean } }
)): readonly string[] {
  let tools = input.primitiveTools
  if (input.simpleMode) {
    tools = tools.filter(tool =>
      tool.name === BASH_TOOL_NAME || tool.name === 'Read' || tool.name === 'Edit',
    )
  } else if (!tools.some(tool => tool.name === POWERSHELL_TOOL_NAME)) {
    // A session-supplied PowerShell tool is also a primitive.
    const powerShell = input.sessionTools.find(tool => tool.name === POWERSHELL_TOOL_NAME)
    if (powerShell) tools = [...tools, powerShell]
  }

  const agent = input.subagent?.definition ?? input.mainThreadAgent
  const resolved = agent
    ? resolveAgentTools(
        agent,
        tools,
        input.subagent?.isAsync ?? false,
        input.subagent === undefined,
      ).resolvedTools
    : tools
  return resolved.map(tool => tool.name)
}

export function getDefaultReplPrimitiveNames(
  sessionTools: Tools,
  agents: readonly AgentDefinition[] = [],
): readonly string[] {
  const mainThreadAgentType = getMainThreadAgentType()
  return resolveReplPrimitiveNames({
    primitiveTools: getReplPrimitiveTools(),
    sessionTools,
    simpleMode: isEnvTruthy(process.env.OPENCLAUDE_SIMPLE),
    mainThreadAgent: agents.find(agent => agent.agentType === mainThreadAgentType),
  })
}

export function buildReplToolInventory(input: {
  sessionTools: Tools
  permissionContext?: ToolPermissionContext
  allowedPrimitiveNames?: readonly string[]
}): Tools {
  const inventory: Tool[] = []
  const seen = new Set<string>()
  const allowedPrimitiveNames = input.allowedPrimitiveNames === undefined
    ? undefined
    : new Set(input.allowedPrimitiveNames)
  const unrestrictedPrimitives = [...getReplPrimitiveTools()].filter(tool =>
    allowedPrimitiveNames === undefined || allowedPrimitiveNames.has(tool.name),
  )
  const primitives = input.permissionContext
    ? filterToolsByDenyRules(unrestrictedPrimitives, input.permissionContext)
    : unrestrictedPrimitives

  for (const tool of primitives) {
    if (tool.isEnabled()) addToolOnce(inventory, seen, tool)
  }

  const sessionTools = input.permissionContext
    ? filterToolsByDenyRules([...input.sessionTools], input.permissionContext)
    : [...input.sessionTools]

  for (const tool of sessionTools) {
    if (!tool.isEnabled() || REPL_EXCLUDED_TOOLS.has(tool.name)) continue
    if (
      REPL_NON_PRIMITIVE_ALLOWLIST.has(tool.name) ||
      (tool.name === POWERSHELL_TOOL_NAME &&
        (allowedPrimitiveNames === undefined ||
          allowedPrimitiveNames.has(POWERSHELL_TOOL_NAME))) ||
      tool.isMcp === true
    ) {
      addToolOnce(inventory, seen, tool)
    }
  }
  return inventory
}
