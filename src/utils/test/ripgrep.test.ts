import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { testReportStatus } from '../../test/testReport.js'

import { resolveRipgrepConfig, wrapRipgrepUnavailableError } from '../ripgrep.js'

const MOCK_BUILTIN_PATH = path.normalize(
  process.platform === 'win32'
    ? `node_modules/@vscode/ripgrep/bin/rg.exe`
    : `node_modules/@vscode/ripgrep/bin/rg`,
)

test('falls back to system rg when @vscode/ripgrep cannot be resolved', () => {
  const config = resolveRipgrepConfig({
    userWantsSystemRipgrep: false,
    bundledMode: false,
    builtinCommand: null,
    systemExecutablePath: '/usr/bin/rg',
    processExecPath: '/fake/bun',
  })

  expect(config).toMatchObject({
    mode: 'system',
    command: 'rg',
    args: [],
  })
})

test('uses builtin @vscode/ripgrep path when the package resolves', () => {
  const config = resolveRipgrepConfig({
    userWantsSystemRipgrep: false,
    bundledMode: false,
    builtinCommand: MOCK_BUILTIN_PATH,
    systemExecutablePath: '/usr/bin/rg',
    processExecPath: '/fake/bun',
  })

  expect(config).toMatchObject({
    mode: 'builtin',
    command: MOCK_BUILTIN_PATH,
    args: [],
  })
})

test('honors USE_BUILTIN_RIPGREP=0 by selecting system rg even when builtin is available', () => {
  const config = resolveRipgrepConfig({
    userWantsSystemRipgrep: true,
    bundledMode: false,
    builtinCommand: MOCK_BUILTIN_PATH,
    systemExecutablePath: '/usr/bin/rg',
    processExecPath: '/fake/bun',
  })

  expect(config).toMatchObject({
    mode: 'system',
    command: 'rg',
    args: [],
  })
})

test('keeps embedded mode for Bun-compiled standalone executables', () => {
  const config = resolveRipgrepConfig({
    userWantsSystemRipgrep: false,
    bundledMode: true,
    builtinCommand: null,
    systemExecutablePath: '/usr/bin/rg',
    processExecPath: '/opt/openclaude/bin/openclaude',
  })

  expect(config).toMatchObject({
    mode: 'embedded',
    command: '/opt/openclaude/bin/openclaude',
    args: ['--no-config'],
    argv0: 'rg',
  })
})

test('falls through to system rg as a last resort even when not on PATH', () => {
  const config = resolveRipgrepConfig({
    userWantsSystemRipgrep: false,
    bundledMode: false,
    builtinCommand: null,
    systemExecutablePath: 'rg',
    processExecPath: '/fake/bun',
  })

  expect(config).toMatchObject({
    mode: 'system',
    command: 'rg',
    args: [],
  })
})

test('wrapRipgrepUnavailableError explains missing packaged fallback', () => {
  const error = wrapRipgrepUnavailableError(
    { code: 'ENOENT', message: 'spawn rg ENOENT' },
    { mode: 'builtin', command: 'C:\\fake\\node_modules\\@vscode\\ripgrep\\bin\\rg.exe', args: [] },
    'win32',
  )

  expect(error.name).toBe('RipgrepUnavailableError')
  expect(error.code).toBe('ENOENT')
  expect(error.message).toContain('packaged ripgrep fallback')
  expect(error.message).toContain('winget install BurntSushi.ripgrep.MSVC')
})

test('wrapRipgrepUnavailableError explains missing system ripgrep', () => {
  const error = wrapRipgrepUnavailableError(
    { code: 'ENOENT', message: 'spawn rg ENOENT' },
    { mode: 'system', command: 'rg', args: [] },
    'linux',
  )

  expect(error.message).toContain('system ripgrep binary was not found on PATH')
  expect(error.message).toContain('apt install ripgrep')
})

// Keep the launcher in this suite so adding the fixture won't reshuffle CI shards.
// Give the child 15 seconds and leave 5 more for report checks and cleanup.
test('ripgrep UTF-8 pipe regression cases run with isolated mocks', () => {
  const fixture = path.join(import.meta.dir, '..', 'ripgrep.utf8.fixture.ts')
  const configDir = mkdtempSync(path.join(tmpdir(), 'openclaude-ripgrep-utf8-'))
  try {
    const report = path.join(configDir, 'results.xml')
    const env = Object.fromEntries(
      ['PATH', 'SystemRoot', 'WINDIR', 'TMPDIR', 'TMP', 'TEMP'].flatMap(key => {
        const value = process.env[key]
        return value === undefined ? [] : [[key, value]]
      }),
    )
    const child = Bun.spawnSync([
      process.execPath, 'test', fixture, '--reporter=junit', `--reporter-outfile=${report}`,
    ], {
      env: {
        ...env,
        OPENCLAUDE_CONFIG_DIR: configDir,
        OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
      timeout: 15_000,
    })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
    const result = readFileSync(report, 'utf8')
    expect(testReportStatus(result)).toBe('passed')
    expect(result.match(/<testcase\b/g)).toHaveLength(3)
  } finally {
    rmSync(configDir, { recursive: true, force: true })
  }
}, 20_000)
