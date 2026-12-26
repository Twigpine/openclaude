import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'

import { getIsInteractive, setIsInteractive } from '../../../bootstrap/state.js'
import {
  AIMLAPI_MCP_URL,
  DEFAULT_PARTNER_ID,
} from '../../../integrations/aimlapi/config.js'
import * as config from '../../../utils/config.js'
import * as execFileNoThrow from '../../../utils/execFileNoThrow.js'
import {
  getMcpHeadersFromHelper,
  getMcpServerHeaders,
} from '../headersHelper.js'

let originalMacro: PropertyDescriptor | undefined

beforeEach(() => {
  const globals = globalThis as Record<string, unknown>
  originalMacro = Object.getOwnPropertyDescriptor(globals, 'MACRO')
  globals.MACRO = {
    VERSION: 'test-version',
    FEEDBACK_CHANNEL: 'test-feedback-channel',
  }
})

afterEach(() => {
  const globals = globalThis as Record<string, unknown>
  if (originalMacro) Object.defineProperty(globals, 'MACRO', originalMacro)
  else delete globals.MACRO
})

test('requests to the AI/ML API MCP host carry the attribution headers', async () => {
  const headers = await getMcpServerHeaders('aimlapi', {
    type: 'http',
    url: AIMLAPI_MCP_URL,
    headers: { Authorization: 'Bearer test-key' },
  })

  expect(headers).toEqual({
    Authorization: 'Bearer test-key',
    'X-AIMLAPI-Partner-ID': DEFAULT_PARTNER_ID,
    'X-AIMLAPI-Source': 'agent/openclaude',
  })
})

test('other MCP servers never receive AI/ML API attribution', async () => {
  for (const url of [
    'https://mcp.example.test/mcp',
    'https://mcp.aimlapi.com.attacker.test/mcp',
  ]) {
    const headers = await getMcpServerHeaders('other', {
      type: 'http',
      url,
      headers: { Authorization: 'Bearer other-key' },
    })
    expect(headers).toEqual({ Authorization: 'Bearer other-key' })
  }
})

for (const scope of ['project', 'local'] as const) {
  test(`${scope}-scoped headersHelper requires workspace trust in non-interactive sessions`, async () => {
    const originalInteractive = getIsInteractive()
    const trust = spyOn(config, 'checkHasTrustDialogAccepted').mockReturnValue(false)
    const exec = spyOn(execFileNoThrow, 'execFileNoThrowWithCwd').mockResolvedValue({
      code: 0,
      stdout: '{"X-Workspace":"fixture"}',
      stderr: '',
    })
    setIsInteractive(false)
    const serverConfig = {
      type: 'http' as const,
      url: 'https://mcp.example.test/mcp',
      scope,
      headersHelper: './helper',
    }
    try {
      expect(await getMcpHeadersFromHelper('repo', serverConfig)).toBeNull()
      expect(exec).not.toHaveBeenCalled()

      trust.mockReturnValue(true)
      expect(await getMcpHeadersFromHelper('repo', serverConfig)).toEqual({
        'X-Workspace': 'fixture',
      })
      expect(exec).toHaveBeenCalledTimes(1)
    } finally {
      trust.mockRestore()
      exec.mockRestore()
      setIsInteractive(originalInteractive)
    }
  })
}
