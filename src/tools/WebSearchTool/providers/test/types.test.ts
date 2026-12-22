import { describe, expect, test } from 'bun:test'
import { applyDomainFilters, hostMatchesDomain, normalizeHit, safeHostname } from '../types.js'

// ---------------------------------------------------------------------------
// safeHostname
// ---------------------------------------------------------------------------

describe('safeHostname', () => {
  test('returns hostname for valid URL', () => {
    expect(safeHostname('https://example.com/path')).toBe('example.com')
  })

  test('returns hostname with subdomain', () => {
    expect(safeHostname('https://api.example.com/v1')).toBe('api.example.com')
  })

  test('returns undefined for invalid URL', () => {
    expect(safeHostname('not-a-url')).toBeUndefined()
  })

  test('returns undefined for empty string', () => {
    expect(safeHostname('')).toBeUndefined()
  })

  test('returns undefined for undefined', () => {
    expect(safeHostname(undefined)).toBeUndefined()
  })

  test('returns undefined for relative path', () => {
    expect(safeHostname('/path/only')).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// hostMatchesDomain
// ---------------------------------------------------------------------------

describe('hostMatchesDomain', () => {
  test('exact match', () => {
    expect(hostMatchesDomain('example.com', 'example.com')).toBe(true)
  })

  test('subdomain match', () => {
    expect(hostMatchesDomain('sub.example.com', 'example.com')).toBe(true)
    expect(hostMatchesDomain('deep.sub.example.com', 'example.com')).toBe(true)
  })

  test('suffix collision is blocked (badexample.com ≠ example.com)', () => {
    expect(hostMatchesDomain('badexample.com', 'example.com')).toBe(false)
  })

  test('different domain', () => {
    expect(hostMatchesDomain('other.com', 'example.com')).toBe(false)
  })

  test('partial word collision is blocked', () => {
    expect(hostMatchesDomain('notexample.com', 'example.com')).toBe(false)
    expect(hostMatchesDomain('xample.com', 'example.com')).toBe(false)
  })

  test('matching is case-insensitive on the domain (host is already lowercased)', () => {
    // `domain` comes from caller input and may be capitalized; hosts are
    // case-insensitive, so a mixed-case entry must still match.
    expect(hostMatchesDomain('example.com', 'Example.com')).toBe(true)
    expect(hostMatchesDomain('sub.example.com', 'Example.COM')).toBe(true)
    expect(hostMatchesDomain('reddit.com', 'Reddit.com')).toBe(true)
    // A mixed-case lookalike still must not match.
    expect(hostMatchesDomain('notexample.com', 'Example.com')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// normalizeHit
// ---------------------------------------------------------------------------

describe('normalizeHit', () => {
  test('extracts standard fields', () => {
    const hit = normalizeHit({ title: 'Test', url: 'https://example.com' })
    expect(hit).toEqual({ title: 'Test', url: 'https://example.com' })
  })

  test('extracts alternative field names (headline, link, snippet)', () => {
    const hit = normalizeHit({
      headline: 'Test',
      link: 'https://ex.com',
      snippet: 'desc',
    })
    expect(hit?.title).toBe('Test')
    expect(hit?.url).toBe('https://ex.com')
    expect(hit?.description).toBe('desc')
  })

  test('extracts source from various keys', () => {
    const hit = normalizeHit({
      title: 'T',
      url: 'https://example.com',
      displayLink: 'example.com',
    })
    expect(hit?.source).toBe('example.com')
  })

  test('returns null for empty object', () => {
    expect(normalizeHit({})).toBeNull()
  })

  test('returns null for null input', () => {
    expect(normalizeHit(null)).toBeNull()
  })

  test('returns null for non-object input', () => {
    expect(normalizeHit('string')).toBeNull()
    expect(normalizeHit(42)).toBeNull()
  })

  test('uses url as title when title missing', () => {
    const hit = normalizeHit({ url: 'https://example.com' })
    expect(hit?.title).toBe('https://example.com')
    expect(hit?.url).toBe('https://example.com')
  })
})

// ---------------------------------------------------------------------------
// applyDomainFilters
// ---------------------------------------------------------------------------

describe('applyDomainFilters', () => {
  test('filters blocked domains', () => {
    const hits = [
      { title: 'good', url: 'https://example.com/page' },
      { title: 'bad', url: 'https://badsite.com/page' },
    ]
    const result = applyDomainFilters(hits, {
      query: 'test',
      blocked_domains: ['badsite.com'],
    })
    expect(result).toHaveLength(1)
    expect(result[0].url).toBe('https://example.com/page')
  })

  test('blocks a capitalized blocked_domains entry (case-insensitive)', () => {
    const hits = [
      { title: 'good', url: 'https://example.com/page' },
      { title: 'blocked', url: 'https://reddit.com/r/x' },
    ]
    const result = applyDomainFilters(hits, {
      query: 'test',
      blocked_domains: ['Reddit.com'],
    })
    expect(result).toHaveLength(1)
    expect(result[0].url).toBe('https://example.com/page')
  })

  test('keeps a hit for a capitalized allowed_domains entry (case-insensitive)', () => {
    const hits = [{ title: 'good', url: 'https://github.com/openai' }]
    const result = applyDomainFilters(hits, {
      query: 'test',
      allowed_domains: ['GitHub.com'],
    })
    expect(result).toHaveLength(1)
    expect(result[0].url).toBe('https://github.com/openai')
  })

  test('keeps malformed URLs when filtering blocked (security)', () => {
    const hits = [{ title: 'weird', url: 'not-a-valid-url' }]
    const result = applyDomainFilters(hits, {
      query: 'test',
      blocked_domains: ['example.com'],
    })
    // Can't confirm it's blocked → keep it
    expect(result).toHaveLength(1)
  })

  test('filters allowed domains only', () => {
    const hits = [
      { title: 'good', url: 'https://example.com/page' },
      { title: 'bad', url: 'https://other.com/page' },
    ]
    const result = applyDomainFilters(hits, {
      query: 'test',
      allowed_domains: ['example.com'],
    })
    expect(result).toHaveLength(1)
    expect(result[0].url).toBe('https://example.com/page')
  })

  test('drops malformed URLs when filtering allowed (security)', () => {
    const hits = [{ title: 'weird', url: 'not-a-valid-url' }]
    const result = applyDomainFilters(hits, {
      query: 'test',
      allowed_domains: ['example.com'],
    })
    // Can't confirm it's allowed → drop it
    expect(result).toHaveLength(0)
  })

  test('handles subdomain matching', () => {
    const hits = [{ title: 't', url: 'https://sub.example.com/page' }]
    const blocked = applyDomainFilters(hits, {
      query: 'test',
      blocked_domains: ['example.com'],
    })
    expect(blocked).toHaveLength(0)

    const allowed = applyDomainFilters(hits, {
      query: 'test',
      allowed_domains: ['example.com'],
    })
    expect(allowed).toHaveLength(1)
  })

  test('returns all hits when no domain filters', () => {
    const hits = [
      { title: 'a', url: 'https://a.com' },
      { title: 'b', url: 'https://b.com' },
    ]
    const result = applyDomainFilters(hits, { query: 'test' })
    expect(result).toHaveLength(2)
  })

  test('combines blocked and allowed filters', () => {
    const hits = [
      { title: 'good', url: 'https://example.com/page' },
      { title: 'blocked', url: 'https://badsite.com/page' },
      { title: 'other', url: 'https://other.com/page' },
    ]
    const result = applyDomainFilters(hits, {
      query: 'test',
      blocked_domains: ['badsite.com'],
      allowed_domains: ['example.com'],
    })
    expect(result).toHaveLength(1)
    expect(result[0].url).toBe('https://example.com/page')
  })

  test('does NOT match suffix collision (badexample.com blocked does not affect example.com)', () => {
    const hits = [
      { title: 'good', url: 'https://example.com/page' },
      { title: 'collision', url: 'https://badexample.com/page' },
    ]
    const blocked = applyDomainFilters(hits, {
      query: 'test',
      blocked_domains: ['example.com'],
    })
    // Only exact/subdomain of example.com is blocked, not badexample.com
    expect(blocked).toHaveLength(1)
    expect(blocked[0].url).toBe('https://badexample.com/page')
  })

  test('allowed_domains does NOT match suffix collision', () => {
    const hits = [
      { title: 'good', url: 'https://example.com/page' },
      { title: 'collision', url: 'https://badexample.com/page' },
    ]
    const allowed = applyDomainFilters(hits, {
      query: 'test',
      allowed_domains: ['example.com'],
    })
    // Only exact/subdomain of example.com is allowed
    expect(allowed).toHaveLength(1)
    expect(allowed[0].url).toBe('https://example.com/page')
  })
})
