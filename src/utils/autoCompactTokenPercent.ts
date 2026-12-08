/**
 * Token-percent auto-compaction trigger (#2300).
 *
 * The persisted `/config` preference (`autoCompactTokenPercent`) and the
 * `OPENCLAUDE_AUTOCOMPACT_PCT_OVERRIDE` environment variable both express an
 * earlier auto-compact threshold as a percentage of effective context.
 * getAutoCompactThreshold() applies the resolved percentage as earlier-only.
 *
 * Kept dependency-free so the settings UI and autoCompact can share it
 * without importing each other.
 */

const MIN_AUTO_COMPACT_TOKEN_PERCENT = 1
const MAX_AUTO_COMPACT_TOKEN_PERCENT = 99

export const AUTO_COMPACT_TOKEN_PERCENT_PRESETS = [
  50, 55, 60, 65, 70, 75, 80, 85, 90,
] as const

/**
 * Normalize a persisted value or a `/config` picker option ("75" or "75%").
 * Returns undefined for anything that is not an integer from 1 through 99,
 * so invalid values never take effect.
 */
export function normalizeAutoCompactTokenPercent(
  value: unknown,
): number | undefined {
  let parsed = Number.NaN
  if (typeof value === 'number') {
    parsed = value
  } else if (typeof value === 'string') {
    const match = /^\s*(\d+)\s*%?\s*$/.exec(value)
    if (match) parsed = Number(match[1])
  }
  return Number.isInteger(parsed) &&
    parsed >= MIN_AUTO_COMPACT_TOKEN_PERCENT &&
    parsed <= MAX_AUTO_COMPACT_TOKEN_PERCENT
    ? parsed
    : undefined
}

/** Parse OPENCLAUDE_AUTOCOMPACT_PCT_OVERRIDE with its existing (0, 100] rule. */
export function parseAutoCompactPctEnvOverride(
  value: string | undefined,
): number | undefined {
  if (!value) return undefined
  const parsed = parseFloat(value)
  return !isNaN(parsed) && parsed > 0 && parsed <= 100 ? parsed : undefined
}

/**
 * An explicit, valid saved percentage takes precedence over the environment
 * override. With no valid saved value, the environment override applies;
 * otherwise no percentage applies and the normal threshold is used.
 */
export function resolveAutoCompactTokenPercent(
  savedValue: unknown,
  envValue: string | undefined,
): number | undefined {
  return (
    normalizeAutoCompactTokenPercent(savedValue) ??
    parseAutoCompactPctEnvOverride(envValue)
  )
}
