import { describe, expect, it } from 'bun:test'
import { getQueryTerms, rankMemories, type RankableMemory } from '../memoryRanking.js'

function memory(path: string, title: string, description: string, content = ''): RankableMemory {
  return { path, title, description, content }
}

const pnpm = memory('feedback_pnpm.md', 'Use pnpm, never npm', 'Always install packages with pnpm', 'A stray lockfile fails CI.')
const push = memory('feedback_push.md', 'No force-push', 'Never force-push shared branches', 'Ask before you do it on main.')
const invoice = memory('project_rounding.md', 'Currency rules', 'How invoices are rounded', 'Retries are not affected.')
const all = [pnpm, push, invoice]

function names(query: string, memories = all, limit = 10): string[] {
  return rankMemories(query, memories, limit).map(hit => hit.memory.path)
}

describe('getQueryTerms', () => {
  it('drops common words and folds word endings', () => {
    expect(getQueryTerms('can you add the retries for these invoices?')).toEqual(['add', 'retri', 'invoic'])
    expect(getQueryTerms('invoice')).toEqual(['invoic'])
  })

  it('splits identifiers and paths into their words', () => {
    expect(getQueryTerms('config/flags.yaml')).toEqual(['config', 'flag', 'yaml'])
  })

  it('returns nothing for a query made of common words', () => {
    expect(getQueryTerms("yes, that's what I want")).toEqual([])
    expect(getQueryTerms("I don't, we'll see what you're a")).toEqual(['see'])
    expect(getQueryTerms('  ?! ')).toEqual([])
  })
})

describe('rankMemories', () => {
  it('returns nothing for a message unrelated to every memory', () => {
    expect(names('how do I center a div')).toEqual([])
    expect(names('yes please do it')).toEqual([])
  })

  it('does not match a word that only starts with a query word', () => {
    expect(names('pack')).toEqual([])
  })

  it('finds a word inside a hyphenated term', () => {
    expect(names('push my branch')).toEqual(['feedback_push.md'])
  })

  it('matches across plural and verb endings', () => {
    expect(names('retrying the invoice')).toEqual(['project_rounding.md'])
  })

  it.each([
    ['cookie', 'Cookies'],
    ['setting', 'Settings'],
    ['added', 'Add'],
    ['running', 'Runs'],
    ['class', 'Classes'],
  ])('matches %s with %s', (query, title) => {
    expect(names(query, [memory('x.md', title, 'x')])).toEqual(['x.md'])
  })

  it.each(['things', 'uses', 'needs', 'shows', 'using'])('ignores the inflected common word %s', word => {
    expect(getQueryTerms(word)).toEqual([])
    expect(names(word, [memory('x.md', 'Thing use need show', 'x')])).toEqual([])
  })

  it('keeps a word that only shares its stem with a common word', () => {
    expect(names('news', [memory('x.md', 'News feed', 'x')])).toEqual(['x.md'])
    expect(getQueryTerms('go')).toEqual(['go'])
  })

  it('keeps Go searchable as a language name', () => {
    expect(names('How do I use Go?', [memory('go.md', 'Go toolchain', 'x')])).toEqual(['go.md'])
  })

  it.each(['C++', 'C#', 'R'])('keeps %s searchable as a language name', language => {
    expect(names(`I want to use ${language}`, [memory('x.md', `${language} toolchain`, 'x')])).toEqual(['x.md'])
  })

  it('tells C, C++ and C# apart', () => {
    const languages = ['C', 'C++', 'C#'].map(name => memory(name, `${name} toolchain`, 'x'))
    for (const { path } of languages) expect(names(`I want to use ${path}`, languages)).toEqual([path])
  })

  it('matches the folder a memory is stored in', () => {
    const nested = memory('projects/kraken/notes.md', 'Notes', 'x')
    expect(names('kraken', [...all, nested])).toEqual(['projects/kraken/notes.md'])
  })

  it('ranks a title or description match above a body match', () => {
    const body = memory('body.md', 'Other', 'Other', 'mentions sentry once')
    const title = memory('title.md', 'Sentry projects', 'Other', '')
    expect(names('sentry', [body, title])).toEqual(['title.md', 'body.md'])
  })

  it('ranks a rare word above a frequent one', () => {
    const memories = [
      ...Array.from({ length: 8 }, (_, i) => memory(`billing${i}.md`, 'Billing note', 'x')),
      memory('kraken.md', 'Kraken outage', 'x'),
    ]
    expect(names('billing kraken', memories)[0]).toBe('kraken.md')
  })

  it('drops hits far below the best one and respects the limit', () => {
    const strong = memory('strong.md', 'redis session ttl cluster cache', 'x')
    const weak = memory('weak.md', 'x', 'x', 'redis')
    expect(names('redis session ttl cluster cache', [weak, strong])).toEqual(['strong.md'])
    expect(names('install or push invoices', all, 2)).toHaveLength(2)
  })

  it('matches words outside ASCII', () => {
    expect(names('развертывание', [memory('ru.md', 'Развертывание', 'x')])).toEqual(['ru.md'])
  })
})
