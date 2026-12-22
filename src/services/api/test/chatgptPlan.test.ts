import { expect, mock, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { discoverModelsForRoute } from '../../../integrations/discoveryService.js'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import { acquireSharedMutationLock, releaseSharedMutationLock } from '../../../test/sharedMutationLock.js'
import { asMockFetch } from '../../../test/typedMocks.js'
import { getClaudeConfigHomeDirOverrideForTesting, setClaudeConfigHomeDirForTesting } from '../../../utils/envUtils.js'
import { getProviderValidationError } from '../../../utils/providerValidation.js'
import { loginChatGPTPlan, logoutChatGPTPlan } from '.././chatgptPlan.js'
import { createOpenAIShimClient } from '.././openaiShim.js'
import type { AnthropicStreamEvent, ShimCreateParams } from '.././codexShim.js'

test('plan login, discovery, refresh, inference and logout stay separate from Codex', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chatgpt-plan-'))
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const jwk = await exportJWK(publicKey)
  await acquireSharedMutationLock('api/chatgptPlan.test.ts')
  const previousDir = getClaudeConfigHomeDirOverrideForTesting()
  const originalFetch = globalThis.fetch
  const restore = snapshotEnv([
    'OPENCLAUDE_PROVIDER_ROUTE_ID', 'OPENCLAUDE_USE_OPENAI', 'OPENAI_BASE_URL',
    'OPENCLAUDE_SIMPLE', 'OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC',
    'OPENCLAUDE_USE_GEMINI_VERTEX', 'CODEX_AUTH_JSON_PATH', 'OPENAI_API_KEY',
  ], { clear: true })
  try {
    setClaudeConfigHomeDirForTesting(dir)
    const codex = join(dir, 'auth.json')
    await writeFile(codex, 'untouched')
    process.env.CODEX_AUTH_JSON_PATH = codex
    process.env.OPENCLAUDE_USE_OPENAI = '1'
    process.env.OPENCLAUDE_PROVIDER_ROUTE_ID = 'chatgpt-plan'
    process.env.OPENAI_BASE_URL = 'https://chatgpt.com/backend-api/codex'
    process.env.OPENAI_API_KEY = 'unrelated'

    let query = new URLSearchParams()
    let scope = 'openid'
    let refreshError: string | undefined
    let refreshes = 0
    let revoked = ''
    const requests: Request[] = []
    let streamBody: string | undefined
    const login = () => loginChatGPTPlan(async url => {
      query = new URL(url).searchParams
      const callback = new URL(query.get('redirect_uri')!)
      callback.searchParams.set('state', query.get('state')!)
      callback.searchParams.set('code', 'code')
      if (query.get('client_id') === 'dynamic_agent_client') {
        callback.searchParams.set('client_id', 'issued')
      }
      await originalFetch(callback)
    })
    const api = 'https://api.openai.com/v1'
    const issuer = 'https://auth.openai.com'
    globalThis.fetch = asMockFetch(mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const form = new URLSearchParams(String(init?.body))
      switch (request.url) {
        case issuer + '/.well-known/jwks.json':
          return Response.json({ keys: [jwk] })
        case issuer + '/api/accounts/oauth/token': {
          expect(form.get('client_id')).toBe('issued')
          expect(form.get('resource')).toBe(api)
          if (form.get('grant_type') === 'refresh_token') {
            expect(form.get('refresh_token')).toBe('original')
            refreshes++
            if (refreshError) return Response.json({ error: refreshError }, { status: 400 })
            return Response.json({ access_token: 'fresh', refresh_token: 'rotated', expires_in: 3600 })
          }
          expect(form.get('redirect_uri')).toBe(query.get('redirect_uri'))
          expect(createHash('sha256').update(form.get('code_verifier')!).digest('base64url'))
            .toBe(query.get('code_challenge')!)
          const id_token = await new SignJWT({ nonce: query.get('nonce') })
            .setProtectedHeader({ alg: 'RS256' }).setIssuer(issuer).setAudience('issued')
            .setSubject('user').setExpirationTime('5m').sign(privateKey)
          return Response.json({ id_token, scope, access_token: 'initial', refresh_token: 'original', expires_in: 5 })
        }
        case api + '/models':
          expect(request.headers.get('authorization')).toBe('Bearer fresh')
          return Response.json({ models: [
            { slug: 'private', visibility: 'hide' },
            { slug: 'preview', display_name: 'Preview', visibility: 'list' },
          ] })
        case api + '/responses': {
          requests.push(request)
          if (streamBody !== undefined) return new Response(streamBody)
          const response = { output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] }
          return new Response('data: ' + JSON.stringify({ type: 'response.completed', response }) + '\n\n')
        }
        case issuer + '/.well-known/openid-configuration':
          return Response.json({ revocation_endpoint: issuer + '/revoke' })
        case issuer + '/revoke':
          revoked = form.get('token')!
          return new Response()
        default:
          throw new Error('Unexpected URL ' + request.url)
      }
    }))
    const client = createOpenAIShimClient({ defaultHeaders: { 'x-api-key': 'unrelated' } }) as {
      messages: { create(params: ShimCreateParams): Promise<unknown> }
    }
    const params = {
      model: 'preview', messages: [{ role: 'user', content: 'hello' }],
      tools: [{ name: 'Read' }], max_tokens: 32, temperature: 1, top_p: 1, metadata: {},
    }
    await expect(login()).rejects.toThrow('Use your ChatGPT plan')
    await expect(client.messages.create(params)).rejects.toThrow('Use your ChatGPT plan')
    expect(requests).toHaveLength(0)
    expect(query.get('client_id')).toBe('dynamic_agent_client')
    expect(query.get('agent_name_hint')).toBe('OpenClaude')
    const host = query.get('ext_agent_host_id')
    expect(host).toMatch(/^urn:uuid:/)
    scope = 'openid chatgpt.tokens.use.direct'
    await login()
    expect(query.get('client_id')).toBe('issued')
    expect(query.get('prompt')).toBe('consent')
    expect(await getProviderValidationError(process.env)).toBeNull()
    const path = join(dir, 'chatgpt-plan.json')
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600)
    const [catalog, reply] = await Promise.all([
      discoverModelsForRoute('chatgpt-plan'), client.messages.create(params),
    ])
    expect(refreshes).toBe(1)
    expect(catalog?.models).toEqual([{ id: 'preview', apiName: 'preview', label: 'Preview' }])
    expect(reply).toMatchObject({ content: [{ type: 'text', text: 'ok' }] })
    const request = requests[0]!
    expect(request.method).toBe('POST')
    expect(request.redirect).toBe('error')
    expect(request.headers.get('authorization')).toBe('Bearer fresh')
    expect(request.headers.has('x-api-key')).toBe(false)
    expect(await request.json()).toEqual({
      model: 'preview', store: false, stream: true, parallel_tool_calls: true, tool_choice: 'auto',
      input: [
        { role: 'developer', type: 'additional_tools', tools: [expect.objectContaining({ name: 'Read' })] },
        expect.objectContaining({ role: 'user' }),
      ],
    })
    await client.messages.create({ ...params, model: 'preview[1m]?reasoning=high' })
    expect(await requests[1]!.json()).toMatchObject({
      model: 'preview', reasoning: { effort: 'high' },
    })
    const stream = async (frames: object[]) => {
      streamBody = frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('')
      const events = await client.messages.create({ ...params, stream: true })
      return Array.fromAsync(events as AsyncIterable<AnthropicStreamEvent>)
    }
    const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'Read' }
    const args = JSON.stringify({ file_path: '/example' })
    const frames = [
      { type: 'response.output_text.delta', delta: 'Reading' },
      { type: 'response.output_item.added', item },
      { type: 'response.function_call_arguments.delta', item_id: item.id, delta: args },
      { type: 'response.output_item.done', item: { ...item, arguments: args } },
    ]
    const events = await stream([...frames, { type: 'response.completed', response: {} }])
    expect(events.filter(event => event.type === 'content_block_delta').map(event => event.delta)).toEqual([
      { type: 'text_delta', text: 'Reading' },
      { type: 'input_json_delta', partial_json: args },
    ])
    expect(events.find(event => event.content_block?.type === 'tool_use')?.content_block)
      .toMatchObject({ id: 'call_1', name: 'Read' })
    expect(events.at(-2)).toMatchObject({ type: 'message_delta', delta: { stop_reason: 'tool_use' } })
    expect(events.at(-1)?.type).toBe('message_stop')
    await expect(stream(frames)).rejects.toThrow('ended before response.completed')
    await expect(stream([...frames, { type: 'response.incomplete', response: {} }]))
      .rejects.toThrow('response incomplete')

    expect(await logoutChatGPTPlan()).toBe(true)
    expect(revoked).toBe('rotated')
    expect(JSON.parse(await readFile(path, 'utf8')).session).toBeUndefined()
    await expect(client.messages.create(params)).rejects.toThrow('Use your ChatGPT plan')
    await login()
    expect(query.get('ext_agent_host_id')).toBe(host)
    expect(query.get('client_id')).toBe('issued')
    expect(query.has('agent_name_hint')).toBe(false)
    expect(query.has('prompt')).toBe(false)
    refreshError = 'temporarily_unavailable'
    await expect(client.messages.create(params)).rejects.toThrow('token exchange failed')
    expect(await getProviderValidationError(process.env)).toBeNull()
    refreshError = 'invalid_grant'
    await expect(client.messages.create(params)).rejects.toThrow('Use your ChatGPT plan')
    expect(await getProviderValidationError(process.env)).toContain('Use your ChatGPT plan')
    const registration = JSON.parse(await readFile(path, 'utf8'))
    expect(registration.session).toBeUndefined()
    expect(registration).toMatchObject({ host, client: 'issued', subject: 'user' })
    expect(await readFile(codex, 'utf8')).toBe('untouched')
  } finally {
    globalThis.fetch = originalFetch
    setClaudeConfigHomeDirForTesting(previousDir)
    restore()
    releaseSharedMutationLock()
    await rm(dir, { recursive: true, force: true })
  }
})

test('disabling background discovery keeps the plan catalog available without a grant', async () => {
  const restore = snapshotEnv(['OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC'])
  try {
    process.env.OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    expect(await discoverModelsForRoute('chatgpt-plan')).toMatchObject({
      source: 'static', models: [], error: null,
    })
  } finally {
    restore()
  }
})
