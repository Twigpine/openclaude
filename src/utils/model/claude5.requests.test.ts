import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  attributionModulesNeedIsolation,
  REAL_PROVIDER_TEST_CHILD_ENV,
  REAL_PROVIDER_TEST_TIMEOUT_MS,
  runTestFileWithRealProviders,
} from '../../test/providerModuleIsolation.js'

async function sideQueryIsMocked(): Promise<boolean> {
  if (process.env[REAL_PROVIDER_TEST_CHILD_ENV] === '1') return false
  try {
    const loaded = await import('../sideQuery.js')
    const real = await import(
      `../sideQuery.js?claude5ReqReal=${Date.now()}-${Math.random()}`
    )
    return (
      Function.prototype.toString.call(loaded.sideQuery) !==
      Function.prototype.toString.call(real.sideQuery)
    )
  } catch {
    return true
  }
}

const needsChild =
  (await attributionModulesNeedIsolation()) || (await sideQueryIsMocked())

if (needsChild) {
  test(
    'runs Claude 5 request-level tests with real provider and sideQuery modules',
    async () => {
      await runTestFileWithRealProviders(import.meta.path)
    },
    { timeout: REAL_PROVIDER_TEST_TIMEOUT_MS + 5_000 },
  )
} else {
  const { mkdtempSync, rmSync } = await import('fs')
  const { tmpdir } = await import('os')
  const { join } = await import('path')
  const {
    getAllowedSettingSources,
    getFlagSettingsInline,
    getFlagSettingsPath,
    resetModelStringsForTestingOnly,
    setAllowedSettingSources,
    setFlagSettingsInline,
    setFlagSettingsPath,
  } = await import('../../bootstrap/state.js')
  const { resetGrowthBook } = await import(
    '../../services/analytics/growthbook.js'
  )
  const { resetUsageLedgerForTesting } = await import(
    '../../services/usage/ledger.js'
  )
  const { snapshotEnv } = await import('../../test/envSnapshot.js')
  const {
    acquireSharedMutationLock,
    releaseSharedMutationLock,
  } = await import('../../test/sharedMutationLock.js')
  const { getEmptyToolPermissionContext } = await import('../../Tool.js')
  const { SETTING_SOURCES } = await import('../settings/constants.js')
  const { resetSettingsCache } = await import('../settings/settingsCache.js')
  const { generatePermissionExplanation } = await import(
    '../permissions/permissionExplainer.js'
  )
  const { classifyYoloAction } = await import(
    '../permissions/yoloClassifier.js'
  )
  const { sideQuery } = await import('../sideQuery.js')

  const ENV_KEYS = [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_MODEL',
    'ANTHROPIC_UNIX_SOCKET',
    'OPENAI_API_BASE',
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
    'OPENAI_MODEL',
    'OPENCLAUDE_AUTO_MODE_MODEL',
    'OPENCLAUDE_CONFIG_DIR',
    'OPENCLAUDE_FEATURE_FLAGS_FILE',
    'OPENCLAUDE_OAUTH_TOKEN',
    'OPENCLAUDE_TWO_STAGE_CLASSIFIER',
    'OPENCLAUDE_USE_BEDROCK',
    'OPENCLAUDE_USE_FOUNDRY',
    'OPENCLAUDE_USE_GEMINI',
    'OPENCLAUDE_USE_GEMINI_VERTEX',
    'OPENCLAUDE_USE_GITHUB',
    'OPENCLAUDE_USE_MISTRAL',
    'OPENCLAUDE_USE_OPENAI',
    'OPENCLAUDE_USE_VERTEX',
    'USER_TYPE',
  ] as const

  let restoreEnv: (() => void) | undefined
  let originalFetch: typeof fetch | undefined
  let hadSavedMacro = false
  let savedMacro: unknown
  let previousFlagSettingsPath: string | undefined
  let previousFlagSettingsInline: Record<string, unknown> | null = null
  let previousAllowedSettingSources:
    | ReturnType<typeof getAllowedSettingSources>
    | undefined
  let configRoot: string | undefined

  function makeApiResponse(content: unknown[]): Response {
    return new Response(
      JSON.stringify({
        id: 'msg-claude5-req-test',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content,
        container: null,
        context_management: null,
        stop_details: null,
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      }),
      {
        headers: {
          'content-type': 'application/json',
          'request-id': 'req-claude5-req-test',
        },
      },
    )
  }

  function installFetchCapture(content: unknown[] = []): {
    bodies: Array<Record<string, unknown>>
  } {
    const bodies: Array<Record<string, unknown>> = []
    globalThis.fetch = (async (input, init) => {
      const request =
        input instanceof Request
          ? input.clone()
          : new Request(input as RequestInfo, init)
      const text = await request.text()
      if (text) bodies.push(JSON.parse(text) as Record<string, unknown>)
      return makeApiResponse(content)
    }) as typeof fetch
    return { bodies }
  }

  const tools: import('../../Tool.js').Tools = [
    {
      name: 'Bash',
      aliases: [],
      toAutoClassifierInput(input: Record<string, unknown>) {
        return String(input.command ?? '')
      },
    } as unknown as import('../../Tool.js').Tool,
  ]

  beforeEach(async () => {
    await acquireSharedMutationLock('utils/model/claude5.requests.test.ts')
    restoreEnv = snapshotEnv(ENV_KEYS, { clear: true })
    originalFetch = globalThis.fetch
    hadSavedMacro = Object.hasOwn(globalThis, 'MACRO')
    savedMacro = (globalThis as Record<string, unknown>).MACRO
    previousFlagSettingsPath = getFlagSettingsPath()
    previousFlagSettingsInline = getFlagSettingsInline()
    previousAllowedSettingSources = [...getAllowedSettingSources()]
    setFlagSettingsPath(undefined)
    setFlagSettingsInline(null)
    setAllowedSettingSources([...SETTING_SOURCES])
    resetSettingsCache()
    configRoot = mkdtempSync(join(tmpdir(), 'claude5-requests-'))
    process.env.ANTHROPIC_API_KEY = 'sk-test-claude5-requests'
    process.env.OPENCLAUDE_CONFIG_DIR = configRoot
    process.env.OPENCLAUDE_FEATURE_FLAGS_FILE = join(
      configRoot,
      'feature-flags.json',
    )
    ;(globalThis as Record<string, unknown>).MACRO = {
      VERSION: '0.0.0-test',
      DISPLAY_VERSION: '0.0.0-test',
      BUILD_TIME: 'test',
      ISSUES_EXPLAINER: 'test',
      PACKAGE_URL: 'test',
      NATIVE_PACKAGE_URL: undefined,
    }
    resetModelStringsForTestingOnly()
    resetGrowthBook()
    resetUsageLedgerForTesting()
  })

  afterEach(() => {
    try {
      restoreEnv?.()
      restoreEnv = undefined
      if (originalFetch !== undefined) {
        globalThis.fetch = originalFetch
        originalFetch = undefined
      }
      setFlagSettingsPath(previousFlagSettingsPath)
      setFlagSettingsInline(previousFlagSettingsInline)
      if (previousAllowedSettingSources !== undefined) {
        setAllowedSettingSources(previousAllowedSettingSources)
        previousAllowedSettingSources = undefined
      }
      resetSettingsCache()
      if (hadSavedMacro) {
        ;(globalThis as Record<string, unknown>).MACRO = savedMacro
      } else {
        delete (globalThis as Record<string, unknown>).MACRO
      }
      resetModelStringsForTestingOnly()
      resetGrowthBook()
      resetUsageLedgerForTesting()
      if (configRoot) {
        rmSync(configRoot, { recursive: true, force: true })
        configRoot = undefined
      }
    } finally {
      releaseSharedMutationLock()
    }
  })

  describe('sideQuery sampling parameter filtering', () => {
    test('omits temperature for models that reject sampling parameters', async () => {
      for (const model of [
        'claude-opus-5',
        'claude-opus-5-5',
        'claude-sonnet-5-5',
        'claude-fable-5-2',
        'claude-haiku-5-5',
      ]) {
        const { bodies } = installFetchCapture()
        await sideQuery({
          querySource: 'model_validation',
          model,
          system: 'test',
          messages: [{ role: 'user', content: 'hello' }],
          temperature: 0,
        })
        expect(bodies).toHaveLength(1)
        expect(bodies[0]?.model).toBe(model)
        expect(bodies[0]).not.toHaveProperty('temperature')
      }
    })

    test('retains temperature for models that accept sampling parameters', async () => {
      for (const model of ['claude-sonnet-5', 'claude-sonnet-4-6']) {
        const { bodies } = installFetchCapture()
        await sideQuery({
          querySource: 'model_validation',
          model,
          system: 'test',
          messages: [{ role: 'user', content: 'hello' }],
          temperature: 0,
        })
        expect(bodies).toHaveLength(1)
        expect(bodies[0]?.model).toBe(model)
        expect(bodies[0]?.temperature).toBe(0)
      }
    })
  })

  describe('generatePermissionExplanation forced tool choice fallback', () => {
    test('sends a compatible fallback model when the main model rejects forced tool choice', async () => {
      for (const selected of [
        'claude-opus-5-5',
        'claude-sonnet-5-5',
        'claude-fable-5-2',
      ]) {
        process.env.ANTHROPIC_MODEL = selected
        delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL
        const { bodies } = installFetchCapture([
          {
            type: 'tool_use',
            id: 'tu_explain',
            name: 'explain_command',
            input: {
              explanation: 'Lists files',
              reasoning: 'Read-only inspection',
              risk: 'None',
              riskLevel: 'LOW',
            },
          },
        ])
        const result = await generatePermissionExplanation({
          toolName: 'Bash',
          toolInput: { command: 'ls' },
          signal: new AbortController().signal,
        })
        expect(result?.riskLevel).toBe('LOW')
        expect(bodies).toHaveLength(1)
        expect(bodies[0]?.model).toBe('claude-sonnet-4-6')
        expect(bodies[0]?.tool_choice).toEqual({
          type: 'tool',
          name: 'explain_command',
        })
      }
    })

    test('bypasses ANTHROPIC_DEFAULT_SONNET_MODEL when it also rejects forced tool choice', async () => {
      process.env.ANTHROPIC_MODEL = 'claude-opus-5-5'
      process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'claude-sonnet-5-5'
      const { bodies } = installFetchCapture([
        {
          type: 'tool_use',
          id: 'tu_explain',
          name: 'explain_command',
          input: {
            explanation: 'Lists files',
            reasoning: 'Read-only inspection',
            risk: 'None',
            riskLevel: 'LOW',
          },
        },
      ])
      const result = await generatePermissionExplanation({
        toolName: 'Bash',
        toolInput: { command: 'ls' },
        signal: new AbortController().signal,
      })
      expect(result?.riskLevel).toBe('LOW')
      expect(bodies).toHaveLength(1)
      expect(bodies[0]?.model).toBe('claude-sonnet-4-6')
    })

    test('keeps the selected model when it accepts forced tool choice', async () => {
      process.env.ANTHROPIC_MODEL = 'claude-sonnet-5'
      const { bodies } = installFetchCapture([
        {
          type: 'tool_use',
          id: 'tu_explain',
          name: 'explain_command',
          input: {
            explanation: 'Lists files',
            reasoning: 'Read-only inspection',
            risk: 'None',
            riskLevel: 'LOW',
          },
        },
      ])
      await generatePermissionExplanation({
        toolName: 'Bash',
        toolInput: { command: 'ls' },
        signal: new AbortController().signal,
      })
      expect(bodies).toHaveLength(1)
      expect(bodies[0]?.model).toBe('claude-sonnet-5')
    })
  })

  describe('classifyYoloAction model routing', () => {
    const action = {
      role: 'assistant' as const,
      content: [
        { type: 'tool_use' as const, name: 'Bash', input: { command: 'ls' } },
      ],
    }

    test('uses a compatible fallback on the single-stage tool-use path, even when ANTHROPIC_DEFAULT_SONNET_MODEL rejects forced tool choice', async () => {
      process.env.USER_TYPE = 'ant'
      process.env.OPENCLAUDE_TWO_STAGE_CLASSIFIER = '0'
      process.env.OPENCLAUDE_AUTO_MODE_MODEL = 'claude-opus-5-5'
      process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'claude-sonnet-5-5'

      const { bodies } = installFetchCapture([
        {
          type: 'tool_use',
          id: 'tu_yolo',
          name: 'classify_result',
          input: {
            thinking: 'read-only command',
            shouldBlock: false,
            reason: 'Safe ls command',
          },
        },
      ])

      const verdict = await classifyYoloAction(
        [],
        action,
        tools,
        getEmptyToolPermissionContext(),
        new AbortController().signal,
      )
      expect(verdict.shouldBlock).toBe(false)
      expect(verdict.model).toBe('claude-sonnet-4-6')
      expect(bodies).toHaveLength(1)
      expect(bodies[0]?.model).toBe('claude-sonnet-4-6')
      expect(bodies[0]?.tool_choice).toEqual({
        type: 'tool',
        name: 'classify_result',
      })
      expect(bodies[0]?.temperature).toBe(0)
    })

    test('keeps the configured classifier model on the XML path and omits temperature', async () => {
      process.env.USER_TYPE = 'ant'
      process.env.OPENCLAUDE_TWO_STAGE_CLASSIFIER = 'fast'
      process.env.OPENCLAUDE_AUTO_MODE_MODEL = 'claude-opus-5-5'

      const { bodies } = installFetchCapture([
        {
          type: 'text',
          text: '<block>no</block><reason>Safe command</reason>',
        },
      ])

      const verdict = await classifyYoloAction(
        [],
        action,
        tools,
        getEmptyToolPermissionContext(),
        new AbortController().signal,
      )
      expect(verdict.shouldBlock).toBe(false)
      expect(verdict.model).toBe('claude-opus-5-5')
      expect(bodies).toHaveLength(1)
      expect(bodies[0]?.model).toBe('claude-opus-5-5')
      expect(bodies[0]).not.toHaveProperty('tool_choice')
      expect(bodies[0]).not.toHaveProperty('temperature')
    })
  })
}
