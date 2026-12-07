/**
 * Single source of truth for every OPENCLAUDE_USE_* provider-selection flag.
 *
 * Any code that enumerates provider flags — startup selection precedence,
 * env propagation to subprocesses, cleanup on provider switch, bootstrap
 * gating — must derive from this list instead of hardcoding its own copy.
 * The parity test in providerSelectionFlags.test.ts scans the source tree
 * and fails when a new OPENCLAUDE_USE_* flag appears without being
 * registered here, which is how the Gemini Vertex provider drifted out of
 * several reference lists in the first place.
 *
 * Leaf module on purpose: it only depends on envUtils (itself a leaf), so
 * both low-level (model/providers.ts) and high-level (providerProfiles.ts)
 * modules import it without cycles.
 */
import { isEnvTruthy } from './envUtils.js'

export const PROVIDER_SELECTION_FLAGS = [
  'OPENCLAUDE_USE_OPENAI',
  'OPENCLAUDE_USE_GEMINI',
  'OPENCLAUDE_USE_GEMINI_VERTEX',
  'OPENCLAUDE_USE_MISTRAL',
  'OPENCLAUDE_USE_GITHUB',
  'OPENCLAUDE_USE_BEDROCK',
  'OPENCLAUDE_USE_VERTEX',
  'OPENCLAUDE_USE_FOUNDRY',
] as const

export type ProviderSelectionFlag = (typeof PROVIDER_SELECTION_FLAGS)[number]

const CANONICAL_PREFIX = 'OPENCLAUDE_'
const LEGACY_CODE_PREFIX = 'CLAUDE_CODE_'

/**
 * Legacy migration aliases for every provider-selection flag, e.g.
 * `CLAUDE_CODE_USE_OPENAI` for `OPENCLAUDE_USE_OPENAI`.
 *
 * Shell env may still carry the legacy spelling during the rename, and it stays
 * valid for selection (the bootstrap mirrors it into the canonical name). Any
 * cleanup that only removes the canonical key leaves the stale legacy flag
 * behind, which subprocesses inherit and the VS Code extension can still read
 * via its legacy fallback.
 *
 * Hand-maintained like PROVIDER_SELECTION_FLAGS so the key set stays a finite
 * literal union (cleanup lists rely on that for typo-safe `Record<...>` types).
 * The parity test in providerSelectionFlags.test.ts fails if this drifts from
 * PROVIDER_SELECTION_FLAGS.
 */
export const LEGACY_PROVIDER_SELECTION_FLAGS = [
  'CLAUDE_CODE_USE_OPENAI',
  'CLAUDE_CODE_USE_GEMINI',
  'CLAUDE_CODE_USE_GEMINI_VERTEX',
  'CLAUDE_CODE_USE_MISTRAL',
  'CLAUDE_CODE_USE_GITHUB',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
] as const

export type LegacyProviderSelectionFlag =
  (typeof LEGACY_PROVIDER_SELECTION_FLAGS)[number]

/**
 * Legacy migration alias for a provider-selection flag, e.g.
 * `OPENCLAUDE_USE_OPENAI` -> `CLAUDE_CODE_USE_OPENAI`.
 */
export function legacyProviderSelectionFlag(
  flag: ProviderSelectionFlag,
): `CLAUDE_CODE_${string}` {
  return `${LEGACY_CODE_PREFIX}${flag.slice(CANONICAL_PREFIX.length)}`
}

/**
 * Delete every provider-selection flag — canonical and legacy — from `env`.
 *
 * Switching providers must not leave a stale selection behind in any spelling:
 * a legacy `CLAUDE_CODE_USE_*` left in `process.env` is still truthy for
 * subprocesses and the VS Code Control Center's legacy fallback. Pass an
 * `except` flag to keep one route selected (e.g. GitHub activation clears the
 * others but preserves `OPENCLAUDE_USE_GITHUB`); the matching legacy alias is
 * preserved too.
 */
export function clearProviderSelectionFlags(
  env: NodeJS.ProcessEnv = process.env,
  except?: ProviderSelectionFlag,
): void {
  const keepCanonical = except
  const keepLegacy = except ? legacyProviderSelectionFlag(except) : undefined
  for (const flag of PROVIDER_SELECTION_FLAGS) {
    if (flag !== keepCanonical) delete env[flag]
  }
  for (const flag of LEGACY_PROVIDER_SELECTION_FLAGS) {
    if (flag !== keepLegacy) delete env[flag]
  }
}

/**
 * True when any registered provider-selection flag is set to a truthy value.
 * Derives from PROVIDER_SELECTION_FLAGS so flag-agnostic call sites (explicit
 * selection, 3P-service detection, non-OpenAI-compatible gating) never drift
 * out of sync — this is exactly the check that silently omitted Gemini Vertex.
 */
export function hasAnyTruthyProviderSelectionFlag(
  processEnv: NodeJS.ProcessEnv = process.env,
): boolean {
  return PROVIDER_SELECTION_FLAGS.some(flag => isEnvTruthy(processEnv[flag]))
}
