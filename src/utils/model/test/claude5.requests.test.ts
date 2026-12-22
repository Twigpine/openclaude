import { feature } from 'bun:bundle'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  attributionModulesNeedIsolation,
  REAL_PROVIDER_TEST_CHILD_ENV,
  REAL_PROVIDER_TEST_TIMEOUT_MS,
  runTestFileWithRealProviders,
} from '../../../test/providerModuleIsolation.js'

const bashClassifierFeatureEnabled = feature('BASH_CLASSIFIER') ? true : false

async function sideQueryIsMocked(): Promise<boolean> {
  if (process.env[REAL_PROVIDER_TEST_CHILD_ENV] === '1') return false
  // A full-suite shard can replace sideQuery through a global module mock from
  // another test file. Run these request-level assertions in a clean child so
  // opaque modelOverride routing is observed against the real module.
  return true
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
  } = await import('../../../bootstrap/state.js')
  const { resetGrowthBook } = await import(
    '../../../services/analytics/growthbook.js'
  )
  const { resetUsageLedgerForTesting } = await import(
    '../../../services/usage/ledger.js'
  )
  const { snapshotEnv } = await import('../../../test/envSnapshot.js')
  const {
    acquireSharedMutationLock,
    releaseSharedMutationLock,
  } = await import('../../../test/sharedMutationLock.js')
  const { getEmptyToolPermissionContext } = await import('../../../Tool.js')
  const { SETTING_SOURCES } = await import('../../settings/constants.js')
  const { resetSettingsCache } = await import('../../settings/settingsCache.js')
  const { classifyBashCommand } = await import(
    '../../permissions/bashClassifier.js'
  )
  const { generatePermissionExplanation } = await import(
    '../../permissions/permissionExplainer.js'
  )
  const { classifyYoloAction } = await import(
    '../../permissions/yoloClassifier.js'
  )
  const { sideQuery } = await import('../../sideQuery.js')

  const ENV_KEYS = [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_MODEL',
    'ANTHROPIC_SMALL_FAST_MODEL',
    'ANTHROPIC_UNIX_SOCKET',
    'NVIDIA_NIM',
    'OPENAI_API_BASE',
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
    'OPENAI_MODEL',
    'OPENCLAUDE_AUTO_MODE_MODEL',
    'OPENCLAUDE_CONFIG_DIR',
    'OPENCLAUDE_DISABLE_BASH_CLASSIFIER',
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
        model: 'claude-opus-5-5',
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

  const tools: import('../../../Tool.js').Tools = [
    {
      name: 'Bash',
      aliases: [],
      toAutoClassifierInput(input: Record<string, unknown>) {
        return String(input.command ?? '')
      },
    } as unknown as import('../../../Tool.js').Tool,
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
        'claude-opus-5-6',
        'claude-sonnet-5-5',
        'claude-sonnet-5-6',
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

  describe('generatePermissionExplanation structured output handling', () => {
    test('keeps the configured model and uses json_schema output when forced tool choice is rejected', async () => {
      for (const selected of [
        'claude-opus-5-5',
        'claude-opus-5-6',
        'claude-sonnet-5-5',
        'claude-sonnet-5-6',
        'claude-fable-5-2',
      ]) {
        process.env.ANTHROPIC_MODEL = selected
        const { bodies } = installFetchCapture([
          {
            type: 'text',
            text: JSON.stringify({
              explanation: 'Lists files',
              reasoning: 'Read-only inspection',
              risk: 'None',
              riskLevel: 'LOW',
            }),
          },
        ])
        const result = await generatePermissionExplanation({
          toolName: 'Bash',
          toolInput: { command: 'ls' },
          signal: new AbortController().signal,
        })
        expect(result).toEqual({
          explanation: 'Lists files',
          reasoning: 'Read-only inspection',
          risk: 'None',
          riskLevel: 'LOW',
        })
        expect(bodies).toHaveLength(1)
        expect(bodies[0]?.model).toBe(selected)
        expect(bodies[0]).not.toHaveProperty('tool_choice')
        expect(bodies[0]).not.toHaveProperty('tools')
        expect(bodies[0]?.output_config).toMatchObject({
          format: { type: 'json_schema' },
        })
      }
    })

    test('keeps forced tool choice for models that accept it', async () => {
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
      const result = await generatePermissionExplanation({
        toolName: 'Bash',
        toolInput: { command: 'ls' },
        signal: new AbortController().signal,
      })
      expect(result?.riskLevel).toBe('LOW')
      expect(bodies).toHaveLength(1)
      expect(bodies[0]?.model).toBe('claude-sonnet-5')
      expect(bodies[0]?.tool_choice).toEqual({
        type: 'tool',
        name: 'explain_command',
      })
      expect(bodies[0]).not.toHaveProperty('output_config')
    })
  })

  describe('classifyYoloAction model and structured output routing', () => {
    const action = {
      role: 'assistant' as const,
      content: [
        { type: 'tool_use' as const, name: 'Bash', input: { command: 'ls' } },
      ],
    }

    test('keeps the configured model and uses json_schema output on the single-stage path when forced tool choice is rejected', async () => {
      process.env.USER_TYPE = 'ant'
      process.env.OPENCLAUDE_TWO_STAGE_CLASSIFIER = '0'
      process.env.OPENCLAUDE_AUTO_MODE_MODEL = 'claude-opus-5-5'

      const { bodies } = installFetchCapture([
        {
          type: 'text',
          text: JSON.stringify({
            thinking: 'read-only command',
            shouldBlock: false,
            reason: 'Safe ls command',
          }),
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
      expect(bodies[0]).not.toHaveProperty('tools')
      expect(bodies[0]).not.toHaveProperty('temperature')
      expect(bodies[0]).not.toHaveProperty('thinking')
      expect(bodies[0]?.max_tokens).toBe(4096 + 2048)
      expect(bodies[0]?.output_config).toMatchObject({
        format: { type: 'json_schema' },
      })

      // Malformed JSON fails closed on the same configured model.
      installFetchCapture([{ type: 'text', text: '{bad json' }])
      const invalidVerdict = await classifyYoloAction(
        [],
        action,
        tools,
        getEmptyToolPermissionContext(),
        new AbortController().signal,
      )
      expect(invalidVerdict.shouldBlock).toBe(true)
      expect(invalidVerdict.model).toBe('claude-opus-5-5')
    })

    test('keeps forced tool choice and temperature on the single-stage path for Sonnet 5', async () => {
      process.env.USER_TYPE = 'ant'
      process.env.OPENCLAUDE_TWO_STAGE_CLASSIFIER = '0'
      process.env.OPENCLAUDE_AUTO_MODE_MODEL = 'claude-sonnet-5'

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
      expect(verdict.model).toBe('claude-sonnet-5')
      expect(bodies).toHaveLength(1)
      expect(bodies[0]?.model).toBe('claude-sonnet-5')
      expect(bodies[0]?.tool_choice).toEqual({
        type: 'tool',
        name: 'classify_result',
      })
      expect(bodies[0]?.temperature).toBe(0)
      expect(bodies[0]?.thinking).toEqual({ type: 'disabled' })
      expect(bodies[0]?.max_tokens).toBe(4096)
      expect(bodies[0]).not.toHaveProperty('output_config')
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
      expect(bodies[0]).not.toHaveProperty('output_config')
      expect(bodies[0]).not.toHaveProperty('temperature')
      expect(bodies[0]).not.toHaveProperty('thinking')
      expect(bodies[0]?.max_tokens).toBe(256 + 2048)
    })

    test('resolves opaque modelOverrides ARNs to underlying Opus 5.5 request rules', async () => {
      const opaqueArn =
        'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/opaque-opus55'
      setAllowedSettingSources(['flagSettings'])
      setFlagSettingsInline({
        modelOverrides: {
          'claude-opus-5-5': opaqueArn,
        },
      })
      resetSettingsCache()
      // Clear model strings cached before the override was installed; a full
      // shard run can otherwise reuse the pre-override rules.
      resetModelStringsForTestingOnly()

      // sideQuery preserves the opaque ARN while omitting unsupported temperature & disabled thinking.
      const sideCapture = installFetchCapture()
      await sideQuery({
        querySource: 'model_validation',
        model: opaqueArn,
        system: 'test',
        messages: [{ role: 'user', content: 'hello' }],
        temperature: 0,
        thinking: false,
      })
      expect(sideCapture.bodies).toHaveLength(1)
      expect(sideCapture.bodies[0]?.model).toBe(opaqueArn)
      expect(sideCapture.bodies[0]).not.toHaveProperty('temperature')
      expect(sideCapture.bodies[0]).not.toHaveProperty('thinking')

      // Permission explainer keeps the opaque ARN and switches to json_schema output.
      process.env.ANTHROPIC_MODEL = opaqueArn
      const explainCapture = installFetchCapture([
        {
          type: 'text',
          text: JSON.stringify({
            explanation: 'Lists files',
            reasoning: 'Read-only inspection',
            risk: 'None',
            riskLevel: 'LOW',
          }),
        },
      ])
      const explained = await generatePermissionExplanation({
        toolName: 'Bash',
        toolInput: { command: 'ls' },
        signal: new AbortController().signal,
      })
      expect(explained?.riskLevel).toBe('LOW')
      expect(explainCapture.bodies).toHaveLength(1)
      expect(explainCapture.bodies[0]?.model).toBe(opaqueArn)
      expect(explainCapture.bodies[0]).not.toHaveProperty('tool_choice')
      expect(explainCapture.bodies[0]?.output_config).toMatchObject({
        format: { type: 'json_schema' },
      })

      // XML classifier keeps the opaque ARN, omits disabled thinking, and adds thinking headroom.
      process.env.USER_TYPE = 'ant'
      process.env.OPENCLAUDE_TWO_STAGE_CLASSIFIER = 'fast'
      process.env.OPENCLAUDE_AUTO_MODE_MODEL = opaqueArn
      const xmlCapture = installFetchCapture([
        {
          type: 'text',
          text: '<block>no</block><reason>Safe command</reason>',
        },
      ])
      const xmlVerdict = await classifyYoloAction(
        [],
        action,
        tools,
        getEmptyToolPermissionContext(),
        new AbortController().signal,
      )
      expect(xmlVerdict.shouldBlock).toBe(false)
      expect(xmlVerdict.model).toBe(opaqueArn)
      expect(xmlCapture.bodies).toHaveLength(1)
      expect(xmlCapture.bodies[0]?.model).toBe(opaqueArn)
      expect(xmlCapture.bodies[0]).not.toHaveProperty('thinking')
      expect(xmlCapture.bodies[0]).not.toHaveProperty('temperature')
      expect(xmlCapture.bodies[0]?.max_tokens).toBe(256 + 2048)

      // A [1m]-tagged override ARN still resolves forced-tool-choice and disabled-thinking rules.
      process.env.OPENCLAUDE_TWO_STAGE_CLASSIFIER = '0'
      process.env.OPENCLAUDE_AUTO_MODE_MODEL = `${opaqueArn}[1m]`
      const taggedCapture = installFetchCapture([
        {
          type: 'text',
          text: JSON.stringify({
            thinking: 'read-only command',
            shouldBlock: false,
            reason: 'Safe ls command',
          }),
        },
      ])
      const taggedVerdict = await classifyYoloAction(
        [],
        action,
        tools,
        getEmptyToolPermissionContext(),
        new AbortController().signal,
      )
      expect(taggedVerdict.shouldBlock).toBe(false)
      expect(taggedCapture.bodies).toHaveLength(1)
      expect(taggedCapture.bodies[0]?.model).toBe(opaqueArn)
      expect(taggedCapture.bodies[0]).not.toHaveProperty('tool_choice')
      expect(taggedCapture.bodies[0]).not.toHaveProperty('thinking')
      expect(taggedCapture.bodies[0]).not.toHaveProperty('temperature')
      expect(taggedCapture.bodies[0]?.max_tokens).toBe(4096 + 2048)
      expect(taggedCapture.bodies[0]?.output_config).toMatchObject({
        format: { type: 'json_schema' },
      })
    })
  })

  describe('classifyBashCommand structured output routing', () => {
    test(
      'keeps the configured small model and switches between json_schema and forced tool choice',
      async () => {
        if (!bashClassifierFeatureEnabled) {
          const child = Bun.spawn({
            cmd: [
              process.execPath,
              'test',
              '--feature=BASH_CLASSIFIER',
              import.meta.path,
              '-t',
              'classifyBashCommand structured output routing',
            ],
            cwd: process.cwd(),
            env: {
              ...process.env,
              [REAL_PROVIDER_TEST_CHILD_ENV]: '1',
            },
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe',
            timeout: REAL_PROVIDER_TEST_TIMEOUT_MS,
          })
          const [exitCode, stdout, stderr] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ])
          if (exitCode !== 0) {
            throw new Error(
              `BASH_CLASSIFIER feature test failed (${exitCode})\n${stdout}\n${stderr}`,
            )
          }
          return
        }

        // Model rejecting forced tool choice stays on the configured model and
        // uses json_schema structured output.
        process.env.ANTHROPIC_SMALL_FAST_MODEL = 'claude-opus-5-5'
        const structuredCapture = installFetchCapture([
          {
            type: 'text',
            text: JSON.stringify({
              reasoning: 'git status fits description 0',
              matched_index: 0,
              confidence: 'high',
              reason: 'Read-only git status command',
            }),
          },
        ])
        const opusVerdict = await classifyBashCommand(
          'git status -sb',
          '/repo',
          ['allow git status commands'],
          'allow',
          new AbortController().signal,
          false,
        )
        expect(opusVerdict).toEqual({
          matches: true,
          matchedDescription: 'allow git status commands',
          confidence: 'high',
          reason: 'Read-only git status command',
        })
        expect(structuredCapture.bodies).toHaveLength(1)
        expect(structuredCapture.bodies[0]?.model).toBe('claude-opus-5-5')
        expect(structuredCapture.bodies[0]).not.toHaveProperty('tool_choice')
        expect(structuredCapture.bodies[0]).not.toHaveProperty('tools')
        expect(structuredCapture.bodies[0]).not.toHaveProperty('temperature')
        expect(structuredCapture.bodies[0]?.output_config).toMatchObject({
          format: { type: 'json_schema' },
        })

        // Compatible small model keeps forced tool choice and omits temperature
        // when sampling parameters are rejected.
        process.env.ANTHROPIC_SMALL_FAST_MODEL = 'claude-haiku-5-5'
        const toolCapture = installFetchCapture([
          {
            type: 'tool_use',
            id: 'tu_bash',
            name: 'report_bash_rule_match',
            input: {
              reasoning: 'git status fits description 0',
              matched_index: 0,
              confidence: 'high',
              reason: 'Read-only git status command',
            },
          },
        ])
        const haikuVerdict = await classifyBashCommand(
          'git status -sb',
          '/repo',
          ['allow git status commands'],
          'allow',
          new AbortController().signal,
          false,
        )
        expect(haikuVerdict).toEqual({
          matches: true,
          matchedDescription: 'allow git status commands',
          confidence: 'high',
          reason: 'Read-only git status command',
        })
        expect(toolCapture.bodies).toHaveLength(1)
        expect(toolCapture.bodies[0]?.model).toBe('claude-haiku-5-5')
        expect(toolCapture.bodies[0]?.tool_choice).toEqual({
          type: 'tool',
          name: 'report_bash_rule_match',
        })
        expect(toolCapture.bodies[0]).not.toHaveProperty('output_config')
        expect(toolCapture.bodies[0]).not.toHaveProperty('temperature')
      },
      { timeout: REAL_PROVIDER_TEST_TIMEOUT_MS + 5_000 },
    )
  })
}
