import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test'
import { feature } from 'bun:bundle'
import { existsSync } from 'fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import { withMockMacro } from '../../../test/mockMacro.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import {
  getClaudeConfigHomeDirOverrideForTesting,
  setClaudeConfigHomeDirForTesting,
} from '../../envUtils.js'
import { resetSettingsCache } from '../../settings/settingsCache.js'
import { parseDeepLink } from '../parseDeepLink.js'
import { ensureDeepLinkProtocolRegistered } from '../registerProtocol.js'

describe('parseDeepLink', () => {
  test('parses an open action with cwd, repo, and query', () => {
    const action = parseDeepLink(
      'claude-cli://open?cwd=/tmp/work&repo=owner/repo&q=fix%20the%20tests',
    )

    expect(action).toEqual({
      cwd: '/tmp/work',
      repo: 'owner/repo',
      query: 'fix the tests',
    })
  })

  test('keeps the query when only a working directory is supplied', () => {
    const uri = 'claude-cli://open?q=hello&cwd=%2Ftmp%2Fwork'

    expect(parseDeepLink(uri)).toEqual({ cwd: '/tmp/work', query: 'hello' })
  })

  test('rejects a relative cwd', () => {
    expect(() => parseDeepLink('claude-cli://open?cwd=relative/path')).toThrow(
      'absolute path',
    )
  })

  test('rejects a malformed repo slug', () => {
    expect(() => parseDeepLink('claude-cli://open?repo=not-a-slug')).toThrow(
      'owner/repo',
    )
  })

  test('rejects unknown actions and wrong schemes', () => {
    expect(() => parseDeepLink('claude-cli://delete')).toThrow(
      'Unknown deep link action',
    )
    expect(() => parseDeepLink('https://open')).toThrow('claude-cli')
  })
})

describe('handleUriArgIfEnabled gate', () => {
  const handleDeepLinkUriSpy = mock(async (_uri: string) => 0)
  let realProtocolHandler: Record<string, unknown>
  let realConfig: Record<string, unknown>
  let handleUriArgIfEnabled: typeof import('../handleUriArg.js').handleUriArgIfEnabled

  beforeAll(async () => {
    await acquireSharedMutationLock('deepLinkGate.test.ts:handleUriArg')
    realProtocolHandler = {
      ...(await import(`../protocolHandler.js?real=${Date.now()}-${Math.random()}`)),
    }
    mock.module('../protocolHandler.js', () => ({
      ...realProtocolHandler,
      handleDeepLinkUri: handleDeepLinkUriSpy,
    }))
    realConfig = {
      ...(await import(`../../config.js?real=${Date.now()}-${Math.random()}`)),
    }
    mock.module('../../config.js', () => ({
      ...realConfig,
      enableConfigs: () => {},
    }))
    ;({ handleUriArgIfEnabled } = await import(
      `../handleUriArg.js?deepLinkGate=${Date.now()}-${Math.random()}`
    ))
  })

  afterAll(() => {
    try {
      mock.module('../protocolHandler.js', () => realProtocolHandler)
      mock.module('../../config.js', () => realConfig)
    } finally {
      releaseSharedMutationLock()
    }
  })

  test('dispatches --handle-uri to the deep-link handler only when the flag is on', async () => {
    handleDeepLinkUriSpy.mockClear()
    const code = await handleUriArgIfEnabled([
      'node',
      'openclaude',
      '--handle-uri',
      'claude-cli://open?cwd=/tmp',
    ])

    if (feature('LODESTONE')) {
      expect(handleDeepLinkUriSpy).toHaveBeenCalledWith(
        'claude-cli://open?cwd=/tmp',
      )
      expect(code).toBe(0)
    } else {
      expect(handleDeepLinkUriSpy).not.toHaveBeenCalled()
      expect(code).toBeUndefined()
    }
  })

  test('dispatches the native binary argv layout', async () => {
    handleDeepLinkUriSpy.mockClear()
    // The registered Exec line launches `<exec> --handle-uri %u`, so a
    // native install sees the flag at argv[1], not argv[2].
    const code = await handleUriArgIfEnabled([
      'openclaude',
      '--handle-uri',
      'claude-cli://open?cwd=/tmp',
    ])

    if (feature('LODESTONE')) {
      expect(handleDeepLinkUriSpy).toHaveBeenCalledWith(
        'claude-cli://open?cwd=/tmp',
      )
      expect(code).toBe(0)
    } else {
      expect(handleDeepLinkUriSpy).not.toHaveBeenCalled()
      expect(code).toBeUndefined()
    }
  })

  test('ignores a missing or absent uri argument', async () => {
    handleDeepLinkUriSpy.mockClear()
    expect(await handleUriArgIfEnabled(['node', 'openclaude'])).toBeUndefined()
    expect(
      await handleUriArgIfEnabled(['node', 'openclaude', '--handle-uri']),
    ).toBeUndefined()
    expect(handleDeepLinkUriSpy).not.toHaveBeenCalled()
  })

  test('does not treat another option\'s operand as a handler invocation', async () => {
    handleDeepLinkUriSpy.mockClear()
    const code = await handleUriArgIfEnabled([
      'node',
      'openclaude',
      '--system-prompt',
      '--handle-uri',
      'claude-cli://open?cwd=/tmp',
    ])

    expect(code).toBeUndefined()
    expect(handleDeepLinkUriSpy).not.toHaveBeenCalled()
  })
})

const DEEP_LINK_ENV_KEYS = [
  'HOME',
  'OPENCLAUDE_CONFIG_DIR',
  'CLAUDE_CONFIG_DIR',
  'XDG_DATA_HOME',
  'XDG_CONFIG_HOME',
] as const

describe('ensureDeepLinkProtocolRegistered opt-out', () => {
  let tempDir: string
  let configDir: string
  let dataDir: string
  let previousConfigHomeOverride: string | undefined
  let restoreEnv: (() => void) | undefined

  const desktopPath = () =>
    join(dataDir, 'applications', 'claude-code-url-handler.desktop')
  const markerPath = () => join(configDir, '.deep-link-register-failed')

  beforeEach(async () => {
    await acquireSharedMutationLock('deepLinkGate.test.ts')
    restoreEnv = snapshotEnv(DEEP_LINK_ENV_KEYS)
    tempDir = await mkdtemp(join(tmpdir(), 'openclaude-deeplink-gate-'))
    configDir = join(tempDir, '.openclaude')
    dataDir = join(tempDir, 'xdg-data')
    previousConfigHomeOverride = getClaudeConfigHomeDirOverrideForTesting()
    setClaudeConfigHomeDirForTesting(configDir)
    process.env.HOME = tempDir
    process.env.OPENCLAUDE_CONFIG_DIR = configDir
    process.env.CLAUDE_CONFIG_DIR = configDir
    process.env.XDG_DATA_HOME = dataDir
    process.env.XDG_CONFIG_HOME = join(tempDir, 'xdg-config')
    resetSettingsCache()
  })

  afterEach(async () => {
    setClaudeConfigHomeDirForTesting(previousConfigHomeOverride)
    restoreEnv?.()
    restoreEnv = undefined
    resetSettingsCache()
    try {
      await rm(tempDir, { recursive: true, force: true })
    } finally {
      releaseSharedMutationLock()
    }
  })

  test('skips registration when disableDeepLinkRegistration is set', async () => {
    await mkdir(configDir, { recursive: true })
    await writeFile(
      join(configDir, 'settings.json'),
      JSON.stringify({ disableDeepLinkRegistration: 'disable' }),
    )
    resetSettingsCache()

    await withMockMacro({ PACKAGE_URL: 'Gitlawb/openclaude' }, () =>
      ensureDeepLinkProtocolRegistered(true),
    )

    expect(existsSync(desktopPath())).toBe(false)
    expect(existsSync(markerPath())).toBe(false)
  })

  test('attempts OS registration when not opted out', async () => {
    if (process.platform !== 'linux') return

    await withMockMacro({ PACKAGE_URL: 'Gitlawb/openclaude' }, () =>
      ensureDeepLinkProtocolRegistered(true),
    )

    // Registration writes the .desktop artifact before any optional
    // xdg-mime call, so the file exists whether or not xdg-utils is
    // installed.
    expect(existsSync(desktopPath())).toBe(true)
  })

  test('leaves an existing handler alone when run as a script', async () => {
    // Tests run as a script, like an npm install. The Linux path is used on
    // every platform because it is the only one confined to XDG_DATA_HOME.
    const existing = '[Desktop Entry]\nExec="/usr/bin/claude" --handle-uri %u\n'
    await mkdir(join(dataDir, 'applications'), { recursive: true })
    await writeFile(desktopPath(), existing)
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' })
    try {
      await withMockMacro({ PACKAGE_URL: 'Gitlawb/openclaude' }, () =>
        ensureDeepLinkProtocolRegistered(),
      )
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }

    expect(await readFile(desktopPath(), 'utf8')).toBe(existing)
  })
})
