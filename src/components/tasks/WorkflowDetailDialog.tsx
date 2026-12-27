/**
 * Detail view for a local_workflow task (WORKFLOW_SCRIPTS-gated).
 *
 * The workflow engine (issue #2613) is not implemented yet, so this dialog
 * renders task state only: name, status, agent count, and summary. Per-agent
 * skip/retry controls are intentionally absent — LocalWorkflowTaskState
 * carries no per-agent list and skipWorkflowAgent/retryWorkflowAgent are
 * honest no-ops until the engine supplies agent state. The optional
 * onSkipAgent/onRetryAgent props are retained so the engine PR can adopt
 * them without a signature change.
 *
 * Visibility is runtime-gated via WORKFLOW_SCRIPTS=1 (see
 * src/utils/workflowScripts.ts).
 */

import * as React from 'react'
import type { LocalWorkflowTaskState } from 'src/tasks/LocalWorkflowTask/LocalWorkflowTask.js'
import type { DeepImmutable } from 'src/types/utils.js'
import type { CommandResultDisplay } from '../../commands.js'
import type { KeyboardEvent } from '../../ink/events/keyboard-event.js'
import { Box, Text } from '../../ink.js'
import { useKeybindings } from '../../keybindings/useKeybinding.js'
import { plural } from '../../utils/stringUtils.js'
import { Byline } from '../design-system/Byline.js'
import { Dialog } from '../design-system/Dialog.js'
import { KeyboardShortcutHint } from '../design-system/KeyboardShortcutHint.js'

type Props = {
  workflow: DeepImmutable<LocalWorkflowTaskState>
  onDone: (
    result?: string,
    options?: {
      display?: CommandResultDisplay
    },
  ) => void
  onKill?: () => void
  onSkipAgent?: (agentId: string) => void
  onRetryAgent?: (agentId: string) => void
  onBack?: () => void
}

export function WorkflowDetailDialog({
  workflow,
  onDone,
  onKill,
  onBack,
}: Props): React.ReactNode {
  const name = workflow.workflowName ?? 'Workflow'
  const statusColor =
    workflow.status === 'running'
      ? 'background'
      : workflow.status === 'completed'
        ? 'success'
        : 'error'

  useKeybindings({ 'confirm:yes': onDone }, { context: 'Confirmation' })

  const handleKeyDown = (event: KeyboardEvent): void => {
    if (event.key === ' ') {
      event.preventDefault()
      onDone()
    } else if (event.key === 'left' && onBack) {
      event.preventDefault()
      onBack()
    } else if (event.key === 'x' && workflow.status === 'running' && onKill) {
      event.preventDefault()
      onKill()
    }
  }

  const statusText = (
    <>
      <Text bold>Status: </Text>
      <Text color={statusColor}>{workflow.status}</Text>
    </>
  )

  return (
    <Box flexDirection="column" tabIndex={0} autoFocus onKeyDown={handleKeyDown}>
      <Dialog
        title={name}
        subtitle={workflow.summary ? <Text dimColor>{workflow.summary}</Text> : undefined}
        color="background"
        onCancel={() => onDone()}
        inputGuide={exitState =>
          exitState.pending ? (
            <Text>Press {exitState.keyName} again to exit</Text>
          ) : (
            <Byline>
              {onBack && <KeyboardShortcutHint shortcut="←" action="go back" />}
              <KeyboardShortcutHint shortcut="Esc/Enter/Space" action="close" />
              {workflow.status === 'running' && onKill && (
                <KeyboardShortcutHint shortcut="x" action="stop" />
              )}
            </Byline>
          )
        }
      >
        <Box flexDirection="column">
          <Text>{statusText}</Text>
          <Text>
            {workflow.agentCount} {plural(workflow.agentCount, 'agent')} orchestrated
          </Text>
        </Box>
      </Dialog>
    </Box>
  )
}