import { expect, spyOn, test } from 'bun:test'
import { snapshotEnv } from '../../test/envSnapshot.js'
import { refreshCodexAccessTokenIfNeeded } from '../codexCredentials.js'
import * as storage from '../secureStorage/index.js'
import { plainTextStorage } from '../secureStorage/plainTextStorage.js'

test('concurrent Codex refreshes redeem the refresh token only once', async () => {
  const restore = snapshotEnv(['CODEX_API_KEY', 'OPENCLAUDE_SIMPLE'], { clear: true })
  let data: storage.SecureStorageData = { codex: { accessToken: 'old', refreshToken: 'original' } }
  const secure = spyOn(storage, 'getSecureStorage').mockReturnValue({
    name: 'memory',
    read: () => data,
    readAsync: async () => data,
    update: next => {
      data = next
      return { success: true }
    },
    delete: () => false,
  })
  const fallback = spyOn(plainTextStorage, 'read').mockReturnValue(null)
  const request = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      async () => Response.json({ access_token: 'new', refresh_token: 'rotated' }),
      { preconnect: fetch.preconnect },
    ),
  )
  try {
    const refresh = () => refreshCodexAccessTokenIfNeeded({ force: true })
    const results = await Promise.all([refresh(), refresh()])
    expect(request).toHaveBeenCalledTimes(1)
    expect(results.map(result => result.credentials?.accessToken)).toEqual(['new', 'new'])
    expect(data.codex?.refreshToken).toBe('rotated')
  } finally {
    request.mockRestore()
    fallback.mockRestore()
    secure.mockRestore()
    restore()
  }
})
