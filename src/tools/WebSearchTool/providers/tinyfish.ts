/**
 * TinyFish Search API adapter.
 * GET https://api.search.tinyfish.ai?query=...
 * Auth: X-API-Key: <TINYFISH_API_KEY>
 *
 * Explicit-only: selected with WEB_SEARCH_PROVIDER=tinyfish (or
 * /search tinyfish) and never part of the auto chain. TINYFISH_API_KEY is
 * required; free keys are available at https://agent.tinyfish.ai/api-keys.
 *
 * allowed_domains / blocked_domains are sent as include_domains /
 * exclude_domains, and the returned hits are filtered again on the client,
 * because the API can return pages from an excluded domain.
 */

import type { SearchInput, SearchProvider } from './types.js'
import { applyDomainFilters, safeHostname, type ProviderOutput } from './types.js'
import { withWebSearchTimeout } from './timeout.js'

const TINYFISH_SEARCH_URL = 'https://api.search.tinyfish.ai'
const MAX_DESCRIPTION_CHARS = 800
const MAX_ERROR_DETAIL_CHARS = 200

/** Bare host names for the API's domain filters, e.g. `www.Example.com/x` → `example.com`. */
function toDomainHosts(domains: string[] | undefined): string[] {
  const hosts = (domains ?? [])
    .map(d => d.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').split('/')[0]!.replace(/^www\./, ''))
    .filter(Boolean)
  return [...new Set(hosts)]
}

/** Flatten a snippet to one line and cap it at a word boundary. */
function describeSnippet(snippet: unknown): string | undefined {
  if (typeof snippet !== 'string') return undefined
  const excerpt = snippet.replace(/\s+/g, ' ').trim()
  if (!excerpt) return undefined
  if (excerpt.length <= MAX_DESCRIPTION_CHARS) return excerpt
  return `${excerpt.slice(0, MAX_DESCRIPTION_CHARS).replace(/\s+\S*$/, '')} …`
}

/** Trim an error body for a message, never echoing the key. */
function errorDetail(rawBody: string, key: string): string {
  const compact = rawBody.replace(/\s+/g, ' ').trim().split(key).join('[redacted]')
  if (!compact) return ''
  const clipped = compact.slice(0, MAX_ERROR_DETAIL_CHARS)
  return `: ${clipped}${compact.length > MAX_ERROR_DETAIL_CHARS ? '…' : ''}`
}

export const tinyfishProvider: SearchProvider = {
  name: 'tinyfish',

  isConfigured() {
    return Boolean(process.env.TINYFISH_API_KEY?.trim())
  },

  async search(input: SearchInput, signal?: AbortSignal): Promise<ProviderOutput> {
    const start = performance.now()
    const key = process.env.TINYFISH_API_KEY?.trim()
    if (!key) {
      throw new Error('TinyFish search requires TINYFISH_API_KEY (add one with /search key tinyfish)')
    }

    const url = new URL(TINYFISH_SEARCH_URL)
    url.searchParams.set('query', input.query)
    const includeHosts = toDomainHosts(input.allowed_domains)
    const excludeHosts = toDomainHosts(input.blocked_domains)
    if (includeHosts.length) url.searchParams.set('include_domains', includeHosts.join(','))
    if (excludeHosts.length) url.searchParams.set('exclude_domains', excludeHosts.join(','))

    const { response, rawBody } = await withWebSearchTimeout(async combinedSignal => {
      const response = await fetch(url.toString(), {
        method: 'GET',
        headers: { Accept: 'application/json', 'X-API-Key': key },
        signal: combinedSignal,
      })
      return { response, rawBody: await response.text() }
    }, signal, { providerName: 'TinyFish' })

    if (!response.ok) {
      const hint = response.status === 401 || response.status === 403
        ? ' (check TINYFISH_API_KEY)'
        : response.status === 429
          ? ' (rate limit exceeded)'
          : ''
      throw new Error(
        `TinyFish search error HTTP ${response.status}${hint}${errorDetail(rawBody, key)}`,
      )
    }

    let body: unknown
    try {
      body = JSON.parse(rawBody)
    } catch {
      body = undefined
    }
    const results = (body as { results?: unknown } | undefined)?.results
    if (!Array.isArray(results)) {
      throw new Error('TinyFish search returned an invalid response')
    }

    const hits = (results as unknown[]).flatMap(raw => {
      const rec = (raw ?? {}) as Record<string, unknown>
      const hitUrl = typeof rec.url === 'string' ? rec.url : ''
      if (!hitUrl) return []
      return [{
        title: typeof rec.title === 'string' && rec.title ? rec.title : hitUrl,
        url: hitUrl,
        description: describeSnippet(rec.snippet),
        source: safeHostname(hitUrl),
      }]
    })

    // An allowed list that normalizes to nothing must not turn into "no
    // filter": fail closed like applyDomainFilters does for a bad URL.
    if (input.allowed_domains?.length && includeHosts.length === 0) {
      return {
        hits: [],
        providerName: 'tinyfish',
        durationSeconds: (performance.now() - start) / 1000,
      }
    }

    return {
      hits: applyDomainFilters(hits, {
        ...input,
        // Filter with the same bare hosts sent to the API, so entries like
        // `https://docs.example.org/path` match the returned hostnames.
        allowed_domains: includeHosts.length ? includeHosts : undefined,
        blocked_domains: excludeHosts.length ? excludeHosts : undefined,
      }),
      providerName: 'tinyfish',
      durationSeconds: (performance.now() - start) / 1000,
    }
  },
}
