import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test'

// The real settings module reads the operator's actual config files from
// disk. If the user's real settings have skipDangerousModePermissionPrompt
// set, the bypass-mode branch in getProjectMcpServerStatus approves every
// server regardless of trust and masks the behavior under test. Stub the
// module so that branch is deterministically false; trust-gating is what
// these tests exercise.
const realSettings = {
  ...await import(`../../../utils/settings/settings.js?real=${Date.now()}-${Math.random()}`),
}
mock.module('../../../utils/settings/settings.js', () => ({
  ...realSettings,
  hasSkipDangerousModePermissionPrompt: () => false,
  hasSkipFullAccessModePermissionPrompt: () => false,
}))

afterAll(() => {
  mock.restore()
  mock.module('../../../utils/settings/settings.js', () => realSettings)
})

import {
  getAllowedSettingSources,
  setIsInteractive,
  setAllowedSettingSources,
  setSessionTrustAccepted,
} from '../../../bootstrap/state.js'
import {
  SETTING_SOURCES,
  type SettingSource,
} from '../../../utils/settings/constants.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import {
  getGlobalConfig,
  saveGlobalConfig,
  type ProjectConfig,
} from '../../../utils/config.js'
import { runWithCwdOverride } from '../../../utils/cwd.js'
import { getProjectMcpServerStatus } from '../utils.js'

// Regression test for issue #2753: project .mcp.json servers must not be
// auto-approved and spawned in non-interactive mode merely because the
// projectSettings source is enabled. The trust dialog must have been accepted
// for the workspace first, or the server must be explicitly allowlisted.

let savedNodeEnv: string | undefined
let savedSettingSources: ReturnType<typeof getAllowedSettingSources>
let savedIsInteractive: boolean
let savedTrustAccepted: boolean

beforeEach(async () => {
  await acquireSharedMutationLock('services/mcp/projectMcpApproval.test.ts')
  savedNodeEnv = process.env.NODE_ENV
  process.env.NODE_ENV = 'test'
  savedSettingSources = getAllowedSettingSources()
  setAllowedSettingSources([...SETTING_SOURCES])
  savedIsInteractive = true
  setIsInteractive(false) // simulate non-interactive (headless/SDK/-p)
  savedTrustAccepted = false
  setSessionTrustAccepted(false)
})

afterEach(() => {
  try {
    setAllowedSettingSources(savedSettingSources)
    setIsInteractive(savedIsInteractive)
    setSessionTrustAccepted(savedTrustAccepted)
    if (savedNodeEnv === undefined) {
      delete process.env.NODE_ENV
    } else {
      process.env.NODE_ENV = savedNodeEnv
    }
  } finally {
    releaseSharedMutationLock()
  }
})

test('non-interactive + untrusted workspace returns pending (not approved)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-untrusted-'))
  try {
    runWithCwdOverride(dir, () => {
      // No trust entry for this directory → isPathTrusted returns false
      const status = getProjectMcpServerStatus('server-from-repo')
      expect(status).toBe('pending')
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('non-interactive + trusted workspace returns approved', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-trusted-'))
  try {
    runWithCwdOverride(dir, () => {
      // Mark the workspace as trusted in the global config
      const trustedProject: ProjectConfig = {
        allowedTools: [],
        mcpContextUris: [],
        hasTrustDialogAccepted: true,
        projectOnboardingSeenCount: 0,
      }
      saveGlobalConfig(config => ({
        ...config,
        projects: {
          ...config.projects,
          [dir]: trustedProject,
        },
      }))
      const status = getProjectMcpServerStatus('server-from-repo')
      expect(status).toBe('approved')
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('non-interactive + ancestor trust also approves', () => {
  const parent = mkdtempSync(join(tmpdir(), 'mcp-parent-'))
  const child = join(parent, 'child')
  try {
    runWithCwdOverride(child, () => {
      // Trust the parent directory
      const trustedProject: ProjectConfig = {
        allowedTools: [],
        mcpContextUris: [],
        hasTrustDialogAccepted: true,
        projectOnboardingSeenCount: 0,
      }
      saveGlobalConfig(config => ({
        ...config,
        projects: {
          ...config.projects,
          [parent]: trustedProject,
        },
      }))
      const status = getProjectMcpServerStatus('server-from-repo')
      expect(status).toBe('approved')
    })
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('explicit allowlist (enabledMcpjsonServers) approves regardless of trust', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-allowlisted-'))
  try {
    runWithCwdOverride(dir, () => {
      // No trust, but explicit allowlist
      const status = getProjectMcpServerStatus('approved-server', {
        enabledMcpjsonServers: ['approved-server'],
      })
      expect(status).toBe('approved')
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('enableAllProjectMcpServers approves regardless of trust', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-allow-all-'))
  try {
    runWithCwdOverride(dir, () => {
      const status = getProjectMcpServerStatus('any-server', {
        enableAllProjectMcpServers: true,
      })
      expect(status).toBe('approved')
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('disabledMcpjsonServers rejects regardless of trust', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-disabled-'))
  try {
    runWithCwdOverride(dir, () => {
      const trustedProject: ProjectConfig = {
        allowedTools: [],
        mcpContextUris: [],
        hasTrustDialogAccepted: true,
        projectOnboardingSeenCount: 0,
      }
      saveGlobalConfig(config => ({
        ...config,
        projects: {
          ...config.projects,
          [dir]: trustedProject,
        },
      }))
      const status = getProjectMcpServerStatus('disabled-server', {
        disabledMcpjsonServers: ['disabled-server'],
      })
      expect(status).toBe('rejected')
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('requireExplicitApproval returns pending even with trust', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-grpc-'))
  try {
    runWithCwdOverride(dir, () => {
      const trustedProject: ProjectConfig = {
        allowedTools: [],
        mcpContextUris: [],
        hasTrustDialogAccepted: true,
        projectOnboardingSeenCount: 0,
      }
      saveGlobalConfig(config => ({
        ...config,
        projects: {
          ...config.projects,
          [dir]: trustedProject,
        },
      }))
      const status = getProjectMcpServerStatus(
        'server',
        undefined,
        true, // requireExplicitApproval
      )
      expect(status).toBe('pending')
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('interactive mode without trust still returns pending', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-interactive-'))
  try {
    runWithCwdOverride(dir, () => {
      setIsInteractive(true) // interactive mode
      const status = getProjectMcpServerStatus('server-from-repo')
      expect(status).toBe('pending')
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})