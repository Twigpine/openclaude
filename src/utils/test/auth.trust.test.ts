import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getIsInteractive,
  setIsInteractive,
} from '../../bootstrap/state.js'
import * as auth from '../auth.js'
import * as aws from '../aws.js'
import * as config from '../config.js'
import * as settings from '../settings/settings.js'
import type { SettingsJson } from '../settings/types.js'

type Spy = { mockRestore(): void }

const WRITE_MARKER_SCRIPT = "require('fs').writeFileSync(process.argv[2], 'ran')"
const API_KEY_HELPER_SCRIPT = `${WRITE_MARKER_SCRIPT}; process.stdout.write('test-api-key')`
const AWS_CREDENTIAL_EXPORT_SCRIPT = `${WRITE_MARKER_SCRIPT}; process.stdout.write(JSON.stringify({Credentials:{AccessKeyId:'test-access-key-id',SecretAccessKey:'test-secret-key',SessionToken:'test-session-token'}}))`

const spies: Spy[] = []
const tempDirs: string[] = []
let originalInteractive: boolean
let originalMacro: PropertyDescriptor | undefined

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

function mockProjectSettings(value: SettingsJson): void {
  spies.push(
    spyOn(settings, 'getSettings_DEPRECATED').mockReturnValue(value),
    spyOn(settings, 'getSettingsForSource').mockImplementation(source =>
      source === 'projectSettings' ? value : null,
    ),
  )
}

function mockTrust(trusted: boolean) {
  const spy = spyOn(config, 'checkHasTrustDialogAccepted').mockReturnValue(
    trusted,
  )
  spies.push(spy)
  return spy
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
  auth.clearApiKeyHelperCache()
  auth.clearAwsCredentialsCache()
  auth.clearGcpCredentialsCache()
})

afterEach(() => {
  const globals = globalThis as Record<string, unknown>
  if (originalMacro) Object.defineProperty(globals, 'MACRO', originalMacro)
  else delete globals.MACRO
  for (const spy of spies.splice(0)) spy.mockRestore()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  auth.clearApiKeyHelperCache()
  auth.clearAwsCredentialsCache()
  auth.clearGcpCredentialsCache()
  setIsInteractive(originalInteractive)
})

describe('apiKeyHelper workspace trust gate', () => {
  test('blocks a project apiKeyHelper in a non-interactive untrusted workspace', async () => {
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

    const value = await auth.getApiKeyFromApiKeyHelper(true)

    expect(value).toBeNull()
    expect(existsSync(markerPath)).toBe(false)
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

  test('blocks a local-settings apiKeyHelper without workspace trust', async () => {
    const dir = createTempDir()
    const markerPath = join(dir, 'api-key-helper-ran')
    const command = createHelperCommand(
      dir,
      'api-key-helper.cjs',
      markerPath,
      API_KEY_HELPER_SCRIPT,
    )
    const localSettings: SettingsJson = { apiKeyHelper: command }
    spies.push(
      spyOn(settings, 'getSettings_DEPRECATED').mockReturnValue(localSettings),
      spyOn(settings, 'getSettingsForSource').mockImplementation(source =>
        source === 'localSettings' ? localSettings : null,
      ),
    )
    mockTrust(false)

    const value = await auth.getApiKeyFromApiKeyHelper(true)

    expect(value).toBeNull()
    expect(existsSync(markerPath)).toBe(false)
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

    const credentials = await auth.refreshAndGetAwsCredentials()

    expect(credentials).toBeNull()
    expect(existsSync(markerPath)).toBe(false)
    expect(sts).not.toHaveBeenCalled()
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

    const credentials = await auth.refreshAndGetAwsCredentials()

    expect(credentials).toBeNull()
    expect(existsSync(markerPath)).toBe(false)
    expect(sts).not.toHaveBeenCalled()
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
    const valid = spyOn(auth, 'checkGcpCredentialsValid').mockResolvedValue(false)
    spies.push(valid)

    const refreshed = await auth.refreshGcpCredentialsIfNeeded()

    expect(refreshed).toBe(false)
    expect(existsSync(markerPath)).toBe(false)
    expect(valid).not.toHaveBeenCalled()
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
    const valid = spyOn(auth, 'checkGcpCredentialsValid').mockResolvedValue(false)
    spies.push(valid)

    const refreshed = await auth.refreshGcpCredentialsIfNeeded()

    expect(refreshed).toBe(true)
    expect(existsSync(markerPath)).toBe(true)
    expect(valid).toHaveBeenCalledTimes(1)
  })
})

describe('credential prefetch trust gates', () => {
  test('does not prefetch project GCP credentials in a non-interactive untrusted workspace', () => {
    mockProjectSettings({ gcpAuthRefresh: 'gcloud auth application-default login' })
    mockTrust(false)
    const refresh = spyOn(
      auth,
      'refreshGcpCredentialsIfNeeded',
    ).mockResolvedValue(false)
    spies.push(refresh)

    auth.prefetchGcpCredentialsIfSafe()

    expect(refresh).not.toHaveBeenCalled()
  })

  test('prefetches project GCP credentials in an explicitly trusted non-interactive workspace', () => {
    mockProjectSettings({ gcpAuthRefresh: 'gcloud auth application-default login' })
    mockTrust(true)
    const refresh = spyOn(
      auth,
      'refreshGcpCredentialsIfNeeded',
    ).mockResolvedValue(false)
    spies.push(refresh)

    auth.prefetchGcpCredentialsIfSafe()

    expect(refresh).toHaveBeenCalledTimes(1)
  })

  test('does not prefetch project AWS credentials in a non-interactive untrusted workspace', () => {
    mockProjectSettings({ awsAuthRefresh: 'aws sso login' })
    mockTrust(false)
    const refresh = spyOn(
      auth,
      'refreshAndGetAwsCredentials',
    ).mockResolvedValue(null)
    spies.push(refresh)

    auth.prefetchAwsCredentialsAndBedRockInfoIfSafe()

    expect(refresh).not.toHaveBeenCalled()
  })

  test('prefetches project AWS credentials in an explicitly trusted non-interactive workspace', () => {
    mockProjectSettings({ awsAuthRefresh: 'aws sso login' })
    mockTrust(true)
    const refresh = spyOn(
      auth,
      'refreshAndGetAwsCredentials',
    ).mockResolvedValue(null)
    spies.push(refresh)

    auth.prefetchAwsCredentialsAndBedRockInfoIfSafe()

    expect(refresh).toHaveBeenCalledTimes(1)
  })
})
