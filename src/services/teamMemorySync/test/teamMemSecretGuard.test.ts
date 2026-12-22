import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { feature } from 'bun:bundle'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join, sep } from 'path'
import { getAutoMemPath } from '../../../memdir/paths.js'
import { getTeamMemPath } from '../../../memdir/teamMemPaths.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import { checkTeamMemSecrets } from '.././teamMemSecretGuard.js'

// The guard is compiled in only when the TEAMMEM build flag is on (it is on in
// release builds, see scripts/build.ts). The default `bun run test` invocation
// does not pass --feature=TEAMMEM, so the flag-on cases below are skipped there
// and the flag-off case pins the documented inert behaviour instead. Run with
// `bun run test --feature=TEAMMEM <this file>` to exercise the real guard.
const TEAMMEM_ENABLED = feature('TEAMMEM') ? true : false

// Assembled at runtime so no literal resembling a real credential exists here.
const pieces = (...parts: string[]): string => parts.join('')
const filler = (length: number): string =>
  'a1B2c3D4e5F6g7H8j9K0'.repeat(Math.ceil(length / 20)).slice(0, length)
const githubToken = pieces('gh', 'p_', filler(36))
const awsKeyId = pieces('AK', 'IA', 'ABCD2345EFGH67IJ')
const privateKey = pieces(
  '-----BEGIN ',
  'PRIVATE KEY-----\n',
  [filler(64), filler(64), filler(64)].join('\n'),
  '\n-----END ',
  'PRIVATE KEY-----',
)

const MEMORY_OVERRIDE_ENV = 'OPENCLAUDE_COWORK_MEMORY_PATH_OVERRIDE'

let tempDir: string
let memoryDir: string
let originalOverride: string | undefined

beforeEach(async () => {
  await acquireSharedMutationLock('teamMemSecretGuard.test.ts')
  tempDir = await mkdtemp(join(tmpdir(), 'openclaude-team-guard-'))
  memoryDir = join(tempDir, 'memory')
  originalOverride = process.env[MEMORY_OVERRIDE_ENV]
  // Redirect the auto-memory directory (and so <memory>/team/) into the temp
  // directory; nothing here reads or writes the real config home.
  process.env[MEMORY_OVERRIDE_ENV] = memoryDir
  getAutoMemPath.cache?.clear?.()
})

afterEach(async () => {
  try {
    if (originalOverride === undefined) delete process.env[MEMORY_OVERRIDE_ENV]
    else process.env[MEMORY_OVERRIDE_ENV] = originalOverride
    getAutoMemPath.cache?.clear?.()
    await rm(tempDir, { recursive: true, force: true })
  } finally {
    releaseSharedMutationLock()
  }
})

describe('checkTeamMemSecrets', () => {
  test('the test fixture points team memory at the temp directory', () => {
    expect(getTeamMemPath()).toBe(join(memoryDir, 'team') + sep)
  })

  describe.skipIf(!TEAMMEM_ENABLED)('with the TEAMMEM build flag on', () => {
    test('rejects a team memory write that contains a secret', () => {
      const message = checkTeamMemSecrets(
        join(memoryDir, 'team', 'deploy.md'),
        `# Deploy\n\nCI pushes with ${githubToken}\n`,
      )
      expect(message).toBeString()
      expect(message).toContain('GitHub PAT')
      expect(message).toContain('cannot be written to team memory')
      expect(message).toContain('shared with all repository collaborators')
      expect(message).toContain('Remove the sensitive content')
    })

    test('never echoes the secret value in the message', () => {
      const message = checkTeamMemSecrets(
        join(memoryDir, 'team', 'deploy.md'),
        `token ${githubToken}\nkey ${awsKeyId}\n${privateKey}\n`,
      )
      expect(message).not.toBeNull()
      expect(message).not.toContain(githubToken)
      expect(message).not.toContain(awsKeyId)
      expect(message).not.toContain(filler(64))
    })

    test('names every kind of secret that was found', () => {
      const message = checkTeamMemSecrets(
        join(memoryDir, 'team', 'deploy.md'),
        `token ${githubToken}\nkey ${awsKeyId}\n${privateKey}\n`,
      )
      expect(message).toContain('(AWS Access Token, GitHub PAT, Private Key)')
    })

    test('rejects a secret in a nested team memory file', () => {
      expect(
        checkTeamMemSecrets(
          join(memoryDir, 'team', 'infra', 'aws', 'keys.md'),
          `key ${awsKeyId}`,
        ),
      ).toContain('AWS Access Token')
    })

    test('rejects a secret when the path reaches team memory through .. segments', () => {
      expect(
        checkTeamMemSecrets(
          join(memoryDir, 'other') + '/../team/deploy.md',
          `token ${githubToken}`,
        ),
      ).toContain('GitHub PAT')
    })

    test('allows a team memory write without secrets', () => {
      expect(
        checkTeamMemSecrets(
          join(memoryDir, 'team', 'conventions.md'),
          '# Conventions\n\nSet GITHUB_TOKEN in CI; the value lives in the vault.\n',
        ),
      ).toBeNull()
      expect(checkTeamMemSecrets(join(memoryDir, 'team', 'empty.md'), '')).toBeNull()
    })

    test('does not scan a personal memory file next to the team directory', () => {
      const content = `token ${githubToken}`
      expect(checkTeamMemSecrets(join(memoryDir, 'notes.md'), content)).toBeNull()
      expect(checkTeamMemSecrets(join(memoryDir, 'MEMORY.md'), content)).toBeNull()
    })

    test('does not scan a sibling directory whose name starts with "team"', () => {
      expect(
        checkTeamMemSecrets(
          join(memoryDir, 'team-notes', 'deploy.md'),
          `token ${githubToken}`,
        ),
      ).toBeNull()
    })

    test('does not scan files outside the memory directory', () => {
      const content = `token ${githubToken}`
      expect(checkTeamMemSecrets(join(tempDir, 'project', 'src', 'config.ts'), content)).toBeNull()
      expect(checkTeamMemSecrets(join(tempDir, 'team', 'deploy.md'), content)).toBeNull()
      expect(
        checkTeamMemSecrets(join(memoryDir, 'team') + '/../outside.md', content),
      ).toBeNull()
    })
  })

  describe.skipIf(TEAMMEM_ENABLED)('with the TEAMMEM build flag off', () => {
    test('is inert, even for a team memory path with a secret', () => {
      expect(
        checkTeamMemSecrets(
          join(memoryDir, 'team', 'deploy.md'),
          `token ${githubToken}`,
        ),
      ).toBeNull()
    })
  })
})
