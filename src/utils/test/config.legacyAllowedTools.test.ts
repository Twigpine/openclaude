import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getCurrentProjectConfig,
  getGlobalConfig,
  saveGlobalConfig,
  type ProjectConfig,
} from '../config.js'
import { findCanonicalGitRoot } from '../git.js'
import { normalizePathForConfigKey } from '../path.js'

let originalNodeEnv: string | undefined
let originalProjects: ReturnType<typeof getGlobalConfig>['projects']
const tempDirs: string[] = []

beforeEach(() => {
  originalNodeEnv = process.env.NODE_ENV
  process.env.NODE_ENV = 'test'
  originalProjects = getGlobalConfig().projects
})

afterEach(() => {
  saveGlobalConfig(current => ({ ...current, projects: originalProjects }))
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = originalNodeEnv
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test.each([
  ['["Bash","Read"]', ['Bash', 'Read']],
  ['["Bash",1,"Read"]', ['Bash', 'Read']],
  ['{"Bash":true}', []],
  ['not-json', []],
])('normalizes legacy allowedTools value %j', (serialized, expected) => {
  const projectDir = mkdtempSync(join(tmpdir(), 'openclaude-allowed-tools-'))
  tempDirs.push(projectDir)
  const projectKey = normalizePathForConfigKey(
    findCanonicalGitRoot(projectDir) ?? projectDir,
  )
  const legacyProjectConfig = {
    allowedTools: serialized,
    mcpContextUris: [],
    projectOnboardingSeenCount: 0,
  } as unknown as ProjectConfig

  saveGlobalConfig(current => ({
    ...current,
    projects: {
      ...current.projects,
      [projectKey]: legacyProjectConfig,
    },
  }))

  expect(getCurrentProjectConfig(projectDir).allowedTools).toEqual(expected)
  expect(
    getGlobalConfig().projects?.[projectKey]?.allowedTools as unknown,
  ).toBe(serialized)
})
