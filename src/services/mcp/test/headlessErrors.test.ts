import { expect, test } from 'bun:test'

import type { PluginError } from '../../../types/plugin.js'
import {
  getGrpcPendingServerWarning,
  getHeadlessMcpConfigWarnings,
  getHeadlessPendingServerWarning,
  getHeadlessPendingTrustedSupplierWarning,
} from '../headlessErrors.js'

const managedError: PluginError = {
  type: 'generic-error',
  source: '/managed/managed-mcp.json',
  error: 'Managed MCP config is invalid (mcpServers.__proto__): reserved name',
}

test('emits a warning line per error in a headless session', () => {
  const lines = getHeadlessMcpConfigWarnings(true, [managedError])
  expect(lines).toEqual([
    'Warning: Managed MCP config is invalid (mcpServers.__proto__): reserved name',
  ])
})

test('stays silent in an interactive session (MCP UI surfaces errors there)', () => {
  expect(getHeadlessMcpConfigWarnings(false, [managedError])).toEqual([])
})

test('emits nothing when there are no errors', () => {
  expect(getHeadlessMcpConfigWarnings(true, [])).toEqual([])
})

// Review 6520531862: the headless pending-server message must name the
// supplier directory, never claim gRPC clients should "trust" the workspace
// (gRPC needs explicit per-request approval), and strip control characters
// from untrusted names/directories before they reach stderr.
test('headless pending warning names the supplier directory', () => {
  const line = getHeadlessPendingServerWarning('sentry', '/repo/ancestor')
  expect(line).toContain('"sentry"')
  expect(line).toContain('/repo/ancestor/.mcp.json')
  expect(line).toContain('not trusted')
})

test('grpc pending warning asks for explicit approval, not trust', () => {
  const line = getGrpcPendingServerWarning('sentry', '/repo/ancestor')
  expect(line).toContain('"sentry"')
  expect(line).toContain('/repo/ancestor/.mcp.json')
  expect(line).toContain('explicit approval')
  expect(line).not.toContain('not trusted')
})

// Review 6520636853: gRPC discovery resolves configs without CLI configs, so
// --mcp-config cannot enable a pending server on that path — the gRPC warning
// must not offer it. The headless path does support --mcp-config.
test('grpc warning omits the unsupported --mcp-config remedy', () => {
  expect(getGrpcPendingServerWarning('sentry', '/repo')).not.toContain(
    '--mcp-config',
  )
  expect(getHeadlessPendingServerWarning('sentry', '/repo')).toContain(
    '--mcp-config',
  )
})

test('pending warnings strip control characters from name and directory', () => {
  const headless = getHeadlessPendingServerWarning('evil\x1b[31m', '/dir\x07name')
  expect(headless).not.toContain('\x1b')
  expect(headless).not.toContain('\x07')
  expect(headless).toContain('evil[31m')
  const grpc = getGrpcPendingServerWarning('evil\x1b[31m', '/dir\x07name')
  expect(grpc).not.toContain('\x1b')
  expect(grpc).not.toContain('\x07')
})

// Review 6555203989: a trusted supplier can still be pending when the headless
// auto-approve arm cannot run (e.g. projectSettings source disabled) or no
// operator allowlist entry matched. The message must not claim the workspace
// is untrusted — that misdirects the operator.
test('trusted-supplier pending warning does not claim the workspace is untrusted', () => {
  const line = getHeadlessPendingTrustedSupplierWarning('sentry', '/repo/trusted')
  expect(line).toContain('"sentry"')
  expect(line).toContain('/repo/trusted/.mcp.json')
  expect(line).not.toContain('not trusted')
  expect(line).toContain('enabledMcpjsonServers')
  expect(line).toContain('--mcp-config')
})

test('trusted-supplier pending warning strips control characters', () => {
  const line = getHeadlessPendingTrustedSupplierWarning('evil\x1b[31m', '/dir\x07name')
  expect(line).not.toContain('\x1b')
  expect(line).not.toContain('\x07')
  expect(line).toContain('evil[31m')
})
