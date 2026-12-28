import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getSessionTrustAccepted,
  setSessionTrustAccepted,
} from '../../bootstrap/state.js'
import * as config from '../config.js'
import { runWithCwdOverride } from '../cwd.js'

let originalNodeEnv: string | undefined
let originalSessionTrust: boolean
let originalProjectTrust: boolean | undefined
const tempDirs: string[] = []

beforeEach(() => {
  originalNodeEnv = process.env.NODE_ENV
  process.env.NODE_ENV = 'test'
  originalSessionTrust = getSessionTrustAccepted()
  originalProjectTrust =
    config.getCurrentProjectConfig().hasTrustDialogAccepted
  config.resetTrustDialogAcceptedCacheForTesting()
})

afterEach(() => {
  config.saveCurrentProjectConfig(current => ({
    ...current,
    hasTrustDialogAccepted: originalProjectTrust ?? false,
  }))
  setSessionTrustAccepted(originalSessionTrust)
  config.resetTrustDialogAcceptedCacheForTesting()
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = originalNodeEnv
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recordWorkspaceTrustForCurrentWorkspace keeps home-directory trust session-scoped', () => {
  config.saveCurrentProjectConfig(current => ({
    ...current,
    hasTrustDialogAccepted: false,
  }))
  const linkParent = mkdtempSync(join(tmpdir(), 'openclaude-home-link-'))
  tempDirs.push(linkParent)
  const linkedHome = join(linkParent, 'home')
  symlinkSync(homedir(), linkedHome, 'junction')

  try {
    for (const home of [homedir(), linkedHome]) {
      setSessionTrustAccepted(false)
      runWithCwdOverride(home, () => {
        config.recordWorkspaceTrustForCurrentWorkspace()
      })

      expect(getSessionTrustAccepted()).toBe(true)
      expect(config.getCurrentProjectConfig().hasTrustDialogAccepted).toBe(
        false,
      )
    }
  } finally {
    // Before the cleanup deletes the parent: the link points at the real home.
    unlinkSync(linkedHome)
  }
})

test('recordWorkspaceTrustForCurrentWorkspace persists trust for ordinary project directories', () => {
  const projectDir = mkdtempSync(join(tmpdir(), 'openclaude-project-trust-'))
  tempDirs.push(projectDir)
  config.saveCurrentProjectConfig(current => ({
    ...current,
    hasTrustDialogAccepted: false,
  }))
  setSessionTrustAccepted(false)

  runWithCwdOverride(projectDir, () => {
    config.recordWorkspaceTrustForCurrentWorkspace()
  })

  expect(getSessionTrustAccepted()).toBe(true)
  expect(config.getCurrentProjectConfig().hasTrustDialogAccepted).toBe(true)
})
