import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireSharedMutationLock, releaseSharedMutationLock } from '../test/sharedMutationLock.js'
import { withMockMacro } from '../test/mockMacro.js'
import * as config from './config.js'
import * as executor from './execFileNoThrow.js'
import { maybeInstallIDEExtension, OPENCLAUDE_VSCODE_EXTENSION_ID } from './ide.js'
import * as vsixVersion from './vsixVersion.js'

let scratch: string
let vsixPath: string
let originalVsixEnv: string | undefined
let listSpy: ReturnType<typeof spyOn<typeof executor, 'execFileNoThrow'>>
let installSpy: ReturnType<typeof spyOn<typeof executor, 'execFileNoThrowWithCwd'>>
let configSpy: ReturnType<typeof spyOn<typeof config, 'getGlobalConfig'>>
let identitySpy: ReturnType<typeof spyOn<typeof vsixVersion, 'readVsixIdentity'>>

const OPENCLAUDE_VSIX_IDENTITY = {
  id: 'openclaude-vscode',
  publisher: 'devnull-bootloader',
  version: '0.2.0',
}

const MACRO_VALUES = {
  VERSION: '99.0.0',
  OPENCLAUDE_VSCODE_EXTENSION_VERSION: '0.2.0',
}

beforeEach(async () => {
  await acquireSharedMutationLock('ide.install.test.ts')
  scratch = mkdtempSync(join(tmpdir(), 'ide-install-'))
  vsixPath = join(scratch, 'openclaude-vscode.vsix')
  writeFileSync(vsixPath, 'vsix')
  originalVsixEnv = process.env.OPENCLAUDE_VSCODE_EXTENSION_VSIX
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
  identitySpy = spyOn(vsixVersion, 'readVsixIdentity').mockReturnValue(
    OPENCLAUDE_VSIX_IDENTITY,
  )
})

afterEach(() => {
  listSpy.mockRestore()
  installSpy.mockRestore()
  configSpy.mockRestore()
  identitySpy.mockRestore()
  if (originalVsixEnv === undefined) {
    delete process.env.OPENCLAUDE_VSCODE_EXTENSION_VSIX
  } else {
    process.env.OPENCLAUDE_VSCODE_EXTENSION_VSIX = originalVsixEnv
  }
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

test('uses the selected override VSIX version for updates and results', async () => {
  identitySpy.mockReturnValue({
    ...OPENCLAUDE_VSIX_IDENTITY,
    version: '0.3.0',
  })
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
  identitySpy.mockReturnValue({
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
  identitySpy.mockReturnValue(null)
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
  identitySpy.mockReturnValue(null)
  installedVersions(`${OPENCLAUDE_VSCODE_EXTENSION_ID}@0.1.0\n`)

  const result = await install()

  expect(result).toMatchObject({
    installed: true,
    installedVersion: '0.1.0',
  })
  expect(installSpy).not.toHaveBeenCalled()
})

test('does not install an unreadable override', async () => {
  identitySpy.mockReturnValue(null)

  const result = await install()

  expect(result).toBeNull()
  expect(installSpy).not.toHaveBeenCalled()
})

test('skips an override archive for a different extension', async () => {
  identitySpy.mockReturnValue({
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

test('does not install an override archive for a different extension', async () => {
  identitySpy.mockReturnValue({
    id: 'claude-code',
    publisher: 'anthropic',
    version: '9.9.9',
  })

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
        '../../vscode-extension/openclaude-vscode/package.json',
      ),
      'utf8',
    ),
  ) as { name: string; publisher: string }

  expect(OPENCLAUDE_VSCODE_EXTENSION_ID).toBe(`${pkg.publisher}.${pkg.name}`)
})
