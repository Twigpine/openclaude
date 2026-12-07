/**
 * True when `id` occurs in `name` as its own model token.
 *
 * A following `-<digit>` starts another version (`claude-opus-5-5`), so it
 * does not match the shorter id. Provider suffixes such as `-v1` still match.
 * `_` stays inside the token, so `custom_claude-opus-5` does not match.
 */
export function matchesModelIdAtBoundary(name: string, id: string): boolean {
  if (id.length === 0) return false
  const haystack = name.toLowerCase()
  const needle = id.toLowerCase()
  let from = 0
  while (from < haystack.length) {
    const index = haystack.indexOf(needle, from)
    if (index < 0) return false
    const before = index === 0 ? '' : haystack.charAt(index - 1)
    const afterIndex = index + needle.length
    const after = haystack.charAt(afterIndex)
    const isTokenChar = (ch: string) => ch !== '' && /[a-z0-9_]/.test(ch)
    if (!isTokenChar(before) && !isTokenChar(after)) {
      if (after === '-' && /[0-9]/.test(haystack.charAt(afterIndex + 1))) {
        from = afterIndex
        continue
      }
      return true
    }
    from = afterIndex
  }
  return false
}

/** Longer ids first so `claude-opus-5-5` is not read as `claude-opus-5`. */
export const CLAUDE_5_MODEL_IDS = [
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-opus-5',
  'claude-sonnet-5',
] as const

export type Claude5ModelId = (typeof CLAUDE_5_MODEL_IDS)[number]

export function canonicalClaude5ModelId(
  name: string,
): Claude5ModelId | undefined {
  return CLAUDE_5_MODEL_IDS.find(id => matchesModelIdAtBoundary(name, id))
}

export function isClaude5ModelId(name: string): boolean {
  return canonicalClaude5ModelId(name) !== undefined
}

export function isClaude5OpusModelId(name: string): boolean {
  const id = canonicalClaude5ModelId(name)
  return id === 'claude-opus-5-5' || id === 'claude-opus-5'
}
