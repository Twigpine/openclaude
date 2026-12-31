import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { getUltracodePermissionAttachment } from '../attachments.js'
import type { ToolUseContext } from '../../Tool.js'

// The standing `ultracode` multi-agent permission reminder is first-party only
// and must never leak into a routed third-party agent call. These tests pin that
// gating directly on the attachment builder, which is the security-sensitive
// behavior that previously leaked a first-party permission into provider-routed
// subagent requests. @see #1551
//
// Routing env vars are cleared so getAPIProvider() resolves to 'firstParty'
// (its default), isolating the gating decisions to the tool-use context.
const ROUTING_ENV_VARS = [
  'OPENCLAUDE_USE_GEMINI',
  'OPENCLAUDE_USE_GITHUB',
  'OPENCLAUDE_USE_MISTRAL',
  'OPENCLAUDE_USE_BEDROCK',
  'OPENCLAUDE_USE_VERTEX',
  'OPENCLAUDE_USE_FOUNDRY',
  'OPENCLAUDE_USE_OPENAI',
  'OPENCLAUDE_PROVIDER_PROFILE_ENV_APPLIED',
  'OPENCLAUDE_PROVIDER_PROFILE_ENV_APPLIED_ID',
  'NVIDIA_NIM',
  'LONGCAT_API_KEY',
  'OPENCLAUDE_EFFORT_LEVEL',
  'OPENCLAUDE_ULTRACODE_KEYWORD',
  'OPENCLAUDE_DISABLE_ULTRACODE_KEYWORD',
]

const savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const key of ROUTING_ENV_VARS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(() => {
  for (const key of ROUTING_ENV_VARS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = savedEnv[key]
    }
  }
})

function makeContext(opts: {
  effortValue?: string
  mainLoopModel?: string
  providerOverride?: { model: string; baseURL: string; apiKey: string }
}): ToolUseContext {
  return {
    getAppState: () => ({ effortValue: opts.effortValue ?? 'ultracode' }),
    options: {
      mainLoopModel: opts.mainLoopModel ?? 'claude-opus-4-8',
      providerOverride: opts.providerOverride,
    },
  } as unknown as ToolUseContext
}

// A non-first-party context: getAPIProvider() resolves from process env, and
// beforeEach clears the routing vars, so set one to route away from firstParty.
const THIRD_PARTY_ENV = 'OPENCLAUDE_USE_OPENAI'

describe('getUltracodePermissionAttachment', () => {
  test('emits ultracode_mode for a first-party, xhigh-capable ultracode request', () => {
    expect(getUltracodePermissionAttachment(makeContext({}))).toEqual([
      { type: 'ultracode_mode' },
    ])
  })

  test('omits the reminder when a per-agent providerOverride routes to a third party', () => {
    // Same first-party ultracode parent state as above, but the request is routed
    // through a provider override — the first-party-only reminder must be dropped.
    const result = getUltracodePermissionAttachment(
      makeContext({
        providerOverride: {
          model: 'gpt-5.5',
          baseURL: 'https://api.openai.com/v1',
          apiKey: 'sk-test',
        },
      }),
    )
    expect(result).toEqual([])
  })

  test('omits the reminder when the model does not support xhigh', () => {
    expect(
      getUltracodePermissionAttachment(makeContext({ mainLoopModel: 'claude-haiku-4-5' })),
    ).toEqual([])
  })

  test('omits the reminder when effort is not ultracode', () => {
    expect(
      getUltracodePermissionAttachment(makeContext({ effortValue: 'high' })),
    ).toEqual([])
  })

  test('omits when OPENCLAUDE_EFFORT_LEVEL overrides session ultracode with a different value', () => {
    // env override wins over app state for the API effort, so the permission
    // must not fire for a turn the API actually runs at high.
    process.env.OPENCLAUDE_EFFORT_LEVEL = 'high'
    expect(getUltracodePermissionAttachment(makeContext({}))).toEqual([])
  })

  test('omits when OPENCLAUDE_EFFORT_LEVEL=auto clears the session ultracode', () => {
    process.env.OPENCLAUDE_EFFORT_LEVEL = 'auto'
    expect(getUltracodePermissionAttachment(makeContext({}))).toEqual([])
  })

  test('emits when OPENCLAUDE_EFFORT_LEVEL=ultracode even if app state differs', () => {
    process.env.OPENCLAUDE_EFFORT_LEVEL = 'ultracode'
    expect(
      getUltracodePermissionAttachment(makeContext({ effortValue: 'high' })),
    ).toEqual([{ type: 'ultracode_mode' }])
  })
})

describe('ultracode keyword opt-in (issue #2613)', () => {
  test('emits the reminder for a non-first-party provider when the keyword env gate is on', () => {
    process.env[THIRD_PARTY_ENV] = '1'
    process.env.OPENCLAUDE_ULTRACODE_KEYWORD = '1'
    expect(
      getUltracodePermissionAttachment(makeContext({ effortValue: 'high' }), 'Use ultracode.'),
    ).toEqual([{ type: 'ultracode_mode' }])
  })

  test('does not emit when the keyword env gate is off', () => {
    process.env[THIRD_PARTY_ENV] = '1'
    expect(
      getUltracodePermissionAttachment(makeContext({ effortValue: 'high' }), 'Use ultracode.'),
    ).toEqual([])
  })

  test('emits without the env gate when a first-party ultracode request already matches', () => {
    // Regression pin: the existing first-party path is untouched by the keyword branch.
    expect(
      getUltracodePermissionAttachment(makeContext({})),
    ).toEqual([{ type: 'ultracode_mode' }])
  })

  test('suppresses the keyword reminder when providerOverride routes the request', () => {
    // Security-sensitive: the keyword must never leak into a routed third-party call.
    process.env.OPENCLAUDE_ULTRACODE_KEYWORD = '1'
    expect(
      getUltracodePermissionAttachment(
        makeContext({
          effortValue: 'high',
          providerOverride: {
            model: 'gpt-5.5',
            baseURL: 'https://api.openai.com/v1',
            apiKey: 'sk-test',
          },
        }),
        'Use ultracode.',
      ),
    ).toEqual([])
  })

  test('suppresses the keyword reminder with the kill-switch env var', () => {
    process.env[THIRD_PARTY_ENV] = '1'
    process.env.OPENCLAUDE_ULTRACODE_KEYWORD = '1'
    process.env.OPENCLAUDE_DISABLE_ULTRACODE_KEYWORD = '1'
    expect(
      getUltracodePermissionAttachment(makeContext({ effortValue: 'high' }), 'Use ultracode.'),
    ).toEqual([])
  })

  test('stays silent for a non-first-party provider without the keyword', () => {
    process.env[THIRD_PARTY_ENV] = '1'
    process.env.OPENCLAUDE_ULTRACODE_KEYWORD = '1'
    expect(
      getUltracodePermissionAttachment(makeContext({ effortValue: 'high' }), 'do the thing'),
    ).toEqual([])
  })

  test('emits the reminder for a first-party provider with the keyword and no effort set', () => {
    process.env.OPENCLAUDE_ULTRACODE_KEYWORD = '1'
    expect(
      getUltracodePermissionAttachment(makeContext({ effortValue: 'high' }), 'ultracode please'),
    ).toEqual([{ type: 'ultracode_mode' }])
  })

  test('emits the reminder with genuinely unset session effort', () => {
    process.env.OPENCLAUDE_ULTRACODE_KEYWORD = '1'
    const context = {
      getAppState: () => ({}),
      options: { mainLoopModel: 'claude-opus-4-8' },
    } as unknown as ToolUseContext
    expect(
      getUltracodePermissionAttachment(context, 'ultracode please'),
    ).toEqual([{ type: 'ultracode_mode' }])
  })

  test('activates from a mid-turn queued user prompt', () => {
    process.env.OPENCLAUDE_ULTRACODE_KEYWORD = '1'
    expect(
      getUltracodePermissionAttachment(
        makeContext({ effortValue: 'high' }),
        null,
        [
          { value: 'Use ultracode.', mode: 'prompt' },
        ],
      ),
    ).toEqual([{ type: 'ultracode_mode' }])
  })

  test('does not activate from queued task notifications', () => {
    process.env[THIRD_PARTY_ENV] = '1'
    process.env.OPENCLAUDE_ULTRACODE_KEYWORD = '1'
    expect(
      getUltracodePermissionAttachment(
        makeContext({ effortValue: 'high' }),
        null,
        [
          { value: 'Task completed. Consider using ultracode for follow-up.', mode: 'task-notification' },
        ],
      ),
    ).toEqual([])
  })

  test('does not activate from system-generated (isMeta) queued prompts', () => {
    process.env[THIRD_PARTY_ENV] = '1'
    process.env.OPENCLAUDE_ULTRACODE_KEYWORD = '1'
    expect(
      getUltracodePermissionAttachment(
        makeContext({ effortValue: 'high' }),
        null,
        [
          { value: 'proactive tick: use ultracode', mode: 'prompt', isMeta: true },
        ],
      ),
    ).toEqual([])
  })

  test('does not activate from skill body text (input passed with skipSkillDiscovery is nulled)', () => {
    // The getAttachments call site nulls input when skipSkillDiscovery is set,
    // so an expanded skill body mentioning the keyword cannot arm the reminder.
    process.env[THIRD_PARTY_ENV] = '1'
    process.env.OPENCLAUDE_ULTRACODE_KEYWORD = '1'
    expect(
      getUltracodePermissionAttachment(makeContext({ effortValue: 'high' })),
    ).toEqual([])
  })

  test('does not arm from the keyword when the session is ultracode but env pins a non-ultracode level', () => {
    // env override wins over app state (resolveAppliedEffort), so a session at
    // /effort ultracode with OPENCLAUDE_EFFORT_LEVEL=high runs at high — the
    // keyword must not re-arm the ultracode reminder for that turn.
    process.env.OPENCLAUDE_EFFORT_LEVEL = 'high'
    process.env.OPENCLAUDE_ULTRACODE_KEYWORD = '1'
    expect(
      getUltracodePermissionAttachment(makeContext({}), 'ultracode go'),
    ).toEqual([])
  })

  test('keyword opt-in still arms when env pins a non-ultracode level and session effort is explicit non-ultracode', () => {
    // The pin only suppresses ultracode intent; with session effort 'high' the
    // keyword opt-in must be untouched (env set must not change this).
    process.env.OPENCLAUDE_EFFORT_LEVEL = 'high'
    process.env.OPENCLAUDE_ULTRACODE_KEYWORD = '1'
    expect(
      getUltracodePermissionAttachment(makeContext({ effortValue: 'high' }), 'ultracode go'),
    ).toEqual([{ type: 'ultracode_mode' }])
  })

  test('queued keyword activation is still suppressed by providerOverride', () => {
    process.env.OPENCLAUDE_ULTRACODE_KEYWORD = '1'
    expect(
      getUltracodePermissionAttachment(
        makeContext({
          effortValue: 'high',
          providerOverride: {
            model: 'gpt-5.5',
            baseURL: 'https://api.openai.com/v1',
            apiKey: 'sk-test',
          },
        }),
        null,
        [{ value: 'Use ultracode.', mode: 'prompt' }],
      ),
    ).toEqual([])
  })
})
