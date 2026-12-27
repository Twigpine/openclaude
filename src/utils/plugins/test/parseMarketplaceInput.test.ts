import { describe, expect, test } from 'bun:test'
import { parseMarketplaceInput } from '../parseMarketplaceInput.js'

describe('parseMarketplaceInput GitHub URLs', () => {
  test.each([
    'https://github.com/owner/repo',
    'https://github.com/owner/repo/',
    'https://github.com/owner/repo//',
    'https://github.com/owner/repo?tab=readme-ov-file',
    'https://github.com/owner/repo/?tab=readme-ov-file',
    'https://github.com/owner/repo.git',
    'https://github.com/owner/repo.git/',
  ])('resolves %s to the clone URL', async input => {
    expect(await parseMarketplaceInput(input)).toEqual({
      source: 'git',
      url: 'https://github.com/owner/repo.git',
    })
  })

  test('keeps the ref when the URL has a trailing slash', async () => {
    expect(
      await parseMarketplaceInput('https://github.com/owner/repo/#v1.2'),
    ).toEqual({
      source: 'git',
      url: 'https://github.com/owner/repo.git',
      ref: 'v1.2',
    })
  })

  test('keeps a repository name that contains .git', async () => {
    expect(
      await parseMarketplaceInput('https://github.com/owner/owner.github.io/'),
    ).toEqual({
      source: 'git',
      url: 'https://github.com/owner/owner.github.io.git',
    })
  })
})
