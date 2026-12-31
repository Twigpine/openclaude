import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import * as fsPromises from 'fs/promises'
import * as os from 'os'
import { homedir, tmpdir } from 'os'
import { join } from 'path'
import { acquireEnvMutex, releaseEnvMutex } from '../../entrypoints/sdk/shared.js'
import { snapshotEnv } from '../../test/envSnapshot.js'
import {
  getClaudeConfigHomeDir,
  getClaudeConfigHomeDirOverrideForTesting,
  setClaudeConfigHomeDirForTesting,
} from '../envUtils.js'

const envKeys = ['OPENCLAUDE_CONFIG_DIR', 'CLAUDE_CONFIG_DIR'] as const
let restoreEnv: (() => void) | undefined
let originalConfigOverride: string | undefined
const pathSpies: Array<{ mockRestore(): void }> = []

beforeEach(async () => {
  await acquireEnvMutex()
  restoreEnv = snapshotEnv(envKeys, { clear: true })
  originalConfigOverride = getClaudeConfigHomeDirOverrideForTesting()
  setClaudeConfigHomeDirForTesting(undefined)
  getClaudeConfigHomeDir.cache.clear()
})

async function importFreshEnvUtils() {
  return import(`../envUtils.ts?ts=${Date.now()}-${Math.random()}`)
}

async function importFreshLocalInstaller() {
  return import(`../localInstaller.ts?ts=${Date.now()}-${Math.random()}`)
}

async function importFreshPlans() {
  return import(`../plans.ts?ts=${Date.now()}-${Math.random()}`)
}

afterEach(() => {
  try {
    restoreEnv?.()
    restoreEnv = undefined
    for (const spy of pathSpies.splice(0)) spy.mockRestore()
    setClaudeConfigHomeDirForTesting(originalConfigOverride)
    getClaudeConfigHomeDir.cache.clear()
  } finally {
    releaseEnvMutex()
  }
})

describe('OpenClaude paths', () => {
  test('config home defaults to ~/.openclaude and never falls back to legacy .claude', async () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'openclaude-paths-test-'))
    try {
      writeFileSync(join(tempHome, '.openclaude'), 'not a directory')
      mkdirSync(join(tempHome, '.claude'), { recursive: true })
      pathSpies.push(spyOn(os, 'homedir').mockReturnValue(tempHome))

      const { getClaudeConfigHomeDir } = await importFreshEnvUtils()
      expect(getClaudeConfigHomeDir()).toBe(join(tempHome, '.openclaude'))
    } finally {
      rmSync(tempHome, { recursive: true, force: true })
    }
  })

  test('OPENCLAUDE_CONFIG_DIR overrides default while CLAUDE_CONFIG_DIR is ignored (#454)', async () => {
    process.env.OPENCLAUDE_CONFIG_DIR = '/tmp/oc-wins'
    process.env.CLAUDE_CONFIG_DIR = '/tmp/legacy-loses'
    const { getClaudeConfigHomeDir } = await importFreshEnvUtils()
    expect(getClaudeConfigHomeDir()).toBe('/tmp/oc-wins')

    process.env.OPENCLAUDE_CONFIG_DIR = ''
    const fresh = await importFreshEnvUtils()
    expect(fresh.getClaudeConfigHomeDir()).toBe(join(homedir(), '.openclaude'))
  })

  test('default plans directory normalizes generated and explicit paths to NFC', async () => {
    const { getDefaultPlansDirectory } = await importFreshPlans()

    expect(getDefaultPlansDirectory({ homeDir: '/tmp/cafe\u0301' })).toBe(
      join('/tmp/caf\u00e9', '.openclaude', 'plans'),
    )
    expect(
      getDefaultPlansDirectory({ configDirEnv: '/tmp/cafe\u0301-openclaude' }),
    ).toBe(join('/tmp/caf\u00e9-openclaude', 'plans'))
  })

  test('legacy local installs are ignored even when they expose the claude binary', async () => {
    pathSpies.push(
      spyOn(fsPromises, 'access').mockImplementation(async path => {
        if (
          path ===
          join(homedir(), '.claude', 'local', 'node_modules', '.bin', 'claude')
        ) {
          return
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      }),
    )

    const { getDetectedLocalInstallDir, localInstallationExists } =
      await importFreshLocalInstaller()

    expect(await localInstallationExists()).toBe(false)
    expect(await getDetectedLocalInstallDir()).toBeNull()
  })
})
