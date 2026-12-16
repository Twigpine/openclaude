import { statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { toCanonicalEnvName } from '../../src/utils/envRebrand.js'
import { collectProviderSecretEnvVars } from '../../src/utils/redaction.js'
import type { BenchTask, Condition, RunSpec } from './types.js'

export type InvocationOptions = {
  /** Executable and leading arguments, e.g. ["node", "/repo/bin/openclaude"]. */
  agentCommand: string[]
  maxTurns: number
  perRunUsd: number
  permissionMode: string
  model?: string
  /** Absolute path forwarded as --provider-env-file; never read by the harness except for redaction. */
  providerEnvFile?: string
  /** Exact-model prices (USD per million tokens) forwarded through --settings. */
  modelPricing?: Record<string, unknown>
}

export type RunPaths = {
  runDir: string
  workDir: string
  /** Present only for memory-on conditions. */
  memoryDir?: string
  configDir: string
  homeDir: string
  tmpDir: string
  settingsPath: string
  featureFlagsPath: string
  gitConfigPath: string
  checkDir: string
}

/**
 * Sandbox layout for one run. Every path sits under a neutral per-run
 * directory so the agent cannot read the task or condition from it.
 */
export function runPaths(runRoot: string, spec: RunSpec, task: BenchTask): RunPaths {
  const runDir = join(runRoot, spec.opaqueId)
  return {
    runDir,
    workDir: join(runDir, task.project),
    memoryDir: spec.condition === 'off' ? undefined : join(runDir, 'memory'),
    configDir: join(runDir, 'config'),
    homeDir: join(runDir, 'home'),
    tmpDir: join(runDir, 'tmp'),
    settingsPath: join(runDir, 'settings.json'),
    featureFlagsPath: join(runDir, 'feature-flags.json'),
    gitConfigPath: join(runDir, 'home', '.gitconfig'),
    checkDir: join(runDir, 'check'),
  }
}

/**
 * Settings passed with --settings (the trusted flag source). They pin the
 * shipped memory-write default and keep skills from other harnesses out.
 */
export function benchSettings(options: InvocationOptions): Record<string, unknown> {
  return {
    // Shipped default, stated explicitly: memory writes need approval, so the
    // agent only reads the seeded memory and background extraction stays off.
    memory: { requireApprovalBeforeWrite: true },
    // ~/.agents/skills and ~/.claude/skills would add user-specific skills.
    agentsSkillsEnabled: false,
    claudeCodeSkillsEnabled: false,
    ...(options.modelPricing ? { modelPricing: options.modelPricing } : {}),
  }
}

/** CLI arguments; identical across conditions apart from sandbox paths. */
export function buildAgentArgs(
  task: BenchTask,
  options: InvocationOptions,
  paths: RunPaths,
): string[] {
  const args = [
    ...options.agentCommand.slice(1),
    '-p',
    task.prompt,
    '--output-format',
    'json',
    '--max-turns',
    String(options.maxTurns),
    '--max-budget-usd',
    String(options.perRunUsd),
    '--permission-mode',
    options.permissionMode,
    '--settings',
    paths.settingsPath,
  ]
  if (options.model) args.push('--model', options.model)
  if (options.providerEnvFile) args.push('--provider-env-file', options.providerEnvFile)
  return args
}

/**
 * Canonical OPENCLAUDE_* names the harness controls. Inherited values under
 * these names (or their legacy CLAUDE_* aliases) are removed before the
 * harness sets its own, so a parent session or shell profile cannot point a
 * run at real memory, real config or another session.
 */
const CONTROLLED_CANONICAL = new Set([
  'OPENCLAUDE_CONFIG_DIR',
  'OPENCLAUDE_DISABLE_AUTO_MEMORY',
  'OPENCLAUDE_COWORK_MEMORY_PATH_OVERRIDE',
  'OPENCLAUDE_COWORK_MEMORY_EXTRA_GUIDELINES',
  'OPENCLAUDE_REMOTE',
  'OPENCLAUDE_REMOTE_MEMORY_DIR',
  'OPENCLAUDE_SIMPLE',
  'OPENCLAUDE_FEATURE_FLAGS_FILE',
  'OPENCLAUDE_IS_COWORK',
  'OPENCLAUDE_ENTRYPOINT',
  'OPENCLAUDE_SESSION_ID',
  'OPENCLAUDE_PARENT_SESSION_ID',
  'OPENCLAUDE_REMOTE_SESSION_ID',
  'OPENCLAUDE_MESSAGING_SOCKET',
  'OPENCLAUDE_SSE_PORT',
  'OPENCLAUDE_PROVIDER_PROFILE_ENV_APPLIED',
  'OPENCLAUDE_PROVIDER_PROFILE_ENV_APPLIED_ID',
  'OPENCLAUDE_MAX_TURNS',
  'OPENCLAUDE_HEAP_RELAUNCHED',
  'OPENCLAUDE_TMPDIR',
])

const XDG_HOME_VARS = ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME']

/**
 * Whether an inherited variable is dropped. Every GIT_* variable goes: names
 * such as GIT_DIR or GIT_WORK_TREE, and runtime config passed through
 * GIT_CONFIG_COUNT/KEY/VALUE or GIT_CONFIG_PARAMETERS (e.g. core.worktree),
 * could point the agent's git commands at a repository outside the sandbox;
 * the harness sets the git variables a run needs itself. The XDG home
 * directories go with the real HOME. OPENCLAUDE_* names are dropped only when
 * the harness controls them. CLAUDE* names are kept only when they are
 * OpenClaude legacy aliases (e.g. CLAUDE_CODE_USE_OPENAI); anything else
 * belongs to another agent harness, such as the session that launched the
 * benchmark, and may carry its session ids or tokens. Names match in any
 * letter case, so a variant such as Git_Dir goes too.
 */
export function isRemovedInheritedVar(name: string): boolean {
  const upper = name.toUpperCase()
  if (upper === 'AI_AGENT' || upper.startsWith('GIT_')) return true
  if (XDG_HOME_VARS.includes(upper)) return true
  if (upper.startsWith('OPENCLAUDE_')) return CONTROLLED_CANONICAL.has(upper)
  if (upper === 'CLAUDECODE' || upper.startsWith('CLAUDE_')) {
    const canonical = toCanonicalEnvName(upper)
    return canonical === undefined || CONTROLLED_CANONICAL.has(canonical)
  }
  return false
}

export type AgentEnv = {
  env: Record<string, string>
  /** Variables the harness sets, with their (non-secret) values. */
  set: Record<string, string>
  /** Inherited variables removed before the run (names only). */
  removed: string[]
  /** Inherited variables passed through unchanged (names only). */
  inherited: string[]
}

export function buildAgentEnv(
  baseEnv: Record<string, string | undefined>,
  condition: Condition,
  options: InvocationOptions,
  paths: RunPaths,
): AgentEnv {
  const set: Record<string, string> = {
    OPENCLAUDE_CONFIG_DIR: paths.configDir,
    OPENCLAUDE_FEATURE_FLAGS_FILE: paths.featureFlagsPath,
    HOME: paths.homeDir,
    TMPDIR: paths.tmpDir,
    TMP: paths.tmpDir,
    TEMP: paths.tmpDir,
    GIT_CONFIG_GLOBAL: paths.gitConfigPath,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: paths.runDir,
    GIT_TERMINAL_PROMPT: '0',
    DISABLE_AUTOUPDATER: '1',
    NO_COLOR: '1',
  }
  if (condition === 'off') {
    set.OPENCLAUDE_DISABLE_AUTO_MEMORY = '1'
  } else {
    if (!paths.memoryDir) throw new Error(`memory directory missing for ${condition}`)
    // Explicit opt-in: -p sessions default auto-memory off.
    set.OPENCLAUDE_DISABLE_AUTO_MEMORY = '0'
    set.OPENCLAUDE_COWORK_MEMORY_PATH_OVERRIDE = paths.memoryDir
  }
  const env: Record<string, string> = {}
  const removed: string[] = []
  for (const [name, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (isRemovedInheritedVar(name)) {
      removed.push(name)
      continue
    }
    env[name] = value
  }
  const inherited = Object.keys(env)
    .filter(name => !(name in set))
    .sort()
  return { env: { ...env, ...set }, set, removed: removed.sort(), inherited }
}

/** Quote an argument for display in a POSIX shell. */
export function shellQuote(value: string): string {
  return /^~?[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

/** Split a command string such as `node bin/openclaude` (quotes allowed). */
export function splitCommand(command: string): string[] {
  const parts: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let started = false
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = null
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      started = true
    } else if (/\s/.test(char)) {
      if (started) {
        parts.push(current)
        current = ''
        started = false
      }
    } else {
      current += char
      started = true
    }
  }
  if (quote) throw new Error('Unterminated quote in agent command')
  if (started) parts.push(current)
  if (parts.length === 0) throw new Error('Agent command is empty')
  return parts
}

function isRegularFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false
}

/**
 * Runs start in the fixture directory, so the command's two path positions
 * are made absolute when they name an existing file relative to the launch
 * directory: the executable when it contains a slash (`./bin/agent`), and the
 * script right after it (`scripts/agent.ts`, `./agent.js`, a bare
 * `agent.js`). A bare executable stays a name on PATH (`node`, `bun`). Every
 * other argument is passed as given, even when a file of that name exists:
 * in `node wrapper.js --profile prod`, `prod` stays `prod`.
 */
export function resolveAgentCommand(
  parts: readonly string[],
  cwd: string,
  exists: (path: string) => boolean = isRegularFile,
): string[] {
  return parts.map((part, index) => {
    const pathPosition = index === 0 ? part.includes('/') : index === 1
    if (!pathPosition || isAbsolute(part) || part.startsWith('-')) return part
    const resolved = resolve(cwd, part)
    return exists(resolved) ? resolved : part
  })
}

/** Non-secret settings that choose the provider, endpoint, region or model. */
const PROVIDER_SETTING_PATTERN =
  /^(OPENCLAUDE|CLAUDE_CODE)_USE_[A-Z0-9_]+$|_(BASE_URL|API_BASE|MODEL|REGION|PROJECT_ID|ENDPOINT)$/

/** Names of provider credentials and provider settings present in `env`. */
export function providerVariableNames(env: Record<string, string | undefined>): string[] {
  const known = new Set(collectProviderSecretEnvVars())
  return Object.keys(env)
    .filter(name => env[name] && (known.has(name) || PROVIDER_SETTING_PATTERN.test(name)))
    .sort()
}
