// Stub — WorkflowTool not included in source snapshot. The WorkflowTool stub
// is disabled, so there are no workflow-backed slash commands to surface.
// A "run workflow script" command belongs to the engine PR (issue #2613);
// returning [] here keeps the surface honest until it exists.
import type { Command } from '../../commands.js'

export async function getWorkflowCommands(_cwd: string): Promise<Command[]> {
  return []
}
