import { isSameRealPath } from '../path.js'
import type { SettingSource } from './constants.js'
// Import as module object so spyOn works in tests (direct imports bypass spies)
import * as settingsModule from './settings.js'

/**
 * Identity of the user settings file captured before repository-controlled
 * environment values are applied. Used by the shared-user-settings exception
 * so project/local settings cannot forge that identity by redirecting the
 * config home (HOME, USERPROFILE, OPENCLAUDE_CONFIG_DIR) into the repository.
 *
 * Only managedEnv.ts moves the pin, together with the environment it belongs
 * to. Settings reloads must keep it: a hooks-only edit does not re-apply the
 * environment, so nothing would pin the path again.
 */
let pinnedUserSettingsPath: string | undefined

export function pinTrustedUserSettingsPath(path: string | undefined): void {
  pinnedUserSettingsPath = path
}

export function getTrustedUserSettingsPath(): string | undefined {
  return pinnedUserSettingsPath
}

export function resetTrustedUserSettingsPathForTesting(): void {
  pinnedUserSettingsPath = undefined
}

/**
 * In the home directory, project settings resolve to the same
 * `~/.openclaude/settings.json` file as user settings. That shared file is
 * user-owned, so its hooks and helpers do not require project trust.
 */
export function isSettingsSourceSharedWithUser(
  source: SettingSource,
  projectDirectory?: string,
): boolean {
  if (source !== 'projectSettings' && source !== 'localSettings') return false
  const sourcePath = settingsModule.getSettingsFilePathForSource(
    source,
    projectDirectory,
  )
  const userPath =
    pinnedUserSettingsPath ??
    settingsModule.getSettingsFilePathForSource('userSettings')
  return (
    sourcePath !== undefined &&
    userPath !== undefined &&
    isSameRealPath(sourcePath, userPath)
  )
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
