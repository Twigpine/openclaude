import { execSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test'

// The real settings module reads the operator's actual config files from
// disk. If the user's real settings have skipDangerousModePermissionPrompt
// set, the bypass-mode branch in getProjectMcpServerStatus approves every
// server regardless of trust and masks the behavior under test. Stub the
// module so that branch is deterministically false; trust-gating is what
// these tests exercise. getSettingsForSource is stubbed too so the
// trusted-source approval check is deterministic.
let stubbedTrustedSources: Record<string, Record<string, unknown>> = {}

const realSettings = {
  ...await import(`../../../utils/settings/settings.js?real=${Date.now()}-${Math.random()}`),
}
mock.module('../../../utils/settings/settings.js', () => ({
  ...realSettings,
  hasSkipDangerousModePermissionPrompt: () => false,
  hasSkipFullAccessModePermissionPrompt: () => false,
  getSettingsForSource: (source: string) =>
    stubbedTrustedSources[source] ?? null,
}))

afterAll(() => {
  mock.restore()
  mock.module('../../../utils/settings/settings.js', () => realSettings)
})

import {
  getAllowedSettingSources,
  getIsInteractive,
  getOriginalCwd,
  getSessionTrustAccepted,
  setIsInteractive,
  setAllowedSettingSources,
  setOriginalCwd,
  setSessionTrustAccepted,
} from '../../../bootstrap/state.js'
import {
  SETTING_SOURCES,
  type SettingSource,
} from '../../../utils/settings/constants.js'
import { snapshotEnv } from '../../../test/envSnapshot.js'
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
import { normalizePathForConfigKey } from '../../../utils/path.js'
import { getProjectMcpServerStatus } from '../utils.js'

// Regression test for issue #2753: project .mcp.json servers must not be
// auto-approved and spawned in non-interactive mode merely because the
// projectSettings source is enabled. The trust dialog must have been accepted
// for the workspace first, or an operator-controlled settings source
// (user/flag/policy) must have explicitly allowlisted the server.

let restoreNodeEnv: (() => void) | undefined
let savedSettingSources: ReturnType<typeof getAllowedSettingSources>
let savedIsInteractive: boolean
let savedTrustAccepted: boolean
let savedProjects: Record<string, ProjectConfig>

beforeEach(async () => {
  await acquireSharedMutationLock('services/mcp/projectMcpApproval.test.ts')
  // Snapshot after acquiring the lock and restore before releasing it
  // (CONTRIBUTING.md: environment snapshot helper, shared mutation lock).
  restoreNodeEnv = snapshotEnv(['NODE_ENV'])
  process.env.NODE_ENV = 'test'
  savedSettingSources = getAllowedSettingSources()
  setAllowedSettingSources([...SETTING_SOURCES])
  savedIsInteractive = getIsInteractive()
  setIsInteractive(false) // simulate non-interactive (headless/SDK/-p)
  savedTrustAccepted = getSessionTrustAccepted()
  setSessionTrustAccepted(false)
  stubbedTrustedSources = {}
  savedProjects = getGlobalConfig().projects ?? {}
})

afterEach(() => {
  try {
    setAllowedSettingSources(savedSettingSources)
    setIsInteractive(savedIsInteractive)
    setSessionTrustAccepted(savedTrustAccepted)
    saveGlobalConfig(config => ({ ...config, projects: savedProjects }))
    restoreNodeEnv?.()
  } finally {
    releaseSharedMutationLock()
  }
})

function trustedProjectEntry(): ProjectConfig {
  return {
    allowedTools: [],
    mcpContextUris: [],
    hasTrustDialogAccepted: true,
    projectOnboardingSeenCount: 0,
  }
}

function trustDir(dir: string): void {
  // Store the key normalized the same way config trust lookups normalize
  // (normalizePathForConfigKey converts Windows backslashes to forward
  // slashes); a raw mkdtempSync path would miss the lookup on Windows.
  saveGlobalConfig(config => ({
    ...config,
    projects: {
      ...config.projects,
      [normalizePathForConfigKey(dir)]: trustedProjectEntry(),
    },
  }))
}

test('non-interactive + untrusted workspace returns pending (not approved)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-untrusted-'))
  try {
    runWithCwdOverride(dir, () => {
      // No trust entry for this directory → isWorkspaceTrusted returns false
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
      trustDir(dir)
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
      // Trust the parent directory; the server is loaded from the
      // parent's .mcp.json, so the trust check runs against it.
      trustDir(parent)
      const status = getProjectMcpServerStatus(
        'server-from-repo',
        undefined,
        false,
        parent, // sourceDirectory: the .mcp.json supplier
      )
      expect(status).toBe('approved')
    })
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('trusted child does not approve servers from untrusted ancestor', () => {
  // SECURITY regression (#2753 review follow-up): the project loader merges
  // .mcp.json files from every ancestor. Trust is per-directory, so
  // trusting the child workspace must not approve a server that came from
  // the untrusted parent's .mcp.json.
  const parent = mkdtempSync(join(tmpdir(), 'mcp-ancestor-untrusted-'))
  const child = join(parent, 'child')
  try {
    runWithCwdOverride(child, () => {
      trustDir(child) // only the child is trusted
      const status = getProjectMcpServerStatus(
        'server-from-parent',
        undefined,
        false,
        parent, // server came from the untrusted parent's .mcp.json
      )
      expect(status).toBe('pending')
    })
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('trusted source directory approves even when cwd is untrusted', () => {
  const parent = mkdtempSync(join(tmpdir(), 'mcp-src-trusted-'))
  const child = join(parent, 'child')
  try {
    runWithCwdOverride(child, () => {
      // cwd itself has no trust entry, but the directory that supplied
      // the .mcp.json entry does. Trust covers the source.
      trustDir(parent)
      const status = getProjectMcpServerStatus(
        'server-from-parent',
        undefined,
        false,
        parent,
      )
      expect(status).toBe('approved')
    })
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('git worktree of a trusted repo inherits trust', () => {
  const main = mkdtempSync(join(tmpdir(), 'mcp-repo-'))
  const worktree = join(main, 'worktree')
  try {
    // CI runners may not have a global git identity; pass one inline so
    // git commit doesn't fail with "empty ident name not allowed".
    execSync(
      'git init -q . && git -c user.name=test -c user.email=test@example.com commit -q --allow-empty -m init',
      { cwd: main, stdio: 'pipe' },
    )
    execSync(`git worktree add -q "${worktree}" -b wt-branch`, {
      cwd: main,
      stdio: 'pipe',
    })
    mkdirSync(worktree, { recursive: true })
    trustDir(main)
    runWithCwdOverride(worktree, () => {
      const status = getProjectMcpServerStatus('server-from-repo')
      expect(status).toBe('approved')
    })
  } finally {
    try {
      execSync(`git worktree remove --force "${worktree}"`, {
        cwd: main,
        stdio: 'pipe',
      })
    } catch {
      // best effort cleanup
    }
    rmSync(main, { recursive: true, force: true })
  }
})

test('untrusted workspace cannot approve via repo-supplied settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-repo-settings-'))
  try {
    runWithCwdOverride(dir, () => {
      // Simulate merged settings that include the repo's own
      // .openclaude/settings.json approval keys. The workspace is not
      // trusted, so the repo must not be able to approve its own server.
      const status = getProjectMcpServerStatus('demo-server', {
        enabledMcpjsonServers: ['demo-server'],
        enableAllProjectMcpServers: true,
      })
      expect(status).toBe('pending')
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('trusted workspace may approve via its own settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-trusted-settings-'))
  try {
    runWithCwdOverride(dir, () => {
      trustDir(dir)
      const status = getProjectMcpServerStatus('demo-server', {
        enabledMcpjsonServers: ['demo-server'],
      })
      expect(status).toBe('approved')
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('user-settings allowlist approves regardless of trust', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-allowlisted-'))
  try {
    stubbedTrustedSources.userSettings = {
      enabledMcpjsonServers: ['approved-server'],
    }
    runWithCwdOverride(dir, () => {
      // No trust, but the operator's user settings allowlist it. Pass the
      // merged settings as the real flow does.
      const status = getProjectMcpServerStatus('approved-server', {
        enabledMcpjsonServers: ['approved-server'],
      })
      expect(status).toBe('approved')
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('user enableAllProjectMcpServers approves regardless of trust', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-allow-all-'))
  try {
    stubbedTrustedSources.userSettings = {
      enableAllProjectMcpServers: true,
    }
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
      trustDir(dir)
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

// Review 6520531862 regression: interactive sessions started in $HOME accept
// trust for the session only (TrustDialog.tsx never persists it), and
// isWorkspaceTrusted reads only persisted trust — so a $HOME-supplied
// .mcp.json must still be approvable via the session trust flag, while an
// untrusted ancestor stays refused. Review 6520636853: the grant is compared
// against the directory where it was accepted (recorded by
// setSessionTrustAccepted), not the session cwd — EnterWorktreeTool repoints
// originalCwd to the worktree without clearing session trust, and the grant
// must not transfer to it.
test('session trust covers the session starting directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-session-trust-'))
  try {
    runWithCwdOverride(dir, () => {
      setSessionTrustAccepted(true, dir)
      // No persisted trust for dir → isWorkspaceTrusted(dir) is false, but
      // the session accepted trust for the directory that supplied the entry.
      const status = getProjectMcpServerStatus('server-from-home', undefined, false, dir)
      expect(status).toBe('approved')
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('session trust does not cover untrusted ancestors', () => {
  const parent = mkdtempSync(join(tmpdir(), 'mcp-session-ancestor-'))
  const child = join(parent, 'child')
  try {
    runWithCwdOverride(child, () => {
      setSessionTrustAccepted(true, child)
      // The server came from the untrusted parent's .mcp.json, not the
      // session's starting directory — the session trust flag must not
      // approve it.
      const status = getProjectMcpServerStatus('server-from-parent', undefined, false, parent)
      expect(status).toBe('pending')
    })
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('session trust does not transfer to a worktree', () => {
  const repo = mkdtempSync(join(tmpdir(), 'mcp-session-worktree-'))
  const worktree = join(repo, 'worktree')
  const savedOriginalCwd = getOriginalCwd()
  try {
    // Simulate EnterWorktreeTool, which changes both the cwd and
    // originalCwd (EnterWorktreeTool.ts:95-97). Trust was accepted for the
    // session's starting directory before the move; the worktree was never
    // accepted and has no persisted trust, so the grant must not follow it
    // even though originalCwd now points at the worktree (review 6520636853).
    runWithCwdOverride(repo, () => {
      setOriginalCwd(repo)
      setSessionTrustAccepted(true, repo)
    })
    runWithCwdOverride(worktree, () => {
      setOriginalCwd(worktree)
      const status = getProjectMcpServerStatus('server-from-worktree', undefined, false, worktree)
      expect(status).toBe('pending')
    })
  } finally {
    setOriginalCwd(savedOriginalCwd)
    rmSync(repo, { recursive: true, force: true })
  }
})

test('untrusted home directory stays refused in non-interactive sessions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-home-untrusted-'))
  try {
    runWithCwdOverride(dir, () => {
      // Session trust flag never set for non-interactive sessions.
      setSessionTrustAccepted(false)
      const status = getProjectMcpServerStatus('server-from-home', undefined, false, dir)
      expect(status).toBe('pending')
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})