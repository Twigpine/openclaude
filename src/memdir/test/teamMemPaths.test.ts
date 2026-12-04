import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { feature } from 'bun:bundle'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import * as realSyncModule from '../../services/teamMemorySync/index.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
import * as git from '../../utils/git.js'
import { getClaudeMds } from '../../utils/claudemd.js'
import {
  getClaudeConfigHomeDirOverrideForTesting,
  setClaudeConfigHomeDirForTesting,
} from '../../utils/envUtils.js'
import { loadMemoryPrompt } from '.././memdir.js'
import { getAutoMemPath } from '.././paths.js'
import {
  _resetTeamMemorySyncAvailabilityForTesting,
  isTeamMemoryEnabled,
  isTeamMemorySyncEnabledForSession,
} from '.././teamMemPaths.js'

// Snapshot the real sync module before mock.module() overrides it.
// mock.module() is process-global and mock.restore() does not undo it, so the
// real module is put back in afterEach (same pattern as watcher.test.ts).
const realSync = { ...realSyncModule }

let syncAvailable = false
let availabilityChecks = 0

function installSyncMock(): void {
  mock.module('../../services/teamMemorySync/index.js', () => ({
    ...realSync,
    isTeamMemorySyncAvailable: () => {
      availabilityChecks++
      return syncAvailable
    },
  }))
}

let originalDisableAutoMemory: string | undefined
let previousConfigHomeOverride: string | undefined
let tempConfigDir: string

beforeAll(async () => {
  await acquireSharedMutationLock('memdir/teamMemPaths.test.ts')
  originalDisableAutoMemory = process.env.OPENCLAUDE_DISABLE_AUTO_MEMORY
  // Keep the memory directory out of the real config home.
  tempConfigDir = await mkdtemp(join(tmpdir(), 'openclaude-team-mem-gate-'))
  previousConfigHomeOverride = getClaudeConfigHomeDirOverrideForTesting()
  setClaudeConfigHomeDirForTesting(tempConfigDir)
  getAutoMemPath.cache?.clear?.()
})

beforeEach(() => {
  // An explicit falsy value force-enables auto memory regardless of settings.
  process.env.OPENCLAUDE_DISABLE_AUTO_MEMORY = '0'
  syncAvailable = false
  availabilityChecks = 0
  installSyncMock()
  spyOn(git, 'getGithubRepo').mockResolvedValue('owner/repo')
  _resetTeamMemorySyncAvailabilityForTesting()
})

afterEach(() => {
  mock.restore()
  _resetTeamMemorySyncAvailabilityForTesting()
  mock.module('../../services/teamMemorySync/index.js', () => realSync)
})

afterAll(async () => {
  try {
    setClaudeConfigHomeDirForTesting(previousConfigHomeOverride)
    getAutoMemPath.cache?.clear?.()
    await rm(tempConfigDir, { recursive: true, force: true })
    if (originalDisableAutoMemory === undefined) {
      delete process.env.OPENCLAUDE_DISABLE_AUTO_MEMORY
    } else {
      process.env.OPENCLAUDE_DISABLE_AUTO_MEMORY = originalDisableAutoMemory
    }
  } finally {
    releaseSharedMutationLock()
  }
})

// feature() must sit directly in a ternary condition.
const teamMemBuild = feature('TEAMMEM') ? true : false

const TEAM_PROMPT_CLAIMS = [
  'shared team directory',
  'Team memories are synced at the beginning of every session',
]

test('team memory counts as synced when the sync service is available', async () => {
  syncAvailable = true

  expect(await isTeamMemorySyncEnabledForSession()).toBe(true)
})

test('team memory does not count as synced when the sync service is unavailable', async () => {
  syncAvailable = false

  // The team directory itself stays enabled so existing files remain
  // readable; only the "shared/synced" claim is withheld.
  expect(isTeamMemoryEnabled()).toBe(true)
  expect(await isTeamMemorySyncEnabledForSession()).toBe(false)
})

test('sync availability is decided once and stays stable for the session', async () => {
  syncAvailable = false
  expect(await isTeamMemorySyncEnabledForSession()).toBe(false)

  syncAvailable = true
  expect(await isTeamMemorySyncEnabledForSession()).toBe(false)
  expect(availabilityChecks).toBe(1)

  _resetTeamMemorySyncAvailabilityForTesting()
  expect(await isTeamMemorySyncEnabledForSession()).toBe(true)

  syncAvailable = false
  expect(await isTeamMemorySyncEnabledForSession()).toBe(true)
  expect(availabilityChecks).toBe(2)
})

test('team memory never counts as synced when auto memory is disabled', async () => {
  process.env.OPENCLAUDE_DISABLE_AUTO_MEMORY = '1'
  syncAvailable = true

  expect(await isTeamMemorySyncEnabledForSession()).toBe(false)
  expect(availabilityChecks).toBe(0)
})

test('a failed repository lookup keeps team memory local for the session', async () => {
  syncAvailable = true
  const repo = spyOn(git, 'getGithubRepo').mockRejectedValue(new Error('git failed'))
  expect(await isTeamMemorySyncEnabledForSession()).toBe(false)
  expect(await isTeamMemorySyncEnabledForSession()).toBe(false)
  expect(repo).toHaveBeenCalledTimes(1)
})

test.skipIf(!teamMemBuild)(
  'OAuth without a GitHub.com remote keeps the prompt and team index local',
  async () => {
    syncAvailable = true
    const repo = spyOn(git, 'getGithubRepo').mockResolvedValue(null)
    const [prompt, index] = await Promise.all([
      loadMemoryPrompt(),
      getClaudeMds([{ path: 'team/MEMORY.md', type: 'TeamMem', content: 'notes' }]),
    ])
    expect(prompt).toContain('# auto memory')
    for (const claim of TEAM_PROMPT_CLAIMS) expect(prompt).not.toContain(claim)
    expect(index).toContain('<team-memory-content source="local">')
    expect(index).toContain('notes')
    expect(repo).toHaveBeenCalledTimes(1)
  },
)

test('memory prompt is private-only when team sync is unavailable', async () => {
  syncAvailable = false

  const prompt = await loadMemoryPrompt()

  expect(prompt).toContain('# auto memory')
  for (const claim of TEAM_PROMPT_CLAIMS) {
    expect(prompt).not.toContain(claim)
  }
})

// The combined prompt only exists in builds with the TEAMMEM feature (the
// shipped build enables it). `bun run test:feature-gates` runs these.
test.skipIf(!teamMemBuild)(
  'memory prompt is the combined team prompt when team sync is available',
  async () => {
    syncAvailable = true

    const prompt = await loadMemoryPrompt()

    for (const claim of TEAM_PROMPT_CLAIMS) {
      expect(prompt).toContain(claim)
    }
  },
)

test.skipIf(!teamMemBuild)(
  'team MEMORY.md stays loaded but is only labelled shared when sync is available',
  async () => {
    const teamIndex = [
      {
        path: '/tmp/memory/team/MEMORY.md',
        type: 'TeamMem' as const,
        content: '- [Deploy notes](deploy.md) — how we ship',
      },
    ]

    syncAvailable = false
    const local = await getClaudeMds(teamIndex)
    expect(local).toContain('- [Deploy notes](deploy.md)')
    expect(local).toContain('stored locally and not synced in this session')
    expect(local).toContain('<team-memory-content source="local">')
    expect(local).not.toContain('synced across the organization')

    _resetTeamMemorySyncAvailabilityForTesting()
    syncAvailable = true
    const shared = await getClaudeMds(teamIndex)
    expect(shared).toContain('- [Deploy notes](deploy.md)')
    expect(shared).toContain('shared team memory, synced across the organization')
    expect(shared).toContain('<team-memory-content source="shared">')
  },
)
