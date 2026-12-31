import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import axios from 'axios'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import { snapshotEnv } from '../../../test/envSnapshot.js'

const envKeys = [
  'OPENCLAUDE_USE_OPENAI',
  'OPENCLAUDE_USE_GEMINI',
  'OPENCLAUDE_USE_GITHUB',
] as const
let restoreEnv: (() => void) | undefined
const originalAxiosGet = axios.get
const _realProvidersModule = await import(
  `../../../utils/model/providers.js?real=${Date.now()}-${Math.random()}`,
)
const realProviders = { ..._realProvidersModule }

async function importFreshModule(isFirstPartyAnthropicProvider?: boolean) {
  mock.restore()
  mock.module('../../../utils/model/providers.js', () => ({
    ...realProviders,
    ...(isFirstPartyAnthropicProvider === undefined
      ? {}
      : { isFirstPartyAnthropicProvider: () => isFirstPartyAnthropicProvider }),
  }))
  return import(`../utils.ts?ts=${Date.now()}-${Math.random()}`)
}

beforeEach(async () => {
  await acquireSharedMutationLock('tools/WebFetchTool/domainCheck.test.ts')
  restoreEnv = snapshotEnv(envKeys)
})

afterEach(() => {
  try {
    restoreEnv?.()
    restoreEnv = undefined
    axios.get = originalAxiosGet
    mock.restore()
    mock.module('../../../utils/model/providers.js', () => realProviders)
  } finally {
    releaseSharedMutationLock()
  }
})

describe('checkDomainBlocklist', () => {
  test('returns allowed without API call in OpenAI mode', async () => {
    process.env.OPENCLAUDE_USE_OPENAI = '1'
    const getSpy = mock(() =>
      Promise.resolve({ status: 200, data: { can_fetch: true } }),
    )
    axios.get = getSpy as typeof axios.get

    const { checkDomainBlocklist } = await importFreshModule()
    const result = await checkDomainBlocklist('example.com')

    expect(result.status).toBe('allowed')
    expect(getSpy).not.toHaveBeenCalled()
  })

  test('returns allowed without API call in Gemini mode', async () => {
    process.env.OPENCLAUDE_USE_GEMINI = '1'
    const getSpy = mock(() =>
      Promise.resolve({ status: 200, data: { can_fetch: true } }),
    )
    axios.get = getSpy as typeof axios.get

    const { checkDomainBlocklist } = await importFreshModule()
    const result = await checkDomainBlocklist('example.com')

    expect(result.status).toBe('allowed')
    expect(getSpy).not.toHaveBeenCalled()
  })

  test('calls Anthropic domain check in first-party mode', async () => {
    delete process.env.OPENCLAUDE_USE_OPENAI
    delete process.env.OPENCLAUDE_USE_GEMINI
    delete process.env.OPENCLAUDE_USE_GITHUB

    const getSpy = mock(() =>
      Promise.resolve({ status: 200, data: { can_fetch: true } }),
    )
    axios.get = getSpy as typeof axios.get

    const { checkDomainBlocklist } = await importFreshModule(true)
    const result = await checkDomainBlocklist('example.com')

    expect(result.status).toBe('allowed')
    expect(getSpy).toHaveBeenCalledTimes(1)
  })
})
