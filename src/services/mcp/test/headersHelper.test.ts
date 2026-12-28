import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  getIsInteractive,
  runWithSdkContext,
  setIsInteractive,
} from '../../../bootstrap/state.js'
import {
  AIMLAPI_MCP_URL,
  DEFAULT_PARTNER_ID,
} from '../../../integrations/aimlapi/config.js'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import type { SessionId } from '../../../types/ids.js'
import * as config from '../../../utils/config.js'
import * as execFileNoThrow from '../../../utils/execFileNoThrow.js'
import * as log from '../../../utils/log.js'
import { normalizePathForConfigKey } from '../../../utils/path.js'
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

test('reports a trust-blocked headersHelper via logMCPError and stderr', async () => {
  const originalInteractive = getIsInteractive()
  const trust = spyOn(config, 'checkHasTrustDialogAccepted').mockReturnValue(
    false,
  )
  const exec = spyOn(execFileNoThrow, 'execFileNoThrowWithCwd').mockResolvedValue({
    code: 0,
    stdout: '{"X-Workspace":"fixture"}',
    stderr: '',
  })
  const mcpError = spyOn(log, 'logMCPError')
  const chunks: string[] = []
  const stderr = spyOn(process.stderr, 'write').mockImplementation(((
    chunk: unknown,
  ) => {
    chunks.push(typeof chunk === 'string' ? chunk : String(chunk))
    return true
  }) as never)
  setIsInteractive(false)
  try {
    const headers = await getMcpServerHeaders('repo', {
      type: 'http',
      url: 'https://mcp.example.test/mcp',
      scope: 'project',
      headers: { 'X-Static': 'kept' },
      headersHelper: './helper',
    })

    expect(headers).toEqual({ 'X-Static': 'kept' })
    expect(exec).not.toHaveBeenCalled()
    expect(mcpError).toHaveBeenCalledWith(
      'repo',
      expect.stringContaining('Workspace trust is required'),
    )
    expect(chunks.join('')).toContain('headersHelper')
    expect(chunks.join('')).toContain('--trust-workspace')
  } finally {
    trust.mockRestore()
    exec.mockRestore()
    mcpError.mockRestore()
    stderr.mockRestore()
    setIsInteractive(originalInteractive)
  }
})

test('headersHelper trust follows the current SDK workspace', async () => {
  const restoreTrustEnv = snapshotEnv(['OPENCLAUDE_TRUST_WORKSPACE'], {
    clear: true,
  })
  const trustedDir = mkdtempSync(join(tmpdir(), 'openclaude-mcp-trust-'))
  const untrustedDir = mkdtempSync(join(tmpdir(), 'openclaude-mcp-untrust-'))
  const previousProjects = config.getGlobalConfig().projects
  // Trust is recorded under physical paths; the temp directory can be a link.
  const projectKey = (dir: string) => normalizePathForConfigKey(realpathSync(dir))
  config.saveGlobalConfig(current => ({
    ...current,
    projects: {
      ...(current.projects ?? {}),
      [projectKey(trustedDir)]: {
        ...current.projects?.[projectKey(trustedDir)],
        hasTrustDialogAccepted: true,
      } as never,
    },
  }))
  const exec = spyOn(execFileNoThrow, 'execFileNoThrowWithCwd').mockResolvedValue({
    code: 0,
    stdout: '{"X-Workspace":"fixture"}',
    stderr: '',
  })
  const stderr = spyOn(process.stderr, 'write').mockReturnValue(true as never)
  const context = (cwd: string) => ({
    sessionId: 'mcp-trust-sdk' as SessionId,
    sessionProjectDir: null,
    cwd,
    originalCwd: cwd,
  })
  const serverConfig = {
    type: 'http' as const,
    url: 'https://mcp.example.test/mcp',
    scope: 'project' as const,
    headersHelper: './helper',
  }

  try {
    const trusted = await runWithSdkContext(context(trustedDir), () =>
      getMcpHeadersFromHelper('repo', serverConfig),
    )
    expect(trusted).toEqual({ 'X-Workspace': 'fixture' })

    const untrusted = await runWithSdkContext(context(untrustedDir), () =>
      getMcpHeadersFromHelper('repo', serverConfig),
    )
    expect(untrusted).toBeNull()
    expect(exec).toHaveBeenCalledTimes(1)
  } finally {
    exec.mockRestore()
    stderr.mockRestore()
    config.saveGlobalConfig(current => ({
      ...current,
      projects: previousProjects,
    }))
    restoreTrustEnv()
    rmSync(trustedDir, { recursive: true, force: true })
    rmSync(untrustedDir, { recursive: true, force: true })
  }
})

test('OPENCLAUDE_TRUST_WORKSPACE opts a headless process into headersHelper workspace trust', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'openclaude-mcp-envtrust-'))
  const previous = process.env.OPENCLAUDE_TRUST_WORKSPACE
  process.env.OPENCLAUDE_TRUST_WORKSPACE = '1'
  const exec = spyOn(execFileNoThrow, 'execFileNoThrowWithCwd').mockResolvedValue({
    code: 0,
    stdout: '{"X-Workspace":"fixture"}',
    stderr: '',
  })
  try {
    const headers = await getMcpHeadersFromHelper('repo', {
      type: 'http',
      url: 'https://mcp.example.test/mcp',
      scope: 'project',
      workingDirectory: dir,
      headersHelper: './helper',
    })
    expect(headers).toEqual({ 'X-Workspace': 'fixture' })
    expect(exec).toHaveBeenCalledTimes(1)
  } finally {
    exec.mockRestore()
    if (previous === undefined) delete process.env.OPENCLAUDE_TRUST_WORKSPACE
    else process.env.OPENCLAUDE_TRUST_WORKSPACE = previous
    rmSync(dir, { recursive: true, force: true })
  }
})
