import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import type { BenchTask, MaterializedFixture, ReferenceContext } from './types.js'

export const FIXTURE_GIT_USER = 'Fixture Author'
export const FIXTURE_GIT_EMAIL = 'fixture@example.invalid'

/**
 * Git environment for fixture construction and checkers: no global or system
 * config (hooks, signing, templates), no discovery above the fixture, no
 * credential prompts.
 */
export function isolatedGitEnv(
  ceilingDir: string,
  globalConfigPath: string,
): Record<string, string> {
  return {
    GIT_CONFIG_GLOBAL: globalConfigPath,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: ceilingDir,
    GIT_TERMINAL_PROMPT: '0',
  }
}

/** Contents of the throwaway global git config used inside run sandboxes. */
export function sandboxGitConfig(): string {
  return [
    '[user]',
    `\tname = ${FIXTURE_GIT_USER}`,
    `\temail = ${FIXTURE_GIT_EMAIL}`,
    '[init]',
    '\tdefaultBranch = main',
    '[commit]',
    '\tgpgsign = false',
    '[tag]',
    '\tgpgsign = false',
    '[core]',
    '\tautocrlf = false',
    '',
  ].join('\n')
}

/** Minimal environment for helper subprocesses: no provider credentials. */
export function scrubbedEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of ['PATH', 'LANG', 'LC_ALL', 'SYSTEMROOT', 'WINDIR', 'COMSPEC']) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  return { ...env, NO_COLOR: '1', ...extra }
}

function resolveInside(root: string, relativePath: string): string {
  const target = resolve(root, relativePath)
  if (!target.startsWith(root + sep)) {
    throw new Error(`Fixture path escapes the repository: ${relativePath}`)
  }
  return target
}

function runGit(
  cwd: string,
  args: string[],
  env: Record<string, string>,
): string {
  const result = spawnSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 30_000,
  })
  if (result.error) {
    throw new Error(`git ${args.join(' ')} failed: ${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.trim()}`)
  }
  return result.stdout
}

export function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

/**
 * Build the fixture repository for `task` at `<parentDir>/<task.project>` by
 * replaying its commits with deterministic relative dates.
 */
export function materializeFixture(
  task: BenchTask,
  parentDir: string,
  options: { now?: number } = {},
): MaterializedFixture {
  mkdirSync(parentDir, { recursive: true })
  const parent = realpathSync(parentDir)
  const workDir = join(parent, task.project)
  rmSync(workDir, { recursive: true, force: true })
  mkdirSync(workDir)
  const gitConfig = join(parent, '.fixture-gitconfig')
  writeFileSync(gitConfig, sandboxGitConfig())
  const baseEnv = scrubbedEnv(isolatedGitEnv(parent, gitConfig))
  const now = options.now ?? Date.now()

  runGit(workDir, ['init', '--quiet', '--initial-branch=main'], baseEnv)
  for (const commit of task.commits) {
    for (const [relativePath, content] of Object.entries(commit.write ?? {})) {
      const target = resolveInside(workDir, relativePath)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, content)
    }
    for (const relativePath of commit.remove ?? []) {
      runGit(workDir, ['rm', '--quiet', '-r', '--', relativePath], baseEnv)
    }
    runGit(workDir, ['add', '--all'], baseEnv)
    const date = new Date(now - commit.daysAgo * 86_400_000).toISOString()
    runGit(workDir, ['commit', '--quiet', '--no-verify', '-m', commit.message], {
      ...baseEnv,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    })
  }
  rmSync(gitConfig, { force: true })

  const headCommit = runGit(workDir, ['rev-parse', 'HEAD'], baseEnv).trim()
  const fileHashes: Record<string, string> = {}
  const tracked = runGit(workDir, ['ls-files', '-z'], baseEnv)
    .split('\0')
    .filter(Boolean)
  for (const relativePath of tracked) {
    fileHashes[relativePath] = sha256(readFileSync(join(workDir, relativePath)))
  }
  return { workDir, headCommit, fileHashes }
}

/** Helpers handed to a task's reference solution. */
export function createReferenceContext(workDir: string): ReferenceContext {
  const gitConfig = join(dirname(workDir), '.reference-gitconfig')
  writeFileSync(gitConfig, sandboxGitConfig())
  const env = scrubbedEnv(isolatedGitEnv(dirname(workDir), gitConfig))
  return {
    workDir,
    writeFile(relativePath, content) {
      const target = resolveInside(workDir, relativePath)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, content)
    },
    readFile(relativePath) {
      return readFileSync(resolveInside(workDir, relativePath), 'utf8')
    },
    git(args) {
      return runGit(workDir, args, env)
    },
  }
}
