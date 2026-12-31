import { registerBundledSkill } from '../bundledSkills.js'
import { isEnvTruthy } from '../../utils/envUtils.js'

const WORKFLOW_AUTHORING_PROMPT = `# Workflow authoring: script the orchestration

OpenClaude workflow scripts describe a multi-agent run as a short JavaScript
program. The runtime engine is opt-in and not yet shipped; when it is
unavailable, explain the script contract instead of pretending to execute it.

## Script API

- \`args\` — the input text passed to the workflow (a string).
- \`phase(name)\` — a named stage; agents launched inside belong to the phase.
- \`agent(prompt, options?)\` — spawns a headless subagent and returns its result. Options: \`model\`, \`effort\`, \`worktree\` (run in an isolated git worktree), \`schema\` (JSON schema for structured output).
- \`parallel([...])\` — fan out independent agents concurrently; resolves when all finish.
- \`pipeline([...])\` — sequential stages; each stage receives the previous result.
- \`log(message)\` — write a progress line to the run journal.
- \`budget\` — the spend guard; read remaining budget before launching more agents.

## Journaling and resume

Every \`agent()\` and \`phase()\` result is journaled. \`resumeFromRunId\` replays
finished agents after an error or a script fix, so keep agents idempotent and
small — a replayed agent re-runs its work, it does not duplicate side effects.

## Authoring rules

- Keep scripts small and single-purpose; split large jobs into phases.
- Always check \`budget\` before launching another batch of agents.
- Log progress at phase boundaries so the run is observable.
- Never launch a workflow inside \`agent()\` — nested workflow execution is
  disallowed.
- Prefer \`parallel()\` for independent units; \`pipeline()\` only when stages
  genuinely depend on the previous result.
`

export function registerWorkflowAuthoringSkill(): void {
  registerBundledSkill({
    name: 'workflow-authoring',
    description:
      'Author OpenClaude workflow scripts: agent(), parallel(), pipeline(), phase(), and journal-based resume.',
    descriptionKey: 'skills.workflowAuthoring.description',
    whenToUse:
      'When the user wants to write or debug a workflow script that orchestrates multiple subagents.',
    whenToUseKey: 'skills.workflowAuthoring.whenToUse',
    userInvocable: true,
    // Runtime-gated (issue #2613): the workflow engine is not implemented
    // yet, so this authoring guide must not surface by default. Mirrors the
    // WORKFLOW_SCRIPTS opt-in used by the /workflows surface.
    isEnabled: () => isEnvTruthy(process.env.WORKFLOW_SCRIPTS),
    async getPromptForCommand() {
      return [{ type: 'text', text: WORKFLOW_AUTHORING_PROMPT }]
    },
  })
}