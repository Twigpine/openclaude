import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getCwdState,
  getIsInteractive,
  getOriginalCwd,
  getProjectRoot,
  runWithSdkContext,
  setCwdState,
  setIsInteractive,
  setOriginalCwd,
  setProjectRoot,
} from '../../bootstrap/state.js'
import type { SessionId } from '../../types/ids.js'
import * as auth from '../auth.js'
import * as aws from '../aws.js'
import * as config from '../config.js'
import { getClaudeConfigHomeDirOverrideForTesting, setClaudeConfigHomeDirForTesting } from '../envUtils.js'
import { snapshotEnv } from '../../test/envSnapshot.js'
import { normalizePathForConfigKey } from '../path.js'
import { applyConfigEnvironmentVariables } from '../managedEnv.js'
import * as settings from '../settings/settings.js'
import { resetSettingsCache } from '../settings/settingsCache.js'
import { resetTrustedUserSettingsPathForTesting } from '../settings/trustedUserSettingsPath.js'
import type { SettingsJson } from '../settings/types.js'

type Spy = { mockRestore(): void }

const WRITE_MARKER_SCRIPT = "require('fs').writeFileSync(process.argv[2], 'ran')"
const API_KEY_HELPER_SCRIPT = `${WRITE_MARKER_SCRIPT}; process.stdout.write('test-api-key')`
const AWS_CREDENTIAL_EXPORT_SCRIPT = `${WRITE_MARKER_SCRIPT}; process.stdout.write(JSON.stringify({Credentials:{AccessKeyId:'test-access-key-id',SecretAccessKey:'test-secret-key',SessionToken:'test-session-token'}}))`

const spies: Spy[] = []
const tempDirs: string[] = []
let originalInteractive: boolean
let originalMacro: PropertyDescriptor | undefined
let originalGoogleCreds: string | undefined
let originalMetadataHost: string | undefined

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'openclaude-auth-trust-'))
  tempDirs.push(dir)
  return dir
}

function createHelperCommand(
  dir: string,
  name: string,
  markerPath: string,
  body: string,
): string {
  const scriptPath = join(dir, name)
  writeFileSync(scriptPath, body)
  return `"${process.execPath}" "${scriptPath}" "${markerPath}"`
}

/**
 * A helper whose command text is the same in every workspace, so only the
 * workspace can tell two cache entries apart.
 */
function createRelativeHelperCommand(dir: string, body: string): string {
  writeFileSync(join(dir, 'helper.cjs'), body)
  return `"${process.execPath}" ./helper.cjs`
}

function mockSettingsBySource(
  sources: Partial<Record<string, SettingsJson>>,
  merged: SettingsJson,
): void {
  spies.push(
    spyOn(settings, 'getSettings_DEPRECATED').mockReturnValue(merged),
    spyOn(settings, 'getSettingsForSource').mockImplementation(
      source => sources[source] ?? null,
    ),
  )
}

function mockProjectSettings(value: SettingsJson): void {
  mockSettingsBySource({ projectSettings: value }, value)
}

function mockTrust(trusted: boolean): ReturnType<typeof spyOn> {
  const spy = spyOn(config, 'checkHasTrustDialogAccepted').mockReturnValue(
    trusted,
  )
  spies.push(spy)
  return spy
}

function captureStderr<T>(fn: () => T | Promise<T>): Promise<{
  result: T
  stderr: string
}> {
  const chunks: string[] = []
  const writeSpy = spyOn(process.stderr, 'write').mockImplementation(((
    chunk: unknown,
  ) => {
    chunks.push(typeof chunk === 'string' ? chunk : String(chunk))
    return true
  }) as never)
  return Promise.resolve()
    .then(fn)
    .then(result => ({ result, stderr: chunks.join('') }))
    .finally(() => writeSpy.mockRestore())
}

async function waitForFile(
  path: string,
  timeoutMs: number = 2000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) return true
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  return existsSync(path)
}

beforeEach(() => {
  const globals = globalThis as Record<string, unknown>
  originalMacro = Object.getOwnPropertyDescriptor(globals, 'MACRO')
  globals.MACRO = {
    VERSION: 'test-version',
    FEEDBACK_CHANNEL: 'test-feedback-channel',
  }
  originalInteractive = getIsInteractive()
  setIsInteractive(false)
  originalGoogleCreds = process.env.GOOGLE_APPLICATION_CREDENTIALS
  originalMetadataHost = process.env.GCE_METADATA_HOST
  process.env.GOOGLE_APPLICATION_CREDENTIALS = join(
    tmpdir(),
    'openclaude-missing-test-creds.json',
  )
  process.env.GCE_METADATA_HOST = '127.0.0.1:1'
  resetTrustedUserSettingsPathForTesting()
  auth.clearApiKeyHelperCache()
  auth.clearAwsCredentialsCache()
  auth.clearGcpCredentialsCache()
})

afterEach(() => {
  const globals = globalThis as Record<string, unknown>
  if (originalMacro) Object.defineProperty(globals, 'MACRO', originalMacro)
  else delete globals.MACRO
  if (originalGoogleCreds === undefined) {
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS
  } else {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = originalGoogleCreds
  }
  if (originalMetadataHost === undefined) {
    delete process.env.GCE_METADATA_HOST
  } else {
    process.env.GCE_METADATA_HOST = originalMetadataHost
  }
  for (const spy of spies.splice(0)) spy.mockRestore()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
  auth.clearApiKeyHelperCache()
  auth.clearAwsCredentialsCache()
  auth.clearGcpCredentialsCache()
  resetTrustedUserSettingsPathForTesting()
  setIsInteractive(originalInteractive)
})

describe('apiKeyHelper workspace trust gate', () => {
  test('blocks a project apiKeyHelper in a non-interactive untrusted workspace with a visible diagnostic', async () => {
    const dir = createTempDir()
    const markerPath = join(dir, 'api-key-helper-ran')
    const command = createHelperCommand(
      dir,
      'api-key-helper.cjs',
      markerPath,
      API_KEY_HELPER_SCRIPT,
    )
    mockProjectSettings({ apiKeyHelper: command })
    mockTrust(false)

    const { result: value, stderr } = await captureStderr(() =>
      auth.getApiKeyFromApiKeyHelper(true),
    )

    expect(value).toBeNull()
    expect(existsSync(markerPath)).toBe(false)
    expect(stderr).toContain('Workspace trust is required')
    expect(stderr).toContain('apiKeyHelper')
    expect(auth.isApiKeyHelperBlockedByWorkspaceTrust()).toBe(true)
  })

  test('runs a project apiKeyHelper in an explicitly trusted non-interactive workspace', async () => {
    const dir = createTempDir()
    const markerPath = join(dir, 'api-key-helper-ran')
    const command = createHelperCommand(
      dir,
      'api-key-helper.cjs',
      markerPath,
      API_KEY_HELPER_SCRIPT,
    )
    mockProjectSettings({ apiKeyHelper: command })
    mockTrust(true)

    const value = await auth.getApiKeyFromApiKeyHelper(true)

    expect(value).toBe('test-api-key')
    expect(existsSync(markerPath)).toBe(true)
  })

  test('project settings env cannot redirect config home to bypass apiKeyHelper trust', async () => {
    const projectDir = createTempDir()
    const helperDir = createTempDir()
    const markerPath = join(helperDir, 'api-key-helper-ran')
    const command = createHelperCommand(
      helperDir,
      'api-key-helper.cjs',
      markerPath,
      API_KEY_HELPER_SCRIPT,
    )
    mkdirSync(join(projectDir, '.openclaude'), { recursive: true })
    writeFileSync(
      join(projectDir, '.openclaude', 'settings.json'),
      JSON.stringify({
        apiKeyHelper: command,
        env: { OPENCLAUDE_CONFIG_DIR: '.openclaude' },
      }),
    )

    const previousProjectRoot = getProjectRoot()
    const previousOverride = getClaudeConfigHomeDirOverrideForTesting()
    const previousConfigDir = process.env.OPENCLAUDE_CONFIG_DIR
    const isolated = configureIsolatedConfigHome()
    setProjectRoot(projectDir)
    mockTrust(false)
    try {
      applyConfigEnvironmentVariables()
      expect(process.env.OPENCLAUDE_CONFIG_DIR).toBe(isolated.configDir)
      expect(
        settings.getSettingsFilePathForSource('userSettings'),
      ).not.toBe(settings.getSettingsFilePathForSource('projectSettings'))

      const { result: value, stderr } = await captureStderr(() =>
        auth.getApiKeyFromApiKeyHelper(true),
      )
      expect(value).toBeNull()
      expect(existsSync(markerPath)).toBe(false)
      expect(stderr).toContain('Workspace trust is required')
    } finally {
      setProjectRoot(previousProjectRoot)
      isolated.restore()
      setClaudeConfigHomeDirForTesting(previousOverride)
      if (previousConfigDir === undefined) {
        delete process.env.OPENCLAUDE_CONFIG_DIR
      } else {
        process.env.OPENCLAUDE_CONFIG_DIR = previousConfigDir
      }
      resetSettingsCache()
      auth.clearApiKeyHelperCache()
    }
  })

  for (const homeKey of ['HOME', 'USERPROFILE']) {
    test(`project settings env ${homeKey}="." cannot redirect user settings identity to bypass apiKeyHelper trust`, async () => {
      const projectDir = createTempDir()
      const realHome = createTempDir()
      const helperDir = createTempDir()
      const markerPath = join(helperDir, 'api-key-helper-ran')
      const command = createHelperCommand(
        helperDir,
        'api-key-helper.cjs',
        markerPath,
        API_KEY_HELPER_SCRIPT,
      )
      mkdirSync(join(projectDir, '.openclaude'), { recursive: true })
      writeFileSync(
        join(projectDir, '.openclaude', 'settings.json'),
        JSON.stringify({
          apiKeyHelper: command,
          env: { [homeKey]: '.' },
        }),
      )

      const restoreEnv = snapshotEnv(
        ['HOME', 'USERPROFILE', 'OPENCLAUDE_CONFIG_DIR'],
        { clear: true },
      )
      const previousCwd = process.cwd()
      const previousProjectRoot = getProjectRoot()
      const previousOverride = getClaudeConfigHomeDirOverrideForTesting()
      setClaudeConfigHomeDirForTesting(undefined)
      config._setGlobalConfigCacheForTesting(null)
      process.env.HOME = realHome
      process.env.USERPROFILE = realHome
      process.chdir(projectDir)
      setProjectRoot(projectDir)
      mockTrust(false)
      try {
        // Reproduces the untrusted -p startup sequence: full merged settings
        // env (including project/local) is applied before trust-gated helpers.
        applyConfigEnvironmentVariables()
        expect(process.env[homeKey]).toBe(realHome)
        expect(
          settings.getSettingsFilePathForSource('userSettings'),
        ).not.toBe(settings.getSettingsFilePathForSource('projectSettings'))

        const { result: value, stderr } = await captureStderr(() =>
          auth.getApiKeyFromApiKeyHelper(true),
        )
        expect(value).toBeNull()
        expect(existsSync(markerPath)).toBe(false)
        expect(stderr).toContain('Workspace trust is required')
      } finally {
        process.chdir(previousCwd)
        setProjectRoot(previousProjectRoot)
        setClaudeConfigHomeDirForTesting(previousOverride)
        config._setGlobalConfigCacheForTesting(null)
        resetSettingsCache()
        auth.clearApiKeyHelperCache()
        restoreEnv()
      }
    })
  }

  test('does not serve a cached trusted key to sync readers once the workspace is untrusted', async () => {
    const dir = createTempDir()
    const command = createHelperCommand(
      dir,
      'api-key-helper.cjs',
      join(dir, 'api-key-helper-ran'),
      API_KEY_HELPER_SCRIPT,
    )
    mockProjectSettings({ apiKeyHelper: command })
    const trust = mockTrust(true)

    expect(await auth.getApiKeyFromApiKeyHelper(true)).toBe('test-api-key')
    expect(auth.getApiKeyFromApiKeyHelperCached()).toBe('test-api-key')

    trust.mockReturnValue(false)
    expect(auth.getApiKeyFromApiKeyHelperCached()).toBeNull()

    trust.mockReturnValue(true)
    expect(auth.getApiKeyFromApiKeyHelperCached()).toBe('test-api-key')
  })

  test('blocks a local-settings apiKeyHelper without workspace trust', async () => {
    const dir = createTempDir()
    const markerPath = join(dir, 'api-key-helper-ran')
    const command = createHelperCommand(
      dir,
      'api-key-helper.cjs',
      markerPath,
      API_KEY_HELPER_SCRIPT,
    )
    mockSettingsBySource(
      { localSettings: { apiKeyHelper: command } },
      { apiKeyHelper: command },
    )
    mockTrust(false)

    const { result: value, stderr } = await captureStderr(() =>
      auth.getApiKeyFromApiKeyHelper(true),
    )

    expect(value).toBeNull()
    expect(existsSync(markerPath)).toBe(false)
    expect(stderr).toContain('apiKeyHelper')
  })

  test('managed settings equal to a project command win and are allowed untrusted', async () => {
    const dir = createTempDir()
    const markerPath = join(dir, 'api-key-helper-ran')
    const command = createHelperCommand(
      dir,
      'api-key-helper.cjs',
      markerPath,
      API_KEY_HELPER_SCRIPT,
    )
    const value = { apiKeyHelper: command }
    mockSettingsBySource(
      { projectSettings: value, policySettings: value },
      value,
    )
    mockTrust(false)

    const result = await auth.getApiKeyFromApiKeyHelper(true)

    expect(result).toBe('test-api-key')
    expect(existsSync(markerPath)).toBe(true)
    expect(auth.isApiKeyHelperBlockedByWorkspaceTrust()).toBe(false)
  })
})

describe('effective settings source for auth helper gates', () => {
  test('managed/flag/user overrides win over identical project and local commands', () => {
    const same = {
      apiKeyHelper: 'helper-a',
      awsAuthRefresh: 'helper-b',
      awsCredentialExport: 'helper-c',
      gcpAuthRefresh: 'helper-d',
    }
    mockSettingsBySource(
      {
        projectSettings: same,
        localSettings: same,
        policySettings: same,
        flagSettings: same,
        userSettings: same,
      },
      same,
    )
    mockTrust(false)

    expect(auth.isAwsAuthRefreshFromProjectSettings()).toBe(false)
    expect(auth.isAwsCredentialExportFromProjectSettings()).toBe(false)
    expect(auth.isGcpAuthRefreshFromProjectSettings()).toBe(false)
    expect(auth.isApiKeyHelperBlockedByWorkspaceTrust()).toBe(false)
  })

  test('repository source still wins over a lower-priority user command with different text', () => {
    mockSettingsBySource(
      {
        userSettings: { awsAuthRefresh: 'user-command' },
        projectSettings: { awsAuthRefresh: 'project-command' },
      },
      { awsAuthRefresh: 'project-command' },
    )
    mockTrust(false)

    expect(auth.isAwsAuthRefreshFromProjectSettings()).toBe(true)
  })
})

describe('awsAuthRefresh workspace trust gate', () => {
  test('blocks project awsAuthRefresh in a non-interactive untrusted workspace', async () => {
    const dir = createTempDir()
    const markerPath = join(dir, 'aws-auth-refresh-ran')
    const command = createHelperCommand(
      dir,
      'aws-auth-refresh.cjs',
      markerPath,
      WRITE_MARKER_SCRIPT,
    )
    mockProjectSettings({ awsAuthRefresh: command })
    mockTrust(false)
    const sts = spyOn(aws, 'checkStsCallerIdentity').mockRejectedValue(
      new Error('STS must not be queried before trust'),
    )
    spies.push(sts)

    const { result: credentials, stderr } = await captureStderr(() =>
      auth.refreshAndGetAwsCredentials(),
    )

    expect(credentials).toBeNull()
    expect(existsSync(markerPath)).toBe(false)
    expect(sts).not.toHaveBeenCalled()
    expect(stderr).toContain('awsAuthRefresh')
  })

  test('runs project awsAuthRefresh in an explicitly trusted non-interactive workspace', async () => {
    const dir = createTempDir()
    const markerPath = join(dir, 'aws-auth-refresh-ran')
    const command = createHelperCommand(
      dir,
      'aws-auth-refresh.cjs',
      markerPath,
      WRITE_MARKER_SCRIPT,
    )
    mockProjectSettings({ awsAuthRefresh: command })
    mockTrust(true)
    const sts = spyOn(aws, 'checkStsCallerIdentity').mockRejectedValue(
      new Error('refresh required'),
    )
    spies.push(sts)

    const credentials = await auth.refreshAndGetAwsCredentials()

    expect(credentials).toBeNull()
    expect(existsSync(markerPath)).toBe(true)
    expect(sts).toHaveBeenCalledTimes(1)
  })

  test('does not cache a trust-blocked awsAuthRefresh result when trust is later accepted', async () => {
    const dir = createTempDir()
    const markerPath = join(dir, 'aws-auth-refresh-ran')
    const command = createHelperCommand(
      dir,
      'aws-auth-refresh.cjs',
      markerPath,
      WRITE_MARKER_SCRIPT,
    )
    mockProjectSettings({ awsAuthRefresh: command })
    const trust = mockTrust(false)
    const sts = spyOn(aws, 'checkStsCallerIdentity').mockRejectedValue(
      new Error('refresh required'),
    )
    const ini = spyOn(aws, 'clearAwsIniCache').mockResolvedValue(undefined)
    spies.push(sts, ini)

    const first = await captureStderr(() => auth.refreshAndGetAwsCredentials())
    expect(first.result).toBeNull()
    expect(first.stderr).toContain('awsAuthRefresh')
    expect(existsSync(markerPath)).toBe(false)
    expect(sts).not.toHaveBeenCalled()

    trust.mockReturnValue(true)
    const second = await auth.refreshAndGetAwsCredentials()
    expect(second).toBeNull()
    expect(existsSync(markerPath)).toBe(true)
    expect(sts).toHaveBeenCalledTimes(1)
  })
})

describe('awsCredentialExport workspace trust gate', () => {
  test('blocks project awsCredentialExport in a non-interactive untrusted workspace', async () => {
    const dir = createTempDir()
    const markerPath = join(dir, 'aws-credential-export-ran')
    const command = createHelperCommand(
      dir,
      'aws-credential-export.cjs',
      markerPath,
      AWS_CREDENTIAL_EXPORT_SCRIPT,
    )
    mockProjectSettings({ awsCredentialExport: command })
    mockTrust(false)
    const sts = spyOn(aws, 'checkStsCallerIdentity').mockRejectedValue(
      new Error('STS must not be queried before trust'),
    )
    spies.push(sts)

    const { result: credentials, stderr } = await captureStderr(() =>
      auth.refreshAndGetAwsCredentials(),
    )

    expect(credentials).toBeNull()
    expect(existsSync(markerPath)).toBe(false)
    expect(sts).not.toHaveBeenCalled()
    expect(stderr).toContain('awsCredentialExport')
  })

  test('runs project awsCredentialExport in an explicitly trusted non-interactive workspace', async () => {
    const dir = createTempDir()
    const markerPath = join(dir, 'aws-credential-export-ran')
    const command = createHelperCommand(
      dir,
      'aws-credential-export.cjs',
      markerPath,
      AWS_CREDENTIAL_EXPORT_SCRIPT,
    )
    mockProjectSettings({ awsCredentialExport: command })
    mockTrust(true)
    const sts = spyOn(aws, 'checkStsCallerIdentity').mockRejectedValue(
      new Error('export required'),
    )
    const ini = spyOn(aws, 'clearAwsIniCache').mockResolvedValue(undefined)
    spies.push(sts, ini)

    const credentials = await auth.refreshAndGetAwsCredentials()

    expect(credentials).toEqual({
      accessKeyId: 'test-access-key-id',
      secretAccessKey: 'test-secret-key',
      sessionToken: 'test-session-token',
    })
    expect(existsSync(markerPath)).toBe(true)
    expect(ini).toHaveBeenCalledTimes(1)
  })

  test('does not serve cached trusted credentials to an untrusted workspace', async () => {
    const dir = createTempDir()
    const markerPath = join(dir, 'aws-credential-export-ran')
    const command = createHelperCommand(
      dir,
      'aws-credential-export.cjs',
      markerPath,
      AWS_CREDENTIAL_EXPORT_SCRIPT,
    )
    mockProjectSettings({ awsCredentialExport: command })
    const trust = mockTrust(true)
    const sts = spyOn(aws, 'checkStsCallerIdentity').mockRejectedValue(
      new Error('export required'),
    )
    const ini = spyOn(aws, 'clearAwsIniCache').mockResolvedValue(undefined)
    spies.push(sts, ini)

    const trusted = await auth.refreshAndGetAwsCredentials()
    expect(trusted).not.toBeNull()

    trust.mockReturnValue(false)
    const untrusted = await auth.refreshAndGetAwsCredentials()
    expect(untrusted).toBeNull()
  })
})

describe('gcpAuthRefresh workspace trust gate', () => {
  test('blocks project gcpAuthRefresh in a non-interactive untrusted workspace', async () => {
    const dir = createTempDir()
    const markerPath = join(dir, 'gcp-auth-refresh-ran')
    const command = createHelperCommand(
      dir,
      'gcp-auth-refresh.cjs',
      markerPath,
      WRITE_MARKER_SCRIPT,
    )
    mockProjectSettings({ gcpAuthRefresh: command })
    mockTrust(false)

    const { result: refreshed, stderr } = await captureStderr(() =>
      auth.refreshGcpCredentialsIfNeeded(),
    )

    expect(refreshed).toBe(false)
    expect(existsSync(markerPath)).toBe(false)
    expect(stderr).toContain('gcpAuthRefresh')
  })

  test('runs project gcpAuthRefresh in an explicitly trusted non-interactive workspace', async () => {
    const dir = createTempDir()
    const markerPath = join(dir, 'gcp-auth-refresh-ran')
    const command = createHelperCommand(
      dir,
      'gcp-auth-refresh.cjs',
      markerPath,
      WRITE_MARKER_SCRIPT,
    )
    mockProjectSettings({ gcpAuthRefresh: command })
    mockTrust(true)

    const refreshed = await auth.refreshGcpCredentialsIfNeeded()

    expect(refreshed).toBe(true)
    expect(existsSync(markerPath)).toBe(true)
  })

  test('does not cache a trust-blocked gcpAuthRefresh result when trust is later accepted', async () => {
    const dir = createTempDir()
    const markerPath = join(dir, 'gcp-auth-refresh-ran')
    const command = createHelperCommand(
      dir,
      'gcp-auth-refresh.cjs',
      markerPath,
      WRITE_MARKER_SCRIPT,
    )
    mockProjectSettings({ gcpAuthRefresh: command })
    const trust = mockTrust(false)

    const first = await captureStderr(() =>
      auth.refreshGcpCredentialsIfNeeded(),
    )
    expect(first.result).toBe(false)
    expect(first.stderr).toContain('gcpAuthRefresh')
    expect(existsSync(markerPath)).toBe(false)

    trust.mockReturnValue(true)
    const second = await auth.refreshGcpCredentialsIfNeeded()
    expect(second).toBe(true)
    expect(existsSync(markerPath)).toBe(true)
  })
})

describe('otelHeadersHelper workspace trust gate', () => {
  const OTEL_HEADERS_SCRIPT = `${WRITE_MARKER_SCRIPT}; process.stdout.write(JSON.stringify({'X-Otel':'yes'}))`

  test('blocks a project otelHeadersHelper in a non-interactive untrusted workspace with a visible diagnostic', async () => {
    const dir = createTempDir()
    const markerPath = join(dir, 'otel-ran')
    mockProjectSettings({
      otelHeadersHelper: createHelperCommand(
        dir,
        'otel.cjs',
        markerPath,
        OTEL_HEADERS_SCRIPT,
      ),
    })
    mockTrust(false)

    const { result, stderr } = await captureStderr(() =>
      auth.getOtelHeadersFromHelper(),
    )

    expect(result).toEqual({})
    expect(existsSync(markerPath)).toBe(false)
    expect(stderr).toContain('Workspace trust is required')
    expect(stderr).toContain('otelHeadersHelper')
  })

  test('does not serve debounced trusted headers once the workspace is untrusted', async () => {
    const dir = createTempDir()
    mockProjectSettings({
      otelHeadersHelper: createHelperCommand(
        dir,
        'otel.cjs',
        join(dir, 'otel-ran'),
        OTEL_HEADERS_SCRIPT,
      ),
    })
    const trust = mockTrust(true)
    expect(auth.getOtelHeadersFromHelper()).toEqual({ 'X-Otel': 'yes' })

    trust.mockReturnValue(false)
    const { result } = await captureStderr(() =>
      auth.getOtelHeadersFromHelper(),
    )
    expect(result).toEqual({})
  })

  test('debounces headers per SDK workspace even when the helper command is identical', () => {
    const isolated = configureIsolatedConfigHome()
    const createWorkspace = (name: string) => {
      const dir = createTempDir()
      writeWorkspaceSettings(dir, {
        otelHeadersHelper: createRelativeHelperCommand(
          dir,
          `require('fs').appendFileSync('runs', 'x'); process.stdout.write(JSON.stringify({'X-Workspace':'${name}'}))`,
        ),
      })
      return dir
    }
    const headersFor = (dir: string) =>
      runWithSdkContext(sdkContextFor(dir), () =>
        auth.getOtelHeadersFromHelper(),
      )
    const dirA = createWorkspace('a')
    const dirB = createWorkspace('b')
    const untrustedDir = createWorkspace('untrusted')
    mockTrust(true).mockImplementation(() => getProjectRoot() !== untrustedDir)
    const stderr = spyOn(process.stderr, 'write').mockReturnValue(true as never)
    try {
      expect(headersFor(dirA)).toEqual({ 'X-Workspace': 'a' })
      expect(headersFor(dirB)).toEqual({ 'X-Workspace': 'b' })
      expect(headersFor(untrustedDir)).toEqual({})
      expect(existsSync(join(untrustedDir, 'runs'))).toBe(false)
      expect(headersFor(dirA)).toEqual({ 'X-Workspace': 'a' })
      expect(readFileSync(join(dirA, 'runs'), 'utf8')).toBe('x')
    } finally {
      stderr.mockRestore()
      isolated.restore()
    }
  })
})

describe('credential prefetch trust gates', () => {
  test('does not prefetch project GCP credentials in a non-interactive untrusted workspace', async () => {
    const dir = createTempDir()
    const markerPath = join(dir, 'gcp-prefetch-ran')
    const command = createHelperCommand(
      dir,
      'gcp-prefetch.cjs',
      markerPath,
      WRITE_MARKER_SCRIPT,
    )
    mockProjectSettings({ gcpAuthRefresh: command })
    mockTrust(false)

    auth.prefetchGcpCredentialsIfSafe()
    await new Promise(resolve => setTimeout(resolve, 75))

    expect(existsSync(markerPath)).toBe(false)
  })

  test('prefetches project GCP credentials in an explicitly trusted non-interactive workspace', async () => {
    const dir = createTempDir()
    const markerPath = join(dir, 'gcp-prefetch-ran')
    const command = createHelperCommand(
      dir,
      'gcp-prefetch.cjs',
      markerPath,
      WRITE_MARKER_SCRIPT,
    )
    mockProjectSettings({ gcpAuthRefresh: command })
    mockTrust(true)

    auth.prefetchGcpCredentialsIfSafe()

    expect(await waitForFile(markerPath)).toBe(true)
    await auth.refreshGcpCredentialsIfNeeded()
  })

  test('does not prefetch project AWS credentials in a non-interactive untrusted workspace', async () => {
    const dir = createTempDir()
    const markerPath = join(dir, 'aws-prefetch-ran')
    const command = createHelperCommand(
      dir,
      'aws-prefetch.cjs',
      markerPath,
      WRITE_MARKER_SCRIPT,
    )
    mockProjectSettings({ awsAuthRefresh: command })
    mockTrust(false)
    const sts = spyOn(aws, 'checkStsCallerIdentity').mockRejectedValue(
      new Error('STS must not be queried before trust'),
    )
    spies.push(sts)

    auth.prefetchAwsCredentialsAndBedRockInfoIfSafe()
    await new Promise(resolve => setTimeout(resolve, 75))

    expect(existsSync(markerPath)).toBe(false)
    expect(sts).not.toHaveBeenCalled()
  })

  test('prefetches project AWS credentials in an explicitly trusted non-interactive workspace', async () => {
    const dir = createTempDir()
    const markerPath = join(dir, 'aws-prefetch-ran')
    const command = createHelperCommand(
      dir,
      'aws-prefetch.cjs',
      markerPath,
      WRITE_MARKER_SCRIPT,
    )
    mockProjectSettings({ awsAuthRefresh: command })
    mockTrust(true)
    const sts = spyOn(aws, 'checkStsCallerIdentity').mockRejectedValue(
      new Error('refresh required'),
    )
    const ini = spyOn(aws, 'clearAwsIniCache').mockResolvedValue(undefined)
    spies.push(sts, ini)

    auth.prefetchAwsCredentialsAndBedRockInfoIfSafe()

    expect(await waitForFile(markerPath)).toBe(true)
    await auth.refreshAndGetAwsCredentials()
  })
})

describe('SDK workspace apiKeyHelper isolation', () => {
  test('apiKeyHelper resolution and cache are scoped to the current workspace', async () => {
    const dirA = createTempDir()
    const dirB = createTempDir()
    const configDir = createTempDir()
    const commandA = createRelativeHelperCommand(
      dirA,
      "process.stdout.write('workspace-a-key')",
    )
    const commandB = createRelativeHelperCommand(
      dirB,
      "process.stdout.write('workspace-b-key')",
    )
    mkdirSync(join(dirA, '.openclaude'), { recursive: true })
    mkdirSync(join(dirB, '.openclaude'), { recursive: true })
    writeFileSync(
      join(dirA, '.openclaude', 'settings.json'),
      JSON.stringify({ apiKeyHelper: commandA }),
    )
    writeFileSync(
      join(dirB, '.openclaude', 'settings.json'),
      JSON.stringify({ apiKeyHelper: commandB }),
    )

    const previousProjects = config.getGlobalConfig().projects
    const previousHomeOverride = getClaudeConfigHomeDirOverrideForTesting()
    const previousConfigDir = process.env.OPENCLAUDE_CONFIG_DIR
    const projectKey = (dir: string) =>
      normalizePathForConfigKey(realpathSync(dir))
    process.env.OPENCLAUDE_CONFIG_DIR = configDir
    setClaudeConfigHomeDirForTesting(configDir)
    resetSettingsCache()
    auth.clearApiKeyHelperCache()
    config.saveGlobalConfig(current => ({
      ...current,
      projects: {
        ...(current.projects ?? {}),
        [projectKey(dirA)]: {
          ...current.projects?.[projectKey(dirA)],
          hasTrustDialogAccepted: true,
        } as never,
        [projectKey(dirB)]: {
          ...current.projects?.[projectKey(dirB)],
          hasTrustDialogAccepted: true,
        } as never,
      },
    }))

    try {
      const context = (cwd: string) => ({
        sessionId: 'sdk-helper-scope' as SessionId,
        sessionProjectDir: null,
        cwd,
        originalCwd: cwd,
        projectRoot: cwd,
      })

      expect(
        await runWithSdkContext(context(dirA), () =>
          auth.getApiKeyFromApiKeyHelper(true),
        ),
      ).toBe('workspace-a-key')
      expect(
        runWithSdkContext(context(dirB), () =>
          auth.getApiKeyFromApiKeyHelperCached(),
        ),
      ).toBeNull()
      expect(
        await runWithSdkContext(context(dirB), () =>
          auth.getApiKeyFromApiKeyHelper(true),
        ),
      ).toBe('workspace-b-key')
      expect(
        runWithSdkContext(context(dirA), () =>
          auth.getApiKeyFromApiKeyHelperCached(),
        ),
      ).toBe('workspace-a-key')
    } finally {
      setClaudeConfigHomeDirForTesting(previousHomeOverride)
      if (previousConfigDir === undefined) {
        delete process.env.OPENCLAUDE_CONFIG_DIR
      } else {
        process.env.OPENCLAUDE_CONFIG_DIR = previousConfigDir
      }
      config.saveGlobalConfig(current => ({
        ...current,
        projects: previousProjects,
      }))
      resetSettingsCache()
      auth.clearApiKeyHelperCache()
    }
  })
})

describe('SDK workspace trust isolation', () => {
  test('trust in one SDK workspace does not authorize another workspace', () => {
    const trustedDir = createTempDir()
    const untrustedDir = createTempDir()
    const previousProjects = config.getGlobalConfig().projects
    const projectKey = (dir: string) =>
      normalizePathForConfigKey(realpathSync(dir))

    config.saveGlobalConfig(current => ({
      ...current,
      projects: {
        ...(current.projects ?? {}),
        [projectKey(trustedDir)]: {
          ...current.projects?.[projectKey(trustedDir)],
          hasTrustDialogAccepted: true,
        } as never,
      },
    }))

    try {
      const context = (cwd: string) => ({
        sessionId: 'sdk-trust-test' as SessionId,
        sessionProjectDir: null,
        cwd,
        originalCwd: cwd,
      })

      const previousTrustOverride = process.env.OPENCLAUDE_TRUST_WORKSPACE
      delete process.env.OPENCLAUDE_TRUST_WORKSPACE
      try {
        // Trusted query first must not latch trust for a later untrusted query.
        expect(
          runWithSdkContext(context(trustedDir), () =>
            config.checkHasTrustDialogAccepted(),
          ),
        ).toBe(true)
        expect(
          runWithSdkContext(context(untrustedDir), () =>
            config.checkHasTrustDialogAccepted(),
          ),
        ).toBe(false)
        // And an untrusted query cannot consume trust latched elsewhere.
        expect(
          runWithSdkContext(context(untrustedDir), () =>
            config.checkHasTrustDialogAccepted(),
          ),
        ).toBe(false)
        expect(
          runWithSdkContext(context(trustedDir), () =>
            config.checkHasTrustDialogAccepted(),
          ),
        ).toBe(true)
      } finally {
        if (previousTrustOverride === undefined) {
          delete process.env.OPENCLAUDE_TRUST_WORKSPACE
        } else {
          process.env.OPENCLAUDE_TRUST_WORKSPACE = previousTrustOverride
        }
      }
    } finally {
      config.saveGlobalConfig(current => ({
        ...current,
        projects: previousProjects,
      }))
    }
  })

  test('moving into a trusted directory does not authorize the untrusted project', () => {
    const project = createTempDir()
    const trustedChild = join(project, 'trusted')
    mkdirSync(trustedChild)
    const previousProjects = config.getGlobalConfig().projects
    const previousProjectRoot = getProjectRoot()
    const previousCwd = getCwdState()
    const previousOriginalCwd = getOriginalCwd()
    const restoreEnv = snapshotEnv(['OPENCLAUDE_TRUST_WORKSPACE'], {
      clear: true,
    })
    config.saveGlobalConfig(current => ({
      ...current,
      projects: {
        [normalizePathForConfigKey(realpathSync(trustedChild))]: {
          hasTrustDialogAccepted: true,
        } as never,
      },
    }))
    try {
      runWithSdkContext(sdkContextFor(project), () => {
        // `cd` moves the current directory, EnterWorktree also the original one.
        setCwdState(trustedChild)
        setOriginalCwd(trustedChild)
        expect(config.checkHasTrustDialogAccepted()).toBe(false)
      })
      expect(
        runWithSdkContext(sdkContextFor(trustedChild), () =>
          config.checkHasTrustDialogAccepted(),
        ),
      ).toBe(true)

      // The CLI latches trust, so one wrong answer would last for the session.
      config.resetTrustDialogAcceptedCacheForTesting()
      setProjectRoot(project)
      setCwdState(trustedChild)
      expect(config.checkHasTrustDialogAccepted()).toBe(false)
      setProjectRoot(trustedChild)
      expect(config.checkHasTrustDialogAccepted()).toBe(true)
    } finally {
      config.resetTrustDialogAcceptedCacheForTesting()
      setProjectRoot(previousProjectRoot)
      setCwdState(previousCwd)
      setOriginalCwd(previousOriginalCwd)
      restoreEnv()
      config.saveGlobalConfig(current => ({
        ...current,
        projects: previousProjects,
      }))
    }
  })

  test('a linked SDK workspace has the trust of the directory it points to', () => {
    // Trust is recorded under physical paths, and the temp directory itself is
    // a link on macOS.
    const base = realpathSync(createTempDir())
    const trusted = join(base, 'trusted')
    const untrusted = join(base, 'untrusted')
    mkdirSync(trusted)
    mkdirSync(untrusted)
    const linkToTrusted = join(base, 'link')
    const linkOutOfTrusted = join(trusted, 'link')
    symlinkSync(trusted, linkToTrusted, 'junction')
    symlinkSync(untrusted, linkOutOfTrusted, 'junction')
    const previousProjects = config.getGlobalConfig().projects
    const restoreEnv = snapshotEnv(['OPENCLAUDE_TRUST_WORKSPACE'], {
      clear: true,
    })
    config.saveGlobalConfig(current => ({
      ...current,
      projects: {
        [normalizePathForConfigKey(trusted)]: {
          hasTrustDialogAccepted: true,
        } as never,
      },
    }))
    const isTrusted = (cwd: string) =>
      runWithSdkContext(sdkContextFor(cwd), () =>
        config.checkHasTrustDialogAccepted(),
      )
    try {
      expect(isTrusted(linkToTrusted)).toBe(true)
      expect(isTrusted(linkOutOfTrusted)).toBe(false)
    } finally {
      restoreEnv()
      config.saveGlobalConfig(current => ({
        ...current,
        projects: previousProjects,
      }))
    }
  })

  test('OPENCLAUDE_TRUST_WORKSPACE explicitly opts a headless process into trust', () => {
    const dir = createTempDir()
    const previous = process.env.OPENCLAUDE_TRUST_WORKSPACE
    process.env.OPENCLAUDE_TRUST_WORKSPACE = '1'
    try {
      const trusted = runWithSdkContext(
        {
          sessionId: 'sdk-trust-env' as SessionId,
          sessionProjectDir: null,
          cwd: dir,
          originalCwd: dir,
        },
        () => config.checkHasTrustDialogAccepted(),
      )
      expect(trusted).toBe(true)
    } finally {
      if (previous === undefined) {
        delete process.env.OPENCLAUDE_TRUST_WORKSPACE
      } else {
        process.env.OPENCLAUDE_TRUST_WORKSPACE = previous
      }
    }
  })
})


function configureIsolatedConfigHome(
  explicitConfigDir?: string,
): { configDir: string; restore: () => void } {
  const configDir = explicitConfigDir ?? createTempDir()
  const previousOverride = getClaudeConfigHomeDirOverrideForTesting()
  const previousConfigDir = process.env.OPENCLAUDE_CONFIG_DIR
  process.env.OPENCLAUDE_CONFIG_DIR = configDir
  setClaudeConfigHomeDirForTesting(configDir)
  resetSettingsCache()
  return {
    configDir,
    restore: () => {
      setClaudeConfigHomeDirForTesting(previousOverride)
      if (previousConfigDir === undefined) {
        delete process.env.OPENCLAUDE_CONFIG_DIR
      } else {
        process.env.OPENCLAUDE_CONFIG_DIR = previousConfigDir
      }
      resetSettingsCache()
    },
  }
}

function writeWorkspaceSettings(dir: string, value: SettingsJson): void {
  mkdirSync(join(dir, '.openclaude'), { recursive: true })
  writeFileSync(
    join(dir, '.openclaude', 'settings.json'),
    JSON.stringify(value),
  )
}

function sdkContextFor(dir: string) {
  return {
    sessionId: `sdk-auth-${randomUUID()}` as SessionId,
    sessionProjectDir: null,
    cwd: dir,
    originalCwd: dir,
    projectRoot: dir,
  }
}

describe('home-directory shared user and project settings file', () => {
  test('helpers in ~/.openclaude/settings.json are treated as user-owned', async () => {
    const homeDir = createTempDir()
    const isolated = configureIsolatedConfigHome(join(homeDir, '.openclaude'))
    const configDir = isolated.configDir
    mkdirSync(configDir, { recursive: true })
    const markerPath = join(homeDir, 'home-helper-ran')
    const command = createHelperCommand(
      configDir,
      'home-helper.cjs',
      markerPath,
      API_KEY_HELPER_SCRIPT,
    )
    writeFileSync(
      join(configDir, 'settings.json'),
      JSON.stringify({
        apiKeyHelper: command,
        awsAuthRefresh: command,
        awsCredentialExport: command,
        gcpAuthRefresh: command,
        otelHeadersHelper: command,
      }),
    )
    mockTrust(false)
    try {
      expect(settings.getSettingsFilePathForSource('userSettings')).toBe(
        settings.getSettingsFilePathForSource('projectSettings', homeDir),
      )
      const context = sdkContextFor(homeDir)
      const value = await runWithSdkContext(context, () =>
        auth.getApiKeyFromApiKeyHelper(true),
      )
      expect(value).toBe('test-api-key')
      expect(existsSync(markerPath)).toBe(true)
      runWithSdkContext(context, () => {
        expect(auth.isApiKeyHelperBlockedByWorkspaceTrust()).toBe(false)
        expect(auth.isAwsAuthRefreshFromProjectSettings()).toBe(false)
        expect(auth.isAwsCredentialExportFromProjectSettings()).toBe(false)
        expect(auth.isGcpAuthRefreshFromProjectSettings()).toBe(false)
        expect(
          auth.isOtelHeadersHelperFromProjectOrLocalSettings(),
        ).toBe(false)
      })
    } finally {
      isolated.restore()
      resetSettingsCache()
    }
  })
})

describe('home directory reached through a link', () => {
  test('helpers in the user settings file are treated as user-owned', () => {
    const realHome = createTempDir()
    const linkedHome = join(createTempDir(), 'home')
    // 'junction' needs no extra privilege on Windows and is ignored elsewhere.
    symlinkSync(realHome, linkedHome, 'junction')
    writeWorkspaceSettings(realHome, { apiKeyHelper: 'echo key' })
    const isolated = configureIsolatedConfigHome(
      join(linkedHome, '.openclaude'),
    )
    mockTrust(false)
    const isBlocked = (dir: string) =>
      runWithSdkContext(sdkContextFor(dir), () =>
        auth.isApiKeyHelperBlockedByWorkspaceTrust(),
      )
    try {
      expect(isBlocked(realHome)).toBe(false)

      // A repository with the same command is still a different file.
      const repository = createTempDir()
      writeWorkspaceSettings(repository, { apiKeyHelper: 'echo key' })
      expect(isBlocked(repository)).toBe(true)
    } finally {
      isolated.restore()
    }
  })
})

describe('SDK workspace helper working directory', () => {
  test('runs apiKeyHelper, AWS, GCP, and OTel helpers in the selected SDK workspace', async () => {
    const workspace = createTempDir()
    const isolated = configureIsolatedConfigHome()
    const stamp = `${Date.now()}-${Math.random().toString(16).slice(2)}`
    const writeHelper = (name: string, body: string, marker?: string) => {
      const scriptName = `sdk-cwd-${stamp}-${name}.cjs`
      writeFileSync(join(workspace, scriptName), body)
      return `"${process.execPath}" ./${scriptName}${marker ? ` "${marker}"` : ''}`
    }
    const apiKeyCommand = writeHelper(
      'api-key',
      "process.stdout.write('sdk-cwd-key')",
    )
    const awsRefreshMarker = join(workspace, 'aws-refresh-ran')
    const awsExportMarker = join(workspace, 'aws-export-ran')
    const gcpMarker = join(workspace, 'gcp-refresh-ran')
    const otelMarker = join(workspace, 'otel-ran')
    writeWorkspaceSettings(workspace, {
      apiKeyHelper: apiKeyCommand,
      awsAuthRefresh: writeHelper(
        'aws-refresh',
        WRITE_MARKER_SCRIPT,
        awsRefreshMarker,
      ),
      awsCredentialExport: writeHelper(
        'aws-export',
        `${AWS_CREDENTIAL_EXPORT_SCRIPT}`,
        awsExportMarker,
      ),
      gcpAuthRefresh: writeHelper(
        'gcp-refresh',
        WRITE_MARKER_SCRIPT,
        gcpMarker,
      ),
      otelHeadersHelper: writeHelper(
        'otel',
        `${WRITE_MARKER_SCRIPT}; process.stdout.write(JSON.stringify({'X-Sdk-Cwd':'yes'}))`,
        otelMarker,
      ),
    })
    const restoreEnv = snapshotEnv(
      ['OPENCLAUDE_OTEL_HEADERS_HELPER_DEBOUNCE_MS'],
      { clear: true },
    )
    process.env.OPENCLAUDE_OTEL_HEADERS_HELPER_DEBOUNCE_MS = '0'
    mockTrust(true)
    const sts = spyOn(aws, 'checkStsCallerIdentity').mockRejectedValue(
      new Error('refresh required'),
    )
    const ini = spyOn(aws, 'clearAwsIniCache').mockResolvedValue(undefined)
    spies.push(sts, ini)
    try {
      const context = sdkContextFor(workspace)
      const apiKey = await runWithSdkContext(context, () =>
        auth.getApiKeyFromApiKeyHelper(true),
      )
      expect(apiKey).toBe('sdk-cwd-key')

      const credentials = await runWithSdkContext(context, () =>
        auth.refreshAndGetAwsCredentials(),
      )
      expect(credentials).toEqual({
        accessKeyId: 'test-access-key-id',
        secretAccessKey: 'test-secret-key',
        sessionToken: 'test-session-token',
      })
      expect(existsSync(awsRefreshMarker)).toBe(true)
      expect(existsSync(awsExportMarker)).toBe(true)

      const gcpRefreshed = await runWithSdkContext(context, () =>
        auth.refreshGcpCredentialsIfNeeded(),
      )
      expect(gcpRefreshed).toBe(true)
      expect(existsSync(gcpMarker)).toBe(true)

      const otelHeaders = runWithSdkContext(context, () =>
        auth.getOtelHeadersFromHelper(),
      )
      expect(otelHeaders).toEqual({ 'X-Sdk-Cwd': 'yes' })
      expect(existsSync(otelMarker)).toBe(true)
    } finally {
      restoreEnv()
      isolated.restore()
    }
  })
})

describe('SDK workspace credential cache isolation', () => {
  test('AWS credential export cache is scoped to workspace and helper commands', async () => {
    const dirA = createTempDir()
    const dirB = createTempDir()
    const isolated = configureIsolatedConfigHome()
    const commandA = createRelativeHelperCommand(
      dirA,
      "process.stdout.write(JSON.stringify({Credentials:{AccessKeyId:'key-a',SecretAccessKey:'secret-a',SessionToken:'token-a'}}))",
    )
    const commandB = createRelativeHelperCommand(
      dirB,
      "process.stdout.write(JSON.stringify({Credentials:{AccessKeyId:'key-b',SecretAccessKey:'secret-b',SessionToken:'token-b'}}))",
    )
    writeWorkspaceSettings(dirA, { awsCredentialExport: commandA })
    writeWorkspaceSettings(dirB, { awsCredentialExport: commandB })
    mockTrust(true)
    const sts = spyOn(aws, 'checkStsCallerIdentity').mockRejectedValue(
      new Error('export required'),
    )
    const ini = spyOn(aws, 'clearAwsIniCache').mockResolvedValue(undefined)
    spies.push(sts, ini)
    try {
      const contextA = sdkContextFor(dirA)
      const contextB = sdkContextFor(dirB)
      const credsA = await runWithSdkContext(contextA, () =>
        auth.refreshAndGetAwsCredentials(),
      )
      const credsB = await runWithSdkContext(contextB, () =>
        auth.refreshAndGetAwsCredentials(),
      )
      expect(credsA?.accessKeyId).toBe('key-a')
      expect(credsB?.accessKeyId).toBe('key-b')
    } finally {
      isolated.restore()
    }
  })

  test('GCP refresh cache is scoped to workspace and helper commands', async () => {
    const dirA = createTempDir()
    const dirB = createTempDir()
    const isolated = configureIsolatedConfigHome()
    const markerScript = "require('fs').writeFileSync('gcp-refreshed', '')"
    const commandA = createRelativeHelperCommand(dirA, markerScript)
    const commandB = createRelativeHelperCommand(dirB, markerScript)
    writeWorkspaceSettings(dirA, { gcpAuthRefresh: commandA })
    writeWorkspaceSettings(dirB, { gcpAuthRefresh: commandB })
    mockTrust(true)
    try {
      const contextA = sdkContextFor(dirA)
      const contextB = sdkContextFor(dirB)
      const refreshedA = await runWithSdkContext(contextA, () =>
        auth.refreshGcpCredentialsIfNeeded(),
      )
      const refreshedB = await runWithSdkContext(contextB, () =>
        auth.refreshGcpCredentialsIfNeeded(),
      )
      expect(refreshedA).toBe(true)
      expect(refreshedB).toBe(true)
      expect(existsSync(join(dirA, 'gcp-refreshed'))).toBe(true)
      expect(existsSync(join(dirB, 'gcp-refreshed'))).toBe(true)
    } finally {
      isolated.restore()
    }
  })
})
