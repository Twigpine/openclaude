/**
 * Compatibility bridge for the OPENCLAUDE_* and TWIGPINE_* namespaces.
 *
 * OpenClaude used to share Claude Code's environment namespace, so setting a
 * variable for either program changed the behavior of the other. First-party
 * settings use OPENCLAUDE_* and Anthropic settings use TWIGPINE_*. We mirror
 * legacy names into their canonical equivalents so existing installations keep
 * working during the transition; the canonical name always wins.
 *
 * The bootstrap counterpart (envRebrandBootstrap.ts) applies the mirror at
 * import time so modules which snapshot `process.env` at load time see
 * canonical values too.
 */

import { hash } from 'node:crypto'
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

// Don't pair a credential with another program's endpoint, or let an
// inherited bearer token override an explicit API key. Treat each route's
// authentication and destination as a unit within the same env source.
const ROUTE_KEYS = [
  [
    'TWIGPINE_API_KEY', 'TWIGPINE_AUTH_TOKEN', 'TWIGPINE_BASE_URL',
    'TWIGPINE_CUSTOM_HEADERS', 'TWIGPINE_FIRST_PARTY_PROXY_HOSTS',
    'TWIGPINE_UNIX_SOCKET',
  ],
  ['TWIGPINE_FOUNDRY_API_KEY', 'TWIGPINE_FOUNDRY_BASE_URL', 'TWIGPINE_FOUNDRY_RESOURCE'],
]

function blockConflictingAliases(seen: Set<string>): void {
  for (const keys of ROUTE_KEYS) {
    if (keys.some(key => seen.has(key))) {
      for (const key of keys) seen.add(key)
    }
  }
}

/** Map a legacy env name to its canonical name. */
export function toCanonicalEnvName(name: string): string | undefined {
  if (NOT_RENAMED.has(name) || !LEGACY_ENV_NAMES.has(name)) return undefined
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
  blockConflictingAliases(seen)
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
  const entries = Object.entries(env ?? {}).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  )
  return Object.fromEntries(canonicalizeEnvEntries(entries))
}

// Identify bootstrap copies even if a host later rotates the legacy value.
// Keep fingerprints so the bridge doesn't retain old credentials.
const inheritedAliases = new Map<string, string>()

function isInheritedAlias(name: string): boolean {
  const fingerprint = inheritedAliases.get(name)
  const value = process.env[name]
  return fingerprint !== undefined && value !== undefined &&
    hash('sha256', value) === fingerprint
}

/** Follow host refreshes only while the shell fallback is still in effect. */
export function getEnvApiKey(): string | undefined {
  return isInheritedAlias('TWIGPINE_API_KEY')
    ? process.env.ANTHROPIC_API_KEY
    : process.env.TWIGPINE_API_KEY
}

export function shadowedProviderAliases(names: Iterable<string>): string[] {
  if (!inheritedAliases.size) return []
  const blocked = new Set(names)
  blockConflictingAliases(blocked)
  const shadowed: string[] = []
  for (const canonical of inheritedAliases.keys()) {
    if (blocked.has(canonical) && isInheritedAlias(canonical)) {
      shadowed.push(canonical)
    }
  }
  return shadowed
}

// Run under the SDK env mutex when applying overrides. Explicit unsets
// participate in the same snapshot/restore as the caller's own entries.
export function sdkEnvEntries(entries: [string, string | undefined][]) {
  const result = canonicalizeEnvEntries(entries)
  const supplied = new Set(entries.map(([key]) => key))
  for (const name of shadowedProviderAliases(supplied)) {
    if (!supplied.has(name)) result.push([name, undefined])
  }
  return result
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
  const blocked = new Set(names.filter(name => env[name] !== undefined))
  blockConflictingAliases(blocked)

  // Apply CLAUDE_CODE_* first: it is the more specific legacy prefix and wins
  // when both it and CLAUDE_* map to the same canonical name.
  for (const prefix of [CLAUDE_CODE_PREFIX, CLAUDE_PREFIX, ANTHROPIC_PREFIX]) {
    for (const name of names) {
      if (!name.startsWith(prefix)) continue
      const canonical = toCanonicalEnvName(name)
      if (!canonical || blocked.has(canonical) || env[canonical] !== undefined) continue
      const value = env[name]
      if (value === undefined) continue
      if (env === process.env && prefix === ANTHROPIC_PREFIX) {
        inheritedAliases.set(canonical, hash('sha256', value))
      }
      env[canonical] = value
      legacyNames.push(name)
    }
  }

  if (warned || legacyNames.length === 0) return
  warned = true
  const preview = legacyNames.slice(0, 3).join(', ')
  const suffix = legacyNames.length > 3 ? ` and ${legacyNames.length - 3} more` : ''
  const replacements = new Set(legacyNames.map(name =>
    name.startsWith(ANTHROPIC_PREFIX) ? 'TWIGPINE_*' : 'OPENCLAUDE_*',
  ))
  process.stderr.write(
    `OpenClaude: legacy environment variables (${preview}${suffix}) are deprecated; ` +
      `use ${[...replacements].join(' and ')} names instead.\n`,
  )
}

/** Test-only reset for the once-per-process deprecation notice. */
export function __resetLegacyEnvAliasWarningForTesting(): void {
  warned = false
}
