import { expect, test } from 'bun:test'
import { getCwd, runWithCwdOverride } from '../cwd.js'

test('overlapping agents keep separate working directories when the first finishes early', async () => {
  const parent = getCwd()
  const first = runWithCwdOverride('/first', async () => {
    await Promise.resolve() // Resume after the second override starts.
    return getCwd()
  })
  const second = runWithCwdOverride('/second', async () => {
    await first
    return getCwd()
  })

  expect(await Promise.all([first, second])).toEqual(['/first', '/second'])
  expect(getCwd()).toBe(parent)
})
