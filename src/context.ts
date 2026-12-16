import { feature } from 'bun:bundle'
import memoize from 'lodash-es/memoize.js'
import {
  getAdditionalDirectoriesForClaudeMd,
  setCachedClaudeMdContent,
} from './bootstrap/state.js'
import { getLocalISODate } from './constants/common.js'
import {
  filterInjectedMemoryFiles,
  getClaudeMds,
  getMemoryFiles,
} from './utils/claudemd.js'
import { logForDiagnosticsNoPII } from './utils/diagLogs.js'
import { isBareMode, isEnvTruthy } from './utils/envUtils.js'
import { execFileNoThrow } from './utils/execFileNoThrow.js'
import { getBranch, getDefaultBranch, getIsGit, gitExe } from './utils/git.js'
import { shouldIncludeGitInstructions } from './utils/gitSettings.js'
import { logError } from './utils/log.js'
import { getCwd } from './utils/cwd.js'
import type { RepoMapResult } from './context/repoMap/index.js'

const MAX_STATUS_CHARS = 2000
const REPO_MAP_CONTEXT_TIMEOUT_MS = 5000
const REPO_MAP_TIMEOUT = Symbol('repo_map_timeout')
const REPO_MAP_CANCELLED = Symbol('repo_map_cancelled')

type RepoMapBuildFn = (options: {
  root: string
  maxTokens: number
  shouldContinue?: () => void
}) => Promise<RepoMapResult>

export async function runRepoMapBuildWithTimeout({
  buildRepoMap,
  root,
  maxTokens,
  timeoutMs,
}: {
  buildRepoMap: RepoMapBuildFn
  root: string
  maxTokens: number
  timeoutMs: number
}): Promise<{ result: RepoMapResult | null; timedOut: boolean }> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const result = await Promise.race([
    buildRepoMap({
      root,
      maxTokens,
      shouldContinue: () => {
        if (timedOut) throw REPO_MAP_CANCELLED
      },
    }).catch(err => {
      if (err === REPO_MAP_CANCELLED) return REPO_MAP_TIMEOUT
      throw err
    }),
    new Promise<typeof REPO_MAP_TIMEOUT>(resolve => {
      timeout = setTimeout(
        () => {
          timedOut = true
          resolve(REPO_MAP_TIMEOUT)
        },
        timeoutMs,
      )
    }),
  ]).finally(() => {
    if (timeout) clearTimeout(timeout)
  }) as RepoMapResult | typeof REPO_MAP_TIMEOUT

  if (result === REPO_MAP_TIMEOUT) {
    return { result: null, timedOut: true }
  }
  return { result, timedOut: false }
}

// System prompt injection for cache breaking (internal-only, ephemeral debugging state)
let systemPromptInjection: string | null = null

export function getSystemPromptInjection(): string | null {
  return systemPromptInjection
}

export function setSystemPromptInjection(value: string | null): void {
  systemPromptInjection = value
  // Clear context caches immediately when injection changes
  getUserContext.cache.clear?.()
  getSystemContext.cache.clear?.()
  getRepoMapContext.cache.clear?.()
}

export const getGitStatus = memoize(async (): Promise<string | null> => {
  if (process.env.NODE_ENV === 'test') {
    // Avoid cycles in tests
    return null
  }

  const startTime = Date.now()
  logForDiagnosticsNoPII('info', 'git_status_started')

  const isGitStart = Date.now()
  const isGit = await getIsGit()
  logForDiagnosticsNoPII('info', 'git_is_git_check_completed', {
    duration_ms: Date.now() - isGitStart,
    is_git: isGit,
  })

  if (!isGit) {
    logForDiagnosticsNoPII('info', 'git_status_skipped_not_git', {
      duration_ms: Date.now() - startTime,
    })
    return null
  }

  try {
    const gitCmdsStart = Date.now()
    const [branch, mainBranch, status, log, userName] = await Promise.all([
      getBranch(),
      getDefaultBranch(),
      execFileNoThrow(gitExe(), ['--no-optional-locks', 'status', '--short'], {
        preserveOutputOnError: false,
      }).then(({ stdout }) => stdout.trim()),
      execFileNoThrow(
        gitExe(),
        ['--no-optional-locks', 'log', '--oneline', '-n', '5'],
        {
          preserveOutputOnError: false,
        },
      ).then(({ stdout }) => stdout.trim()),
      execFileNoThrow(gitExe(), ['config', 'user.name'], {
        preserveOutputOnError: false,
      }).then(({ stdout }) => stdout.trim()),
    ])

    logForDiagnosticsNoPII('info', 'git_commands_completed', {
      duration_ms: Date.now() - gitCmdsStart,
      status_length: status.length,
    })

    // Check if status exceeds character limit
    const truncatedStatus =
      status.length > MAX_STATUS_CHARS
        ? status.substring(0, MAX_STATUS_CHARS) +
          '\n... (truncated because it exceeds 2k characters. If you need more information, run "git status" using BashTool)'
        : status

    logForDiagnosticsNoPII('info', 'git_status_completed', {
      duration_ms: Date.now() - startTime,
      truncated: status.length > MAX_STATUS_CHARS,
    })

    return [
      `This is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.`,
      `Current branch: ${branch}`,
      `Main branch (you will usually use this for PRs): ${mainBranch}`,
      ...(userName ? [`Git user: ${userName}`] : []),
      `Status:\n${truncatedStatus || '(clean)'}`,
      `Recent commits:\n${log}`,
    ].join('\n\n')
  } catch (error) {
    logForDiagnosticsNoPII('error', 'git_status_failed', {
      duration_ms: Date.now() - startTime,
    })
    logError(error)
    return null
  }
})

export const getRepoMapContext = memoize(
  async (): Promise<string | null> => {
    // Enable via compile-time feature flag OR runtime env var.
    // The runtime env var lets users enable auto-injection without rebuilding.
    const runtimeEnabled = isEnvTruthy(process.env.REPO_MAP)
    if (!feature('REPO_MAP') && !runtimeEnabled) return null
    if (isBareMode()) return null
    if (isEnvTruthy(process.env.OPENCLAUDE_REMOTE)) return null

    try {
      const startTime = Date.now()
      logForDiagnosticsNoPII('info', 'repo_map_started')
      const { buildRepoMap } = await import('./context/repoMap/index.js')
      const { result, timedOut } = await runRepoMapBuildWithTimeout({
        buildRepoMap,
        root: getCwd(),
        maxTokens: 1024,
        timeoutMs: REPO_MAP_CONTEXT_TIMEOUT_MS,
      })
      if (timedOut) {
        logForDiagnosticsNoPII('warn', 'repo_map_timeout', {
          duration_ms: Date.now() - startTime,
        })
        getRepoMapContext.cache.clear?.()
        getSystemContext.cache.clear?.()
        return null
      }
      if (result === null) return null
      if (!result.map || result.map.length === 0) {
        return null
      }
      logForDiagnosticsNoPII('info', 'repo_map_completed', {
        duration_ms: Date.now() - startTime,
        token_count: result.tokenCount,
        file_count: result.fileCount,
        cache_hit: result.cacheHit,
      })
      return `This is a structural map of the repository, ranked by importance. Use it to understand the codebase architecture.\n\n${result.map}`
    } catch (err) {
      logForDiagnosticsNoPII('warn', 'repo_map_failed', {
        error: String(err),
      })
      getRepoMapContext.cache.clear?.()
      getSystemContext.cache.clear?.()
      return null
    }
  },
)

/**
 * This context is prepended to each conversation, and cached for the duration of the conversation.
 */
export const getSystemContext = memoize(
  async (): Promise<{
    [k: string]: string
  }> => {
    const startTime = Date.now()
    logForDiagnosticsNoPII('info', 'system_context_started')

    const gitStatusPromise =
      isEnvTruthy(process.env.OPENCLAUDE_REMOTE) ||
      !shouldIncludeGitInstructions()
        ? Promise.resolve(null)
        : getGitStatus()

    const [gitStatus, repoMap] = await Promise.all([
      gitStatusPromise,
      getRepoMapContext(),
    ])

    // Include system prompt injection if set (for cache breaking, internal-only)
    const injection = feature('BREAK_CACHE_COMMAND')
      ? getSystemPromptInjection()
      : null

    logForDiagnosticsNoPII('info', 'system_context_completed', {
      duration_ms: Date.now() - startTime,
      has_git_status: gitStatus !== null,
      has_repo_map: repoMap !== null,
      has_injection: injection !== null,
    })

    return {
      ...(gitStatus && { gitStatus }),
      ...(repoMap && { repoMap }),
      ...(feature('BREAK_CACHE_COMMAND') && injection
        ? {
            cacheBreaker: `[CACHE_BREAKER: ${injection}]`,
          }
        : {}),
    }
  },
)

/**
 * This context is prepended to each conversation, and cached for the duration of the conversation.
 */
export const getUserContext = memoize(
  async (): Promise<{
    [k: string]: string
  }> => {
    const startTime = Date.now()
    logForDiagnosticsNoPII('info', 'user_context_started')

    // OPENCLAUDE_DISABLE_CLAUDE_MDS: hard off, always.
    // --bare: skip auto-discovery (cwd walk), BUT honor explicit --add-dir.
    // --bare means "skip what I didn't ask for", not "ignore what I asked for".
    const shouldDisableClaudeMd =
      isEnvTruthy(process.env.OPENCLAUDE_DISABLE_CLAUDE_MDS) ||
      (isBareMode() && getAdditionalDirectoriesForClaudeMd().length === 0)
    // Await the async I/O (readFile/readdir directory walk) so the event
    // loop yields naturally at the first fs.readFile.
    const claudeMd = shouldDisableClaudeMd
      ? null
      : await getClaudeMds(filterInjectedMemoryFiles(await getMemoryFiles()))
    // Cache for the auto-mode classifier (yoloClassifier.ts reads this
    // instead of importing claudemd.ts directly, which would create a
    // cycle through permissions/filesystem → permissions → yoloClassifier).
    setCachedClaudeMdContent(claudeMd || null)

    logForDiagnosticsNoPII('info', 'user_context_completed', {
      duration_ms: Date.now() - startTime,
      claudemd_length: claudeMd?.length ?? 0,
      claudemd_disabled: Boolean(shouldDisableClaudeMd),
    })

    return {
      ...(claudeMd && { claudeMd }),
      currentDate: `Today's date is ${getLocalISODate()}.`,
    }
  },
)
