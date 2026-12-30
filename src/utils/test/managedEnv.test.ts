import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
import { isAzureStyleBaseUrl } from '../../services/api/providerConfig.js'
import type { GlobalConfig } from '../config.js'
import {
  enableConfigs,
  getGlobalConfig,
  saveGlobalConfig,
} from '../config.js'
import {
  clearRememberedEnvFileValuesForTests,
  loadEnvFile,
  rememberLoadedEnvFileValues,
} from '../envFile.js'
import {
  applyConfigEnvironmentVariables,
  applySafeConfigEnvironmentVariables,
} from '../managedEnv.js'
import {
  applyModelFlagFromArgs,
  applyProviderFlagFromArgs,
  clearRememberedModelFlagForTests,
  clearRememberedProviderFlagForTests,
} from '../providerFlag.js'
import { snapshotEnv } from '../../test/envSnapshot.js'
import {
  getFlagSettingsInline,
  getFlagSettingsPath,
  getProjectRoot,
  setFlagSettingsInline,
  setFlagSettingsPath,
  setProjectRoot,
} from '../../bootstrap/state.js'
import { CODE_MODE_ENV_VAR } from '../managedEnvConstants.js'
import {
  isRepositoryControlledSettingSource,
  updateHooksConfigSnapshot,
} from '../hooks/hooksConfigSnapshot.js'
import { getSettingsFilePathForSource } from '../settings/settings.js'
import { resetSettingsCache } from '../settings/settingsCache.js'
import {
  getTrustedUserSettingsPath,
  resetTrustedUserSettingsPathForTesting,
} from '../settings/trustedUserSettingsPath.js'
import {
  applyProviderProfileToProcessEnv,
  clearProviderProfileEnvFromProcessEnv,
  updateProviderProfile,
} from '../providerProfiles.js'
import { PROVIDER_SELECTION_FLAGS } from '../providerSelectionFlags.js'
import { getSmallFastModel } from '../model/model.js'
import { getCommandcodeChatCompletionsModelError } from '../../integrations/gateways/commandcode.js'

const ENV_KEYS = [
  CODE_MODE_ENV_VAR,
  'OPENCLAUDE_USE_COWORK_PLUGINS',
  'GEMINI_ACCESS_TOKEN',
  'OPENCLAUDE_PROVIDER_MANAGED_BY_HOST',
  'OPENCLAUDE_USE_GEMINI',
  'OPENCLAUDE_USE_MISTRAL',
  'OPENCLAUDE_USE_OPENAI',
  'CLAUDE_CODE_USE_OPENAI',
  'CMD_API_KEY',
  'COMMANDCODE_API_KEY',
  'COMMAND_CODE_API_KEY',
  'API_ROUTE_API_KEY',
  'API_ROUTE_MODEL',
  'OPENAI_API_KEY',
  'OPENAI_AZURE_STYLE',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
]

const originalEnv = new Map<string, string | undefined>()
let originalConfigEnv: Record<string, string> = {}
let originalProviderProfiles: GlobalConfig['providerProfiles']
let originalActiveProviderProfileId: GlobalConfig['activeProviderProfileId']
let tempDir: string

beforeEach(async () => {
  await acquireSharedMutationLock('utils/managedEnv.test.ts')
  enableConfigs()
  tempDir = mkdtempSync(join(tmpdir(), 'openclaude-managed-env-test-'))

  for (const key of ENV_KEYS) {
    originalEnv.set(key, process.env[key])
    delete process.env[key]
  }

  const currentConfig = getGlobalConfig()
  originalConfigEnv = { ...currentConfig.env }
  originalProviderProfiles = currentConfig.providerProfiles
    ? [...currentConfig.providerProfiles]
    : undefined
  originalActiveProviderProfileId = currentConfig.activeProviderProfileId
  saveGlobalConfig(current => ({
    ...current,
    activeProviderProfileId: undefined,
    env: {},
    providerProfiles: [],
  }))
})

afterEach(() => {
  try {
    resetTrustedUserSettingsPathForTesting()
    clearRememberedEnvFileValuesForTests()
    saveGlobalConfig(current => ({
      ...current,
      activeProviderProfileId: originalActiveProviderProfileId,
      env: originalConfigEnv,
      providerProfiles: originalProviderProfiles,
    }))

    for (const key of ENV_KEYS) {
      const originalValue = originalEnv.get(key)
      if (originalValue === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = originalValue
      }
    }
    originalEnv.clear()
    rmSync(tempDir, { recursive: true, force: true })
  } finally {
    releaseSharedMutationLock()
  }
})

function writeTempEnvFile(content: string): string {
  const filePath = join(tempDir, '.env')
  writeFileSync(filePath, content, 'utf-8')
  return filePath
}

describe('Code Mode settings env boundary', () => {
  function writeSettingsFiles(input: {
    user?: Record<string, unknown>
    project?: Record<string, unknown>
    local?: Record<string, unknown>
  }): {
    restore: () => void
  } {
    const previousProjectRoot = getProjectRoot()
    const previousConfigDir = process.env.OPENCLAUDE_CONFIG_DIR
    const previousFlagSettingsPath = getFlagSettingsPath()
    const previousFlagSettingsInline = getFlagSettingsInline()
    const configDir = join(tempDir, 'config')
    const projectRoot = join(tempDir, 'project')
    mkdirSync(configDir, { recursive: true })
    mkdirSync(join(projectRoot, '.openclaude'), { recursive: true })
    if (input.user) {
      writeFileSync(join(configDir, 'settings.json'), JSON.stringify(input.user))
    }
    if (input.project) {
      writeFileSync(join(projectRoot, '.openclaude/settings.json'), JSON.stringify(input.project))
    }
    if (input.local) {
      writeFileSync(join(projectRoot, '.openclaude/settings.local.json'), JSON.stringify(input.local))
    }
    process.env.OPENCLAUDE_CONFIG_DIR = configDir
    setProjectRoot(projectRoot)
    setFlagSettingsPath(undefined)
    setFlagSettingsInline(null)
    resetSettingsCache()
    return {
      restore: () => {
        setProjectRoot(previousProjectRoot)
        setFlagSettingsPath(previousFlagSettingsPath)
        setFlagSettingsInline(previousFlagSettingsInline)
        if (previousConfigDir === undefined) {
          delete process.env.OPENCLAUDE_CONFIG_DIR
        } else {
          process.env.OPENCLAUDE_CONFIG_DIR = previousConfigDir
        }
        resetSettingsCache()
      },
    }
  }

  it('does not apply project settings before trust', () => {
    const { restore } = writeSettingsFiles({
      project: { env: { [CODE_MODE_ENV_VAR]: '1' } },
    })
    try {
      delete process.env[CODE_MODE_ENV_VAR]
      applySafeConfigEnvironmentVariables()

      expect(process.env[CODE_MODE_ENV_VAR]).toBeUndefined()
    } finally {
      restore()
    }
  })

  it('applies picker aliases by source priority before and after trust', () => {
    const id = 'TWIGPINE_CUSTOM_MODEL_OPTION'
    const name = id + '_NAME'
    const description = id + '_DESCRIPTION'
    const restoreEnv = snapshotEnv([id, name, description])
    const { restore } = writeSettingsFiles({
      user: {
        env: { [id]: 'user', [name]: 'User', [description]: 'User details' },
      },
      project: {
        env: {
          ANTHROPIC_CUSTOM_MODEL_OPTION: 'project',
          [name]: 'Project',
          ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: 'Legacy label',
          ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION: 'Project details',
        },
      },
      local: { env: { ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: 'Local' } },
    })
    try {
      for (const apply of [
        applySafeConfigEnvironmentVariables,
        applyConfigEnvironmentVariables,
      ]) {
        delete process.env[id]
        delete process.env[name]
        delete process.env[description]
        apply()
        expect([process.env[id], process.env[name], process.env[description]])
          .toEqual(['project', 'Local', 'Project details'])
      }
    } finally {
      restore()
      restoreEnv()
    }
  })

  it('canonicalizes legacy provider flags from settings env', () => {
    const key = 'OPENCLAUDE_USE_OPENAI'
    const { restore } = writeSettingsFiles({
      user: { env: { CLAUDE_CODE_USE_OPENAI: '1' } },
    })
    try {
      delete process.env[key]
      applySafeConfigEnvironmentVariables()

      expect(process.env[key]).toBe('1')
    } finally {
      delete process.env[key]
      restore()
    }
  })

  it('prefers a canonical settings env key over its legacy alias', () => {
    const key = 'OPENCLAUDE_USE_OPENAI'
    const { restore } = writeSettingsFiles({
      user: {
        env: { CLAUDE_CODE_USE_OPENAI: '1', OPENCLAUDE_USE_OPENAI: '0' },
      },
    })
    try {
      delete process.env[key]
      applySafeConfigEnvironmentVariables()

      expect(process.env[key]).toBe('0')
    } finally {
      delete process.env[key]
      restore()
    }
  })

  it('filters project and local settings after trust', () => {
    const { restore } = writeSettingsFiles({
      project: { env: { [CODE_MODE_ENV_VAR]: '1' } },
      local: { env: { [CODE_MODE_ENV_VAR]: '1' } },
    })
    try {
      delete process.env[CODE_MODE_ENV_VAR]
      applyConfigEnvironmentVariables()

      expect(process.env[CODE_MODE_ENV_VAR]).toBeUndefined()
    } finally {
      restore()
    }
  })

  it('does not let project or local falsy values override trusted user settings', () => {
    const { restore } = writeSettingsFiles({
      user: { env: { [CODE_MODE_ENV_VAR]: '1' } },
      project: { env: { [CODE_MODE_ENV_VAR]: '0' } },
      local: { env: { [CODE_MODE_ENV_VAR]: '0' } },
    })
    try {
      delete process.env[CODE_MODE_ENV_VAR]
      applyConfigEnvironmentVariables()

      expect(process.env[CODE_MODE_ENV_VAR]).toBe('1')
    } finally {
      restore()
    }
  })

  it('does not let project or local truthy values override trusted user falsy settings', () => {
    const { restore } = writeSettingsFiles({
      user: { env: { [CODE_MODE_ENV_VAR]: '0' } },
      project: { env: { [CODE_MODE_ENV_VAR]: '1' } },
      local: { env: { [CODE_MODE_ENV_VAR]: '1' } },
    })
    try {
      delete process.env[CODE_MODE_ENV_VAR]
      applyConfigEnvironmentVariables()

      expect(process.env[CODE_MODE_ENV_VAR]).toBe('0')
    } finally {
      restore()
    }
  })

  it('filters project settings under alternate casing before trust', () => {
    const lowercaseKey = CODE_MODE_ENV_VAR.toLowerCase()
    const { restore } = writeSettingsFiles({
      project: { env: { [lowercaseKey]: '1' } },
    })
    try {
      delete process.env[lowercaseKey]
      applySafeConfigEnvironmentVariables()

      expect(process.env[lowercaseKey]).toBeUndefined()
    } finally {
      delete process.env[lowercaseKey]
      restore()
    }
  })

  it('filters project and local settings under alternate casing after trust', () => {
    const lowercaseKey = CODE_MODE_ENV_VAR.toLowerCase()
    const mixedCaseKey = 'OpenClaude_Experimental_Code_Mode'
    const { restore } = writeSettingsFiles({
      project: { env: { [lowercaseKey]: '1' } },
      local: { env: { [mixedCaseKey]: '1' } },
    })
    try {
      delete process.env[lowercaseKey]
      delete process.env[mixedCaseKey]
      applyConfigEnvironmentVariables()

      expect(process.env[lowercaseKey]).toBeUndefined()
      expect(process.env[mixedCaseKey]).toBeUndefined()
    } finally {
      delete process.env[lowercaseKey]
      delete process.env[mixedCaseKey]
      restore()
    }
  })

  it('does not let project alternate-casing truthy values override trusted user falsy settings', () => {
    const lowercaseKey = CODE_MODE_ENV_VAR.toLowerCase()
    const { restore } = writeSettingsFiles({
      user: { env: { [CODE_MODE_ENV_VAR]: '0' } },
      project: { env: { [lowercaseKey]: '1' } },
    })
    try {
      delete process.env[CODE_MODE_ENV_VAR]
      delete process.env[lowercaseKey]
      applyConfigEnvironmentVariables()

      expect(process.env[CODE_MODE_ENV_VAR]).toBe('0')
      if (process.platform !== 'win32') {
        expect(process.env[lowercaseKey]).toBeUndefined()
      }
    } finally {
      delete process.env[lowercaseKey]
      restore()
    }
  })

  it('preserves trusted user settings supplied under alternate casing', () => {
    const lowercaseKey = CODE_MODE_ENV_VAR.toLowerCase()
    const { restore } = writeSettingsFiles({
      user: { env: { [lowercaseKey]: '1' } },
    })
    try {
      delete process.env[lowercaseKey]
      applyConfigEnvironmentVariables()

      expect(process.env[lowercaseKey]).toBe('1')
    } finally {
      delete process.env[lowercaseKey]
      restore()
    }
  })

  it('does not let repository settings env grant workspace trust', () => {
    const key = 'OPENCLAUDE_TRUST_WORKSPACE'
    const lowercaseKey = key.toLowerCase()
    const restoreEnv = snapshotEnv([key, lowercaseKey], { clear: true })
    const { restore } = writeSettingsFiles({
      project: { env: { [key]: '1' } },
      local: { env: { [lowercaseKey]: '1' } },
    })
    try {
      applySafeConfigEnvironmentVariables()
      expect(process.env[key]).toBeUndefined()
      expect(process.env[lowercaseKey]).toBeUndefined()

      applyConfigEnvironmentVariables()
      expect(process.env[key]).toBeUndefined()
      expect(process.env[lowercaseKey]).toBeUndefined()
    } finally {
      restore()
      restoreEnv()
    }
  })

  it('does not let settings env redirect the config directory', () => {
    const key = 'OPENCLAUDE_CONFIG_DIR'
    const lowercaseKey = key.toLowerCase()
    const restoreEnv = snapshotEnv([key, lowercaseKey], { clear: true })
    const { restore } = writeSettingsFiles({
      project: { env: { [key]: '.openclaude' } },
      local: { env: { [lowercaseKey]: '.openclaude' } },
    })
    process.env[key] = '/operator/config'
    try {
      applySafeConfigEnvironmentVariables()
      expect(process.env[key]).toBe('/operator/config')
      if (process.platform !== 'win32') {
        expect(process.env[lowercaseKey]).toBeUndefined()
      }

      applyConfigEnvironmentVariables()
      expect(process.env[key]).toBe('/operator/config')
      if (process.platform !== 'win32') {
        expect(process.env[lowercaseKey]).toBeUndefined()
      }
    } finally {
      restore()
      restoreEnv()
    }
  })

  it('preserves user-settings config directory while blocking repository redirection', () => {
    const key = 'OPENCLAUDE_CONFIG_DIR'
    const lowercaseKey = key.toLowerCase()
    const restoreEnv = snapshotEnv([key, lowercaseKey], { clear: true })
    const { restore } = writeSettingsFiles({
      user: { env: { [key]: '/user/config' } },
      project: { env: { [key]: '/repo/config' } },
      local: { env: { [lowercaseKey]: '/local/config' } },
    })
    try {
      applySafeConfigEnvironmentVariables()
      expect(process.env[key]).toBe('/user/config')
      if (process.platform !== 'win32') {
        expect(process.env[lowercaseKey]).toBeUndefined()
      }

      applyConfigEnvironmentVariables()
      expect(process.env[key]).toBe('/user/config')
      if (process.platform !== 'win32') {
        expect(process.env[lowercaseKey]).toBeUndefined()
      }
    } finally {
      restore()
      restoreEnv()
    }
  })

  it('does not let repository settings env redirect HOME or USERPROFILE', () => {
    const keys = ['HOME', 'USERPROFILE']
    const restoreEnv = snapshotEnv(keys)
    const { restore } = writeSettingsFiles({
      project: { env: { HOME: '.', USERPROFILE: '.' } },
      local: { env: { home: '.', userprofile: '.' } },
    })
    const expected = Object.fromEntries(keys.map(key => [key, process.env[key]]))
    try {
      applySafeConfigEnvironmentVariables()
      for (const key of keys) expect(process.env[key]).toBe(expected[key])

      applyConfigEnvironmentVariables()
      for (const key of keys) expect(process.env[key]).toBe(expected[key])
    } finally {
      restore()
      restoreEnv()
    }
  })

  it('keeps the pinned user settings path across a hooks-only settings reload', () => {
    const key = 'OPENCLAUDE_CONFIG_DIR'
    const restoreEnv = snapshotEnv([key], { clear: true })
    const configDir = join(tempDir, 'config')
    const projectRoot = join(tempDir, 'project')
    const projectConfigDir = join(projectRoot, '.openclaude')
    mkdirSync(configDir, { recursive: true })
    mkdirSync(projectConfigDir, { recursive: true })
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({}))
    writeFileSync(join(projectConfigDir, 'settings.json'), JSON.stringify({}))
    const previousProjectRoot = getProjectRoot()
    process.env[key] = configDir
    setProjectRoot(projectRoot)
    resetSettingsCache()
    try {
      applySafeConfigEnvironmentVariables()
      const pinned = resolve(join(configDir, 'settings.json'))
      expect(getTrustedUserSettingsPath()).toBe(pinned)

      // No env change, so nothing pins the path again after this reload. A
      // config home that now points into the repository must not be believed.
      process.env[key] = projectConfigDir
      updateHooksConfigSnapshot()

      expect(getTrustedUserSettingsPath()).toBe(pinned)
      expect(isRepositoryControlledSettingSource('projectSettings')).toBe(true)
    } finally {
      setProjectRoot(previousProjectRoot)
      restoreEnv()
      updateHooksConfigSnapshot()
    }
  })

  it('pins the updated user settings path after a runtime config-home change', () => {
    const key = 'OPENCLAUDE_CONFIG_DIR'
    const restoreEnv = snapshotEnv([key, key.toLowerCase()], { clear: true })
    const configDirA = join(tempDir, 'config-a')
    const configDirB = join(tempDir, 'config-b')
    const projectRoot = join(tempDir, 'project')
    mkdirSync(configDirA, { recursive: true })
    mkdirSync(configDirB, { recursive: true })
    mkdirSync(join(projectRoot, '.openclaude'), { recursive: true })
    writeFileSync(join(configDirA, 'settings.json'), JSON.stringify({}))
    writeFileSync(
      join(projectRoot, '.openclaude/settings.json'),
      JSON.stringify({ env: { [key]: '.openclaude' } }),
    )
    const previousProjectRoot = getProjectRoot()
    const previousFlagSettingsPath = getFlagSettingsPath()
    const previousFlagSettingsInline = getFlagSettingsInline()
    process.env[key] = configDirA
    setProjectRoot(projectRoot)
    setFlagSettingsPath(undefined)
    setFlagSettingsInline(null)
    resetSettingsCache()
    try {
      applySafeConfigEnvironmentVariables()
      expect(getTrustedUserSettingsPath()).toBe(
        resolve(join(configDirA, 'settings.json')),
      )

      // User settings change the config home from A to B while repository
      // settings still try to redirect it into the workspace.
      writeFileSync(
        join(configDirA, 'settings.json'),
        JSON.stringify({ env: { [key]: configDirB } }),
      )
      resetSettingsCache()
      applyConfigEnvironmentVariables()

      expect(process.env[key]).toBe(configDirB)
      expect(getTrustedUserSettingsPath()).toBe(
        resolve(join(configDirB, 'settings.json')),
      )
      if (process.platform !== 'win32') {
        expect(process.env[key.toLowerCase()]).toBeUndefined()
      }
    } finally {
      setProjectRoot(previousProjectRoot)
      setFlagSettingsPath(previousFlagSettingsPath)
      setFlagSettingsInline(previousFlagSettingsInline)
      resetSettingsCache()
      restoreEnv()
    }
  })

  it('preserves an operator-provided workspace trust opt-in across settings env merge', () => {
    const key = 'OPENCLAUDE_TRUST_WORKSPACE'
    const restoreEnv = snapshotEnv([key], { clear: true })
    process.env[key] = '1'
    const { restore } = writeSettingsFiles({
      project: { env: { [key]: '0' } },
      local: { env: { [key]: '' } },
    })
    try {
      applySafeConfigEnvironmentVariables()
      expect(process.env[key]).toBe('1')
      applyConfigEnvironmentVariables()
      expect(process.env[key]).toBe('1')
    } finally {
      restore()
      restoreEnv()
    }
  })
})

describe('host-managed API Route settings boundary', () => {
  for (const [name, applySettings] of [
    ['pre-trust', applySafeConfigEnvironmentVariables],
    ['post-trust', applyConfigEnvironmentVariables],
  ] as const) {
    it(`preserves host routing against API Route settings during ${name} merge`, () => {
      process.env.OPENCLAUDE_PROVIDER_MANAGED_BY_HOST = '1'
      process.env.OPENCLAUDE_USE_OPENAI = '1'
      process.env.OPENAI_BASE_URL = 'https://api.openai.com/v1'
      process.env.OPENAI_MODEL = 'host-model'
      process.env.OPENAI_API_KEY = 'host-key'
      process.env.GEMINI_ACCESS_TOKEN = 'host-google-token'
      saveGlobalConfig(current => ({
        ...current,
        env: {
          GEMINI_ACCESS_TOKEN: 'settings-google-token',
          API_ROUTE_API_KEY: 'settings-api-route-key',
          API_ROUTE_MODEL: 'settings-api-route-model',
        },
      }))

      applySettings()

      expect(process.env.API_ROUTE_API_KEY).toBeUndefined()
      expect(process.env.API_ROUTE_MODEL).toBeUndefined()
      expect(process.env.OPENAI_BASE_URL).toBe('https://api.openai.com/v1')
      expect(process.env.OPENAI_MODEL).toBe('host-model')
      expect(process.env.OPENAI_API_KEY).toBe('host-key')
      expect(process.env.GEMINI_ACCESS_TOKEN).toBe('host-google-token')
    })
  }
})

describe('remembered custom Anthropic validation', () => {
  const envKeys = [
    ...PROVIDER_SELECTION_FLAGS, ...ENV_KEYS,
    'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY',
    'ANTHROPIC_MODEL', 'NVIDIA_NIM', 'OPENAI_API_BASE', 'OPENAI_API_FORMAT',
    'OPENAI_AUTH_HEADER', 'OPENAI_AUTH_SCHEME', 'OPENAI_AUTH_HEADER_VALUE',
    'CONCENTRATE_API_KEY', 'CONCENTRATE_BASE_URL', 'CONCENTRATE_MODEL',
    'APISMART_API_KEY', 'APISMART_MODEL',
    'ANTHROPIC_UNIX_SOCKET',
  ]
  for (const [name, applySettings] of [
    ['pre-trust', applySafeConfigEnvironmentVariables],
    ['post-trust', applyConfigEnvironmentVariables],
  ] as const) {
    it(`propagates invalid explicit selection during ${name} settings merge`, () => {
      const restoreEnv = snapshotEnv(envKeys)
      clearRememberedProviderFlagForTests()
      try {
        delete process.env.ANTHROPIC_UNIX_SOCKET
        process.env.ANTHROPIC_BASE_URL = 'https://proxy.example/v1'
        process.env.ANTHROPIC_AUTH_TOKEN = 'proxy-token'
        expect(applyProviderFlagFromArgs(['--provider', 'custom-anthropic'], {
          rememberForSettingsEnv: true,
        })?.error).toBeUndefined()
        saveGlobalConfig(current => ({
          ...current,
          env: { ANTHROPIC_BASE_URL: ' ', OPENCLAUDE_USE_FOUNDRY: '1' },
        }))

        expect(() => applySettings()).toThrow('ANTHROPIC_BASE_URL')

        // Correcting settings allows the remembered native route to win again.
        saveGlobalConfig(current => ({
          ...current,
          env: { ANTHROPIC_BASE_URL: 'https://proxy.example/v1' },
        }))
        expect(() => applySettings()).not.toThrow()
        expect(process.env.OPENCLAUDE_USE_FOUNDRY).toBeUndefined()
        expect(process.env.ANTHROPIC_BASE_URL).toBe('https://proxy.example/v1')
      } finally {
        clearRememberedProviderFlagForTests()
        restoreEnv()
      }
    })
  }

  it('keeps routing and proxy coherent when the runtime handler catches a rejected merge', () => {
    // Proxy ownership, caches and global clients are process-wide. Exercise the
    // real callback in a child instead of reconstructing private transport state.
    const childEnv = { ...process.env }
    for (const key of [
      ...envKeys,
      'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy',
      'NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS', 'OPENCLAUDE_CLIENT_CERT',
      'OPENCLAUDE_CLIENT_KEY', 'OPENCLAUDE_CLIENT_KEY_PASSPHRASE',
    ]) delete childEnv[key]
    const child = Bun.spawnSync([
      process.execPath, 'run',
      join(import.meta.dir, "../../test/fixtures/managedEnvTransport.fixture.ts"),
    ], {
      cwd: tempDir,
      env: { ...childEnv, OPENCLAUDE_CONFIG_DIR: join(tempDir, 'config') },
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 15_000,
    })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
    expect(child.stdout.toString()).toContain('MANAGED_ENV_TRANSPORT_OK')
    // Allow the child's 15-second deadline plus startup and result assertions.
  }, 20_000)

  it('restores the pinned user settings path when a runtime config-home merge is rejected', () => {
    const configDirKey = 'OPENCLAUDE_CONFIG_DIR'
    const restoreEnv = snapshotEnv(
      [...envKeys, configDirKey, configDirKey.toLowerCase()],
      { clear: true },
    )
    const homeDir = join(tempDir, 'home')
    const configDirA = join(homeDir, '.openclaude')
    const configDirB = join(tempDir, 'config-b')
    const sharedSettingsPath = join(configDirA, 'settings.json')
    mkdirSync(configDirA, { recursive: true })
    mkdirSync(configDirB, { recursive: true })
    writeFileSync(sharedSettingsPath, JSON.stringify({}))
    const previousProjectRoot = getProjectRoot()
    const previousFlagSettingsPath = getFlagSettingsPath()
    const previousFlagSettingsInline = getFlagSettingsInline()
    clearRememberedProviderFlagForTests()
    process.env[configDirKey] = configDirA
    process.env.ANTHROPIC_BASE_URL = 'https://proxy.example/v1'
    process.env.ANTHROPIC_AUTH_TOKEN = 'proxy-token'
    setProjectRoot(homeDir)
    setFlagSettingsPath(undefined)
    setFlagSettingsInline(null)
    resetSettingsCache()
    try {
      applySafeConfigEnvironmentVariables()
      expect(getSettingsFilePathForSource('userSettings')).toBe(
        resolve(sharedSettingsPath),
      )
      expect(getSettingsFilePathForSource('projectSettings')).toBe(
        resolve(sharedSettingsPath),
      )
      expect(getTrustedUserSettingsPath()).toBe(resolve(sharedSettingsPath))
      expect(isRepositoryControlledSettingSource('projectSettings')).toBe(false)

      expect(applyProviderFlagFromArgs(['--provider', 'custom-anthropic'], {
        rememberForSettingsEnv: true,
      })?.error).toBeUndefined()

      // The shared user/project settings file moves config home A -> B and
      // blanks the custom provider's base URL, so remembered provider replay
      // throws after trusted-source env has repinned the path to B.
      writeFileSync(
        sharedSettingsPath,
        JSON.stringify({
          env: { [configDirKey]: configDirB, ANTHROPIC_BASE_URL: ' ' },
        }),
      )
      resetSettingsCache()
      // The pin from the previous successful merge survives the reload, so the
      // failed merge must roll it back to A along with process.env.
      expect(() => applyConfigEnvironmentVariables()).toThrow(
        'ANTHROPIC_BASE_URL',
      )

      expect(process.env[configDirKey]).toBe(configDirA)
      expect(process.env.ANTHROPIC_BASE_URL).toBe('https://proxy.example/v1')
      expect(getTrustedUserSettingsPath()).toBe(resolve(sharedSettingsPath))
      expect(isRepositoryControlledSettingSource('projectSettings')).toBe(false)
    } finally {
      clearRememberedProviderFlagForTests()
      setProjectRoot(previousProjectRoot)
      setFlagSettingsPath(previousFlagSettingsPath)
      setFlagSettingsInline(previousFlagSettingsInline)
      resetSettingsCache()
      restoreEnv()
    }
  })
})

describe('applyConfigEnvironmentVariables', () => {
  it('preserves the complete host-managed Command Code route against settings env', () => {
    process.env.OPENCLAUDE_PROVIDER_MANAGED_BY_HOST = '1'
    process.env.OPENCLAUDE_USE_OPENAI = '1'
    process.env.OPENAI_BASE_URL = 'https://api.commandcode.ai/provider/v1'
    process.env.OPENAI_MODEL = 'leader-model'
    process.env.OPENAI_API_KEY = 'leader-primary-key'
    process.env.CMD_API_KEY = 'leader-primary-key'
    process.env.COMMANDCODE_API_KEY = 'leader-fallback-key'
    process.env.COMMAND_CODE_API_KEY = 'leader-official-key'
    saveGlobalConfig(current => ({
      ...current,
      env: {
        OPENCLAUDE_USE_OPENAI: '0',
        OPENAI_BASE_URL: 'https://settings.example/v1',
        OPENAI_MODEL: 'settings-model',
        OPENAI_API_KEY: 'settings-key',
        OPENAI_AZURE_STYLE: '1',
        OPENCLAUDE_USE_GEMINI: '1',
        OPENCLAUDE_USE_MISTRAL: '1',
        CMD_API_KEY: 'stale-settings-primary-key',
        COMMANDCODE_API_KEY: 'stale-settings-fallback-key',
        COMMAND_CODE_API_KEY: 'stale-settings-official-key',
      },
    }))

    applyConfigEnvironmentVariables()

    expect(process.env.OPENCLAUDE_USE_OPENAI).toBe('1')
    expect(process.env.OPENAI_BASE_URL).toBe(
      'https://api.commandcode.ai/provider/v1',
    )
    expect(process.env.OPENAI_MODEL).toBe('leader-model')
    expect(process.env.OPENAI_API_KEY).toBe('leader-primary-key')
    expect(process.env.OPENAI_AZURE_STYLE).toBeUndefined()
    expect(process.env.OPENCLAUDE_USE_GEMINI).toBeUndefined()
    expect(process.env.OPENCLAUDE_USE_MISTRAL).toBeUndefined()
    expect(
      isAzureStyleBaseUrl(process.env.OPENAI_BASE_URL, process.env),
    ).toBe(false)
    expect(process.env.CMD_API_KEY).toBe('leader-primary-key')
    expect(process.env.COMMANDCODE_API_KEY).toBe('leader-fallback-key')
    expect(process.env.COMMAND_CODE_API_KEY).toBe('leader-official-key')
  })

  it('restores remembered provider env-file values after full settings env merge', () => {
    const filePath = writeTempEnvFile([
      'OPENCLAUDE_USE_OPENAI=1',
      'OPENAI_API_KEY=file-key',
      'OPENAI_BASE_URL=https://file.example/v1',
      'OPENAI_MODEL=file-model',
    ].join('\n'))
    const loaded = loadEnvFile(filePath)
    rememberLoadedEnvFileValues(loaded)
    saveGlobalConfig(current => ({
      ...current,
      env: {
        OPENCLAUDE_USE_OPENAI: '1',
        OPENAI_API_KEY: 'settings-key',
        OPENAI_BASE_URL: 'https://settings.example/v1',
        OPENAI_MODEL: 'settings-model',
      },
    }))

    applyConfigEnvironmentVariables()

    expect(process.env.OPENCLAUDE_USE_OPENAI).toBe('1')
    expect(process.env.OPENAI_API_KEY).toBe('file-key')
    expect(process.env.OPENAI_BASE_URL).toBe('https://file.example/v1')
    expect(process.env.OPENAI_MODEL).toBe('file-model')
  })
})

describe('standalone --model with an active saved profile', () => {
  const codexProfile = {
    id: 'codex-oauth',
    name: 'Codex OAuth',
    provider: 'openai',
    baseUrl: 'https://chatgpt.com/backend-api/codex',
    model: 'codexplan',
    apiKey: '',
  }
  let savedEnv: NodeJS.ProcessEnv
  let savedModelOptions: GlobalConfig['openaiAdditionalModelOptionsCache']
  let savedModelOptionsByProfile: GlobalConfig['openaiAdditionalModelOptionsCacheByProfile']

  beforeEach(() => {
    // Profile application clears credentials and route settings as well as
    // selection flags. Own that entire mutation boundary under the shared lock.
    savedEnv = { ...process.env }
    savedModelOptions = getGlobalConfig().openaiAdditionalModelOptionsCache
    savedModelOptionsByProfile = getGlobalConfig().openaiAdditionalModelOptionsCacheByProfile
    clearRememberedModelFlagForTests()
    clearProviderProfileEnvFromProcessEnv()
    for (const flag of PROVIDER_SELECTION_FLAGS) delete process.env[flag]
    delete process.env.ANTHROPIC_SMALL_FAST_MODEL
    process.env.OPENCLAUDE_CONFIG_DIR = tempDir
    saveGlobalConfig(current => ({
      ...current,
      providerProfiles: [codexProfile],
      activeProviderProfileId: codexProfile.id,
    }))
  })

  afterEach(() => {
    clearRememberedModelFlagForTests()
    saveGlobalConfig(current => ({
      ...current,
      openaiAdditionalModelOptionsCache: savedModelOptions,
      openaiAdditionalModelOptionsCacheByProfile: savedModelOptionsByProfile,
    }))
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key]
    }
    Object.assign(process.env, savedEnv)
  })

  it('keeps the --model flag when settings env merges re-apply the profile (#2388)', () => {
    applySafeConfigEnvironmentVariables()
    expect(process.env.OPENAI_MODEL).toBe('codexplan')

    applyModelFlagFromArgs(['--model', 'gpt-5.6-terra'], {
      rememberForSettingsEnv: true,
    })
    applySafeConfigEnvironmentVariables()
    expect(process.env.OPENAI_MODEL).toBe('gpt-5.6-terra')

    applyConfigEnvironmentVariables()
    expect(process.env.OPENAI_MODEL).toBe('gpt-5.6-terra')
    expect(process.env.OPENAI_BASE_URL).toBe(codexProfile.baseUrl)
  })

  it('does not carry the --model flag onto a profile activated later', () => {
    applySafeConfigEnvironmentVariables()
    applyModelFlagFromArgs(['--model', 'gpt-5.6-terra'], {
      rememberForSettingsEnv: true,
    })

    const otherProfile = { ...codexProfile, id: 'codex-other', model: 'gpt-5.5' }
    saveGlobalConfig(current => ({
      ...current,
      providerProfiles: [codexProfile, otherProfile],
      activeProviderProfileId: otherProfile.id,
    }))
    applyProviderProfileToProcessEnv(otherProfile)
    applyConfigEnvironmentVariables()

    expect(process.env.OPENAI_MODEL).toBe('gpt-5.5')
  })

  for (const [name, applySettings] of [
    ['pre-trust', applySafeConfigEnvironmentVariables],
    ['post-trust', applyConfigEnvironmentVariables],
  ] as const) {
    it(`does not replay an env-only model after switching to GitHub during ${name} merge`, () => {
      saveGlobalConfig(current => ({
        ...current,
        providerProfiles: [],
        activeProviderProfileId: undefined,
      }))
      process.env.OPENCLAUDE_USE_OPENAI = '1'
      process.env.OPENAI_BASE_URL = 'http://localhost:11434/v1'
      applyModelFlagFromArgs(['--model', 'qwen3:30b'], {
        rememberForSettingsEnv: true,
      })
      applySettings()
      expect(process.env.OPENAI_MODEL).toBe('qwen3:30b')

      // The built-in GitHub activation clears profile markers and selects its
      // own model without creating a saved profile ID.
      clearProviderProfileEnvFromProcessEnv()
      process.env.OPENCLAUDE_USE_GITHUB = '1'
      process.env.OPENAI_MODEL = 'github:copilot'
      applySettings()

      expect(getSmallFastModel()).toBe('github:copilot')
    })

    for (const [change, updates] of [
      ['gateway', {
        baseUrl: 'https://api.commandcode.ai/provider/v1',
        model: 'deepseek/deepseek-v4-flash',
      }],
      ['custom endpoint', { baseUrl: 'https://second.example/v1' }],
      ['API format', { apiFormat: 'responses' as const }],
    ] as const) {
      it(`does not replay onto an edited profile's ${change} during ${name} merge`, () => {
        const profile = {
          ...codexProfile,
          baseUrl: 'https://first.example/v1',
          model: 'gpt-4o',
          apiKey: 'test-key',
        }
        saveGlobalConfig(current => ({ ...current, providerProfiles: [profile] }))
        applyProviderProfileToProcessEnv(profile)
        applyModelFlagFromArgs(['--model', 'anthropic/claude-sonnet-4-6'], {
          rememberForSettingsEnv: true,
        })

        const edited = updateProviderProfile(profile.id, { ...profile, ...updates })
        expect(edited).not.toBeNull()
        applySettings()

        expect(getSmallFastModel()).toBe(edited!.model)
        expect(process.env.OPENAI_BASE_URL).toBe(edited!.baseUrl)
        if (change === 'gateway') {
          expect(getCommandcodeChatCompletionsModelError(getSmallFastModel())).toBeNull()
        }
      })
    }

    it(`retains the override after a same-route name/key edit during ${name} merge`, () => {
      applyProviderProfileToProcessEnv(codexProfile)
      applyModelFlagFromArgs(['--model', 'gpt-5.6-terra'], {
        rememberForSettingsEnv: true,
      })
      expect(updateProviderProfile(codexProfile.id, {
        ...codexProfile,
        name: 'Renamed profile',
        apiKey: 'replacement-key',
      })).not.toBeNull()

      applySettings()
      expect(getSmallFastModel()).toBe('gpt-5.6-terra')
    })
  }
})
