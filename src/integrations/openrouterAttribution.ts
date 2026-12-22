/**
 * OpenRouter app attribution (https://openrouter.ai/docs/app-attribution).
 *
 * OpenRouter credits usage to the app named by these headers. `HTTP-Referer` is
 * the app's permanent identity: changing it registers a new app and leaves the
 * existing usage history behind.
 */
const OPENROUTER_ATTRIBUTION_HEADERS = {
  'HTTP-Referer': 'https://openclaude.twigpine.com',
  'X-OpenRouter-Title': 'OpenClaude',
  'X-OpenRouter-Categories': 'cli-agent,programming-app',
} as const

const ATTRIBUTION_HEADER_NAMES = new Set([
  ...Object.keys(OPENROUTER_ATTRIBUTION_HEADERS).map(name =>
    name.toLowerCase(),
  ),
  // Legacy spelling of X-OpenRouter-Title that OpenRouter still accepts.
  'x-title',
])

export function isOpenRouterUrl(value: string | undefined): boolean {
  if (!value) return false
  try {
    const url = new URL(value.trim())
    return (
      url.protocol === 'https:' &&
      (url.hostname === 'openrouter.ai' ||
        url.hostname.endsWith('.openrouter.ai'))
    )
  } catch {
    return false
  }
}

/**
 * Attribution headers for an inference request to `baseUrl`, or none when it does
 * not go to OpenRouter. Keyed on the destination rather than the route id, because an
 * `openrouter` profile can point at a user's proxy and other profiles can point
 * at OpenRouter.
 *
 * A caller that sets any attribution header is identifying its own app, so
 * OpenClaude's identity is withheld entirely instead of mixing the two.
 */
export function getOpenRouterAttributionHeaders(
  baseUrl: string | undefined,
  ...callerHeaders: Array<Readonly<Record<string, string>> | undefined>
): Record<string, string> {
  if (!isOpenRouterUrl(baseUrl)) return {}
  const callerSetsAttribution = callerHeaders.some(headers =>
    Object.keys(headers ?? {}).some(name =>
      ATTRIBUTION_HEADER_NAMES.has(name.trim().toLowerCase()),
    ),
  )
  return callerSetsAttribution ? {} : { ...OPENROUTER_ATTRIBUTION_HEADERS }
}
