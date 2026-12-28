/**
 * Regression tests for issue #402 — NODE_OPTIONS heap cap
 * Closes: Twigpine/openclaude#402 — JavaScript heap OOM during large tasks
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Command } from '@commander-js/extra-typings'
import { applyChildProcessHeapOptions } from '../applyChildProcessHeapOptions.js'
import {
  BACKGROUND_SESSION_CLEANUP_WORKER_ENV,
  BACKGROUND_SESSION_ID_ENV,
  BACKGROUND_SESSION_LAUNCHER_PID_ENV,
} from '../../cli/bgRouting.js'
import {
  _setBackgroundSessionsRootForTesting,
  createBackgroundSession,
  recordBackgroundSessionNaturalTermination,
} from '../../cli/bgRegistry.js'
import type { ProviderOverride } from '../../services/api/agentRouting.js'
import {
  applyLoadedEnvFileValues,
  loadEnvFile,
} from '../../utils/envFile.js'
import {
  applyModelFlagFromArgs,
  applyProviderFlagFromArgs,
  clearRememberedProviderFlagForTests,
  parseModelFlag,
  parseProviderFlag,
  reapplyRememberedProviderFlag,
} from '../../utils/providerFlag.js'
import { applyProfileEnvToProcessEnv } from '../../utils/providerProfile.js'

type CliMain = typeof import('../cli.js')['main']

let runCliEntrypoint: CliMain

const mockProfileCheckpoint = mock((_checkpoint: string) => {})
const mockPsHandler = mock(async (_args: string[]) => {})
const mockLogsHandler = mock(async (_args: string[]) => {})
const mockAttachHandler = mock(async (_args: string[]) => {})
const mockKillHandler = mock(
  async (
    _args: string[],
    _options?: { retentionSettingsReady?: boolean },
  ) => {},
)
const mockWaitHandler = mock(
  async (
    _args: string[],
    _options?: { featureEnabled?: boolean },
  ): Promise<number> => 0,
)
const mockHandleBgFlag = mock(async (_args: string[]) => {})
const mockPrepareBackgroundSessionFinalizer = mock(async () => 'installed')
const mockRunBackgroundSessionCleanupWorker = mock(async () => {})
const mockLoadEnvFile = mock((_filePath: string) => ({}))
const mockParseProviderEnvFileArgs = mock((_args: string[]) => ({ paths: [] }))
const mockReapplyRememberedEnvFileValues = mock(() => {})
const mockRememberLoadedEnvFileValues = mock(
  (_values: Record<string, string>) => {},
)
const mockEnableConfigs = mock(() => {})
const mockRecordWorkspaceTrustForCurrentWorkspace = mock(() => {})
const mockApplySafeConfigEnvironmentVariables = mock(() => {})
const mockApplyStartupEnvFromProfile = mock(
  async (_input: {
    processEnv: NodeJS.ProcessEnv
    modelOverride?: string
    onValidationError: (message: string) => void
  }): Promise<string | null> => null,
)
const mockGetProviderValidationError = mock(
  async (_env: NodeJS.ProcessEnv) => undefined,
)
const mockEagerLoadSettingsFromArgs = mock((_args: string[]) => ({ ok: true }))
const mockResetSettingsCache = mock(() => {})
const mockResolveOutOfProcessTeammateProviderFromCliArgs = mock(
  (_args: string[], _settings: unknown): ProviderOverride | undefined =>
    undefined,
)
const mockApplyAgentProviderOverrideToEnv = mock((_override: unknown) => {})
const mockGetInitialSettings = mock(() => ({}))
const mockRefreshGithubModelsTokenIfNeeded = mock(async () => {})
const mockHydrateGithubModelsTokenFromSecureStorage = mock(() => {})
const mockValidateProviderEnvForStartupOrExit = mock(async () => {})
const mockApplyModelFlagFromArgs = mock(
  (
    _args: string[],
    _options?: Parameters<typeof applyModelFlagFromArgs>[1],
  ): ReturnType<typeof applyModelFlagFromArgs> => undefined,
)
const mockPrintStartupScreen = mock((_model: string | undefined) => {})
const mockStartCapturingEarlyInput = mock(() => {})
const mockCliMain = mock(async () => {})

const runtimeMocks = [
  mockProfileCheckpoint,
  mockPsHandler,
  mockLogsHandler,
  mockAttachHandler,
  mockKillHandler,
  mockWaitHandler,
  mockHandleBgFlag,
  mockPrepareBackgroundSessionFinalizer,
  mockRunBackgroundSessionCleanupWorker,
  mockLoadEnvFile,
  mockParseProviderEnvFileArgs,
  mockReapplyRememberedEnvFileValues,
  mockRememberLoadedEnvFileValues,
  mockEnableConfigs,
  mockRecordWorkspaceTrustForCurrentWorkspace,
  mockApplySafeConfigEnvironmentVariables,
  mockApplyStartupEnvFromProfile,
  mockGetProviderValidationError,
  mockEagerLoadSettingsFromArgs,
  mockResetSettingsCache,
  mockResolveOutOfProcessTeammateProviderFromCliArgs,
  mockApplyAgentProviderOverrideToEnv,
  mockGetInitialSettings,
  mockRefreshGithubModelsTokenIfNeeded,
  mockHydrateGithubModelsTokenFromSecureStorage,
  mockValidateProviderEnvForStartupOrExit,
  mockApplyModelFlagFromArgs,
  mockPrintStartupScreen,
  mockStartCapturingEarlyInput,
  mockCliMain,
]

function clearRuntimeMocks() {
  for (const fn of runtimeMocks) {
    fn.mockClear()
  }
}

describe('cli.tsx — NODE_OPTIONS --max-old-space-size (issue #402)', () => {
  const cliSource = readFileSync(new URL('../cli.tsx', import.meta.url), 'utf8')

  it('wires the child-process heap helper from the CLI entrypoint', () => {
    expect(cliSource).toContain(
      "import { applyChildProcessHeapOptions } from './applyChildProcessHeapOptions.js'",
    )
    expect(cliSource).toContain('applyChildProcessHeapOptions(process.env, process.execArgv)')
  })

  it('propagates a numeric process.execArgv heap cap to NODE_OPTIONS for subprocesses', () => {
    const env: NodeJS.ProcessEnv = {}
    applyChildProcessHeapOptions(env, ['--max-old-space-size=4096', '--expose-gc'])
    expect(env.NODE_OPTIONS).toBe('--max-old-space-size=4096')
  })

  it('does not append 8192 when process.execArgv already has a percentage heap flag', () => {
    const env: NodeJS.ProcessEnv = {}
    applyChildProcessHeapOptions(env, ['--max-old-space-size-percentage=50'])
    expect(env.NODE_OPTIONS).toBeUndefined()
  })

  it('sets --max-old-space-size=8192 when NODE_OPTIONS is not set', () => {
    const env: NodeJS.ProcessEnv = {}
    applyChildProcessHeapOptions(env)
    expect(env.NODE_OPTIONS).toBe('--max-old-space-size=8192')
  })

  it('does not override existing --max-old-space-size=4096', () => {
    const env: NodeJS.ProcessEnv = {
      NODE_OPTIONS: '--max-old-space-size=4096 --experimental-vm-modules',
    }
    applyChildProcessHeapOptions(env)
    expect(env.NODE_OPTIONS).toBe(
      '--max-old-space-size=4096 --experimental-vm-modules',
    )
  })

  it('does not override existing --max-old-space-size=8192', () => {
    const env: NodeJS.ProcessEnv = {
      NODE_OPTIONS: '--max-old-space-size=8192',
    }
    applyChildProcessHeapOptions(env)
    expect(env.NODE_OPTIONS).toBe('--max-old-space-size=8192')
  })

  it('appends --max-old-space-size when NODE_OPTIONS has other flags', () => {
    const env: NodeJS.ProcessEnv = { NODE_OPTIONS: '--inspect=9229' }
    applyChildProcessHeapOptions(env)
    expect(env.NODE_OPTIONS).toBe('--inspect=9229 --max-old-space-size=8192')
  })

  it('does not override existing --max-old-space-size-percentage=50', () => {
    const env: NodeJS.ProcessEnv = {
      NODE_OPTIONS: '--max-old-space-size-percentage=50',
    }
    applyChildProcessHeapOptions(env)
    expect(env.NODE_OPTIONS).toBe('--max-old-space-size-percentage=50')
    expect(env.NODE_OPTIONS).not.toMatch(/--max-old-space-size=\d+/)
  })

  it('uses OPENCLAUDE_NODE_MAX_OLD_SPACE_SIZE_MB when appending a heap cap', () => {
    const env: NodeJS.ProcessEnv = {
      NODE_OPTIONS: '--inspect=9229',
      OPENCLAUDE_NODE_MAX_OLD_SPACE_SIZE_MB: '2048',
    }
    applyChildProcessHeapOptions(env)
    expect(env.NODE_OPTIONS).toBe('--inspect=9229 --max-old-space-size=2048')
  })
})

describe('cli.tsx — --provider startup ordering', () => {
  const providerEnvKeys = [
    'OPENCLAUDE_USE_OPENAI',
    'OPENCLAUDE_USE_GEMINI',
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
    'OPENAI_MODEL',
    'GEMINI_MODEL',
  ]
  const originalEnv = new Map<string, string | undefined>()
  let tempDir: string

  beforeEach(() => {
    clearRememberedProviderFlagForTests()
    tempDir = mkdtempSync(join(tmpdir(), 'openclaude-cli-env-file-test-'))
    for (const key of providerEnvKeys) {
      originalEnv.set(key, process.env[key])
      delete process.env[key]
    }
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
    for (const key of providerEnvKeys) {
      const originalValue = originalEnv.get(key)
      if (originalValue === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = originalValue
      }
    }
    originalEnv.clear()
    clearRememberedProviderFlagForTests()
  })

  function writeProviderEnvFile(content: string): string {
    const filePath = join(tempDir, '.env')
    writeFileSync(filePath, content, 'utf-8')
    return filePath
  }

  it('remembers --provider so settings.env reloads cannot clobber it', async () => {
    const src = await Bun.file(`${import.meta.dir}/../cli.tsx`).text()

    const earlyProviderApplyIndex = src.indexOf('applyProviderFlagFromArgs(args')
    const rememberOptionIndex = src.indexOf(
      'rememberForSettingsEnv: true',
      earlyProviderApplyIndex,
    )
    const settingsEnvApplyIndex = src.indexOf(
      'applySafeConfigEnvironmentVariables()',
    )

    expect(earlyProviderApplyIndex).toBeGreaterThanOrEqual(0)
    expect(rememberOptionIndex).toBeGreaterThan(earlyProviderApplyIndex)
    expect(settingsEnvApplyIndex).toBeGreaterThan(earlyProviderApplyIndex)
  })

  it('reapplies remembered --provider after every managed settings env merge', async () => {
    const src = await Bun.file(`${import.meta.dir}/../../utils/managedEnv.ts`).text()
    const safeApplyIndex = src.indexOf('export function applySafeConfigEnvironmentVariables')
    const configApplyIndex = src.indexOf('export function applyConfigEnvironmentVariables')
    const safeReapplyIndex = src.indexOf(
      'reapplyRememberedProviderFlag()',
      safeApplyIndex,
    )
    const configReapplyIndex = src.indexOf(
      'reapplyRememberedProviderFlag()',
      configApplyIndex,
    )

    expect(safeReapplyIndex).toBeGreaterThan(safeApplyIndex)
    expect(safeReapplyIndex).toBeLessThan(configApplyIndex)
    expect(configReapplyIndex).toBeGreaterThan(configApplyIndex)
  })

  it('uses the effective early model for system-prompt dumps', async () => {
    const src = await Bun.file(`${import.meta.dir}/../cli.tsx`).text()
    const dumpPathIndex = src.indexOf("feature('DUMP_SYSTEM_PROMPT')")
    const promptCallIndex = src.indexOf('getSystemPrompt([], model)', dumpPathIndex)
    const dumpPath = src.slice(dumpPathIndex, promptCallIndex)

    expect(dumpPathIndex).toBeGreaterThanOrEqual(0)
    expect(promptCallIndex).toBeGreaterThan(dumpPathIndex)
    expect(dumpPath).toContain('earlyModelFlag ?? getMainLoopModel()')
    expect(dumpPath).not.toContain("args.indexOf('--model')")
  })

  it('remembers provider env-file values so later managed settings env merges can restore them', async () => {
    const src = await Bun.file(`${import.meta.dir}/../cli.tsx`).text()
    const envFileImportIndex = src.indexOf('rememberLoadedEnvFileValues')
    const rememberLoadedFileIndex = src.indexOf(
      'rememberLoadedEnvFileValues(loadEnvFile(filePath))',
    )

    expect(envFileImportIndex).toBeGreaterThanOrEqual(0)
    expect(rememberLoadedFileIndex).toBeGreaterThan(envFileImportIndex)
  })

  it('preserves explicit --provider-env-file values through settings and startup profile env merges', () => {
    const filePath = writeProviderEnvFile([
      'OPENCLAUDE_USE_OPENAI=1',
      'OPENAI_API_KEY=file-key',
      'OPENAI_BASE_URL=https://file.example/v1',
      'OPENAI_MODEL=file-model',
    ].join('\n'))

    const loaded = loadEnvFile(filePath)

    Object.assign(process.env, {
      OPENAI_API_KEY: 'settings-key',
      OPENAI_BASE_URL: 'https://settings.example/v1',
      OPENAI_MODEL: 'settings-model',
    })
    applyLoadedEnvFileValues(loaded)

    applyProfileEnvToProcessEnv(process.env, {
      OPENCLAUDE_USE_OPENAI: '1',
      OPENAI_API_KEY: 'profile-key',
      OPENAI_BASE_URL: 'https://profile.example/v1',
      OPENAI_MODEL: 'profile-model',
    })
    applyLoadedEnvFileValues(loaded)

    expect(process.env.OPENCLAUDE_USE_OPENAI).toBe('1')
    expect(process.env.OPENAI_API_KEY).toBe('file-key')
    expect(process.env.OPENAI_BASE_URL).toBe('https://file.example/v1')
    expect(process.env.OPENAI_MODEL).toBe('file-model')
  })

  it('keeps explicit --provider values ahead of provider env-file reapply checkpoints', () => {
    const filePath = writeProviderEnvFile([
      'OPENCLAUDE_USE_OPENAI=1',
      'OPENAI_API_KEY=file-key',
      'OPENAI_BASE_URL=https://file.example/v1',
      'OPENAI_MODEL=file-model',
    ].join('\n'))

    const loaded = loadEnvFile(filePath)
    const result = applyProviderFlagFromArgs(
      ['--provider', 'gemini', '--model', 'gemini-2.0-flash'],
      { rememberForSettingsEnv: true },
    )
    expect(result?.error).toBeUndefined()

    applyLoadedEnvFileValues(loaded)
    reapplyRememberedProviderFlag()
    applyLoadedEnvFileValues(loaded)
    reapplyRememberedProviderFlag()

    expect(process.env.OPENCLAUDE_USE_OPENAI).toBeUndefined()
    expect(process.env.OPENCLAUDE_USE_GEMINI).toBe('1')
    expect(process.env.GEMINI_MODEL).toBe('gemini-2.0-flash')
  })

  it('dispatches background session management before provider validation', async () => {
    const src = await Bun.file(`${import.meta.dir}/../cli.tsx`).text()
    const bgManagementIndex = src.indexOf("args[0] === 'ps'")
    const providerValidationIndex = src.indexOf(
      'await validateProviderEnvForStartupOrExit()',
    )

    expect(bgManagementIndex).toBeGreaterThanOrEqual(0)
    expect(providerValidationIndex).toBeGreaterThanOrEqual(0)
    expect(bgManagementIndex).toBeLessThan(providerValidationIndex)
  })

  it('keeps background spawn after profile routing but before provider validation', async () => {
    const src = await Bun.file(`${import.meta.dir}/../cli.tsx`).text()
    const profileApplyIndex = src.indexOf('await applyStartupEnvFromProfile')
    const bgFlagIndex = src.indexOf("optionArgs.includes('--bg')")
    const providerValidationIndex = src.indexOf(
      'await validateProviderEnvForStartupOrExit()',
    )

    expect(profileApplyIndex).toBeGreaterThanOrEqual(0)
    expect(bgFlagIndex).toBeGreaterThanOrEqual(0)
    expect(providerValidationIndex).toBeGreaterThanOrEqual(0)
    expect(bgFlagIndex).toBeGreaterThan(profileApplyIndex)
    expect(bgFlagIndex).toBeLessThan(providerValidationIndex)
  })

})

let mockGlobalConfig: { theme?: string; hasCompletedOnboarding?: boolean } = {
  theme: 'dark',
  hasCompletedOnboarding: true,
}

const mockImporters = {
  startupProfiler: async () => ({
    profileCheckpoint: mockProfileCheckpoint,
  }),
  bg: async () => ({
    psHandler: mockPsHandler,
    logsHandler: mockLogsHandler,
    attachHandler: mockAttachHandler,
    killHandler: mockKillHandler,
    waitHandler: mockWaitHandler,
    handleBgFlag: mockHandleBgFlag,
  }),
  bgFinalizer: async () => ({
    prepareBackgroundSessionFinalizer: mockPrepareBackgroundSessionFinalizer,
    runBackgroundSessionCleanupWorker: mockRunBackgroundSessionCleanupWorker,
  }),
  envFile: async () => ({
    loadEnvFile: mockLoadEnvFile,
    parseProviderEnvFileArgs: mockParseProviderEnvFileArgs,
    reapplyRememberedEnvFileValues: mockReapplyRememberedEnvFileValues,
    rememberLoadedEnvFileValues: mockRememberLoadedEnvFileValues,
  }),
  config: async () => ({
    enableConfigs: mockEnableConfigs,
    getGlobalConfig: () => mockGlobalConfig,
    recordWorkspaceTrustForCurrentWorkspace:
      mockRecordWorkspaceTrustForCurrentWorkspace,
  }),
  managedEnv: async () => ({
    applySafeConfigEnvironmentVariables:
      mockApplySafeConfigEnvironmentVariables,
  }),
  providerProfile: async () => ({
    applyStartupEnvFromProfile: mockApplyStartupEnvFromProfile,
  }),
  providerValidation: async () => ({
    getProviderValidationError: mockGetProviderValidationError,
    validateProviderEnvForStartupOrExit:
      mockValidateProviderEnvForStartupOrExit,
  }),
  providerFlag: async () => ({
    applyModelFlagFromArgs: mockApplyModelFlagFromArgs,
    applyProviderFlagFromArgs,
    parseModelFlag,
    parseProviderFlag,
    reapplyRememberedProviderFlag,
  }),
  flagSettings: async () => ({
    eagerLoadSettingsFromArgs: mockEagerLoadSettingsFromArgs,
  }),
  settingsCache: async () => ({
    resetSettingsCache: mockResetSettingsCache,
  }),
  agentRouting: async () => ({
    applyAgentProviderOverrideToEnv: mockApplyAgentProviderOverrideToEnv,
    resolveOutOfProcessTeammateProviderFromCliArgs:
      mockResolveOutOfProcessTeammateProviderFromCliArgs,
  }),
  settings: async () => ({
    getInitialSettings: mockGetInitialSettings,
  }),
  githubModelsCredentials: async () => ({
    hydrateGithubModelsTokenFromSecureStorage:
      mockHydrateGithubModelsTokenFromSecureStorage,
    refreshGithubModelsTokenIfNeeded: mockRefreshGithubModelsTokenIfNeeded,
  }),
  startupScreen: async () => ({
    printStartupScreen: mockPrintStartupScreen,
  }),
  earlyInput: async () => ({
    startCapturingEarlyInput: mockStartCapturingEarlyInput,
  }),
  main: async () => ({
    main: mockCliMain,
  }),
}

describe('cli.tsx — background routing behavior', () => {
  const bgOptions = {
    bgSessionsEnabled: true,
    importers: mockImporters,
  } as unknown as Parameters<CliMain>[1]
  const originalAutoRunGuard =
    process.env.OPENCLAUDE_DISABLE_CLI_ENTRYPOINT_AUTO_RUN
  const savedArgv = [...process.argv]

  beforeAll(async () => {
    process.env.OPENCLAUDE_DISABLE_CLI_ENTRYPOINT_AUTO_RUN = '1'

    const entrypoint = await import('../cli.js')
    runCliEntrypoint = entrypoint.main
  })

  afterAll(() => {
    if (originalAutoRunGuard === undefined) {
      delete process.env.OPENCLAUDE_DISABLE_CLI_ENTRYPOINT_AUTO_RUN
    } else {
      process.env.OPENCLAUDE_DISABLE_CLI_ENTRYPOINT_AUTO_RUN =
        originalAutoRunGuard
    }
  })

  beforeEach(() => {
    clearRuntimeMocks()
  })

  afterEach(() => {
    process.argv = [...savedArgv]
    // Later SDK initialization must not replay a test's provider selection.
    clearRememberedProviderFlagForTests()
  })

  it('dispatches background management commands before startup work', async () => {
    const cases: Array<[string, typeof mockPsHandler, string[]]> = [
      ['ps', mockPsHandler, ['--json']],
      ['logs', mockLogsHandler, ['session-1', '-f']],
      ['attach', mockAttachHandler, ['session-1']],
      ['kill', mockKillHandler, ['session-1']],
    ]

    for (const [command, handler, tail] of cases) {
      clearRuntimeMocks()

      await runCliEntrypoint([command, ...tail], bgOptions)

      if (command === 'kill') {
        expect(mockKillHandler.mock.calls).toEqual([
          [tail, { retentionSettingsReady: true }],
        ])
      } else {
        expect(handler.mock.calls).toEqual([[tail]])
      }
      expect(mockParseProviderEnvFileArgs).not.toHaveBeenCalled()
      expect(mockHandleBgFlag).not.toHaveBeenCalled()
      expect(mockEnableConfigs).toHaveBeenCalledTimes(
        command === 'kill' ? 1 : 0,
      )
      expect(mockEagerLoadSettingsFromArgs).toHaveBeenCalledTimes(
        command === 'kill' ? 1 : 0,
      )
      expect(mockValidateProviderEnvForStartupOrExit).not.toHaveBeenCalled()
      expect(mockCliMain).not.toHaveBeenCalled()
    }
  })

  it('dispatches wait through the local background fast path instead of startup', async () => {
    // Regression for #2162: `wait` must not fall through to ordinary startup.
    await runCliEntrypoint(['wait', 'session-1', '--timeout', '30s'], bgOptions)

    expect(mockWaitHandler.mock.calls).toEqual([
      [['session-1', '--timeout', '30s'], { featureEnabled: true }],
    ])
    expect(mockParseProviderEnvFileArgs).not.toHaveBeenCalled()
    expect(mockHandleBgFlag).not.toHaveBeenCalled()
    expect(mockValidateProviderEnvForStartupOrExit).not.toHaveBeenCalled()
    expect(mockCliMain).not.toHaveBeenCalled()
  })

  it.each([130, 143])('exits directly with wait interruption code %i on Windows', async code => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
    const exited = new Error('process.exit')
    const exit = spyOn(process, 'exit').mockImplementation(() => { throw exited })
    const kill = spyOn(process, 'kill').mockImplementation(() => {
      throw new Error('must not self-signal on Windows')
    })
    mockWaitHandler.mockResolvedValueOnce(code)
    try {
      Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'win32' })
      await expect(runCliEntrypoint(['wait', 'session-1'], bgOptions)).rejects.toBe(exited)
      expect(exit).toHaveBeenCalledWith(code)
      expect(kill).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(process, 'platform', originalPlatform)
      exit.mockRestore()
      kill.mockRestore()
    }
  })

  it('keeps wait on the fast path before provider validation', async () => {
    const src = await Bun.file(`${import.meta.dir}/../cli.tsx`).text()
    const waitIndex = src.indexOf("args[0] === 'wait'")
    const providerValidationIndex = src.indexOf(
      'await validateProviderEnvForStartupOrExit()',
    )

    expect(waitIndex).toBeGreaterThanOrEqual(0)
    expect(providerValidationIndex).toBeGreaterThanOrEqual(0)
    expect(waitIndex).toBeLessThan(providerValidationIndex)
  })

  it('recognizes wait when background sessions are disabled instead of starting up', async () => {
    const disabledOptions = {
      bgSessionsEnabled: false,
      importers: mockImporters,
    } as unknown as Parameters<CliMain>[1]

    await runCliEntrypoint(['wait', 'session-1'], disabledOptions)

    expect(mockWaitHandler.mock.calls).toEqual([
      [['session-1'], { featureEnabled: false }],
    ])
    expect(mockPsHandler).not.toHaveBeenCalled()
    expect(mockCliMain).not.toHaveBeenCalled()
    expect(mockValidateProviderEnvForStartupOrExit).not.toHaveBeenCalled()
  })

  it('keeps kill reachable when retention settings cannot be loaded', async () => {
    mockEagerLoadSettingsFromArgs.mockImplementationOnce(() => ({
      ok: false,
      message: 'missing retention settings',
    }))

    await runCliEntrypoint(
      ['kill', 'session-1', '--settings', 'missing.json'],
      bgOptions,
    )

    expect(mockKillHandler).toHaveBeenCalledWith(
      ['session-1', '--settings', 'missing.json'],
      { retentionSettingsReady: false },
    )
    expect(mockValidateProviderEnvForStartupOrExit).not.toHaveBeenCalled()
  })

  it('establishes background finalizer ownership before any command path', async () => {
    process.env[BACKGROUND_SESSION_ID_ENV] = 'bg-entrypoint'
    mockPrepareBackgroundSessionFinalizer.mockImplementationOnce(async () => {
      throw new Error('finalizer ownership not ready')
    })
    try {
      await expect(runCliEntrypoint(['ps'], bgOptions)).rejects.toThrow(
        'finalizer ownership not ready',
      )
    } finally {
      delete process.env[BACKGROUND_SESSION_ID_ENV]
    }

    expect(mockPrepareBackgroundSessionFinalizer).toHaveBeenCalledTimes(1)
    expect(mockPsHandler).not.toHaveBeenCalled()
    expect(mockEnableConfigs).not.toHaveBeenCalled()
  })

  it('runs an internal cleanup worker before any command path', async () => {
    process.env[BACKGROUND_SESSION_CLEANUP_WORKER_ENV] = '1'
    try {
      await runCliEntrypoint(['ps'], bgOptions)
    } finally {
      delete process.env[BACKGROUND_SESSION_CLEANUP_WORKER_ENV]
    }

    expect(mockRunBackgroundSessionCleanupWorker).toHaveBeenCalledTimes(1)
    expect(mockPrepareBackgroundSessionFinalizer).not.toHaveBeenCalled()
    expect(mockPsHandler).not.toHaveBeenCalled()
    expect(mockEnableConfigs).toHaveBeenCalledTimes(1)
    expect(mockResetSettingsCache).toHaveBeenCalledTimes(1)
    expect(mockEagerLoadSettingsFromArgs.mock.calls).toEqual([[['ps']]])
    expect(mockRunBackgroundSessionCleanupWorker).toHaveBeenCalledWith({
      reloadSettings: expect.any(Function),
    })
    const workerOptions = (
      mockRunBackgroundSessionCleanupWorker.mock.calls as unknown as Array<
        [{ reloadSettings?: () => boolean }]
      >
    )[0]?.[0]
    expect(workerOptions?.reloadSettings?.()).toBe(true)
    expect(mockResetSettingsCache).toHaveBeenCalledTimes(2)
    expect(mockEagerLoadSettingsFromArgs.mock.calls).toEqual([
      [['ps']],
      [['ps']],
    ])
  })

  it('routes partial background metadata through the finalizer before dispatch', async () => {
    process.env[BACKGROUND_SESSION_LAUNCHER_PID_ENV] = '123'
    try {
      await runCliEntrypoint(['ps'], bgOptions)
    } finally {
      delete process.env[BACKGROUND_SESSION_LAUNCHER_PID_ENV]
    }

    expect(mockPrepareBackgroundSessionFinalizer).toHaveBeenCalledTimes(1)
    expect(mockPsHandler).toHaveBeenCalledTimes(1)
  })

  it('keeps management commands on the management path even with --bg arguments', async () => {
    const cases: Array<[string, typeof mockPsHandler]> = [
      ['ps', mockPsHandler],
      ['logs', mockLogsHandler],
      ['attach', mockAttachHandler],
      ['kill', mockKillHandler],
    ]

    for (const [command, handler] of cases) {
      clearRuntimeMocks()

      await runCliEntrypoint([command, '--bg', 'session-1'], bgOptions)

      const tail = ['--bg', 'session-1']
      if (command === 'kill') {
        expect(mockKillHandler.mock.calls).toEqual([
          [tail, { retentionSettingsReady: true }],
        ])
      } else {
        expect(handler.mock.calls).toEqual([[tail]])
      }
      expect(mockParseProviderEnvFileArgs).not.toHaveBeenCalled()
      expect(mockHandleBgFlag).not.toHaveBeenCalled()
      expect(mockEnableConfigs).toHaveBeenCalledTimes(
        command === 'kill' ? 1 : 0,
      )
      expect(mockEagerLoadSettingsFromArgs).toHaveBeenCalledTimes(
        command === 'kill' ? 1 : 0,
      )
      expect(mockValidateProviderEnvForStartupOrExit).not.toHaveBeenCalled()
      expect(mockCliMain).not.toHaveBeenCalled()
    }
  })

  it('records --trust-workspace before subcommand and fast-path dispatch', async () => {
    let recordedAtDispatch = false
    mockCliMain.mockImplementationOnce(async () => {
      expect(mockRecordWorkspaceTrustForCurrentWorkspace).toHaveBeenCalledTimes(1)
      expect(mockEnableConfigs).toHaveBeenCalled()
      recordedAtDispatch = true
    })

    await runCliEntrypoint(
      ['--trust-workspace', '--model', 'preview', 'auth', 'chatgpt-plan', 'login'],
      bgOptions,
    )

    expect(recordedAtDispatch).toBe(true)
    expect(mockRecordWorkspaceTrustForCurrentWorkspace).toHaveBeenCalledTimes(1)
    expect(mockEnableConfigs).toHaveBeenCalled()
  })

  it('does not record trust from subcommand-owned option values or unknown flags', async () => {
    await runCliEntrypoint(
      ['doctor', 'report', '--out', '--trust-workspace'],
      bgOptions,
    )
    await runCliEntrypoint(['mcp', 'list', '--trust-workspace'], bgOptions)

    expect(mockRecordWorkspaceTrustForCurrentWorkspace).not.toHaveBeenCalled()
  })

  it('does not record trust for a command-first early-return fast path', async () => {
    await runCliEntrypoint(['wait', '--trust-workspace'], bgOptions)

    expect(mockWaitHandler).toHaveBeenCalledTimes(1)
    expect(mockRecordWorkspaceTrustForCurrentWorkspace).not.toHaveBeenCalled()
    expect(mockCliMain).not.toHaveBeenCalled()
  })

  it('records --trust-workspace even when OPENCLAUDE_TRUST_WORKSPACE is set', async () => {
    const previous = process.env.OPENCLAUDE_TRUST_WORKSPACE
    process.env.OPENCLAUDE_TRUST_WORKSPACE = '1'
    try {
      await runCliEntrypoint(['--trust-workspace'], bgOptions)
    } finally {
      if (previous === undefined) delete process.env.OPENCLAUDE_TRUST_WORKSPACE
      else process.env.OPENCLAUDE_TRUST_WORKSPACE = previous
    }

    expect(mockRecordWorkspaceTrustForCurrentWorkspace).toHaveBeenCalledTimes(1)
  })

  it('does not record trust for help or version output', async () => {
    await runCliEntrypoint(['--trust-workspace', '--help'], bgOptions)
    await runCliEntrypoint(['--trust-workspace', '--version'], bgOptions)
    await runCliEntrypoint(['--trust-workspace', 'mcp', '--help'], bgOptions)
    await runCliEntrypoint(['--trust-workspace', 'mcp', 'add', '-h'], bgOptions)
    await runCliEntrypoint(['--trust-workspace', '-ph'], bgOptions)
    await runCliEntrypoint(['--trust-workspace', '-pv'], bgOptions)

    expect(mockRecordWorkspaceTrustForCurrentWorkspace).not.toHaveBeenCalled()
  })

  it('routes real background flags after profile routing without provider validation', async () => {
    const args = ['--background', '--', '--print']

    await runCliEntrypoint(args, bgOptions)

    expect(mockEnableConfigs).toHaveBeenCalledTimes(1)
    expect(mockParseProviderEnvFileArgs.mock.calls).toEqual([[args]])
    expect(mockReapplyRememberedEnvFileValues).toHaveBeenCalledTimes(2)
    expect(mockApplySafeConfigEnvironmentVariables).toHaveBeenCalledTimes(1)
    expect(mockApplyStartupEnvFromProfile).toHaveBeenCalledTimes(1)
    expect(mockEagerLoadSettingsFromArgs.mock.calls).toEqual([[args]])
    expect(mockHandleBgFlag.mock.calls).toEqual([[args]])
    expect(mockRefreshGithubModelsTokenIfNeeded).not.toHaveBeenCalled()
    expect(mockValidateProviderEnvForStartupOrExit).not.toHaveBeenCalled()
    expect(mockCliMain).not.toHaveBeenCalled()
  })

  it('treats --bg after -- as positional text, not a background flag', async () => {
    const args = ['--', '--bg']

    await runCliEntrypoint(args, bgOptions)

    expect(mockHandleBgFlag).not.toHaveBeenCalled()
    expect(mockRefreshGithubModelsTokenIfNeeded).toHaveBeenCalledTimes(1)
    expect(mockHydrateGithubModelsTokenFromSecureStorage).toHaveBeenCalledTimes(
      1,
    )
    expect(mockValidateProviderEnvForStartupOrExit).toHaveBeenCalledTimes(1)
    expect(mockPrintStartupScreen).toHaveBeenCalledTimes(1)
    expect(mockCliMain).toHaveBeenCalledTimes(1)
  })

  it('applies a standalone model override before provider validation', async () => {
    const order: string[] = []
    mockApplyModelFlagFromArgs.mockImplementationOnce(args => {
      order.push('model')
      expect(args).toEqual(['--model', 'deepseek/deepseek-v4-flash'])
      return undefined
    })
    mockValidateProviderEnvForStartupOrExit.mockImplementationOnce(async () => {
      order.push('validation')
    })

    await runCliEntrypoint(
      ['--model', 'deepseek/deepseek-v4-flash'],
      bgOptions,
    )

    expect(order).toEqual(['model', 'validation'])
  })

  it('applies an equals-separated model override before provider validation', async () => {
    const order: string[] = []
    mockApplyModelFlagFromArgs.mockImplementationOnce(args => {
      order.push('model')
      expect(args).toEqual(['--model=deepseek/deepseek-v4-flash'])
      return undefined
    })
    mockValidateProviderEnvForStartupOrExit.mockImplementationOnce(async () => {
      order.push('validation')
    })

    await runCliEntrypoint(
      ['--model=deepseek/deepseek-v4-flash'],
      bgOptions,
    )

    expect(order).toEqual(['model', 'validation'])
  })

  it.each([
    {
      args: ['aimlapi', 'topup', '--model', 'anthropic/claude-sonnet-4-6'],
    },
    {
      args: ['auto-mode', 'critique', '--model=anthropic/claude-sonnet-4-6'],
    },
    {
      args: [
        '--debug=api',
        'aimlapi',
        'topup',
        '--model',
        'anthropic/claude-sonnet-4-6',
      ],
    },
  ])('leaves nested command model options to their owning command', async ({ args }) => {
    await runCliEntrypoint([...args], bgOptions)

    expect(mockApplyModelFlagFromArgs).not.toHaveBeenCalled()
    expect(mockValidateProviderEnvForStartupOrExit).toHaveBeenCalledTimes(1)
    expect(mockPrintStartupScreen).toHaveBeenCalledWith(undefined)
    expect(mockCliMain).toHaveBeenCalledTimes(1)
  })

  it('allows ChatGPT plan login after root options without a working profile', async () => {
    await runCliEntrypoint(['--model', 'preview', 'auth', 'chatgpt-plan', 'login'], bgOptions)
    expect(mockApplyStartupEnvFromProfile).not.toHaveBeenCalled()
    expect(mockValidateProviderEnvForStartupOrExit).not.toHaveBeenCalled()
    expect(mockCliMain).toHaveBeenCalledTimes(1)
  })

  it('keeps validation when auth is a root option value', async () => {
    await runCliEntrypoint(['--system-prompt', 'auth', 'chatgpt-plan'], bgOptions)
    expect(mockValidateProviderEnvForStartupOrExit).toHaveBeenCalledTimes(1)
  })

  it('does not restore or validate a saved profile after an explicit Anthropic selection', async () => {
    const originalExit = process.exit
    const originalConsoleError = console.error
    const originalEnv = { ...process.env }
    const exitMock = mock((_code?: number | string | null) => undefined as never)
    const consoleErrorMock = mock((_message?: unknown) => {})
    process.exit = exitMock as typeof process.exit
    console.error = consoleErrorMock
    try {
      await runCliEntrypoint(
        ['--provider', 'anthropic', '--model', 'sonnet'],
        bgOptions,
      )
    } finally {
      process.exit = originalExit
      console.error = originalConsoleError
      for (const key of Object.keys(process.env)) {
        if (!(key in originalEnv)) delete process.env[key]
      }
      Object.assign(process.env, originalEnv)
    }

    expect(mockApplyStartupEnvFromProfile).not.toHaveBeenCalled()
    expect(mockApplyModelFlagFromArgs).toHaveBeenCalledWith([
      '--provider',
      'anthropic',
      '--model',
      'sonnet',
    ], { rememberForSettingsEnv: true })
    expect(consoleErrorMock).not.toHaveBeenCalled()
    expect(exitMock).not.toHaveBeenCalled()
    expect(mockValidateProviderEnvForStartupOrExit).toHaveBeenCalledTimes(1)
    expect(mockCliMain).toHaveBeenCalledTimes(1)
  })

  it('honors an inline explicit Anthropic selection before saved-profile restoration', async () => {
    const originalExit = process.exit
    const originalConsoleError = console.error
    const originalEnv = { ...process.env }
    const exitMock = mock((_code?: number | string | null) => undefined as never)
    const consoleErrorMock = mock((_message?: unknown) => {})
    process.exit = exitMock as typeof process.exit
    console.error = consoleErrorMock
    try {
      await runCliEntrypoint(
        ['--provider=anthropic', '--model=sonnet'],
        bgOptions,
      )
    } finally {
      process.exit = originalExit
      console.error = originalConsoleError
      for (const key of Object.keys(process.env)) {
        if (!(key in originalEnv)) delete process.env[key]
      }
      Object.assign(process.env, originalEnv)
    }

    expect(mockApplyStartupEnvFromProfile).not.toHaveBeenCalled()
    expect(mockApplyModelFlagFromArgs).toHaveBeenCalledWith([
      '--provider=anthropic',
      '--model=sonnet',
    ], { rememberForSettingsEnv: true })
    expect(consoleErrorMock).not.toHaveBeenCalled()
    expect(exitMock).not.toHaveBeenCalled()
    expect(mockValidateProviderEnvForStartupOrExit).toHaveBeenCalledTimes(1)
    expect(mockCliMain).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['--', '--provider=anthropic'],
    ['--system-prompt', '--provider=anthropic'],
  ])(
    'does not treat provider-looking prompt data as an explicit selection: %j',
    async (firstArg, secondArg) => {
      await runCliEntrypoint([firstArg, secondArg], bgOptions)

      expect(mockApplyStartupEnvFromProfile).toHaveBeenCalledTimes(1)
      expect(mockValidateProviderEnvForStartupOrExit).toHaveBeenCalledTimes(1)
      expect(mockCliMain).toHaveBeenCalledTimes(1)
    },
  )

  it('does not treat a nested command --model as the Command Code session model', async () => {
    const originalExit = process.exit
    const originalConsoleError = console.error
    const originalModel = process.env.OPENAI_MODEL
    const originalBaseUrl = process.env.OPENAI_BASE_URL
    const originalUseOpenAI = process.env.OPENCLAUDE_USE_OPENAI
    const originalApiKey = process.env.OPENAI_API_KEY
    const exitMock = mock((_code?: number | string | null) => undefined as never)
    const consoleErrorMock = mock((_message?: unknown) => {})
    process.exit = exitMock as typeof process.exit
    console.error = consoleErrorMock

    try {
      await runCliEntrypoint(
        [
          '--provider',
          'commandcode',
          '--model',
          'deepseek/deepseek-v4-flash',
          'aimlapi',
          'topup',
          '--model',
          'anthropic/claude-sonnet-4-6',
        ],
        bgOptions,
      )
    } finally {
      process.exit = originalExit
      console.error = originalConsoleError
      if (originalModel === undefined) {
        delete process.env.OPENAI_MODEL
      } else {
        process.env.OPENAI_MODEL = originalModel
      }
      if (originalBaseUrl === undefined) {
        delete process.env.OPENAI_BASE_URL
      } else {
        process.env.OPENAI_BASE_URL = originalBaseUrl
      }
      if (originalUseOpenAI === undefined) {
        delete process.env.OPENCLAUDE_USE_OPENAI
      } else {
        process.env.OPENCLAUDE_USE_OPENAI = originalUseOpenAI
      }
      if (originalApiKey === undefined) {
        delete process.env.OPENAI_API_KEY
      } else {
        process.env.OPENAI_API_KEY = originalApiKey
      }
    }

    expect(consoleErrorMock).not.toHaveBeenCalled()
    expect(exitMock).not.toHaveBeenCalled()
    expect(mockValidateProviderEnvForStartupOrExit).toHaveBeenCalledTimes(1)
    expect(mockPrintStartupScreen).toHaveBeenCalledWith(
      'deepseek/deepseek-v4-flash',
    )
    expect(mockCliMain).toHaveBeenCalledTimes(1)
  })

  it('shows the logo-only banner when onboarding is complete but the theme is unset', async () => {
    const previousNodeEnv = process.env.NODE_ENV
    const previousConfig = mockGlobalConfig
    try {
      process.env.NODE_ENV = 'production'
      mockGlobalConfig = { theme: undefined, hasCompletedOnboarding: true }

      await runCliEntrypoint([], bgOptions)

      expect(mockPrintStartupScreen).toHaveBeenCalledWith(undefined, {
        logoOnly: true,
      })
    } finally {
      mockGlobalConfig = previousConfig
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV
      } else {
        process.env.NODE_ENV = previousNodeEnv
      }
    }
  })

  it('still applies a root model option before a nested model command', async () => {
    const args = [
      '--model=deepseek/deepseek-v4-flash',
      'aimlapi',
      'topup',
      '--model',
      'anthropic/claude-sonnet-4-6',
    ]

    await runCliEntrypoint(args, bgOptions)

    expect(mockApplyModelFlagFromArgs).toHaveBeenCalledWith([
      '--model=deepseek/deepseek-v4-flash',
    ], { rememberForSettingsEnv: true })
    expect(mockPrintStartupScreen).toHaveBeenCalledWith(
      'deepseek/deepseek-v4-flash',
    )
  })

  it('does not treat a spaced root model value as a nested command path', async () => {
    const args = ['--model', 'aimlapi', 'topup']

    await runCliEntrypoint(args, bgOptions)

    expect(mockApplyModelFlagFromArgs).toHaveBeenCalledWith(args, {
      rememberForSettingsEnv: true,
    })
    expect(mockPrintStartupScreen).toHaveBeenCalledWith('aimlapi')
  })

  it('does not treat a required root option value as a nested command path', async () => {
    const args = [
      '--name',
      'aimlapi',
      'topup',
      '--model',
      'deepseek/deepseek-v4-flash',
    ]

    await runCliEntrypoint(args, bgOptions)

    expect(mockApplyModelFlagFromArgs).toHaveBeenCalledWith(args, {
      rememberForSettingsEnv: true,
    })
    expect(mockPrintStartupScreen).toHaveBeenCalledWith(
      'deepseek/deepseek-v4-flash',
    )
  })

  it('still applies a root model after a required option consumes the -- delimiter', async () => {
    const args = [
      '--system-prompt',
      '--',
      '--model',
      'deepseek/deepseek-v4-flash',
    ]

    await runCliEntrypoint(args, bgOptions)

    expect(mockApplyStartupEnvFromProfile.mock.calls[0]?.[0]).toMatchObject({
      modelOverride: 'deepseek/deepseek-v4-flash',
    })
    expect(mockApplyModelFlagFromArgs).toHaveBeenCalledWith(args, {
      rememberForSettingsEnv: true,
    })
    expect(mockPrintStartupScreen).toHaveBeenCalledWith(
      'deepseek/deepseek-v4-flash',
    )
  })

  it('does not treat --model after a real end-of-options marker as a root model', async () => {
    const args = [
      '--system-prompt',
      'hello',
      '--',
      '--model',
      'deepseek/deepseek-v4-flash',
    ]

    await runCliEntrypoint(args, bgOptions)

    expect(
      mockApplyStartupEnvFromProfile.mock.calls[0]?.[0].modelOverride,
    ).toBeUndefined()
    expect(mockApplyModelFlagFromArgs).not.toHaveBeenCalled()
  })

  it('preserves a teammate provider override resolved from an inline model alias', async () => {
    const providerOverride = {
      model: 'actual-provider-model',
      baseURL: 'https://provider.example/v1',
      apiKey: 'provider-key',
    }
    mockResolveOutOfProcessTeammateProviderFromCliArgs.mockReturnValueOnce(
      providerOverride,
    )

    await runCliEntrypoint(
      ['--agent-name=worker-a', '--team-name=review', '--model=route-alias'],
      bgOptions,
    )

    expect(mockApplyAgentProviderOverrideToEnv).toHaveBeenCalledWith(
      providerOverride,
    )
    expect(mockApplyModelFlagFromArgs).not.toHaveBeenCalled()
    expect(mockPrintStartupScreen).toHaveBeenCalledWith(
      'actual-provider-model',
    )
  })

  it('stops before provider validation when a model override is rejected', async () => {
    const originalExit = process.exit
    const originalConsoleError = console.error
    const exitMock = mock((_code?: number | string | null) => undefined as never)
    const consoleErrorMock = mock((_message?: unknown) => {})
    process.exit = exitMock as typeof process.exit
    console.error = consoleErrorMock
    mockApplyModelFlagFromArgs.mockReturnValueOnce({
      error: 'model is incompatible with the selected provider',
    })

    try {
      await runCliEntrypoint(
        ['--model=anthropic/claude-sonnet-4-6'],
        bgOptions,
      )
    } finally {
      process.exit = originalExit
      console.error = originalConsoleError
    }

    expect(consoleErrorMock).toHaveBeenCalledWith(
      'Error: model is incompatible with the selected provider',
    )
    expect(exitMock).toHaveBeenCalledWith(1)
    expect(mockValidateProviderEnvForStartupOrExit).not.toHaveBeenCalled()
    expect(mockPrintStartupScreen).not.toHaveBeenCalled()
    expect(mockCliMain).not.toHaveBeenCalled()
  })

  it('does not fall back after a saved Command Code profile rejects the root model', async () => {
    const modelError =
      'OpenAI Chat Completions does not support the selected Command Code model; it requires the Anthropic Messages protocol. Choose an OpenAI-compatible model.'
    const originalExit = process.exit
    const originalConsoleError = console.error
    const exitMock = mock((_code?: number | string | null) => undefined as never)
    const consoleErrorMock = mock((_message?: unknown) => {})
    process.exit = exitMock as typeof process.exit
    console.error = consoleErrorMock
    mockApplyStartupEnvFromProfile.mockImplementationOnce(async input => {
      input.onValidationError(`Warning: ignoring saved provider profile. ${modelError}`)
      return modelError
    })

    try {
      await runCliEntrypoint(
        ['--model', 'anthropic/claude-sonnet-4-6'],
        bgOptions,
      )
    } finally {
      process.exit = originalExit
      console.error = originalConsoleError
    }

    expect(consoleErrorMock).toHaveBeenCalledTimes(1)
    expect(consoleErrorMock).toHaveBeenCalledWith(`Error: ${modelError}`)
    expect(exitMock).toHaveBeenCalledWith(1)
    expect(mockApplyModelFlagFromArgs).not.toHaveBeenCalled()
    expect(mockValidateProviderEnvForStartupOrExit).not.toHaveBeenCalled()
    expect(mockCliMain).not.toHaveBeenCalled()
  })

  it('lets a configured teammate override replace a rejected saved Command Code model', async () => {
    const modelError =
      'OpenAI Chat Completions does not support the selected Command Code model; it requires the Anthropic Messages protocol. Choose an OpenAI-compatible model.'
    const providerOverride = {
      model: 'actual-provider-model',
      baseURL: 'https://provider.example/v1',
      apiKey: 'provider-key',
    }
    const originalConsoleError = console.error
    const consoleErrorMock = mock((_message?: unknown) => {})
    console.error = consoleErrorMock
    mockApplyStartupEnvFromProfile.mockImplementationOnce(async input => {
      input.onValidationError(`Warning: ignoring saved provider profile. ${modelError}`)
      return modelError
    })
    mockResolveOutOfProcessTeammateProviderFromCliArgs.mockReturnValueOnce(
      providerOverride,
    )

    try {
      await runCliEntrypoint(
        [
          '--agent-name=worker-a',
          '--team-name=review',
          '--model=anthropic/claude-sonnet-4-6',
        ],
        bgOptions,
      )
    } finally {
      console.error = originalConsoleError
    }

    expect(consoleErrorMock).not.toHaveBeenCalled()
    expect(mockApplyAgentProviderOverrideToEnv).toHaveBeenCalledWith(
      providerOverride,
    )
    expect(mockApplyModelFlagFromArgs).not.toHaveBeenCalled()
    expect(mockValidateProviderEnvForStartupOrExit).toHaveBeenCalledTimes(1)
    expect(mockPrintStartupScreen).toHaveBeenCalledWith(
      'actual-provider-model',
    )
    expect(mockCliMain).toHaveBeenCalledTimes(1)
  })

  it('keeps model-looking text after -- out of early model routing', async () => {
    await runCliEntrypoint(
      ['--', '--model', 'anthropic/claude-sonnet-4-6'],
      bgOptions,
    )

    expect(mockApplyModelFlagFromArgs).not.toHaveBeenCalled()
    expect(mockValidateProviderEnvForStartupOrExit).toHaveBeenCalledTimes(1)
    expect(mockPrintStartupScreen).toHaveBeenCalledWith(undefined)
  })

  it('passes repeated model options through for final-occurrence parsing', async () => {
    const args = [
      '--model',
      'anthropic/claude-sonnet-4-6',
      '--model',
      'deepseek/deepseek-v4-flash',
    ]

    await runCliEntrypoint(args, bgOptions)

    expect(mockApplyModelFlagFromArgs).toHaveBeenCalledWith(args, {
      rememberForSettingsEnv: true,
    })
    expect(mockValidateProviderEnvForStartupOrExit).toHaveBeenCalledTimes(1)
    expect(mockPrintStartupScreen).toHaveBeenCalledWith(
      'deepseek/deepseek-v4-flash',
    )
  })
})

describe('built Node CLI startup regressions', () => {
  let buildDir: string

  beforeAll(async () => {
    const repoRoot = resolve(import.meta.dir, "../../..")
    buildDir = await mkdtemp(join(tmpdir(), 'openclaude-startup-test-'))
    // Build current source privately, as in commanderCompatibility.test.ts.
    // Unit tests must not depend on a missing or stale repository dist bundle.
    for (const directory of ['src', 'scripts', 'node_modules', 'vscode-extension']) {
      await symlink(join(repoRoot, directory), join(buildDir, directory), 'junction')
    }
    for (const file of ['package.json', 'tsconfig.json']) {
      await copyFile(join(repoRoot, file), join(buildDir, file))
    }
    // Stage the real launcher next to the private build so `bin/openclaude`
    // resolves dist/cli.mjs from this buildDir, not the repo's dist bundle.
    await mkdir(join(buildDir, 'bin'), { recursive: true })
    for (const entry of await readdir(join(repoRoot, 'bin'))) {
      await copyFile(join(repoRoot, 'bin', entry), join(buildDir, 'bin', entry))
    }
    const build = Bun.spawn([process.execPath, 'run', 'scripts/build.ts'], {
      cwd: buildDir,
      env: { ...process.env, NODE_ENV: 'production' },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 120_000,
    })
    const [exitCode, stdout, stderr] = await Promise.all([
      build.exited,
      new Response(build.stdout).text(),
      new Response(build.stderr).text(),
    ])
    if (exitCode !== 0) {
      throw new Error(`CLI build failed (${exitCode}):\n${stdout}\n${stderr}`)
    }
  }, 130_000) // Leave time beyond the build deadline for output and cleanup.

  afterAll(async () => {
    if (buildDir) await rm(buildDir, { recursive: true, force: true })
  })

  async function discoverBeforeInput(aimlapiEnabled: boolean) {
    const root = mkdtempSync(join(tmpdir(), 'openclaude-mcp-startup-'))
    const cli = join(buildDir, 'dist/cli.mjs')
    // Keep stdin open without sending text: discovery must finish before the
    // input await, and no setup, MCP connection or model request should start.
    const proc = Bun.spawn({
      cmd: ['node', cli, '--print', '--debug-to-stderr', '--settings', JSON.stringify({
        enabledPlugins: { 'aimlapi@builtin': aimlapiEnabled },
      })],
      cwd: root,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TMPDIR: process.env.TMPDIR,
        TMP: process.env.TMP,
        TEMP: process.env.TEMP,
        OPENCLAUDE_CONFIG_DIR: root,
        GIT_CEILING_DIRECTORIES: root,
        OPENCLAUDE_USE_OPENAI: '1',
        OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
        OPENAI_API_KEY: 'unused-test-key',
        AIMLAPI_API_KEY: 'unused-aimlapi-test-key',
        OPENCLAUDE_DISABLE_EARLY_INPUT: '1',
        OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
      stdin: 'pipe',
      stdout: 'ignore',
      stderr: 'pipe',
    })
    // Each child gets ten seconds; the test leaves five more for teardown.
    const deadline = setTimeout(() => proc.kill('SIGKILL'), 10_000)
    let stderr = ''
    const reader = proc.stderr.getReader()
    const decoder = new TextDecoder()
    const discoveryPattern = /Found (\d+) plugins \((\d+) enabled, (\d+) disabled\)/
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        stderr += decoder.decode(value, { stream: true })
        if (discoveryPattern.test(stderr)) break
      }
      const discovery = stderr.match(discoveryPattern)
      if (!discovery) throw new Error(`Plugin discovery did not complete: ${stderr}`)
      expect(stderr).not.toContain('[STARTUP] Running setup()')
      return {
        total: Number(discovery[1]),
        enabled: Number(discovery[2]),
        disabled: Number(discovery[3]),
      }
    } finally {
      clearTimeout(deadline)
      proc.kill('SIGKILL')
      await proc.exited
      await reader.cancel()
      reader.releaseLock()
      rmSync(root, { recursive: true, force: true })
    }
  }

  it('session discovers the enabled aimlapi builtin before delayed pipe input arrives', async () => {
    const disabled = await discoverBeforeInput(false)
    const enabled = await discoverBeforeInput(true)
    // Only aimlapi's setting changes, so unrelated builtins do not affect this
    // comparison and cannot satisfy it when aimlapi is missing from discovery.
    expect(enabled.total).toBe(disabled.total)
    expect(enabled.enabled).toBe(disabled.enabled + 1)
    expect(enabled.disabled).toBe(disabled.disabled - 1)
  }, 25_000)

  it('built CLI stays alive during initialization in interactive mode without premature exit', async () => {
    const scriptPath = join(buildDir, 'startup.mjs')
    const cliUrl = pathToFileURL(join(buildDir, 'dist/cli.mjs')).href
    await Bun.write(scriptPath, `
        // Mock TTY so the CLI thinks it's interactive and starts the TUI
        process.stdout.isTTY = true;
        process.stdin.isTTY = true;
        process.stdin.setRawMode = () => {};
        process.stdin.ref = () => process.stdin;
        process.stdin.unref = () => process.stdin;
        // If the entrypoint uses void main(), this promise resolves immediately.
        // If it correctly uses await main(), it stays pending while the CLI runs.
        import(${JSON.stringify(cliUrl)}).then(() => {
          console.log('---PREMATURE_EVAL_END---');
          process.exit(0);
        });
      `)

    // Fixture config, written before the child starts. A first-run install
    // renders onboarding instead of the interactive prompt and never prints
    // the "Ready — type /help" banner this test waits for, so mark onboarding
    // complete to exercise the steady-state startup path.
    const configDir = join(buildDir, 'config')
    await mkdir(configDir, { recursive: true })
    await Bun.write(join(configDir, '.openclaude.json'), JSON.stringify({
      theme: 'dark',
      hasCompletedOnboarding: true,
    }))

    // Deliberately supply only the environment needed by this interactive
    // fixture. Parent provider settings, CI, and auto-run guards must not
    // change startup, and no real user/project configuration should be read.
    const proc = Bun.spawn(['node', scriptPath], {
      cwd: buildDir,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TMPDIR: tmpdir(),
        TEMP: tmpdir(),
        TMP: tmpdir(),
        HOME: buildDir,
        USERPROFILE: buildDir,
        OPENCLAUDE_CONFIG_DIR: join(buildDir, 'config'),
        XDG_CONFIG_HOME: join(buildDir, 'config'),
        XDG_CACHE_HOME: join(buildDir, 'cache'),
        NODE_COMPILE_CACHE: join(buildDir, 'cache'),
        OPENCLAUDE_DISABLE_TELEMETRY: '1',
        OPENGATEWAY_API_KEY: 'dummy',
      },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 8_000,
    })
    let stdout = ''
    let stderr = ''
    async function capture(stream: ReadableStream<Uint8Array>, append: (text: string) => void) {
      const reader = stream.getReader()
      const decoder = new TextDecoder()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          append(decoder.decode(value, { stream: true }))
        }
        append(decoder.decode())
      } finally {
        reader.releaseLock()
      }
    }
    const output = Promise.all([
      capture(proc.stdout, text => { stdout += text }),
      capture(proc.stderr, text => { stderr += text }),
    ])

    try {
      // Wait for the real startup banner, a premature evaluation, or an exit.
      const deadline = Date.now() + 7_000
      while (!stdout.includes('Ready — type') &&
        !stdout.includes('---PREMATURE_EVAL_END---') &&
        proc.exitCode === null && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 10))
      }
      if (!stdout.includes('Ready — type')) {
        throw new Error(`CLI did not reach startup (exit ${proc.exitCode}):\n${stdout}\n${stderr}`)
      }

      // The critical regression window: wait 500ms *after* output.
      // With void main(), Node 24 will exit during the subsequent async imports because the event loop empties,
      // which allows the import() promise above to resolve and emit the signal.
      await new Promise(r => setTimeout(r, 500))

      expect(stdout).not.toContain('---PREMATURE_EVAL_END---')
      expect(proc.exitCode, `CLI exited during initialization:\n${stderr}`).toBe(null)
      expect(proc.killed).toBe(false)
    } finally {
      if (proc.exitCode === null) proc.kill('SIGKILL')
      await proc.exited
      await output
    }
  }, 10_000) // Leave time beyond the eight-second child deadline for cleanup.

  it('cli.tsx uses top-level await for main() to prevent premature exit', async () => {
    const src = await Bun.file(`${import.meta.dir}/../cli.tsx`).text()
    expect(src).toMatch(/await main\(\)/)
    expect(src).not.toMatch(/^\s*void main\(\)/m)
  })

  describe('built CLI wait with FIFO registry paths (#2497)', () => {
    // A FIFO at a metadata or terminal-fact path must not stall the read:
    // `open` on a FIFO blocks until a writer appears. The wait-path
    // readers open registry files with O_NONBLOCK and refuse non-regular
    // files, so the FIFO reports as unreadable metadata (exit 4) instead
    // of leaving the waiter behind a pending read — under Node the old
    // stall also hung the timeout exit itself, because process.exit()
    // waits for the blocked libuv threadpool worker. These tests spawn
    // the real launcher under Node and assert the child process itself
    // exits promptly. The in-process wait tests inject unresolved
    // promises for the signal-during-a-pending-read cases, which have no
    // filesystem request retaining the event loop and cannot prove the
    // executable stops.
    // mkfifo is Unix-only.
    if (process.platform === 'win32') return

    const WAIT_SESSION_ID = 'bg-wait-fifo1'

    type WaitFixture = {
      root: string
      configDir: string
      registryRoot: string
      sleeper: ReturnType<typeof Bun.spawn>
    }

    async function setupWaitFixture(): Promise<WaitFixture> {
      const root = await mkdtemp(join(tmpdir(), 'openclaude-wait-fifo-'))
      const configDir = join(root, 'config')
      const registryRoot = join(configDir, 'bg-sessions')
      await mkdir(join(registryRoot, 'terminal'), { recursive: true })
      _setBackgroundSessionsRootForTesting(registryRoot)
      const sleeper = Bun.spawn(['sleep', '300'], {
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
      })
      await createBackgroundSession({
        id: WAIT_SESSION_ID,
        pid: sleeper.pid,
        cwd: root,
        command: ['sleep', '300'],
        sessionId: `sess-${WAIT_SESSION_ID}`,
      })
      return { root, configDir, registryRoot, sleeper }
    }

    async function teardownWaitFixture(fixture: WaitFixture): Promise<void> {
      _setBackgroundSessionsRootForTesting(undefined)
      fixture.sleeper.kill('SIGKILL')
      await fixture.sleeper.exited
      await rm(fixture.root, { recursive: true, force: true })
    }

    // Atomic FIFO placement: build the FIFO beside the target, then rename
    // over it, so no poll can observe the path as missing mid-swap.
    async function replaceWithFifo(path: string): Promise<void> {
      const tmp = `${path}.fifo-tmp`
      const made = Bun.spawnSync(['mkfifo', tmp])
      if (made.exitCode !== 0) {
        throw new Error(
          `mkfifo ${tmp} failed: ${made.stderr.toString()}`,
        )
      }
      await rename(tmp, path)
    }

    function spawnWaiter(fixture: WaitFixture) {
      return Bun.spawn(
        [
          'node',
          join(buildDir, 'bin', 'openclaude'),
          'wait',
          WAIT_SESSION_ID,
          '--json',
        ],
        {
          env: {
            PATH: process.env.PATH ?? '',
            HOME: fixture.root,
            TMPDIR: fixture.root,
            TMP: fixture.root,
            TEMP: fixture.root,
            OPENCLAUDE_CONFIG_DIR: fixture.configDir,
            OPENCLAUDE_DISABLE_TELEMETRY: '1',
            // Share one compile cache across the wait children so only the
            // first pays the cold-cache startup cost.
            NODE_COMPILE_CACHE: join(buildDir, 'node-compile-cache'),
          },
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
    }

    type WaiterProc = ReturnType<typeof spawnWaiter>

    async function readChildOutput(proc: WaiterProc) {
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      return { stdout, stderr }
    }

    // Asserts the child process itself exits with the expected code within
    // the timeout — not just that waitHandler returns or sets exitCode.
    // Bun reports a signal death as 128 + the signal number, so a waiter
    // killed by SIGINT/SIGTERM resolves 130/143, the same values as
    // process.exit(130/143).
    async function expectWaiterExit(
      proc: WaiterProc,
      expectedCode: number,
      timeoutMs = 15_000,
    ): Promise<{ stdout: string; stderr: string }> {
      // The watchdog timer is cleared in the finally, so it cannot leak
      // past the test (maintainer review 5948202472 on #2497).
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const outcome = await Promise.race([
          proc.exited.then(code => ({ code, timedOut: false as const })),
          new Promise<{ code: null; timedOut: true }>(resolve => {
            timer = setTimeout(
              () => resolve({ code: null, timedOut: true }),
              timeoutMs,
            )
          }),
        ])
        if (outcome.timedOut) {
          proc.kill('SIGKILL')
          await proc.exited
          const output = await readChildOutput(proc)
          throw new Error(
            `waiter did not exit within ${timeoutMs}ms ` +
              `(stdout: ${JSON.stringify(output.stdout)}, ` +
              `stderr: ${JSON.stringify(output.stderr)})`,
          )
        }
        expect(outcome.code).toBe(expectedCode)
        return await readChildOutput(proc)
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }

    function expectObservationErrorJson(
      output: { stdout: string; stderr: string },
      id: string | null,
    ): void {
      // One output only: a single JSON line on stdout, nothing on stderr.
      expect(output.stderr).toBe('')
      const lines = output.stdout.trim().split('\n')
      expect(lines).toHaveLength(1)
      const result = JSON.parse(lines[0]!) as Record<string, unknown>
      expect(result.waitResult).toBe('observation_error')
      expect(result.error).toBe('metadata_unreadable')
      expect(result.id).toBe(id)
    }

    const sleep = (ms: number) =>
      new Promise<void>(resolve => setTimeout(resolve, ms))

    it('exits 4 promptly under Node when the metadata path is a FIFO', async () => {
      const fixture = await setupWaitFixture()
      try {
        await replaceWithFifo(
          join(fixture.registryRoot, 'sessions', `${WAIT_SESSION_ID}.json`),
        )
        const proc = spawnWaiter(fixture)
        const output = await expectWaiterExit(proc, 4)
        expectObservationErrorJson(output, null)
      } finally {
        await teardownWaitFixture(fixture)
      }
    }, 90_000)

    it('exits 4 promptly under Node when a terminal-fact path is a FIFO', async () => {
      const fixture = await setupWaitFixture()
      try {
        await replaceWithFifo(
          join(
            fixture.registryRoot,
            'terminal',
            `${WAIT_SESSION_ID}.natural.json`,
          ),
        )
        const proc = spawnWaiter(fixture)
        const output = await expectWaiterExit(proc, 4)
        expectObservationErrorJson(output, null)
      } finally {
        await teardownWaitFixture(fixture)
      }
    }, 90_000)

    it('exits 4 promptly under Node when the pinned metadata path becomes a FIFO', async () => {
      const fixture = await setupWaitFixture()
      try {
        const proc = spawnWaiter(fixture)
        // Let the waiter start, pin, and finish its first polls before
        // swapping the metadata for a FIFO: polls run every 500 ms, so a
        // swap 12 s after spawn lands during a pinned read. The
        // observation-error JSON names the pinned id, proving the FIFO
        // was hit after pinning rather than during selector resolution.
        await sleep(12_000)
        await replaceWithFifo(
          join(fixture.registryRoot, 'sessions', `${WAIT_SESSION_ID}.json`),
        )
        const output = await expectWaiterExit(proc, 4)
        expectObservationErrorJson(output, WAIT_SESSION_ID)
      } finally {
        await teardownWaitFixture(fixture)
      }
    }, 90_000)

    it('exits 0 for a terminal session with regular files', async () => {
      const fixture = await setupWaitFixture()
      try {
        await recordBackgroundSessionNaturalTermination(
          WAIT_SESSION_ID,
          { exitCode: 0 },
          { ownerPid: fixture.sleeper.pid },
        )
        const proc = spawnWaiter(fixture)
        const output = await expectWaiterExit(proc, 0, 25_000)
        expect(output.stderr).toBe('')
        const lines = output.stdout.trim().split('\n')
        expect(lines).toHaveLength(1)
        const result = JSON.parse(lines[0]!) as Record<string, unknown>
        expect(result.waitResult).toBe('terminal')
        expect(result.status).toBe('exited')
        expect(result.exitCode).toBe(0)
        expect(result.id).toBe(WAIT_SESSION_ID)
      } finally {
        await teardownWaitFixture(fixture)
      }
    }, 90_000)
  })
})

describe('cli.tsx — --yolo alias (PR #1939)', () => {
  const options = {
    importers: mockImporters,
  } as unknown as Parameters<CliMain>[1]
  const originalAutoRunGuard =
    process.env.OPENCLAUDE_DISABLE_CLI_ENTRYPOINT_AUTO_RUN
  const savedArgv = [...process.argv]

  beforeAll(async () => {
    process.env.OPENCLAUDE_DISABLE_CLI_ENTRYPOINT_AUTO_RUN = '1'
    const entrypoint = await import('../cli.js')
    runCliEntrypoint = entrypoint.main
  })

  afterAll(() => {
    if (originalAutoRunGuard === undefined) {
      delete process.env.OPENCLAUDE_DISABLE_CLI_ENTRYPOINT_AUTO_RUN
    } else {
      process.env.OPENCLAUDE_DISABLE_CLI_ENTRYPOINT_AUTO_RUN =
        originalAutoRunGuard
    }
  })

  beforeEach(() => {
    clearRuntimeMocks()
  })

  afterEach(() => {
    process.argv = [...savedArgv]
  })

  // Mirrors the registration in main.tsx. commander derives the option's
  // attribute from the LAST long flag, so both spellings set the same
  // dangerouslySkipPermissions key — the whole reason a native alias works.
  const buildProgram = () =>
    new Command()
      .option(
        '--yolo, --dangerously-skip-permissions',
        'bypass',
        () => true,
      )
      .allowExcessArguments()
      .exitOverride()

  it('commander resolves --yolo to dangerouslySkipPermissions', () => {
    expect(
      buildProgram().parse(['node', 'x', '--yolo']).opts()
        .dangerouslySkipPermissions,
    ).toBe(true)
    expect(
      buildProgram().parse(['node', 'x', '--dangerously-skip-permissions']).opts()
        .dangerouslySkipPermissions,
    ).toBe(true)
    expect(
      buildProgram().parse(['node', 'x']).opts().dangerouslySkipPermissions,
    ).toBeUndefined()
  })

  it('passes args through to cliMain verbatim — no per-token --yolo rewrite', async () => {
    // Regression guard for the six correctness bugs the old pre-parse argv
    // rewrite caused: --yolo must reach commander untouched, whatever position
    // it sits in (after a value flag, after `--`, or on a subcommand), so
    // commander — not a hand-rolled scanner — resolves it.
    const cases = [
      ['--yolo', '-p', 'hi'],
      ['--system-prompt', '--yolo'],
      ['-p', '--', '--yolo'],
      ['mcp', 'add', '--yolo', 'srv', 'cmd'],
    ]
    for (const argv of cases) {
      clearRuntimeMocks()
      process.argv = ['node', 'openclaude', ...argv]
      let argvSeenByCliMain: string[] | undefined
      mockCliMain.mockImplementationOnce(async () => {
        argvSeenByCliMain = [...process.argv]
      })

      await runCliEntrypoint(argv, options)

      expect(argvSeenByCliMain).toEqual(['node', 'openclaude', ...argv])
    }
  })

  it('does not mutate the host process.argv (no leak of a caller args array)', async () => {
    // main() must not push an explicit args array into the process-global argv:
    // cliMain reads the real process.argv, and leaking a caller's args (e.g. a
    // bypass flag) into it would corrupt an overlapping call or the host.
    const hostArgv = ['node', 'openclaude', 'host-arg']
    process.argv = [...hostArgv]
    await runCliEntrypoint(['--yolo', '-p', 'hi'], options)
    expect(process.argv).toEqual(hostArgv)
  })

  it('the built CLI lists --yolo on the main, ssh, and open command help (live registration)', async () => {
    // Behavioral proof the alias is registered on the real commands — not dead
    // code or the wrong command: commander only prints an option in --help if it
    // is actually registered. --help short-circuits before any startup.
    const fs = await import('node:fs')
    const path = await import('node:path')
    const cliPath = path.resolve(import.meta.dir, '../../../dist/cli.mjs')
    if (!fs.existsSync(cliPath)) return // needs `bun run build`; always present in CI
    // The describe's beforeAll sets OPENCLAUDE_DISABLE_CLI_ENTRYPOINT_AUTO_RUN=1
    // to keep main() from auto-running in-process; the child must NOT inherit it
    // or the entrypoint never runs and prints nothing.
    const childEnv: Record<string, string | undefined> = {
      ...process.env,
      OPENCLAUDE_DISABLE_TELEMETRY: '1',
    }
    delete childEnv.OPENCLAUDE_DISABLE_CLI_ENTRYPOINT_AUTO_RUN
    for (const argv of [
      ['--yolo', '--help'],
      ['ssh', '--yolo', '--help'],
      ['open', '--yolo', '--help'],
    ]) {
      const out = Bun.spawnSync(['node', cliPath, ...argv], { env: childEnv })
      const text = `${out.stdout.toString()}${out.stderr.toString()}`
      expect(out.exitCode).toBe(0)
      expect(text).not.toContain('unknown option')
      expect(text).toContain('--yolo, --dangerously-skip-permissions')
    }
  }, { timeout: 20000 })

  it('has no production startup gates using naive includes print checks', async () => {
    // All pre-Commander print-mode decisions must go through the shared
    // arity-aware predicate. A naive .includes('-p') / .includes('--print')
    // disagrees with Commander on value-consumed tokens such as
    // `--system-prompt --print` or `--model -p`.
    const files = [
      'src/utils/interactivity.ts',
      'src/utils/earlyInput.ts',
      'src/utils/gracefulShutdown.ts',
      'src/utils/providerValidation.ts',
      'src/services/api/logging.ts',
      'src/cli/bg.ts',
      'src/main.tsx',
    ]
    for (const file of files) {
      const src = await Bun.file(`${import.meta.dir}/../../../${file}`).text()
      expect(src).not.toMatch(/\.includes\(['"]-p['"]\)/)
      expect(src).not.toMatch(/\.includes\(['"]--print['"]\)/)
    }
  })
})
