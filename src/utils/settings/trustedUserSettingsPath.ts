/**
 * Identity of the user settings file captured before repository-controlled
 * environment values are applied. Used by the shared-user-settings exception
 * so project/local settings cannot forge that identity by redirecting the
 * config home (HOME, USERPROFILE, OPENCLAUDE_CONFIG_DIR) into the repository.
 *
 * Reset whenever the settings cache is invalidated or the hooks snapshot is
 * reset (including test fixtures that change the config home).
 */
let pinnedUserSettingsPath: string | undefined

export function pinTrustedUserSettingsPath(path: string | undefined): void {
  pinnedUserSettingsPath = path
}

export function getTrustedUserSettingsPath(): string | undefined {
  return pinnedUserSettingsPath
}

export function resetTrustedUserSettingsPath(): void {
  pinnedUserSettingsPath = undefined
}
