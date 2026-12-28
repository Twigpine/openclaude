import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  mkdtempSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs'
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
  setSessionTrustAccepted(false)

  runWithCwdOverride(homedir(), () => {
    config.recordWorkspaceTrustForCurrentWorkspace()
  })

  expect(getSessionTrustAccepted()).toBe(true)
  expect(config.getCurrentProjectConfig().hasTrustDialogAccepted).toBe(false)
})

test('recordWorkspaceTrustForCurrentWorkspace keeps trust session-scoped in a home directory reached through a link', () => {
  const linkParent = mkdtempSync(join(tmpdir(), 'openclaude-home-link-'))
  const linkedHome = join(linkParent, 'home')
  // 'junction' needs no extra privilege on Windows and is ignored elsewhere.
  symlinkSync(homedir(), linkedHome, 'junction')
  config.saveCurrentProjectConfig(current => ({
    ...current,
    hasTrustDialogAccepted: false,
  }))
  setSessionTrustAccepted(false)

  try {
    runWithCwdOverride(linkedHome, () => {
      config.recordWorkspaceTrustForCurrentWorkspace()
    })
  } finally {
    // Never delete recursively here: the link points at the real home directory.
    unlinkSync(linkedHome)
    rmdirSync(linkParent)
  }

  expect(getSessionTrustAccepted()).toBe(true)
  expect(config.getCurrentProjectConfig().hasTrustDialogAccepted).toBe(false)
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
