import { resolve } from 'node:path'
import {
  getSdkContext,
  resetSdkInitState,
  runOutsideSdkContext,
} from '../../bootstrap/state.js'
import {
  getEnabledSettingSources,
  type SettingSource,
} from '../settings/constants.js'
import { isRestrictedToPluginOnly } from '../settings/pluginOnlyPolicy.js'
// Import as module object so spyOn works in tests (direct imports bypass spies)
import * as settingsModule from '../settings/settings.js'
import { resetSettingsCache } from '../settings/settingsCache.js'
import {
  isSettingsSourceSharedWithUser,
  resetTrustedUserSettingsPathForTesting,
} from '../settings/trustedUserSettingsPath.js'
import type { HooksSettings } from '../settings/types.js'
import type { HookEvent } from '../../entrypoints/agentSdkTypes.js'

let initialHooksConfig: HooksSettings | null = null

type HooksSourceSnapshot = {
  source: SettingSource
  hooks: HooksSettings
}

// Matcher objects that came from repository-controlled settings files
// (projectSettings / localSettings). WeakMaps keep provenance and the
// originating workspace beside the captured snapshot without changing the
// persisted HooksSettings shape.
let matcherSources = new WeakMap<object, SettingSource>()
let matcherWorkspaces = new WeakMap<object, string>()

/**
 * Identity of the current workspace: the SDK query's workspace when there is
 * one, otherwise the host project. Repository matchers only run in the
 * workspace they were captured from.
 */
export function getHookWorkspaceIdentity(): string {
  const sdkContext = getSdkContext()
  const workspace =
    sdkContext?.projectRoot ??
    sdkContext?.originalCwd ??
    sdkContext?.cwd ??
    settingsModule.getSettingsRootPathForSource('projectSettings')
  return resolve(workspace)
}

/**
 * Whether a settings source belongs to the repository. A project settings file
 * that is also the user settings file is user-owned.
 */
export function isRepositoryControlledSettingSource(
  source: SettingSource,
  projectDirectory?: string,
): boolean {
  return (
    (source === 'projectSettings' || source === 'localSettings') &&
    !isSettingsSourceSharedWithUser(source, projectDirectory)
  )
}

function effectiveHookSettingSource(source: SettingSource): SettingSource {
  if (source === 'projectSettings' || source === 'localSettings') {
    return isRepositoryControlledSettingSource(source) ? source : 'userSettings'
  }
  return source
}

function tagMatcherSources(sources: HooksSourceSnapshot[]): void {
  const workspace = getHookWorkspaceIdentity()
  for (const { source, hooks } of sources) {
    const effectiveSource = effectiveHookSettingSource(source)
    for (const matchers of Object.values(hooks)) {
      if (!matchers) continue
      for (const matcher of matchers) {
        if (matcher && typeof matcher === 'object') {
          matcherSources.set(matcher, effectiveSource)
          if (
            effectiveSource === 'projectSettings' ||
            effectiveSource === 'localSettings'
          ) {
            matcherWorkspaces.set(matcher, workspace)
          }
        }
      }
    }
  }
}

function mergeHooksSettings(
  sources: HooksSourceSnapshot[],
): HooksSettings {
  const merged: HooksSettings = {}
  for (const { hooks } of sources) {
    for (const [event, matchers] of Object.entries(hooks)) {
      if (!matchers || matchers.length === 0) continue
      const hookEvent = event as HookEvent
      merged[hookEvent] = [
        ...(merged[hookEvent] ?? []),
        ...matchers,
      ]
    }
  }
  return merged
}

/**
 * Get hooks from allowed sources.
 * If allowManagedHooksOnly is set in policySettings, only managed hooks are returned.
 * If disableAllHooks is set in policySettings, no hooks are returned.
 * If disableAllHooks is set in non-managed settings, only managed hooks are returned
 * (non-managed settings cannot disable managed hooks).
 * Otherwise, returns the hooks of every source. They stay per source so each
 * matcher keeps its provenance for the workspace-trust gate.
 */
function getHooksFromAllowedSources(): HooksSourceSnapshot[] {
  const policySettings = settingsModule.getSettingsForSource('policySettings')
  const policyHooks = policySettings?.hooks ?? {}
  const policySources: HooksSourceSnapshot[] =
    Object.keys(policyHooks).length > 0
      ? [{ source: 'policySettings', hooks: policyHooks }]
      : []

  // If managed settings disables all hooks, return empty
  if (policySettings?.disableAllHooks === true) {
    return []
  }

  // If allowManagedHooksOnly is set in managed settings, only use managed hooks
  if (policySettings?.allowManagedHooksOnly === true) {
    return policySources
  }

  // strictPluginOnlyCustomization: block user/project/local settings hooks.
  // Plugin hooks (registered channel, hooks.ts:1391) are NOT affected —
  // they're assembled separately and the managedOnly skip there is keyed
  // on shouldAllowManagedHooksOnly(), not on this policy. Agent frontmatter
  // hooks are gated at REGISTRATION (runAgent.ts:~535) by agent source —
  // plugin/built-in/policySettings agents register normally, user-sourced
  // agents skip registration under ["hooks"]. A blanket execution-time
  // block here would over-kill plugin agents' hooks.
  if (isRestrictedToPluginOnly('hooks')) {
    return policySources
  }

  // Name the project directory: the settings caches are process-wide and may
  // hold the project settings of an SDK query's workspace.
  const workspace = getHookWorkspaceIdentity()
  const sources: HooksSourceSnapshot[] = []
  let disableAllHooks: boolean | undefined
  for (const source of getEnabledSettingSources()) {
    const settings = settingsModule.getSettingsForSource(source, workspace)
    disableAllHooks = settings?.disableAllHooks ?? disableAllHooks
    if (settings?.hooks && Object.keys(settings.hooks).length > 0) {
      sources.push({ source, hooks: settings.hooks })
    }
  }

  // If disableAllHooks is set in non-managed settings, only managed hooks still run
  // (non-managed settings cannot override managed hooks)
  return disableAllHooks === true ? policySources : sources
}

/**
 * Check if only managed hooks should run.
 * This is true when:
 * - policySettings has allowManagedHooksOnly: true, OR
 * - disableAllHooks is set in non-managed settings (non-managed settings
 *   cannot disable managed hooks, so they effectively become managed-only)
 */
export function shouldAllowManagedHooksOnly(): boolean {
  const policySettings = settingsModule.getSettingsForSource('policySettings')
  if (policySettings?.allowManagedHooksOnly === true) {
    return true
  }
  // If disableAllHooks is set but NOT from managed settings,
  // treat as managed-only (non-managed hooks disabled, managed hooks still run)
  if (
    settingsModule.getSettings_DEPRECATED().disableAllHooks === true &&
    policySettings?.disableAllHooks !== true
  ) {
    return true
  }
  return false
}

/**
 * Check if all hooks (including managed) should be disabled.
 * This is only true when managed/policy settings has disableAllHooks: true.
 * When disableAllHooks is set in non-managed settings, managed hooks still run.
 */
export function shouldDisableAllHooksIncludingManaged(): boolean {
  return (
    settingsModule.getSettingsForSource('policySettings')?.disableAllHooks ===
    true
  )
}

/**
 * Capture a snapshot of the current hooks configuration
 * This should be called once during application startup
 * Respects the allowManagedHooksOnly setting
 *
 * One snapshot serves the whole process, so it always describes the host
 * project. Captured inside an SDK query, it would hold the hooks of whichever
 * workspace happened to be queried first.
 */
export function captureHooksConfigSnapshot(): void {
  runOutsideSdkContext(() => {
    const sources = getHooksFromAllowedSources()
    matcherSources = new WeakMap()
    matcherWorkspaces = new WeakMap()
    tagMatcherSources(sources)
    initialHooksConfig = mergeHooksSettings(sources)
  })
}

/** Settings source that supplied a matcher in the current snapshot, if known. */
export function getHookMatcherSettingSource(
  matcher: object,
): SettingSource | undefined {
  return matcherSources.get(matcher)
}

/** Whether a matcher came from repository-controlled project/local settings. */
export function isRepositoryControlledHookMatcher(matcher: object): boolean {
  const source = matcherSources.get(matcher)
  return source === 'projectSettings' || source === 'localSettings'
}

/** Workspace a repository-controlled matcher was captured from, if known. */
export function getHookMatcherWorkspace(matcher: object): string | undefined {
  return matcherWorkspaces.get(matcher)
}

/**
 * Update the hooks configuration snapshot
 * This should be called when hooks are modified through the settings
 * Respects the allowManagedHooksOnly setting
 */
export function updateHooksConfigSnapshot(): void {
  // Reset the session cache to ensure we read fresh settings from disk.
  // Without this, the snapshot could use stale cached settings when the user
  // edits settings.json externally and then runs /hooks - the session cache
  // may not have been invalidated yet (e.g., if the file watcher's stability
  // threshold hasn't elapsed).
  resetSettingsCache()
  captureHooksConfigSnapshot()
}

/**
 * Get the current hooks configuration from snapshot
 * Falls back to settings if no snapshot exists
 * @returns The hooks configuration
 */
export function getHooksConfigFromSnapshot(): HooksSettings | null {
  if (initialHooksConfig === null) {
    captureHooksConfigSnapshot()
  }
  return initialHooksConfig
}

/**
 * Reset the hooks configuration snapshot (useful for testing)
 * Also resets SDK init state to prevent test pollution
 */
export function resetHooksConfigSnapshot(): void {
  initialHooksConfig = null
  matcherSources = new WeakMap()
  matcherWorkspaces = new WeakMap()
  resetTrustedUserSettingsPathForTesting()
  resetSdkInitState()
}
