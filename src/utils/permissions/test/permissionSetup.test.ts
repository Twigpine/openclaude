import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { snapshotEnv } from '../../../test/envSnapshot.js'

import {
  applyPermissionModeChange,
  applyPermissionUpdatesToLiveContext,
  getDangerousPermissionModeTransitionError,
  getEffectiveDefaultPermissionModeFromSettingsSources,
  stripDangerousPermissionsForAutoMode,
} from '../permissionSetup.js'
import { getEmptyToolPermissionContext } from '../../../Tool.js'
import { requestPermissionModeChange } from '../permissionModeChange.js'
import { resetSafetyLevelCache } from '../safetyLevel.js'

describe('getEffectiveDefaultPermissionModeFromSettingsSources', () => {
  test('ignores dangerous default modes from shared project settings', () => {
    const mode = getEffectiveDefaultPermissionModeFromSettingsSources([
      {
        source: 'projectSettings',
        settings: {
          permissions: {
            defaultMode: 'fullAccess',
          },
        },
      },
    ])

    expect(mode).toBeUndefined()
  })

  test('only trusted settings can select auto mode by default', () => {
    const settings = { permissions: { defaultMode: 'auto' as const } }
    const projectMode = getEffectiveDefaultPermissionModeFromSettingsSources([
      { source: 'projectSettings', settings },
    ])
    const userMode = getEffectiveDefaultPermissionModeFromSettingsSources([
      { source: 'userSettings', settings },
    ])

    expect(projectMode).toBeUndefined()
    expect(userMode).toBe('auto')
  })

  test('still honors dangerous default modes from trusted sources', () => {
    const mode = getEffectiveDefaultPermissionModeFromSettingsSources([
      {
        source: 'projectSettings',
        settings: {
          permissions: {
            defaultMode: 'fullAccess',
          },
        },
      },
      {
        source: 'localSettings',
        settings: {
          permissions: {
            defaultMode: 'fullAccess',
          },
        },
      },
    ])

    expect(mode).toBe('fullAccess')
  })

  test('preserves non-dangerous project default modes', () => {
    const mode = getEffectiveDefaultPermissionModeFromSettingsSources([
      {
        source: 'projectSettings',
        settings: {
          permissions: {
            defaultMode: 'plan',
          },
        },
      },
    ])

    expect(mode).toBe('plan')
  })
})

describe('getDangerousPermissionModeTransitionError', () => {
  test('rejects remote dangerous-mode activation until the user confirms locally', async () => {
    const error = await getDangerousPermissionModeTransitionError({
      mode: 'fullAccess',
      toolPermissionContext: {
        isBypassPermissionsModeAvailable: true,
      },
      deps: {
        getStartupDangerousPermissionPromptState: () => ({
          mode: 'fullAccess',
          shouldShow: true,
        }),
        shouldDisableBypassPermissions: async () => false,
      },
    })

    expect(error).toBe(
      'Cannot set permission mode to fullAccess until the user explicitly confirms Full Access in a local interactive session',
    )
  })

  test('uses the authoritative org gate for later dangerous-mode entry', async () => {
    const error = await getDangerousPermissionModeTransitionError({
      mode: 'bypassPermissions',
      toolPermissionContext: {
        isBypassPermissionsModeAvailable: true,
      },
      deps: {
        getStartupDangerousPermissionPromptState: () => ({
          mode: 'bypassPermissions',
          shouldShow: false,
        }),
        shouldDisableBypassPermissions: async () => true,
      },
    })

    expect(error).toBe(
      'Cannot set permission mode to bypassPermissions because it is disabled by your organization policy',
    )
  })

  test('can skip the local prompt check for trusted delegated transitions', async () => {
    const error = await getDangerousPermissionModeTransitionError({
      mode: 'fullAccess',
      toolPermissionContext: {
        isBypassPermissionsModeAvailable: true,
      },
      requireLocalConfirmation: false,
      deps: {
        getStartupDangerousPermissionPromptState: () => ({
          shouldShow: true,
          mode: 'fullAccess',
        }),
        shouldDisableBypassPermissions: async () => false,
      },
    })

    expect(error).toBeUndefined()
  })

  test('allows local session unlocks from the permissions UI', async () => {
    const error = await getDangerousPermissionModeTransitionError({
      mode: 'fullAccess',
      toolPermissionContext: {
        isBypassPermissionsModeAvailable: false,
      },
      allowSessionBypassPermissionsModeEnable: true,
      requireLocalConfirmation: false,
      deps: {
        getStartupDangerousPermissionPromptState: () => ({
          shouldShow: true,
          mode: 'fullAccess',
        }),
        shouldDisableBypassPermissions: async () => false,
      },
    })

    expect(error).toBeUndefined()
  })
})

describe('applyPermissionUpdatesToLiveContext', () => {
  test('routes setMode updates through the live transition flow', () => {
    const updated = applyPermissionUpdatesToLiveContext(
      {
        mode: 'plan',
        prePlanMode: 'acceptEdits',
      } as never,
      [{ type: 'setMode', mode: 'default', destination: 'session' }],
    )

    expect(updated.mode).toBe('default')
    expect(updated.prePlanMode).toBeUndefined()
  })
})

describe('applyPermissionModeChange', () => {
  test('marks dangerous modes as available once they are enabled in-session', () => {
    const updated = applyPermissionModeChange(
      {
        ...getEmptyToolPermissionContext(),
        isBypassPermissionsModeAvailable: false,
      },
      'fullAccess',
    )

    expect(updated.mode).toBe('fullAccess')
    expect(updated.isBypassPermissionsModeAvailable).toBe(true)
  })
})

describe('requestPermissionModeChange', () => {
  test('applies the mode change when validation passes', async () => {
    let applied = false

    const result = await requestPermissionModeChange({
      mode: 'default',
      toolPermissionContext: {
        isBypassPermissionsModeAvailable: true,
      },
      onApply: () => {
        applied = true
      },
      deps: {
        getPermissionModeChangeRequestDecision: async () => ({
          status: 'apply',
        }),
      },
    })

    expect(result).toEqual({ status: 'applied' })
    expect(applied).toBe(true)
  })

  test('reports blocked transitions', async () => {
    const errors: string[] = []

    const result = await requestPermissionModeChange({
      mode: 'fullAccess',
      toolPermissionContext: {
        isBypassPermissionsModeAvailable: false,
      },
      onApply: () => {
        throw new Error('should not apply')
      },
      onBlocked: error => {
        errors.push(error)
      },
      deps: {
        getPermissionModeChangeRequestDecision: async () => ({
          status: 'blocked',
          error: 'blocked by policy',
        }),
      },
    })

    expect(result).toEqual({
      status: 'blocked',
      error: 'blocked by policy',
    })
    expect(errors).toEqual(['blocked by policy'])
  })

  test('requires a confirmation handler for dangerous-mode prompts', async () => {
    const result = await requestPermissionModeChange({
      mode: 'fullAccess',
      toolPermissionContext: {
        isBypassPermissionsModeAvailable: true,
      },
      onApply: () => {
        throw new Error('should not apply')
      },
      deps: {
        getPermissionModeChangeRequestDecision: async () => ({
          status: 'confirm',
          mode: 'fullAccess',
        }),
      },
    })

    expect(result).toEqual({
      status: 'blocked',
      error:
        'Cannot set permission mode to fullAccess without a dangerous-mode confirmation handler',
    })
  })

  test('continues through confirmation and applies after acceptance', async () => {
    let applied = 0
    let callCount = 0

    const result = await requestPermissionModeChange({
      mode: 'fullAccess',
      toolPermissionContext: {
        isBypassPermissionsModeAvailable: true,
      },
      onApply: () => {
        applied += 1
      },
      onConfirmDangerousMode: (_mode, onConfirm) => {
        onConfirm()
      },
      deps: {
        getPermissionModeChangeRequestDecision: async ({
          skipDangerousModePrompt,
        }) => {
          callCount += 1
          if (!skipDangerousModePrompt) {
            return {
              status: 'confirm',
              mode: 'fullAccess',
            }
          }

          return { status: 'apply' }
        },
      },
    })

    await new Promise(resolve => setTimeout(resolve, 0))

    expect(result).toEqual({
      status: 'confirm-pending',
      mode: 'fullAccess',
    })
    expect(callCount).toBe(2)
    expect(applied).toBe(1)
  })
})

describe('stripDangerousPermissionsForAutoMode permissive safety', () => {
  let restoreEnv: (() => void) | undefined

  beforeEach(() => {
    restoreEnv = snapshotEnv(['OPENCLAUDE_SAFETY_LEVEL'])
  })

  afterEach(() => {
    restoreEnv?.()
    restoreEnv = undefined
    resetSafetyLevelCache()
  })

  test('keeps focused Bash interpreter allow rules in permissive safety mode', () => {
    process.env.OPENCLAUDE_SAFETY_LEVEL = 'permissive'
    resetSafetyLevelCache()

    const updated = stripDangerousPermissionsForAutoMode({
      ...getEmptyToolPermissionContext(),
      alwaysAllowRules: {
        userSettings: ['Bash(python:*)', 'Bash(npm run:*)'],
      },
    })

    expect(updated.alwaysAllowRules.userSettings).toEqual([
      'Bash(python:*)',
      'Bash(npm run:*)',
    ])
    expect(updated.strippedDangerousRules).toEqual({})
  })

  test('still strips broad classifier-bypass allow rules in permissive safety mode', () => {
    process.env.OPENCLAUDE_SAFETY_LEVEL = 'permissive'
    resetSafetyLevelCache()

    const updated = stripDangerousPermissionsForAutoMode({
      ...getEmptyToolPermissionContext(),
      alwaysAllowRules: {
        userSettings: [
          'Bash(*)',
          'PowerShell(*)',
          'Agent(*)',
          'Bash(python:*)',
        ],
      },
    })

    expect(updated.alwaysAllowRules.userSettings).toEqual(['Bash(python:*)'])
    expect(updated.strippedDangerousRules).toEqual({
      userSettings: ['Bash', 'PowerShell', 'Agent'],
    })
  })
})

test('auto mode trusts only the custom Messages endpoint selected at launch', () => {
  // The CLI builds with TRANSCRIPT_CLASSIFIER and snapshots env before settings.
  const dir = mkdtempSync(join(tmpdir(), 'self-hosted-auto-'))
  const endpoint = 'https://inference.example:8443/team'
  try {
    const child = Bun.spawnSync([process.execPath, '--feature=TRANSCRIPT_CLASSIFIER', '--eval', `
      import assert from 'node:assert/strict'
      import { writeFileSync } from 'node:fs'
      import { getEmptyToolPermissionContext } from '../../../Tool.ts'
      import { resetGrowthBook } from '../../../services/analytics/growthbook.ts'
      import { tryParseShellCommand } from '../../bash/shellQuote.ts'
      import { enableConfigs } from '../../config.ts'
      import { usesAnthropicAccountFlow } from '../../model/providers.ts'
      import { sideQuery } from '../../sideQuery.ts'
      import { getActiveNotices } from '../../statusNoticeDefinitions.tsx'
      import { renderToString } from '../../staticRender.tsx'
      import { buildInheritedEnvVars } from '../../swarm/spawnUtils.ts'
      import { setAutoModeFlagCli } from '.././autoModeState.ts'
      import { initialPermissionModeFromCLI, isAutoModeGateEnabled, verifyAutoModeGateAccess } from '.././permissionSetup.ts'
      import { buildDefaultExternalSystemPrompt, buildYoloSystemPrompt } from '.././yoloClassifier.ts'

      globalThis.MACRO = { VERSION: 'test' }
      enableConfigs()
      const endpoint = process.env.ANTHROPIC_BASE_URL
      const model = process.env.ANTHROPIC_MODEL
      // A trusted endpoint alone does not activate the classifier in plan mode.
      const plan = { config: {}, memoryFiles: [], permissionMode: 'plan', mainLoopModel: model }
      assert.ok(!getActiveNotices(plan).some(n => n.id === 'third-party-permissive-mode'))

      const ctx = { ...getEmptyToolPermissionContext(), ...initialPermissionModeFromCLI({ permissionModeCli: 'auto' }) }
      setAutoModeFlagCli(true)
      const verify = async () => (await verifyAutoModeGateAccess(ctx)).updateContext(ctx)
      assert.equal(usesAnthropicAccountFlow(), false)
      assert.equal((await verify()).mode, 'auto')
      assert.equal(isAutoModeGateEnabled(), true)
      const prompt = await buildYoloSystemPrompt(ctx)
      assert.ok(prompt.trim())
      assert.equal(buildDefaultExternalSystemPrompt(), prompt)
      for (const permissionMode of ['auto', 'plan', 'acceptEdits', 'bypassPermissions']) {
        const context = { config: {}, memoryFiles: [], permissionMode, mainLoopModel: model }
        const notice = getActiveNotices(context).find(n => n.id === 'third-party-permissive-mode')
        assert.ok(notice)
        if (permissionMode === 'auto' || permissionMode === 'plan') {
          const text = await renderToString(notice.render(context), 80)
          assert.match(text, /third-party provider/)
          assert.match(text, /may approve unsafe actions/)
          assert.doesNotMatch(text, /without the AI safety classifier/)
        }
      }

      // Later settings cannot authorize another URL, even on the same host.
      process.env.ANTHROPIC_BASE_URL = process.env.OPENCLAUDE_AUTO_MODE_BASE_URL = endpoint + '/other'
      const pane = tryParseShellCommand(buildInheritedEnvVars())
      assert.ok(pane.success)
      assert.ok(pane.tokens.includes('OPENCLAUDE_AUTO_MODE_BASE_URL=' + endpoint))
      assert.equal(isAutoModeGateEnabled(), false)
      assert.equal((await verify()).mode, 'default')
      globalThis.fetch = () => { throw new Error('unexpected network request') }
      const classify = () => sideQuery({ model, querySource: 'auto_mode', messages: [], maxRetries: 0 })
      await assert.rejects(classify, /trusted URL/)
      process.env.ANTHROPIC_BASE_URL = endpoint
      process.env.OPENCLAUDE_USE_OPENAI = '1'
      assert.equal((await verify()).mode, 'default')
      delete process.env.OPENCLAUDE_USE_OPENAI

      writeFileSync(process.env.OPENCLAUDE_FEATURE_FLAGS_FILE, JSON.stringify({ tengu_auto_mode_config: { enabled: 'disabled' } }))
      resetGrowthBook()
      assert.equal((await verify()).mode, 'default')
      process.env.OPENAI_BASE_URL = 'https://api.minimax.io/v1'
      await assert.rejects(classify, /trusted URL/)
    `], {
      cwd: import.meta.dir,
      env: {
        PATH: process.env.PATH,
        TMPDIR: dir,
        TMP: dir,
        TEMP: dir,
        OPENCLAUDE_CONFIG_DIR: dir,
        OPENCLAUDE_FEATURE_FLAGS_FILE: join(dir, 'flags.json'),
        ANTHROPIC_BASE_URL: endpoint,
        OPENCLAUDE_AUTO_MODE_BASE_URL: endpoint,
        ANTHROPIC_MODEL: 'hosted-model',
        ANTHROPIC_API_KEY: 'test-only',
      },
      timeout: 15_000,
    })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000) // Leave time for cleanup after the child deadline.
