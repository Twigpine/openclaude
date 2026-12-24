/**
 * Mojeek Search API adapter.
 * GET https://api.mojeek.com/search?q=...&fmt=json
 * Auth: api_key query parameter
 */

import type { SearchInput, SearchProvider } from './types.js'
import { applyDomainFilters, safeHostname, type ProviderOutput } from './types.js'
import { fetchJsonWithWebSearchTimeout } from './timeout.js'

export const mojeekProvider: SearchProvider = {
  name: 'mojeek',

  isConfigured() {
    return Boolean(process.env.MOJEEK_API_KEY)
  },

  async search(input: SearchInput, signal?: AbortSignal): Promise<ProviderOutput> {
    const start = performance.now()

    const url = new URL('https://api.mojeek.com/search')
    url.searchParams.set('q', input.query)
    url.searchParams.set('fmt', 'json')
    url.searchParams.set('t', '10')
    if (process.env.MOJEEK_API_KEY) {
      url.searchParams.set('api_key', process.env.MOJEEK_API_KEY)
    }

    const data = (await fetchJsonWithWebSearchTimeout(
      url.toString(),
      {
        headers: { Accept: 'application/json' },
      },
      signal,
      { providerName: 'Mojeek' },
    )) as
      | { response?: { status?: unknown; results?: unknown }; results?: unknown }
      | undefined

    // Mojeek reports errors (bad key, daily limit) in the body of a 200 response.
    const status = data?.response?.status
    if (typeof status === 'string' && status !== 'OK') {
      throw new Error(`Mojeek search error: ${status}`)
    }

    const nestedResults = data?.response?.results
    const rawResults = Array.isArray(nestedResults)
      ? nestedResults
      : Array.isArray(data?.results)
        ? data.results
        : []

    const hits = (rawResults as unknown[]).map((r) => {
      const rec = (r ?? {}) as Record<string, unknown>
      const url = typeof rec.url === 'string' ? rec.url : ''
      return {
        title: typeof rec.title === 'string' ? rec.title : '',
        url,
        description:
          typeof rec.snippet === 'string'
            ? rec.snippet
            : typeof rec.desc === 'string'
              ? rec.desc
              : undefined,
        source: url ? safeHostname(url) : undefined,
      }
    })

    return {
      hits: applyDomainFilters(hits, input),
      providerName: 'mojeek',
      durationSeconds: (performance.now() - start) / 1000,
    }
  },
}
