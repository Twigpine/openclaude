import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import * as storage from '../../../utils/secureStorage/index.js'
import * as delay from '../../../utils/sleep.js'
import { ClaudeAuthProvider, getServerKey } from '../auth.js'
import { McpRefreshLockUnavailableError, withMcpRefreshLock } from '../refreshLock.js'

test('MCP refresh fails closed under contention and concurrent callers share one refresh', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'refresh-'))
  const restore = snapshotEnv(['OPENCLAUDE_CONFIG_DIR'])
  process.env.OPENCLAUDE_CONFIG_DIR = dir
  const config = { type: 'http', url: 'https://example.invalid/mcp' } as const
  const key = getServerKey('server', config)
  const provider = new ClaudeAuthProvider('server', config)
  const data = {
    mcpOAuth: {
      [key]: {
        serverName: 'server', serverUrl: config.url, accessToken: 'expired',
        refreshToken: 'original', expiresAt: 1,
      },
    },
  }
  const secure = spyOn(storage, 'getSecureStorage').mockReturnValue({
    name: 'memory', read: () => data, readAsync: async () => data,
    update: () => ({ success: true }), delete: () => false,
  })
  const wait = spyOn(delay, 'sleep').mockResolvedValue(undefined)
  const request = spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 401 }))
  const refresh = spyOn(provider, 'refreshAuthorization')
  try {
    await withMcpRefreshLock('server', key, undefined, async owner => {
      expect(owner.acquired).toBe(true)
      await expect(provider.refreshAuthorization()).rejects.toBeInstanceOf(McpRefreshLockUnavailableError)
      expect(wait).toHaveBeenCalled()
      expect(request).not.toHaveBeenCalled()
    })
    refresh.mockClear()
    refresh.mockResolvedValue({ access_token: 'winner', token_type: 'Bearer' })
    const tokens = await Promise.all([provider.prepareRequest(), provider.prepareRequest()])
    expect(tokens.map(token => token?.access_token)).toEqual(['winner', 'winner'])
    expect(refresh).toHaveBeenCalledTimes(1)
  } finally {
    refresh.mockRestore()
    request.mockRestore()
    wait.mockRestore()
    secure.mockRestore()
    restore()
    await rm(dir, { recursive: true, force: true })
  }
})
