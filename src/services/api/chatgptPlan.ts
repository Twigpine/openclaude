import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { z } from 'zod/v4'
import plan from '../../integrations/vendors/chatgpt-plan.js'
import { getClaudeConfigHomeDir, isBareMode } from '../../utils/envUtils.js'
import { createCombinedAbortSignal } from '../../utils/combinedAbortSignal.js'
import { lock } from '../../utils/lockfile.js'
import { AuthCodeListener } from '../oauth/auth-code-listener.js'
import { generateCodeChallenge, generateCodeVerifier, generateState } from '../oauth/crypto.js'

const issuer = 'https://auth.openai.com'
const resource = plan.defaultBaseUrl
const initialClient = 'dynamic_agent_client'
const directScope = 'chatgpt.tokens.use.direct'
const loginRequired = 'Run openclaude auth chatgpt-plan login and grant “Use your ChatGPT plan”.'
const keys = createRemoteJWKSet(new URL('/.well-known/jwks.json', issuer))
const nonempty = z.string().trim().min(1)
const sessionSchema = z.object({
  access_token: nonempty,
  refresh_token: nonempty,
  scope: nonempty,
  expiresAt: z.number(),
})
const recordSchema = z.object({
  host: nonempty,
  client: nonempty.optional(),
  subject: nonempty.optional(),
  needsConsent: z.boolean().optional(),
  session: sessionSchema.optional(),
})
type PlanRecord = z.infer<typeof recordSchema>

function recordPath(): string {
  if (isBareMode()) throw new Error('ChatGPT plan is unavailable in --bare mode.')
  return join(getClaudeConfigHomeDir(), 'chatgpt-plan.json')
}

async function readRecord(): Promise<PlanRecord | undefined> {
  try {
    return recordSchema.parse(JSON.parse(await readFile(recordPath(), 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error('Cannot read ChatGPT plan credentials.')
  }
}

// Never mix this registration with the Codex account or an API-key profile.
async function save(record: PlanRecord): Promise<void> {
  const path = recordPath()
  const temp = path + '.' + randomUUID()
  try {
    await writeFile(temp, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
  }
}

// Serialize rotating refresh tokens across CLI processes, including logout.
async function withRegistration<T>(action: (record: PlanRecord | undefined) => Promise<T>): Promise<T> {
  const path = recordPath()
  await mkdir(getClaudeConfigHomeDir(), { recursive: true, mode: 0o700 })
  const release = await lock(path, {
    realpath: false,
    // 19.1s of retries lets another process finish a 15s token exchange.
    retries: { retries: 13, minTimeout: 100, maxTimeout: 2000 },
  })
  try {
    return await action(await readRecord())
  } finally {
    await release()
  }
}

function includesDirectScope(scope: string | undefined): boolean {
  return scope?.split(/\s+/).includes(directScope) ?? false
}

function hasGrant(record?: PlanRecord): boolean {
  return Boolean(record?.client && record.subject &&
    includesDirectScope(record.session?.scope))
}

export async function chatGPTPlanLoginError(): Promise<string | null> {
  try {
    return hasGrant(await readRecord()) ? null : loginRequired
  } catch (error) {
    return (error as Error).message
  }
}

async function planRequest<T>(
  url: string | URL,
  init: RequestInit,
  read: (response: Response) => Promise<T>,
  timeoutMs = 15_000,
): Promise<T> {
  const { signal, cleanup } = createCombinedAbortSignal(init.signal ?? undefined, { timeoutMs })
  try {
    return await read(await fetch(url, { ...init, redirect: 'error', signal }))
  } finally {
    cleanup()
  }
}

class RejectedRefreshToken extends Error {}

const terminalRefreshCode = z.enum([
  'invalid_grant', 'invalid_refresh_token', 'token_expired',
  'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused',
])

async function exchange(client: string, grant: Record<string, string>, signal?: AbortSignal) {
  const data = await planRequest(issuer + '/api/accounts/oauth/token', {
    method: 'POST', signal,
    body: new URLSearchParams({ ...grant, client_id: client, resource }),
  }, async response => {
    if (response.ok) return response.json()
    if (grant.grant_type === 'refresh_token') {
      const body = await response.json().catch(() => null)
      const code = typeof body?.error === 'string' ? body.error : body?.error?.code
      if (terminalRefreshCode.safeParse(code).success) {
        throw new RejectedRefreshToken(loginRequired)
      }
      throw new Error('ChatGPT token exchange failed. Try again later.')
    }
    throw new Error('ChatGPT token exchange failed. ' + loginRequired)
  })
  const result = z.object({
    access_token: nonempty,
    refresh_token: nonempty.optional(),
    scope: z.string().optional(),
    expires_in: z.number().positive(),
    id_token: nonempty.optional(),
  }).safeParse(data)
  if (!result.success) throw new Error('Invalid ChatGPT token response.')
  return result.data
}

function sessionFrom(tokens: Awaited<ReturnType<typeof exchange>>, previous?: PlanRecord['session']) {
  const result = sessionSchema.safeParse({
    ...tokens,
    scope: tokens.scope ?? previous?.scope,
    refresh_token: tokens.refresh_token ?? previous?.refresh_token,
    expiresAt: Date.now() + tokens.expires_in * 1000,
  })
  if (!result.success) {
    throw new Error(loginRequired)
  }
  return result.data
}

export async function loginChatGPTPlan(open: (url: string) => Promise<void>, signal?: AbortSignal): Promise<void> {
  await withRegistration(async saved => {
    signal?.throwIfAborted()
    const record = saved ?? { host: 'urn:uuid:' + randomUUID() }
    if (!saved) await save(record)
    let issuedClient: string | undefined
    const listener = new AuthCodeListener('/auth/callback', id => {
      issuedClient = id
    })
    const state = generateState()
    const nonce = generateState()
    const verifier = generateCodeVerifier()
    const cancel = () => listener.cancelPendingAuthorization()
    const timer = setTimeout(() => listener.cancelPendingAuthorization(
      new Error('ChatGPT sign-in timed out.'),
    ), 300_000)
    try {
      const port = await listener.start(0, '127.0.0.1')
      const redirect_uri = 'http://127.0.0.1:' + port + '/auth/callback'
      const query = new URLSearchParams({
        client_id: record.client ?? initialClient,
        ...(!record.client && { agent_name_hint: 'OpenClaude' }),
        ...(record.needsConsent && { prompt: 'consent' }),
        ext_agent_host_id: record.host,
        response_type: 'code', redirect_uri, state, nonce, resource,
        scope: 'openid profile email offline_access resource.invoke ' + directScope,
        code_challenge_method: 'S256',
        code_challenge: await generateCodeChallenge(verifier),
      })
      signal?.throwIfAborted()
      signal?.addEventListener('abort', cancel, { once: true })
      const code = await listener.waitForAuthorization(state, async () => {
        try {
          await open(issuer + '/api/accounts/authorize?' + query)
        } catch {
          listener.cancelPendingAuthorization(new Error('Could not open ChatGPT sign-in.'))
        }
      })
      const client = issuedClient ?? record.client
      if (!client || client === initialClient || (record.client && client !== record.client)) {
        throw new Error('Missing or mismatched ChatGPT registration.')
      }
      const tokens = await exchange(client, {
        grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri,
      }, signal)
      if (!tokens.id_token) throw new Error('Missing ChatGPT identity.')
      const { payload } = await jwtVerify(tokens.id_token, keys, {
        issuer, audience: client, requiredClaims: ['exp', 'sub'], algorithms: ['RS256'],
      })
      if (!payload.sub || payload.nonce !== nonce ||
          (record.subject && record.subject !== payload.sub)) {
        throw new Error('ChatGPT sign-in identity mismatch.')
      }
      signal?.throwIfAborted()
      const registration = { host: record.host, client, subject: payload.sub }
      if (!includesDirectScope(tokens.scope)) {
        await save({ ...registration, needsConsent: true })
        throw new Error(loginRequired)
      }
      await save({ ...registration, session: sessionFrom(tokens) })
      listener.handleSuccessRedirect([], res => res.end('ChatGPT plan connected. Return to OpenClaude.'))
    } finally {
      signal?.removeEventListener('abort', cancel)
      clearTimeout(timer)
      listener.handleErrorRedirect(res => res.end('ChatGPT sign-in failed. Return to OpenClaude.'))
      listener.close()
    }
  })
}

export async function chatGPTPlanAccessToken(): Promise<string> {
  return withRegistration(async record => {
    if (!record?.client || !record.session || !hasGrant(record)) throw new Error(loginRequired)
    if (record.session.expiresAt <= Date.now() + 60_000) {
      const tokens = await exchange(record.client, {
        grant_type: 'refresh_token', refresh_token: record.session.refresh_token,
      }).catch(async error => {
        if (error instanceof RejectedRefreshToken) {
          delete record.session
          await save(record)
        }
        throw error
      })
      if (tokens.scope !== undefined && !includesDirectScope(tokens.scope)) {
        delete record.session
        await save({ ...record, needsConsent: true })
        throw new Error(loginRequired)
      }
      record.session = sessionFrom(tokens, record.session)
      await save(record)
    }
    return record.session.access_token
  })
}

export async function listChatGPTPlanModels() {
  const token = await chatGPTPlanAccessToken()
  const data = await planRequest(resource + '/models', {
    headers: { Authorization: 'Bearer ' + token },
  }, async response => {
    if (!response.ok) throw new Error('ChatGPT plan model discovery failed (' + response.status + ').')
    return response.json()
  })
  const { models } = z.object({
    models: z.array(z.object({
      visibility: z.string().optional(), slug: nonempty, display_name: z.string().optional(),
    })),
  }).parse(data)
  return models.filter(m => m.visibility === 'list').map(m => ({
    id: m.slug, apiName: m.slug, label: m.display_name || m.slug,
  }))
}

async function revoke(client: string, token: string): Promise<boolean> {
  const discovery = await planRequest(issuer + '/.well-known/openid-configuration',
    {}, response => response.json(), 5000)
  const endpoint = new URL(discovery.revocation_endpoint)
  if (endpoint.origin !== issuer) return false
  return planRequest(endpoint, {
    method: 'POST',
    body: new URLSearchParams({ client_id: client, token, token_type_hint: 'refresh_token' }),
  }, async response => {
    if (response.status >= 500) throw new Error('Revocation unavailable')
    return response.status === 200
  }, 5000)
}

export async function logoutChatGPTPlan(): Promise<boolean> {
  return withRegistration(async record => {
    if (!record?.client || !record.session) return true
    const { client, session } = record
    delete record.session
    await save(record)
    try {
      return await revoke(client, session.refresh_token)
    } catch {
      await delay(500)
      return revoke(client, session.refresh_token).catch(() => false)
    }
  })
}
