/**
 * /workflows — manage workflow scripts.
 *
 * The workflow engine (WorkflowTool + LocalWorkflowTask spawn path) is not
 * implemented yet; these surfaces stay inert until it lands (issue #2613).
 * Visibility is runtime-gated via WORKFLOW_SCRIPTS=1 (see
 * src/utils/workflowScripts.ts) rather than the build-time feature flag, so
 * nothing changes for users unless they opt in.
 */

import type { Command, LocalCommandResult } from '../../types/command.js'
import type { LocalWorkflowTaskState } from '../../tasks/LocalWorkflowTask/LocalWorkflowTask.js'
import { isWorkflowScriptsEnabled } from '../../utils/workflowScripts.js'

const workflows = {
  type: 'local',
  name: 'workflows',
  description: 'Manage workflow scripts',
  isEnabled: () => isWorkflowScriptsEnabled(),
  isHidden: true,
  supportsNonInteractive: false,
  load: () =>
    Promise.resolve({
      async call(_args, context): Promise<LocalCommandResult> {
        const tasks = context.getAppState().tasks ?? {}
        const workflows = Object.values(tasks).filter(
          (task): task is LocalWorkflowTaskState => task.type === 'local_workflow',
        )

        if (workflows.length === 0) {
          return {
            type: 'text',
            value:
              'No workflow tasks are running. The workflow engine is not ' +
              'implemented yet; this opt-in surface will list workflow tasks ' +
              'once the engine ships (see issue #2613).',
          }
        }

        const lines = workflows.map(workflow => {
          const name = workflow.workflowName ?? workflow.id
          const summary = workflow.summary ? ` — ${workflow.summary}` : ''
          return `${name} (${workflow.status}, ${workflow.agentCount} agents)${summary}`
        })
        return {
          type: 'text',
          value: `Workflow tasks:\n${lines.join('\n')}`,
        }
      },
    }),
} satisfies Command

export default workflows