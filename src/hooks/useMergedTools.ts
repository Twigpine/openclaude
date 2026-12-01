// biome-ignore-all assist/source/organizeImports: internal-only import markers must not be reordered
import { useMemo } from 'react'
import type { Tools, ToolPermissionContext } from '../Tool.js'
import { assembleToolPool } from '../tools.js'
import { resolveAgentTools } from '../tools/AgentTool/agentToolUtils.js'
import type { AgentDefinition } from '../tools/AgentTool/loadAgentsDir.js'
import { REPL_TOOL_NAME } from '../tools/REPLTool/constants.js'
import { mergeAndFilterTools } from '../utils/toolPool.js'

export function resolveInteractiveToolPool(
  initialTools: Tools,
  mcpTools: Tools,
  toolPermissionContext: ToolPermissionContext,
  mainThreadAgent?: AgentDefinition,
  { forceDirectToolInventory = false }: { forceDirectToolInventory?: boolean } = {},
): { tools: Tools; allowedAgentTypes?: string[] } {
  const merge = (forceDirectToolInventory: boolean) =>
    mergeAndFilterTools(
      initialTools,
      assembleToolPool(toolPermissionContext, mcpTools, { forceDirectToolInventory }),
      toolPermissionContext.mode,
    )
  const merged = merge(forceDirectToolInventory)
  if (!mainThreadAgent) return { tools: merged }

  let resolved = resolveAgentTools(mainThreadAgent, merged, false, true)
  if (
    merged.some(tool => tool.name === REPL_TOOL_NAME) &&
    !resolved.resolvedTools.some(tool => tool.name === REPL_TOOL_NAME)
  ) {
    // The agent cannot invoke the wrapper. Restore its permitted direct tools
    // using the same permission and agent filters as in a direct session.
    resolved = resolveAgentTools(mainThreadAgent, merge(true), false, true)
  }
  return { tools: resolved.resolvedTools, allowedAgentTypes: resolved.allowedAgentTypes }
}

export function useMergedTools(
  initialTools: Tools,
  mcpTools: Tools,
  toolPermissionContext: ToolPermissionContext,
): Tools {
  return useMemo(
    () => resolveInteractiveToolPool(initialTools, mcpTools, toolPermissionContext).tools,
    [initialTools, mcpTools, toolPermissionContext],
  )
}
