/**
 * True when `id` occurs in `name` as its own model token.
 *
 * A following `-<digit>` starts another version (`claude-opus-5-5`), so it
 * does not match the shorter id. An 8-digit snapshot date
 * (`claude-opus-4-8-20260101`) and provider suffixes such as `-v1` still match.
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
      if (after === '-') {
        const rest = haystack.slice(afterIndex + 1)
        if (/^\d{8}(?![a-z0-9_])/.test(rest)) {
          return true
        }
        if (/[0-9]/.test(rest.charAt(0))) {
          from = afterIndex
          continue
        }
      }
      return true
    }
    from = afterIndex
  }
  return false
}

/** Longer ids first so `claude-opus-5-5` is not read as `claude-opus-5`. */
export const CLAUDE_5_MODEL_IDS = [
  'claude-fable-5-2',
  'claude-opus-5-6',
  'claude-sonnet-5-6',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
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
  return (
    id === 'claude-opus-5-6' ||
    id === 'claude-opus-5-5' ||
    id === 'claude-opus-5'
  )
}

export function isClaude5HaikuModelId(name: string): boolean {
  return canonicalClaude5ModelId(name) === 'claude-haiku-5-5'
}

export function isClaudeFable52ModelId(name: string): boolean {
  return canonicalClaude5ModelId(name) === 'claude-fable-5-2'
}

/**
 * Opus 5.6, Sonnet 5.6, Opus 5.5, Sonnet 5.5, and Fable 5.2 return HTTP 400
 * for `tool_choice` `tool` and `any`. Opus 5, Sonnet 5, and Haiku 5.5 still
 * accept them.
 */
export function modelRejectsForcedToolChoice(name: string): boolean {
  const id = canonicalClaude5ModelId(name)
  return (
    id === 'claude-opus-5-6' ||
    id === 'claude-sonnet-5-6' ||
    id === 'claude-opus-5-5' ||
    id === 'claude-sonnet-5-5' ||
    id === 'claude-fable-5-2'
  )
}

/**
 * These models return HTTP 400 for `temperature`, `top_p`, and `top_k`.
 * Sonnet 5 still accepts sampling parameters.
 */
export function modelRejectsSamplingParameters(name: string): boolean {
  const id = canonicalClaude5ModelId(name)
  return (
    id === 'claude-opus-5' ||
    id === 'claude-opus-5-5' ||
    id === 'claude-opus-5-6' ||
    id === 'claude-sonnet-5-5' ||
    id === 'claude-sonnet-5-6' ||
    id === 'claude-fable-5-2' ||
    id === 'claude-haiku-5-5'
  )
}

/**
 * Opus 5.6, Sonnet 5.6, Opus 5.5, Sonnet 5.5, and Fable 5.2 run adaptive
 * thinking by default and return HTTP 400 for `thinking: { type: 'disabled' }`.
 */
export function modelRejectsDisabledThinking(name: string): boolean {
  const id = canonicalClaude5ModelId(name)
  return (
    id === 'claude-opus-5-6' ||
    id === 'claude-sonnet-5-6' ||
    id === 'claude-opus-5-5' ||
    id === 'claude-sonnet-5-5' ||
    id === 'claude-fable-5-2'
  )
}
