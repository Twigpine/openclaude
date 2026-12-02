import { findToolByName, type Tool, type Tools } from '../Tool.js'
import { REPL_TOOL_NAME } from '../tools/REPLTool/constants.js'
import { getReplPrimitiveTools } from '../tools/REPLTool/primitiveTools.js'

/** Resolve render-only tools as well as tools currently exposed for execution. */
export function findToolForDisplay(tools: Tools, name: string): Tool | undefined {
  const activeTool = findToolByName(tools, name)
  if (activeTool) return activeTool
  if (name === REPL_TOOL_NAME) {
    // Load the renderer on demand without consulting the execution-mode gate.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return (require('../tools/REPLTool/REPLTool.js') as typeof import('../tools/REPLTool/REPLTool.js')).REPLTool
  }
  return findToolByName(getReplPrimitiveTools(), name)
}
