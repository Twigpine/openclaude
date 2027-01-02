import { describe, expect, test } from 'bun:test'
import { all, toArray } from '../generators.js'

describe('all', () => {
  test('preserves undefined values yielded by an async generator', async () => {
    async function* values(): AsyncGenerator<string | undefined, void> {
      yield undefined
      yield 'after-undefined'
    }

    await expect(toArray(all([values()]))).resolves.toEqual([
      undefined,
      'after-undefined',
    ])
  })
})
