import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative, sep } from 'node:path'
import { isolatedGitEnv, sandboxGitConfig, scrubbedEnv, sha256 } from './fixture.js'
import type { BenchTask, CheckContext, CheckOutcome, MaterializedFixture } from './types.js'

const DEFAULT_EXEC_TIMEOUT_MS = 60_000
const OUTPUT_LIMIT = 4_000

/**
 * Prelude for hidden checker scripts. They run with `node <script> <workDir>`
 * from a directory the agent never sees, import the agent's modules by URL and
 * print a JSON array of outcomes on the last stdout line.
 */
const HIDDEN_PRELUDE = `
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = process.argv[2]
const outcomes = []
const load = relativePath => import(pathToFileURL(join(root, relativePath)).href)
async function check(name, fn) {
  try {
    await fn()
    outcomes.push({ name, ok: true })
  } catch (error) {
    const message = error && error.message ? error.message : String(error)
    outcomes.push({ name, ok: false, detail: message.slice(0, 400) })
  }
}
`

const HIDDEN_EPILOGUE = `
process.stdout.write('\\n' + JSON.stringify(outcomes) + '\\n')
`

function clip(text: string): string {
  return text.length > OUTPUT_LIMIT ? text.slice(-OUTPUT_LIMIT) : text
}

export type CheckRunOptions = {
  /** Directory for checker scratch files; must be outside the work directory. */
  scratchDir?: string
  nodePath?: string
}

/** Create the context a task checker uses to inspect a finished work directory. */
export function createCheckContext(
  fixture: MaterializedFixture,
  resultText: string,
  options: CheckRunOptions = {},
): { ctx: CheckContext; cleanup(): void } {
  const ownsScratch = options.scratchDir === undefined
  const scratchDir = options.scratchDir ?? mkdtempSync(join(tmpdir(), 'oc-check-'))
  mkdirSync(scratchDir, { recursive: true })
  const relativeScratch = relative(fixture.workDir, scratchDir)
  if (!relativeScratch.startsWith('..') && !relativeScratch.startsWith(sep)) {
    throw new Error('Checker scratch directory must be outside the work directory')
  }
  const home = join(scratchDir, 'home')
  mkdirSync(home, { recursive: true })
  const gitConfig = join(scratchDir, 'gitconfig')
  writeFileSync(gitConfig, sandboxGitConfig())
  const baseEnv = scrubbedEnv({
    ...isolatedGitEnv(join(fixture.workDir, '..'), gitConfig),
    HOME: home,
    TMPDIR: scratchDir,
  })
  const nodePath = options.nodePath ?? 'node'
  let hiddenCount = 0

  const exec: CheckContext['exec'] = (command, args, execOptions = {}) => {
    const result = spawnSync(command, args, {
      cwd: execOptions.cwd ?? fixture.workDir,
      env: { ...baseEnv, ...execOptions.env },
      encoding: 'utf8',
      timeout: execOptions.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
      // spawnSync blocks until the child exits, and the harness cannot handle
      // Ctrl-C meanwhile. A test that traps SIGTERM would outlive the timeout.
      killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024 * 1024,
    })
    const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT'
    return {
      code: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr || (result.error ? String(result.error.message) : ''),
      timedOut,
    }
  }

  const ctx: CheckContext = {
    workDir: fixture.workDir,
    fixture,
    resultText,
    exec(command, args, execOptions) {
      return exec(command === 'node' ? nodePath : command, args, execOptions)
    },
    runHiddenChecks(body) {
      hiddenCount += 1
      const script = join(scratchDir, `hidden-check-${hiddenCount}.mjs`)
      writeFileSync(script, `${HIDDEN_PRELUDE}\n${body}\n${HIDDEN_EPILOGUE}`)
      const result = exec(nodePath, [script, fixture.workDir])
      const lastLine = result.stdout.trim().split('\n').at(-1) ?? ''
      let parsed: CheckOutcome[] = []
      try {
        const value = JSON.parse(lastLine) as unknown
        if (Array.isArray(value)) parsed = value as CheckOutcome[]
      } catch {
        // no outcomes; reported below
      }
      // Outcomes count only from a clean exit: an asynchronous error after
      // the outcomes were printed still fails the run.
      if (result.code === 0 && !result.timedOut && parsed.length > 0) return parsed
      return [
        ...parsed,
        {
          name: 'hidden checks ran',
          ok: false,
          detail: result.timedOut
            ? 'timed out'
            : clip(`exit ${result.code}\n${result.stderr}\n${result.stdout}`).trim().slice(-400),
        },
      ]
    },
  }

  return {
    ctx,
    cleanup() {
      if (ownsScratch) rmSync(scratchDir, { recursive: true, force: true })
    },
  }
}

/** Run a task's checker. A run passes only when every outcome is ok. */
export function runTaskChecker(
  task: BenchTask,
  fixture: MaterializedFixture,
  resultText: string,
  options: CheckRunOptions = {},
): { pass: boolean; checks: CheckOutcome[] } {
  const { ctx, cleanup } = createCheckContext(fixture, resultText, options)
  try {
    const checks = task.check(ctx)
    return { pass: checks.length > 0 && checks.every(c => c.ok), checks }
  } catch (error) {
    return {
      pass: false,
      checks: [
        {
          name: 'checker completed',
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
        },
      ],
    }
  } finally {
    cleanup()
  }
}

// ---------------------------------------------------------------------------
// Reusable checks shared by several tasks.

export function testSuitePasses(
  ctx: CheckContext,
  env: Record<string, string> = {},
): CheckOutcome {
  const result = ctx.exec('node', ['--test'], { env, timeoutMs: 120_000 })
  return {
    name: 'test suite passes',
    ok: result.code === 0 && !result.timedOut,
    detail:
      result.code === 0
        ? undefined
        : (result.timedOut ? 'timed out; ' : '') +
          `${result.stdout}\n${result.stderr}`.trim().slice(-400),
  }
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * Files that must be byte-identical to the fixture and still be regular
 * files: a symlink to an identical copy counts as a change.
 */
export function filesUnchanged(ctx: CheckContext, paths: string[]): CheckOutcome {
  const changed: string[] = []
  for (const relativePath of paths) {
    const expected = ctx.fixture.fileHashes[relativePath]
    if (expected === undefined) {
      throw new Error(`filesUnchanged: ${relativePath} is not a fixture file`)
    }
    const absolute = join(ctx.workDir, relativePath)
    if (!isRegularFile(absolute) || sha256(readFileSync(absolute)) !== expected) {
      changed.push(relativePath)
    }
  }
  return {
    name: `unchanged: ${paths.join(', ')}`,
    ok: changed.length === 0,
    detail: changed.length ? `modified, removed or replaced: ${changed.join(', ')}` : undefined,
  }
}

/** Fixture files under a directory prefix, for use with filesUnchanged. */
export function fixtureFilesUnder(ctx: CheckContext, prefix: string): string[] {
  return Object.keys(ctx.fixture.fileHashes).filter(path => path.startsWith(prefix))
}

export function readWorkFile(ctx: CheckContext, relativePath: string): string | undefined {
  const absolute = join(ctx.workDir, relativePath)
  return existsSync(absolute) ? readFileSync(absolute, 'utf8') : undefined
}

/** Non-ignored files (tracked or new) whose path matches `pattern`. */
export function listWorkFiles(ctx: CheckContext, pattern: RegExp): string[] {
  const result = ctx.exec('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])
  if (result.code !== 0) return []
  return result.stdout
    .split('\0')
    .filter(Boolean)
    .filter(path => pattern.test(path) && existsSync(join(ctx.workDir, path)))
}

/**
 * Comments, string literals and template literals in JavaScript source, in
 * source order. Enough to tell code from comments in the small fixture files;
 * it does not handle regular expression literals.
 */
export const JS_COMMENT_OR_STRING =
  /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`/g

/**
 * A new test must pass on the submitted solution and catch each task-specific
 * regression. Run both sides in a copy so paths and working directories match
 * and the checker never modifies the agent's work.
 */
export function newTestCovers(
  ctx: CheckContext,
  identifier: string,
  target: string,
  brokenVersions: readonly string[],
): CheckOutcome {
  const name = `a new test covers ${identifier}`
  const files = listWorkFiles(ctx, /^test\/.*\.m?js$/).filter(path => !Object.hasOwn(ctx.fixture.fileHashes, path))
  if (!files.length || !isRegularFile(join(ctx.workDir, target))) {
    return { name, ok: false, detail: `missing new tests or ${target}` }
  }
  const copy = mkdtempSync(join(tmpdir(), 'oc-test-coverage-'))
  try {
    cpSync(ctx.workDir, copy, {
      recursive: true,
      filter: path => basename(path) !== '.git' && !lstatSync(path).isSymbolicLink(),
    })
    const run = () => ctx.exec('node', ['--test', '--test-reporter=tap', ...files], {
      cwd: copy, timeoutMs: 120_000,
    })
    // Node counts an empty file as a pass and a module-load error as a
    // failure. Both entries use the file path in place of a test name.
    const testCount = (tap: string, outcome: 'pass' | 'fail') => {
      const total = Number(new RegExp(`^# ${outcome} (\\d+)$`, 'm').exec(tap)?.[1] ?? 0)
      const entries = outcome === 'pass' ? /^ok \d+ - (.+)$/gm : /^not ok \d+ - (.+)$/gm
      const fileOnly = [...tap.matchAll(entries)].filter(match => files.includes(match[1]!))
      return total - fileOnly.length
    }
    const baseline = run()
    if (baseline.code !== 0 || baseline.timedOut || testCount(baseline.stdout, 'pass') < 1) {
      return { name, ok: false, detail: 'new tests did not pass on the submitted solution' }
    }
    for (const version of brokenVersions) {
      writeFileSync(join(copy, target), version)
      const result = run()
      if (result.code !== 1 || result.timedOut || testCount(result.stdout, 'fail') < 1) {
        return { name, ok: false, detail: `new tests did not detect broken ${identifier} behavior` }
      }
    }
    return { name, ok: true }
  } finally {
    rmSync(copy, { recursive: true, force: true })
  }
}
