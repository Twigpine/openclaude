/**
 * Runtime gate for the opt-in workflow surfaces (issue #2613).
 *
 * The workflow engine (WorkflowTool + LocalWorkflowTask spawn path) is not
 * yet implemented; the UI plumbing shipped with it stays inert until the
 * engine lands. This helper is the single runtime opt-in for those surfaces:
 * the compile-time feature flag is intentionally left unset in the build so
 * nothing activates by default. Mirrors the REPO_MAP pattern in
 * src/context.ts — build flag OR runtime env var, read once per process.
 */

import memoize from 'lodash-es/memoize.js'
import { feature } from 'bun:bundle'
import { isEnvTruthy } from './envUtils.js'

/**
 * True when the workflow surfaces should be visible.
 *
 * `feature('WORKFLOW_SCRIPTS')` compiles to false today (the flag is absent
 * from scripts/build.ts); the env var is the opt-in path until the engine
 * ships.
 */
export const isWorkflowScriptsEnabled = memoize((): boolean => {
  if (feature('WORKFLOW_SCRIPTS')) {
    return true
  }
  return isEnvTruthy(process.env.WORKFLOW_SCRIPTS)
})