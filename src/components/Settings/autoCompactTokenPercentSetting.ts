import {
  AUTO_COMPACT_TOKEN_PERCENT_PRESETS,
  normalizeAutoCompactTokenPercent,
  parseAutoCompactPctEnvOverride,
} from '../../utils/autoCompactTokenPercent.js'
import type { GlobalConfig } from '../../utils/config.js'

export type AutoCompactTokenPercentSetting = {
  id: 'autoCompactTokenPercent'
  label: 'Token-percent compaction'
  value: string
  options: string[]
  type: 'enum'
  onChange(value: string): void
}

type AutoCompactTokenPercentSettingDependencies = {
  saveGlobalConfig(
    updater: (currentConfig: GlobalConfig) => GlobalConfig,
  ): void
  getGlobalConfig(): GlobalConfig
  setGlobalConfig(config: GlobalConfig): void
  logChange(percent: number | undefined): void
}

/**
 * Label for the inherited option. It is not "off": with no saved percentage,
 * OPENCLAUDE_AUTOCOMPACT_PCT_OVERRIDE (shown when active) and then the normal
 * threshold apply.
 */
function formatAutoCompactTokenPercentDefaultOption(
  envValue: string | undefined,
): string {
  const envPercent = parseAutoCompactPctEnvOverride(envValue)
  return envPercent === undefined
    ? 'Default / use environment'
    : `Default / use environment (${envPercent}%)`
}

/** Build the interactive `/config` setting and its persistence callback. */
export function createAutoCompactTokenPercentSetting(
  globalConfig: GlobalConfig,
  envValue: string | undefined,
  dependencies: AutoCompactTokenPercentSettingDependencies,
): AutoCompactTokenPercentSetting {
  const defaultOption = formatAutoCompactTokenPercentDefaultOption(envValue)
  const savedPercent = normalizeAutoCompactTokenPercent(
    globalConfig.autoCompactTokenPercent,
  )
  // Show what actually runs: an invalid hand-edited value is ignored, so it
  // displays as the default. A valid non-preset value round-trips.
  const value = savedPercent === undefined ? defaultOption : `${savedPercent}%`

  return {
    id: 'autoCompactTokenPercent',
    label: 'Token-percent compaction',
    value,
    options: [
      ...new Set([
        defaultOption,
        ...AUTO_COMPACT_TOKEN_PERCENT_PRESETS.map(percent => `${percent}%`),
        value,
      ]),
    ],
    type: 'enum',
    onChange(option: string) {
      let autoCompactTokenPercent: number | undefined
      if (option !== defaultOption) {
        autoCompactTokenPercent = normalizeAutoCompactTokenPercent(option)
        // Reject an invalid selection without overwriting a valid setting.
        if (autoCompactTokenPercent === undefined) return
      }
      dependencies.saveGlobalConfig(current => ({
        ...current,
        autoCompactTokenPercent,
      }))
      dependencies.setGlobalConfig({
        ...dependencies.getGlobalConfig(),
        autoCompactTokenPercent,
      })
      dependencies.logChange(autoCompactTokenPercent)
    },
  }
}
