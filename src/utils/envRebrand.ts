/**
 * Compatibility bridge for first-party settings and the custom model option.
 *
 * OpenClaude used to share Claude Code's environment namespace, so setting a
 * variable for either program changed the behavior of the other. First-party
 * environment variables now use the OPENCLAUDE_* prefix. This module mirrors
 * legacy names into their canonical equivalents so existing installations keep
 * working during the transition; the canonical name always wins.
 *
 * The bootstrap counterpart (envRebrandBootstrap.ts) applies the mirror at
 * import time so modules which snapshot `process.env` at load time see
 * canonical values too.
 */

import { LEGACY_ENV_NAMES } from './legacyEnvNames.generated.js'

const CLAUDE_CODE_PREFIX = 'CLAUDE_CODE_'
const CLAUDE_PREFIX = 'CLAUDE_'
const ANTHROPIC_PREFIX = 'ANTHROPIC_'
const CANONICAL_PREFIX = 'OPENCLAUDE_'

/**
 * Legacy names that are not OpenClaude settings: constants, protocol variables
 * consumed by hooks/plugins/SDKs, and the deliberately ignored config-dir alias.
 */
const NOT_RENAMED = new Set([
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_ENV_FILE',
  'CLAUDE_PROJECT_DIR',
  'CLAUDE_PLUGIN_ROOT',
  'CLAUDE_PLUGIN_DATA',
  'CLAUDE_AGENT_SDK_CLIENT_APP',
  'CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS',
  'CLAUDE_AGENT_SDK_MCP_NO_PREFIX',
  'CLAUDE_AGENT_SDK_VERSION',
  'CLAUDE_CODE_20250219_BETA_HEADER',
  'CLAUDE_CODE_DOCS_MAP_URL',
  'CLAUDE_CODE_GUIDE_AGENT',
  'CLAUDE_CODE_GUIDE_AGENT_TYPE',
  'CLAUDE_CODE_SETTINGS_SCHEMA_URL',
])

/** Map a legacy env name to its canonical name. */
export function toCanonicalEnvName(name: string): string | undefined {
  if (NOT_RENAMED.has(name) || !LEGACY_ENV_NAMES.has(name)) return undefined
  // Only the three custom picker settings are listed for this prefix.
  if (name.startsWith(ANTHROPIC_PREFIX)) {
    return `TWIGPINE_${name.slice(ANTHROPIC_PREFIX.length)}`
  }
  if (name.startsWith(CLAUDE_CODE_PREFIX)) {
    return `${CANONICAL_PREFIX}${name.slice(CLAUDE_CODE_PREFIX.length)}`
  }
  if (name.startsWith(CLAUDE_PREFIX)) {
    return `${CANONICAL_PREFIX}${name.slice(CLAUDE_PREFIX.length)}`
  }
  return undefined
}

/**
 * Canonicalize a single env key while preserving the original spelling of
 * unrelated keys. Unlike canonicalizeEnvKeys this keeps undefined values, so
 * it is safe for SDK env overrides where undefined means "unset this key".
 */
export function canonicalizeEnvEntryKey(name: string): string {
  return toCanonicalEnvName(name.toUpperCase()) ?? name
}

/**
 * Canonicalize env entries without losing which value wins. Canonical-named
 * entries are applied first and legacy aliases only fill gaps, so a legacy
 * spelling appearing later in the object cannot override an explicit
 * canonical value. Legacy aliases follow the same CLAUDE_CODE_*-before-CLAUDE_*
 * priority as applyLegacyEnvAliases. `undefined` values are preserved (SDK
 * "unset" semantics).
 */
export function canonicalizeEnvEntries<T>(
  entries: Iterable<readonly [string, T]>,
): Array<readonly [string, T]> {
  const result: Array<readonly [string, T]> = []
  const legacyCode: Array<readonly [string, T]> = []
  const legacyGeneric: Array<readonly [string, T]> = []
  const seen = new Set<string>()
  for (const [name, value] of entries) {
    const canonical = toCanonicalEnvName(name.toUpperCase())
    if (canonical === undefined) {
      result.push([name, value])
      seen.add(name)
    } else if (name.toUpperCase().startsWith(CLAUDE_CODE_PREFIX)) {
      legacyCode.push([canonical, value])
    } else {
      legacyGeneric.push([canonical, value])
    }
  }
  // CLAUDE_CODE_* is the more specific legacy prefix and wins over CLAUDE_*
  // when both map to the same canonical name, regardless of insertion order.
  for (const [name, value] of [...legacyCode, ...legacyGeneric]) {
    if (!seen.has(name)) {
      result.push([name, value])
      seen.add(name)
    }
  }
  return result
}

/**
 * Normalize an env object so legacy keys use canonical names. Canonical names
 * always win over a colliding legacy key regardless of insertion order.
 */
export function canonicalizeEnvKeys(
  env: Record<string, string | undefined> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {}
  const codeAliases: Array<[string, string]> = []
  const claudeAliases: Array<[string, string]> = []
  for (const [key, value] of Object.entries(env ?? {})) {
    if (value === undefined) continue
    // Settings env keys preserve user casing; match legacy prefixes
    // case-insensitively, as other settings-env allowlists do.
    const upper = key.toUpperCase()
    const canonical = toCanonicalEnvName(upper)
    if (canonical === undefined) {
      out[key] = value
    } else if (upper.startsWith(CLAUDE_CODE_PREFIX)) {
      codeAliases.push([canonical, value])
    } else {
      claudeAliases.push([canonical, value])
    }
  }
  // CLAUDE_CODE_* is the more specific legacy prefix and wins a collision,
  // matching applyLegacyEnvAliases and canonicalizeEnvEntries.
  for (const [canonical, value] of [...codeAliases, ...claudeAliases]) {
    if (out[canonical] === undefined) out[canonical] = value
  }
  return out
}

let warned = false

/**
 * Copy legacy values into canonical names when the canonical name is unset.
 * CLAUDE_CODE_* aliases win over a colliding CLAUDE_* alias.
 */
export function applyLegacyEnvAliases(
  env: NodeJS.ProcessEnv = process.env,
): void {
  const legacyNames: string[] = []
  const names = Object.keys(env)

  // Apply CLAUDE_CODE_* first: it is the more specific legacy prefix and wins
  // when both it and CLAUDE_* map to the same canonical name.
  for (const prefix of [CLAUDE_CODE_PREFIX, CLAUDE_PREFIX, ANTHROPIC_PREFIX]) {
    for (const name of names) {
      if (!name.startsWith(prefix)) continue
      const canonical = toCanonicalEnvName(name)
      if (!canonical || env[canonical] !== undefined) continue
      const value = env[name]
      if (value === undefined) continue
      env[canonical] = value
      legacyNames.push(name)
    }
  }

  if (warned || legacyNames.length === 0) return
  warned = true
  const preview = legacyNames.slice(0, 3).join(', ')
  const suffix = legacyNames.length > 3 ? ` and ${legacyNames.length - 3} more` : ''
  const replacements = new Set(
    legacyNames.map(name =>
      name.startsWith(ANTHROPIC_PREFIX) ? 'TWIGPINE_CUSTOM_MODEL_OPTION*' : 'OPENCLAUDE_*',
    ),
  )
  process.stderr.write(
    `OpenClaude: legacy environment variables (${preview}${suffix}) are deprecated; ` +
      `use ${[...replacements].join(' and ')} names instead.\n`,
  )
}

/** Test-only reset for the once-per-process deprecation notice. */
export function __resetLegacyEnvAliasWarningForTesting(): void {
  warned = false
}
