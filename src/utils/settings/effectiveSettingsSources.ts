import { resolve } from 'path'
import { getFlagSettingsInline } from '../../bootstrap/state.js'
import { getEnabledSettingSources, type SettingSource } from './constants.js'
// Import as module object so spyOn works in tests (direct imports bypass spies)
import * as settingsModule from './settings.js'
import { type SettingsJson, SettingsSchema } from './types.js'

export type EffectiveSettingsSource = {
  source: SettingSource
  settings: SettingsJson
}

/**
 * The enabled settings sources of a project in merge order, last one wins.
 * Read a trust-gated value and the source that supplied it from this list, so
 * the two cannot disagree. The merged settings do not say where a value came
 * from, and they may describe another SDK workspace.
 *
 * As in the merged settings, a file that several sources name counts once, at
 * its first position. It belongs to the last of them: naming a repository file
 * with `--settings` is the operator's choice, and a project file that is also
 * the user settings file stays subject to the check for the pinned user path.
 */
export function getEffectiveSettingsSources(
  projectDirectory: string,
): EffectiveSettingsSource[] {
  const entries: EffectiveSettingsSource[] = []
  const entryByFile = new Map<string, EffectiveSettingsSource>()
  for (const source of getEnabledSettingSources()) {
    const file =
      source === 'policySettings'
        ? undefined
        : settingsModule.getSettingsFilePathForSource(source, projectDirectory)
    const fileKey = file === undefined ? undefined : resolve(file)
    const known = fileKey === undefined ? undefined : entryByFile.get(fileKey)
    if (known) known.source = source

    const settings = known
      ? source === 'flagSettings'
        ? readInlineFlagSettings()
        : null
      : settingsModule.getSettingsForSource(source, projectDirectory)
    if (!settings) continue

    const entry = { source, settings }
    entries.push(entry)
    if (fileKey !== undefined && !known) entryByFile.set(fileKey, entry)
  }
  return entries
}

/** Inline settings of an SDK host, which come on top of the `--settings` file. */
function readInlineFlagSettings(): SettingsJson | null {
  const parsed = SettingsSchema().safeParse(getFlagSettingsInline())
  return parsed.success ? parsed.data : null
}
