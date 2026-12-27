import { describe, expect, test } from 'bun:test'
import { resolveProviderRequest } from '../../providerConfig.js'
import { NO_CONTENT_MESSAGE } from '../../../../constants/messages.js'
import { shimWireEffort } from '../../../../utils/effort.js'
import {
  createRequestBodyPlanner,
  hydrateOpenAIShimCompatibilityEnv,
} from '.././requestPlanner.js'
import { prepareOpenAIRequest } from '.././requestPreparation.js'

const envDependencies = (credential?: string) => ({
  isEnvTruthy: (value: string | undefined) => value === '1',
  resolveRouteCredentialValue: () => credential,
})

function createPlanner(
  overrides: Partial<Parameters<typeof createRequestBodyPlanner>[0]> = {},
) {
  const context: Parameters<typeof createRequestBodyPlanner>[0] = {
    request: { resolvedModel: 'test-model' },
    params: {
      messages: [{ role: 'user', content: 'hello' }],
      max_tokens: 128,
      stream: true,
    },
    effectiveTransport: 'chat_completions',
    shouldStripResponsesStore: false,
    body: {
      model: 'test-model',
      messages: [{ role: 'user', content: 'hello' }],
    },
    reasoningRequestPlan: {},
    shimConfig: {},
    getResponsesInput: () => context.params.messages,
    convertSystemPrompt: (system) => (typeof system === 'string' ? system : ''),
    convertToolsToResponsesTools: (tools) =>
      tools.map((tool) => ({ type: 'function', name: tool.name })),
    getOllamaNumCtx: () => 32_768,
    normalizeOllamaNativeMessages: (messages) => messages,
    useNativeOllamaChat: false,
    fastPath: { skipStableStringify: false },
    stableStringifyJson: (value) => JSON.stringify(value),
    omitTools: { responses: false, anthropic: false, gemini: false },
    ...overrides,
  }
  return createRequestBodyPlanner(context)
}

describe('compatibility environment hydration', () => {
  test('hydrates provider aliases without replacing explicit OpenAI credentials', () => {
    const gemini: NodeJS.ProcessEnv = {
      OPENCLAUDE_USE_GEMINI: '1',
      GEMINI_API_KEY: 'gemini-key',
    }
    hydrateOpenAIShimCompatibilityEnv(gemini, envDependencies())
    expect(gemini.OPENAI_API_KEY).toBe('gemini-key')

    const mistral: NodeJS.ProcessEnv = {
      OPENCLAUDE_USE_MISTRAL: '1',
      MISTRAL_API_KEY: 'mistral-key',
      OPENAI_API_KEY: 'explicit-key',
    }
    hydrateOpenAIShimCompatibilityEnv(mistral, envDependencies())
    expect(mistral.OPENAI_API_KEY).toBe('explicit-key')
  })

  test('uses GitHub credential precedence and Bankr route defaults', () => {
    const github: NodeJS.ProcessEnv = {
      OPENCLAUDE_USE_GITHUB: '1',
      GITHUB_TOKEN: 'github-token',
      GH_TOKEN: 'gh-token',
    }
    hydrateOpenAIShimCompatibilityEnv(github, envDependencies())
    expect(github.OPENAI_API_KEY).toBe('github-token')

    const bankr: NodeJS.ProcessEnv = {
      BANKR_BASE_URL: 'https://bankr.test/v1',
      BANKR_MODEL: 'bankr-model',
    }
    let resolvedBaseUrl: string | undefined
    hydrateOpenAIShimCompatibilityEnv(bankr, {
      isEnvTruthy: (value) => value === '1',
      resolveRouteCredentialValue: ({ baseUrl }) => {
        resolvedBaseUrl = baseUrl
        return 'route-key'
      },
    })
    expect(bankr).toMatchObject({
      OPENAI_BASE_URL: 'https://bankr.test/v1',
      OPENAI_MODEL: 'bankr-model',
      OPENAI_API_KEY: 'route-key',
    })
    expect(resolvedBaseUrl).toBe('https://bankr.test/v1')
  })

  test('falls back past blank/empty provider env vars instead of shadowing fallbacks', () => {
    const gemini: NodeJS.ProcessEnv = {
      OPENCLAUDE_USE_GEMINI: '1',
      GEMINI_API_KEY: '',
      GOOGLE_API_KEY: 'google-key',
      OPENAI_API_KEY: '   ',
    }
    hydrateOpenAIShimCompatibilityEnv(gemini, envDependencies())
    expect(gemini.OPENAI_API_KEY).toBe('google-key')

    const mistral: NodeJS.ProcessEnv = {
      OPENCLAUDE_USE_MISTRAL: '1',
      MISTRAL_API_KEY: '  mistral-key  ',
      OPENAI_API_KEY: '   ',
    }
    hydrateOpenAIShimCompatibilityEnv(mistral, envDependencies())
    expect(mistral.OPENAI_API_KEY).toBe('mistral-key')

    const github: NodeJS.ProcessEnv = {
      OPENCLAUDE_USE_GITHUB: '1',
      GITHUB_COPILOT_KEY: '',
      OPENAI_API_KEY: '   ',
      GITHUB_TOKEN: '',
      GH_TOKEN: 'gh-fallback-token',
    }
    hydrateOpenAIShimCompatibilityEnv(github, envDependencies())
    expect(github.OPENAI_API_KEY).toBe('gh-fallback-token')

    const routeFallback: NodeJS.ProcessEnv = {
      OPENAI_BASE_URL: '',
      OPENAI_API_BASE: 'https://fallback.test/v1',
      OPENAI_API_KEY: '   ',
    }
    let resolvedBaseUrl: string | undefined
    hydrateOpenAIShimCompatibilityEnv(routeFallback, {
      isEnvTruthy: (value) => value === '1',
      resolveRouteCredentialValue: ({ baseUrl }) => {
        resolvedBaseUrl = baseUrl
        return 'route-key'
      },
    })
    expect(resolvedBaseUrl).toBe('https://fallback.test/v1')
    expect(routeFallback.OPENAI_API_KEY).toBe('route-key')
  })
})

describe('Responses API body planning', () => {
  test('builds the fallback input, system, token, sampling, and reasoning fields', () => {
    const planner = createPlanner({
      effectiveTransport: 'responses_compat',
      params: {
        messages: [],
        system: 'system prompt',
        temperature: 0.3,
        top_p: 0.8,
        tools: [{ name: 'Read' }],
      },
      body: { max_completion_tokens: 256 },
      reasoningRequestPlan: {
        wireFormat: 'reasoning_effort',
        reasoningEffort: 'high',
      },
      getResponsesInput: () => [],
    })

    expect(planner.buildResponsesBody()).toEqual({
      model: 'test-model',
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'text', text: '' }],
        },
      ],
      stream: false,
      store: false,
      instructions: 'system prompt',
      max_output_tokens: 256,
      temperature: 0.3,
      top_p: 0.8,
      reasoning: { effort: 'high', summary: 'auto' },
      include: ['reasoning.encrypted_content'],
      tools: [{ type: 'function', name: 'Read' }],
    })
  })

  test('applies store and configured-field removal on every rebuild', () => {
    const planner = createPlanner({
      effectiveTransport: 'responses',
      shouldStripResponsesStore: true,
      body: { max_tokens: 64 },
      shimConfig: { removeBodyFields: ['temperature'] },
      params: {
        messages: [{ role: 'user', content: 'hello' }],
        temperature: 1,
      },
    })

    expect(planner.buildResponsesBody()).toEqual({
      model: 'test-model',
      input: [{ role: 'user', content: 'hello' }],
      stream: false,
      max_output_tokens: 64,
    })
  })
})

describe('Anthropic Messages body planning', () => {
  test('filters only the billing system block and preserves native tools', () => {
    const planner = createPlanner({
      effectiveTransport: 'anthropic_messages',
      params: {
        messages: [{ role: 'user', content: 'hello' }],
        system: [
          { type: 'text', text: 'x-anthropic-billing-header: hidden' },
          { type: 'text', text: 'keep me' },
        ],
        max_tokens: 512,
        tools: [{ name: 'Read', input_schema: { type: 'object' } }],
        tool_choice: { type: 'auto' },
      },
    })

    expect(planner.buildAnthropicMessagesBody()).toEqual({
      model: 'test-model',
      messages: [{ role: 'user', content: 'hello' }],
      max_tokens: 512,
      stream: false,
      system: [{ type: 'text', text: 'keep me' }],
      tools: [{ name: 'Read', input_schema: { type: 'object' } }],
      tool_choice: { type: 'auto' },
    })
  })

  // Reasoning converted from another provider is stored without a signature
  // (missing, or '' from the stream accumulator).
  const historyWithUnsignedThinking = () => [
    { role: 'user', content: 'first' },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'streamed', signature: '' },
        { type: 'text', text: 'first answer' },
      ],
    },
    { role: 'user', content: 'second' },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'non-streamed' },
        { type: 'thinking', thinking: 'from Claude', signature: 'signed' },
        { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} },
      ],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }],
    },
    {
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'only a thought', signature: '' }],
    },
    { role: 'user', content: 'third' },
  ]

  test.each(['claude-sonnet-4-6', 'anthropic/claude-opus-5'])(
    'omits unsigned thinking from the history sent to %s',
    (resolvedModel) => {
      const messages = historyWithUnsignedThinking()
      const body = createPlanner({
        request: { resolvedModel },
        params: { messages, max_tokens: 128 },
        effectiveTransport: 'anthropic_messages',
      }).buildAnthropicMessagesBody()

      expect(body.messages).toEqual([
        messages[0],
        { role: 'assistant', content: [{ type: 'text', text: 'first answer' }] },
        messages[2],
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'from Claude', signature: 'signed' },
            { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} },
          ],
        },
        messages[4],
        {
          role: 'assistant',
          content: [{ type: 'text', text: NO_CONTENT_MESSAGE, citations: [] }],
        },
        messages[6],
      ])
      // The stored history must not change.
      expect(messages).toEqual(historyWithUnsignedThinking())
    },
  )

  test('keeps unsigned thinking for other models on the Messages transport', () => {
    const messages = historyWithUnsignedThinking()
    const body = createPlanner({
      request: { resolvedModel: 'qwen3.6-plus' },
      params: { messages, max_tokens: 128 },
      effectiveTransport: 'anthropic_messages',
    }).buildAnthropicMessagesBody()

    expect(body.messages).toEqual(historyWithUnsignedThinking())
  })

  test('maps reasoning effort for adaptive and fixed-budget models', () => {
    const adaptive = createPlanner({
      request: {
        resolvedModel: 'claude-opus-4-6',
        reasoning: { effort: 'xhigh' },
      },
      effectiveTransport: 'anthropic_messages',
    }).buildAnthropicMessagesBody()
    expect(adaptive).toMatchObject({
      thinking: { type: 'adaptive' },
      effort: 'max',
    })

    const claude5 = createPlanner({
      request: {
        resolvedModel: 'claude-opus-5',
        reasoning: { effort: 'high' },
      },
      effectiveTransport: 'anthropic_messages',
    }).buildAnthropicMessagesBody()
    expect(claude5).toMatchObject({
      thinking: { type: 'adaptive' },
      effort: 'high',
    })
    expect(claude5).not.toHaveProperty('thinking.budget_tokens')
    expect(claude5).not.toHaveProperty('thinking.budgetTokens')

    const claude5Xhigh = createPlanner({
      request: {
        resolvedModel: 'claude-opus-5',
        reasoning: { effort: 'xhigh' },
      },
      effectiveTransport: 'anthropic_messages',
    }).buildAnthropicMessagesBody()
    expect(claude5Xhigh).toMatchObject({
      thinking: { type: 'adaptive' },
      effort: 'xhigh',
    })
    const claude5Max = createPlanner({
      request: {
        resolvedModel: 'claude-sonnet-5-5',
        reasoning: { effort: 'max' },
      },
      effectiveTransport: 'anthropic_messages',
    }).buildAnthropicMessagesBody()
    expect(claude5Max).toMatchObject({ effort: 'max' })

    const fixed = createPlanner({
      request: {
        resolvedModel: 'claude-sonnet-4',
        reasoning: { effort: 'high' },
      },
      effectiveTransport: 'anthropic_messages',
    }).buildAnthropicMessagesBody()
    expect(fixed.thinking).toEqual({ type: 'enabled', budgetTokens: 16_000 })
  })

  test('keeps Claude 5 max distinct from xhigh through the shim request path', () => {
    for (const model of ['claude-opus-5', 'claude-sonnet-5-5', 'claude-fable-5-2']) {
      expect(shimWireEffort(model, 'max')).toBe('max')
      expect(shimWireEffort(model, 'xhigh')).toBe('xhigh')
      const chat = resolveProviderRequest({
        model,
        baseUrl: 'https://api.openai.com/v1',
        reasoningEffortOverride: 'max',
        processEnv: {},
      })
      expect(chat.reasoning).toBeUndefined()
    }

    const messages = resolveProviderRequest({
      model: 'claude-haiku-5-5',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      reasoningEffortOverride: 'max',
      processEnv: {},
    })
    expect(messages.reasoning).toEqual({ effort: 'max' })
    expect(
      createPlanner({
        request: {
          resolvedModel: messages.resolvedModel,
          reasoning: messages.reasoning,
        },
        effectiveTransport: 'anthropic_messages',
      }).buildAnthropicMessagesBody(),
    ).toMatchObject({
      thinking: { type: 'adaptive' },
      effort: 'max',
    })

    expect(shimWireEffort('claude-opus-4-6', 'max')).toBe('xhigh')
    const older = resolveProviderRequest({
      model: 'claude-opus-4-6',
      baseUrl: 'https://api.openai.com/v1',
      reasoningEffortOverride: shimWireEffort('claude-opus-4-6', 'max'),
      processEnv: {},
    })
    expect(older.reasoning).toEqual({ effort: 'xhigh' })
    expect(
      createPlanner({
        request: {
          resolvedModel: older.resolvedModel,
          reasoning: older.reasoning,
        },
        effectiveTransport: 'anthropic_messages',
      }).buildAnthropicMessagesBody(),
    ).toMatchObject({
      thinking: { type: 'adaptive' },
      effort: 'max',
    })
  })

  test('keeps max on an OpenCode Go Messages override when process env selects Bedrock', () => {
    const processEnv: NodeJS.ProcessEnv = { OPENCLAUDE_USE_BEDROCK: '1' }
    const providerOverride = {
      model: 'claude-haiku-5-5?reasoning=max',
      baseURL: 'https://opencode.ai/zen/go/v1',
      apiKey: 'test-key',
    }
    const request = resolveProviderRequest({
      model: providerOverride.model,
      baseUrl: providerOverride.baseURL,
      processEnv,
      preferBaseUrlRoute: true,
    })
    expect(request.reasoning).toEqual({ effort: 'max' })

    const prepared = prepareOpenAIRequest({
      request,
      params: {
        model: providerOverride.model,
        messages: [{ role: 'user', content: 'hello' }],
        max_tokens: 128,
        stream: false,
      },
      requestProcessEnv: processEnv,
      providerOverride,
      dependencies: {
        convertMessages: (messages) => messages,
        convertSystemPrompt: () => '',
        convertTools: () => [],
        hasGeminiApiHost: () => false,
        isGeminiMode: () => false,
        shouldPreserveGeminiThoughtSignature: () => false,
      },
    })
    expect(prepared.effectiveTransport).toBe('anthropic_messages')
    expect(JSON.parse(prepared.serializeBody())).toMatchObject({
      model: 'claude-haiku-5-5',
      thinking: { type: 'adaptive' },
      effort: 'max',
    })

    // Chat-completions overrides still drop bare max under the same Bedrock env.
    const chatOverride = resolveProviderRequest({
      model: 'claude-haiku-5-5?reasoning=max',
      baseUrl: 'https://api.openai.com/v1',
      processEnv,
      preferBaseUrlRoute: true,
    })
    expect(chatOverride.reasoning).toBeUndefined()
  })

  test('serializes output_config json_schema across Messages, chat completions, and Responses transports', () => {
    const schema = {
      type: 'object',
      properties: {
        riskLevel: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH'] },
      },
      required: ['riskLevel'],
      additionalProperties: false,
    }
    const outputConfig = {
      format: { type: 'json_schema', schema },
    }
    const dependencies = {
      convertMessages: (messages: unknown) => messages,
      convertSystemPrompt: () => '',
      convertTools: () => [],
      hasGeminiApiHost: () => false,
      isGeminiMode: () => false,
      shouldPreserveGeminiThoughtSignature: () => false,
    }

    // Anthropic Messages path forwards output_config verbatim.
    const messagesRequest = resolveProviderRequest({
      model: 'claude-haiku-5-5',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      processEnv: {},
      preferBaseUrlRoute: true,
    })
    const preparedMessages = prepareOpenAIRequest({
      request: messagesRequest,
      params: {
        model: 'claude-haiku-5-5',
        messages: [{ role: 'user', content: 'explain' }],
        max_tokens: 256,
        stream: false,
        output_config: outputConfig,
      },
      requestProcessEnv: {},
      providerOverride: {
        model: 'claude-haiku-5-5',
        baseURL: 'https://opencode.ai/zen/go/v1',
        apiKey: 'test-key',
      },
      dependencies,
    })
    expect(preparedMessages.effectiveTransport).toBe('anthropic_messages')
    expect(JSON.parse(preparedMessages.serializeBody())).toMatchObject({
      output_config: outputConfig,
    })

    // Chat completions translates output_config.format to response_format.
    const chatRequest = resolveProviderRequest({
      model: 'claude-opus-5-5',
      baseUrl: 'https://api.openai.com/v1',
      processEnv: {},
      preferBaseUrlRoute: true,
    })
    const preparedChat = prepareOpenAIRequest({
      request: chatRequest,
      params: {
        model: 'claude-opus-5-5',
        messages: [{ role: 'user', content: 'explain' }],
        max_tokens: 256,
        stream: false,
        output_config: outputConfig,
      },
      requestProcessEnv: {},
      dependencies,
    })
    expect(preparedChat.effectiveTransport).toBe('chat_completions')
    expect(JSON.parse(preparedChat.serializeBody())).toMatchObject({
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'structured_output',
          strict: true,
          schema,
        },
      },
    })

    // Responses API translates output_config.format to text.format.
    const responsesBody = createPlanner({
      effectiveTransport: 'responses',
      params: {
        messages: [{ role: 'user', content: 'explain' }],
        max_tokens: 256,
        stream: false,
        output_config: outputConfig,
      },
    }).buildResponsesBody()
    expect(responsesBody).toMatchObject({
      text: {
        format: {
          type: 'json_schema',
          name: 'structured_output',
          strict: true,
          schema,
        },
      },
    })

    // Schemas with optional properties (e.g. prompt hooks where `reason` is optional)
    // emit `strict: false` so OpenAI strict-mode validation does not reject them.
    const hookSchema = {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        reason: { type: 'string' },
      },
      required: ['ok'],
      additionalProperties: false,
    }
    const hookOutputConfig = {
      format: { type: 'json_schema', schema: hookSchema },
    }
    const hookResponsesBody = createPlanner({
      effectiveTransport: 'responses',
      params: {
        messages: [{ role: 'user', content: 'check' }],
        max_tokens: 256,
        stream: false,
        output_config: hookOutputConfig,
      },
    }).buildResponsesBody()
    expect(hookResponsesBody).toMatchObject({
      text: {
        format: {
          type: 'json_schema',
          name: 'structured_output',
          strict: false,
          schema: hookSchema,
        },
      },
    })
    const hookChat = prepareOpenAIRequest({
      request: chatRequest,
      params: {
        model: 'claude-opus-5-5',
        messages: [{ role: 'user', content: 'check' }],
        max_tokens: 256,
        stream: false,
        output_config: hookOutputConfig,
      },
      requestProcessEnv: {},
      dependencies,
    })
    expect(JSON.parse(hookChat.serializeBody())).toMatchObject({
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'structured_output',
          strict: false,
          schema: hookSchema,
        },
      },
    })

    // DeepSeek chat completions does not support `response_format.type: 'json_schema'`;
    // omit `response_format` so prompted JSON (e.g. generateSessionName) keeps working.
    const deepseekRequest = resolveProviderRequest({
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com/v1',
      processEnv: { OPENCLAUDE_USE_OPENAI: '1', OPENAI_BASE_URL: 'https://api.deepseek.com/v1' },
    })
    const preparedDeepseek = prepareOpenAIRequest({
      request: deepseekRequest,
      params: {
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'name session' }],
        max_tokens: 64,
        stream: false,
        output_config: outputConfig,
      },
      requestProcessEnv: {
        OPENCLAUDE_USE_OPENAI: '1',
        OPENAI_BASE_URL: 'https://api.deepseek.com/v1',
      },
      dependencies,
    })
    expect(preparedDeepseek.effectiveTransport).toBe('chat_completions')
    expect(JSON.parse(preparedDeepseek.serializeBody())).not.toHaveProperty(
      'response_format',
    )
  })
})

describe('Gemini body planning', () => {
  test('converts text, tool calls, and tool results with the original function name', () => {
    const planner = createPlanner({
      effectiveTransport: 'gemini',
      params: {
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'working' },
              {
                type: 'tool_use',
                id: 'call-1',
                name: 'Read',
                input: { path: 'a' },
              },
            ],
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'call-1',
                content: [{ type: 'text', text: 'result' }],
              },
            ],
          },
        ],
      },
    })

    expect(planner.buildGeminiBody().contents).toEqual([
      {
        role: 'model',
        parts: [
          { text: 'working' },
          { functionCall: { name: 'Read', args: { path: 'a' } } },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'Read',
              response: { name: 'Read', content: 'result' },
            },
          },
        ],
      },
    ])
  })

  test('builds system, generation, reasoning, and function declaration fields', () => {
    const planner = createPlanner({
      request: {
        resolvedModel: 'gemini-model',
        reasoning: { effort: 'xhigh' },
      },
      effectiveTransport: 'gemini',
      params: {
        messages: [],
        system: 'system prompt',
        temperature: 0.2,
        top_p: 0.7,
        tools: [
          {
            name: 'Read',
            description: 'read a file',
            input_schema: { type: 'object' },
          },
        ],
      },
      maxCompletionTokensValue: 321,
    })

    expect(planner.buildGeminiBody()).toEqual({
      contents: [],
      systemInstruction: { parts: [{ text: 'system prompt' }] },
      generationConfig: {
        maxOutputTokens: 321,
        temperature: 0.2,
        topP: 0.7,
        thinkingConfig: { includeThoughts: true, thinkingLevel: 'high' },
      },
      tools: [
        {
          functionDeclarations: [
            {
              name: 'Read',
              description: 'read a file',
              parameters: { type: 'object' },
            },
          ],
        },
      ],
    })
  })
})

describe('serialization and retry state', () => {
  test('builds native Ollama options and uses the stable serializer', () => {
    let stableValue: unknown
    const planner = createPlanner({
      request: { resolvedModel: 'llama' },
      params: {
        messages: [],
        stream: true,
        temperature: 0.4,
        top_p: 0.6,
      },
      body: {
        messages: [{ role: 'user', content: 'hello' }],
        max_tokens: 42,
        tools: [{ type: 'function' }],
      },
      useNativeOllamaChat: true,
      stableStringifyJson: (value) => {
        stableValue = value
        return 'stable-body'
      },
    })

    expect(planner.serializeBody()).toBe('stable-body')
    expect(stableValue).toEqual({
      model: 'llama',
      messages: [{ role: 'user', content: 'hello' }],
      stream: true,
      options: {
        num_ctx: 32_768,
        num_predict: 42,
        temperature: 0.4,
        top_p: 0.6,
      },
      tools: [{ type: 'function' }],
    })
  })

  test('shared omit flags rebuild transport bodies without tools', () => {
    const planner = createPlanner({
      effectiveTransport: 'responses',
      params: {
        messages: [],
        tools: [{ name: 'Read' }],
        tool_choice: { type: 'tool', name: 'Read' },
      },
    })
    expect(planner.buildResponsesBody()).toHaveProperty('tools')
    planner.omitTools.responses = true
    expect(planner.buildResponsesBody()).not.toHaveProperty('tools')
    planner.omitTools.anthropic = true
    expect(planner.buildAnthropicMessagesBody()).not.toHaveProperty('tools')
    expect(planner.buildAnthropicMessagesBody()).not.toHaveProperty('tool_choice')
    planner.omitTools.gemini = true
    expect(planner.buildGeminiBody()).not.toHaveProperty('tools')
  })

  test('serializeBody routes transport bodies and honors omit flags on rebuild', () => {
    const payloads: unknown[] = []
    const stableStringifyJson = (value: unknown) => {
      payloads.push(value)
      return JSON.stringify(value)
    }

    const responsesPlanner = createPlanner({
      effectiveTransport: 'responses',
      params: { messages: [], tools: [{ name: 'Read' }] },
      stableStringifyJson,
    })
    responsesPlanner.serializeBody()
    expect(payloads.at(-1)).toHaveProperty('tools')
    responsesPlanner.omitTools.responses = true
    responsesPlanner.serializeBody()
    expect(payloads.at(-1)).not.toHaveProperty('tools')

    const anthropicPlanner = createPlanner({
      effectiveTransport: 'anthropic_messages',
      params: {
        messages: [{ role: 'user', content: 'hello' }],
        tools: [{ name: 'Read' }],
        tool_choice: { type: 'auto' },
      },
      stableStringifyJson,
    })
    anthropicPlanner.serializeBody()
    expect(payloads.at(-1)).toMatchObject({
      tools: [{ name: 'Read' }],
      tool_choice: { type: 'auto' },
    })
    anthropicPlanner.omitTools.anthropic = true
    anthropicPlanner.serializeBody()
    expect(payloads.at(-1)).not.toHaveProperty('tools')
    expect(payloads.at(-1)).not.toHaveProperty('tool_choice')

    const geminiPlanner = createPlanner({
      effectiveTransport: 'gemini',
      params: {
        messages: [],
        tools: [{ name: 'Read', description: 'read' }],
      },
      stableStringifyJson,
    })
    geminiPlanner.serializeBody()
    expect(payloads.at(-1)).toHaveProperty('tools')
    geminiPlanner.omitTools.gemini = true
    geminiPlanner.serializeBody()
    expect(payloads.at(-1)).not.toHaveProperty('tools')
  })

  test('uses native JSON serialization only when the fast path opts out', () => {
    const planner = createPlanner({
      body: { z: 1, a: 2 },
      fastPath: { skipStableStringify: true },
      stableStringifyJson: () => {
        throw new Error('stable serializer should not run')
      },
    })
    expect(planner.serializeBody()).toBe('{"z":1,"a":2}')
  })
})
