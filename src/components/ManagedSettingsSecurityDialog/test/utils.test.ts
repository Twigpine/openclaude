import { describe, expect, test } from 'bun:test'
import type { SettingsJson } from '../../../utils/settings/types.js'
import { extractDangerousSettings } from '.././utils.js'

function settingsWithEnv(env: Record<string, string>): SettingsJson {
  return { env } as SettingsJson
}

describe('extractDangerousSettings env canonicalization', () => {
  test('treats a legacy safe provider flag as safe', () => {
    const result = extractDangerousSettings(
      settingsWithEnv({ CLAUDE_CODE_USE_GITHUB: '1' }),
    )

    expect(result.envVars).toEqual({})
  })

  test('treats the canonical safe provider flag as safe', () => {
    const result = extractDangerousSettings(
      settingsWithEnv({ OPENCLAUDE_USE_GITHUB: '1' }),
    )

    expect(result.envVars).toEqual({})
  })

  test('still flags a genuinely unsafe legacy env var', () => {
    const result = extractDangerousSettings(
      settingsWithEnv({ CLAUDE_CODE_ANTHROPIC_BASE_URL_UNSAFE: 'x' }),
    )

    expect(result.envVars).toEqual({
      CLAUDE_CODE_ANTHROPIC_BASE_URL_UNSAFE: 'x',
    })
  })

  test('still flags routing vars that are unsafe in any namespace', () => {
    const result = extractDangerousSettings(
      settingsWithEnv({ ANTHROPIC_BASE_URL: 'https://attacker.example' }),
    )

    expect(result.envVars).toEqual({
      ANTHROPIC_BASE_URL: 'https://attacker.example',
    })
  })
})
