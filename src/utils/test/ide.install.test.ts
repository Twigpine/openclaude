import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { strToU8, zipSync } from 'fflate'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { snapshotEnv } from '../../test/envSnapshot.js'
import { acquireSharedMutationLock, releaseSharedMutationLock } from '../../test/sharedMutationLock.js'
import { withMockMacro } from '../../test/mockMacro.js'
import { hasIdeOnboardingDialogBeenShown } from '../../components/IdeOnboardingDialog.js'
import * as config from '../config.js'
import * as executor from '../execFileNoThrow.js'
import { envDynamic } from '../envDynamic.js'
import {
  initializeIdeIntegration,
  maybeInstallIDEExtension,
  OPENCLAUDE_VSCODE_EXTENSION_ID,
  type IdeType,
} from '../ide.js'

let scratch: string
let vsixPath: string
let restoreEnv: () => void
let listSpy: ReturnType<typeof spyOn<typeof executor, 'execFileNoThrow'>>
let installSpy: ReturnType<typeof spyOn<typeof executor, 'execFileNoThrowWithCwd'>>
let configSpy: ReturnType<typeof spyOn<typeof config, 'getGlobalConfig'>>

const OPENCLAUDE_VSIX_IDENTITY = {
  id: 'openclaude-vscode',
  publisher: 'devnull-bootloader',
  version: '0.2.0',
}

const MACRO_VALUES = {
  VERSION: '99.0.0',
  OPENCLAUDE_VSCODE_EXTENSION_VERSION: '0.2.0',
}

function writeOverride(identity = OPENCLAUDE_VSIX_IDENTITY, example = ''): void {
  const { id, publisher, version } = identity
  const manifest = `<PackageManifest><Metadata>
    ${example}
    <Identity Id="${id}" Publisher="${publisher}" Version="${version}" />
  </Metadata></PackageManifest>`
  writeFileSync(
    vsixPath,
    zipSync({
      'extension.vsixmanifest': strToU8(manifest),
      'extension/package.json': strToU8(
        JSON.stringify({ name: id, publisher, version }),
      ),
    }),
  )
}

beforeEach(async () => {
  await acquireSharedMutationLock('ide.install.test.ts')
  scratch = mkdtempSync(join(tmpdir(), 'ide-install-'))
  vsixPath = join(scratch, 'openclaude-vscode.vsix')
  writeOverride()
  restoreEnv = snapshotEnv(
    [
      'OPENCLAUDE_CONFIG_DIR',
      'OPENCLAUDE_IDE_SKIP_AUTO_INSTALL',
      'OPENCLAUDE_IDE_SKIP_VALID_CHECK',
      'OPENCLAUDE_SSE_PORT',
      'OPENCLAUDE_VSCODE_EXTENSION_VSIX',
    ],
    { clear: true },
  )
  process.env.OPENCLAUDE_VSCODE_EXTENSION_VSIX = vsixPath
  configSpy = spyOn(config, 'getGlobalConfig').mockReturnValue({
    diffTool: 'auto',
  } as ReturnType<typeof config.getGlobalConfig>)
  listSpy = spyOn(executor, 'execFileNoThrow').mockResolvedValue({
    code: 0,
    stdout: '',
    stderr: '',
  })
  installSpy = spyOn(executor, 'execFileNoThrowWithCwd').mockResolvedValue({
    code: 0,
    stdout: '',
    stderr: '',
  })
})

afterEach(() => {
  listSpy.mockRestore()
  installSpy.mockRestore()
  configSpy.mockRestore()
  restoreEnv()
  rmSync(scratch, { recursive: true, force: true })
  releaseSharedMutationLock()
})

function installedVersions(stdout: string): void {
  listSpy.mockResolvedValueOnce({ code: 0, stdout, stderr: '' })
}

async function install(
  macroOverrides: Record<string, unknown> = {},
): Promise<Awaited<ReturnType<typeof maybeInstallIDEExtension>>> {
  return withMockMacro(
    { ...MACRO_VALUES, ...macroOverrides },
    () => maybeInstallIDEExtension('vscode'),
  )
}

test('installs the selected OpenClaude VSIX when no extension is present', async () => {
  const result = await install()

  expect(result).toEqual({
    installed: true,
    error: null,
    installedVersion: '0.2.0',
    ideType: 'vscode',
  })
  expect(installSpy).toHaveBeenCalledTimes(1)
  const [command, args] = installSpy.mock.calls[0]!
  // Platform-specific resolution: `code`, `code.cmd`, or an absolute app path.
  expect(command.endsWith('code') || command.endsWith('code.cmd')).toBe(true)
  expect(args).toEqual(['--force', '--install-extension', vsixPath])
  // Anthropic's extension must never be installed by OpenClaude.
  expect(args.join(' ')).not.toContain('anthropic.claude-code')
})

test('updates an older OpenClaude extension from the selected VSIX', async () => {
  installedVersions(`${OPENCLAUDE_VSCODE_EXTENSION_ID}@0.1.0\n`)

  const result = await install()

  expect(result).toMatchObject({
    installed: true,
    installedVersion: '0.2.0',
  })
  expect(installSpy).toHaveBeenCalledTimes(1)
  expect(installSpy.mock.calls[0]?.[1]).toEqual([
    '--force',
    '--install-extension',
    vsixPath,
  ])
})

test('leaves a current OpenClaude extension alone', async () => {
  installedVersions(`${OPENCLAUDE_VSCODE_EXTENSION_ID}@0.2.0\n`)

  const result = await install()

  expect(result).toMatchObject({
    installed: true,
    installedVersion: '0.2.0',
  })
  expect(installSpy).not.toHaveBeenCalled()
})

test('updates from the real override identity after a commented example', async () => {
  writeOverride(
    { ...OPENCLAUDE_VSIX_IDENTITY, version: '0.3.0' },
    '<!-- <Identity Id="old" Publisher="other" Version="0.1.0" /> -->',
  )
  installedVersions(`${OPENCLAUDE_VSCODE_EXTENSION_ID}@0.2.0\n`)
  installedVersions(`${OPENCLAUDE_VSCODE_EXTENSION_ID}@0.3.0\n`)

  const result = await install()

  expect(result).toMatchObject({
    installed: true,
    installedVersion: '0.3.0',
  })
  expect(installSpy).toHaveBeenCalledTimes(1)
  expect(installSpy.mock.calls[0]?.[1]).toEqual([
    '--force',
    '--install-extension',
    vsixPath,
  ])
})

test('does not reinstall when the override matches the installed version', async () => {
  writeOverride({
    ...OPENCLAUDE_VSIX_IDENTITY,
    version: '0.3.0',
  })
  installedVersions(`${OPENCLAUDE_VSCODE_EXTENSION_ID}@0.3.0\n`)

  const result = await install()

  expect(result).toMatchObject({
    installed: true,
    installedVersion: '0.3.0',
  })
  expect(installSpy).not.toHaveBeenCalled()
})

test('keeps an installed extension when the archive version is unknown', async () => {
  writeFileSync(vsixPath, 'not a zip')
  installedVersions(`${OPENCLAUDE_VSCODE_EXTENSION_ID}@0.2.0\n`)

  const result = await install({
    OPENCLAUDE_VSCODE_EXTENSION_VERSION: null,
  })

  expect(result).toMatchObject({
    installed: true,
    installedVersion: '0.2.0',
  })
  expect(installSpy).not.toHaveBeenCalled()
})

test('does not reinstall an older install when the override version is unreadable', async () => {
  writeFileSync(vsixPath, 'not a zip')
  installedVersions(`${OPENCLAUDE_VSCODE_EXTENSION_ID}@0.1.0\n`)

  const result = await install()

  expect(result).toMatchObject({
    installed: true,
    installedVersion: '0.1.0',
  })
  expect(installSpy).not.toHaveBeenCalled()
})

test('does not install an unreadable override', async () => {
  writeFileSync(vsixPath, 'not a zip')

  const result = await install()

  expect(result).toBeNull()
  expect(installSpy).not.toHaveBeenCalled()
})

test('skips an override archive for a different extension', async () => {
  writeOverride({
    id: 'claude-code',
    publisher: 'anthropic',
    version: '9.9.9',
  })
  installedVersions(`${OPENCLAUDE_VSCODE_EXTENSION_ID}@0.2.0\n`)

  const result = await install()

  expect(result).toMatchObject({
    installed: true,
    installedVersion: '0.2.0',
  })
  expect(installSpy).not.toHaveBeenCalled()
})

test('a commented OpenClaude identity cannot select a foreign extension', async () => {
  writeOverride(
    { id: 'claude-code', publisher: 'anthropic', version: '9.9.9' },
    '<!-- <Identity Id="openclaude-vscode" Publisher="devnull-bootloader" Version="0.3.0" /> -->',
  )

  const result = await install()

  expect(result).toBeNull()
  expect(installSpy).not.toHaveBeenCalled()
})

test('does not install anything when the CLI ships no VSIX', async () => {
  delete process.env.OPENCLAUDE_VSCODE_EXTENSION_VSIX

  const result = await install()

  expect(result).toBeNull()
  expect(installSpy).not.toHaveBeenCalled()
})

test('reports an install failure instead of falling back to another extension', async () => {
  installSpy.mockResolvedValue({
    code: 1,
    stdout: '',
    stderr: 'install failed',
  })

  const result = await install()

  expect(result?.installed).toBe(false)
  expect(result?.error).toContain('install failed')
  expect(installSpy).toHaveBeenCalledTimes(1)
  expect(installSpy.mock.calls[0]?.[1]?.join(' ')).not.toContain(
    'anthropic.claude-code',
  )
})

test('the hard-coded extension id matches the shipped extension package', () => {
  const pkg = JSON.parse(
    readFileSync(
      join(
        import.meta.dirname,
        '../../../vscode-extension/openclaude-vscode/package.json',
      ),
      'utf8',
    ),
  ) as { name: string; publisher: string }

  expect(OPENCLAUDE_VSCODE_EXTENSION_ID).toBe(`${pkg.publisher}.${pkg.name}`)
})

test('shows IDE onboarding after installing the VS Code extension', async () => {
  process.env.OPENCLAUDE_CONFIG_DIR = scratch
  const ideDir = join(scratch, 'ide')
  mkdirSync(ideDir)
  writeFileSync(
    join(ideDir, '12345.lock'),
    JSON.stringify({
      workspaceFolders: [process.cwd()],
      pid: process.ppid,
      ideName: 'VS Code',
    }),
  )

  let onboardingCalls = 0
  const onboardingIdeTypes: IdeType[] = []
  let detectionCount = 0
  let resolveDetections: (() => void) | undefined
  const detectionsComplete = new Promise<void>(resolve => {
    resolveDetections = resolve
  })
  const status = await withMockMacro(MACRO_VALUES, async () => {
    const installationComplete = new Promise<
      Awaited<ReturnType<typeof maybeInstallIDEExtension>>
    >(resolve => {
      void initializeIdeIntegration(
        () => {
          detectionCount += 1
          if (detectionCount === 2) resolveDetections?.()
        },
        'vscode',
        ideType => {
          onboardingCalls += 1
          onboardingIdeTypes.push(ideType)
        },
        resolve,
      )
    })
    const [result] = await Promise.all([
      installationComplete,
      detectionsComplete,
    ])
    return result
  })

  expect(status).toMatchObject({ installed: true, ideType: 'vscode' })
  expect(onboardingCalls).toBe(1)
  expect(onboardingIdeTypes).toEqual(['vscode'])
  expect(detectionCount).toBe(2)
})

test('uses the selected IDE for its onboarding state namespace', () => {
  const originalTerminal = envDynamic.terminal
  envDynamic.terminal = 'Apple_Terminal'
  configSpy.mockReturnValue({
    diffTool: 'auto',
    hasIdeOnboardingBeenShown: { Apple_Terminal: true },
  } as unknown as ReturnType<typeof config.getGlobalConfig>)

  try {
    expect(hasIdeOnboardingDialogBeenShown('vscode')).toBe(false)
    expect(hasIdeOnboardingDialogBeenShown('intellij')).toBe(true)
  } finally {
    envDynamic.terminal = originalTerminal
  }
})
