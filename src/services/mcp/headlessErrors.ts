import { getPluginErrorMessage, type PluginError } from '../../types/plugin.js'

/**
 * Build the stderr warning lines a headless (`-p`) session should emit for MCP
 * config errors.
 *
 * Interactive sessions surface these through the MCP error UI, but headless has
 * no such surface: a fatal managed-mcp.json fail-closes every file-based source
 * and, without this, the caller sees an empty server list with no reason why —
 * indistinguishable from an intentionally empty config. Returns [] when not
 * headless or when there is nothing to report, so the caller writes nothing.
 */
export function getHeadlessMcpConfigWarnings(
  isNonInteractiveSession: boolean,
  errors: PluginError[],
): string[] {
  if (!isNonInteractiveSession || errors.length === 0) {
    return []
  }
  return errors.map(error => `Warning: ${getPluginErrorMessage(error)}`)
}

/**
 * Build the stderr line explaining why a project-scoped MCP server was not
 * started in a headless (`-p`/SDK) session (issue #2753, review 6520531862).
 * The server name and supplier directory come from the repo's .mcp.json and
 * may contain terminal control characters, so they are sanitized here before
 * reaching the operator's stderr.
 */
export function getHeadlessPendingServerWarning(
  serverName: string,
  sourceDirectory: string,
): string {
  const safeName = sanitizeForTerminal(serverName)
  const safeDir = sanitizeForTerminal(sourceDirectory)
  return (
    `[mcp] Server "${safeName}" from ${safeDir}/.mcp.json was not started: ` +
    `the workspace that supplied it is not trusted and the server is ` +
    `not allowlisted. Trust that workspace, or add the server to ` +
    `enabledMcpjsonServers / enableAllProjectMcpServers in your user ` +
    `settings, or pass it via --mcp-config.\n`
  )
}

/**
 * Build the stderr line for a headless pending server whose supplier workspace
 * IS trusted (review 6555203989). The gate can return `pending` for a trusted
 * supplier when the headless auto-approve arm cannot run (e.g. the
 * projectSettings source is disabled for the session) or when no operator
 * allowlist entry matched. The message must not claim the workspace is
 * untrusted — the actual blocker is headless auto-approval or the allowlist.
 */
export function getHeadlessPendingTrustedSupplierWarning(
  serverName: string,
  sourceDirectory: string,
): string {
  const safeName = sanitizeForTerminal(serverName)
  const safeDir = sanitizeForTerminal(sourceDirectory)
  return (
    `[mcp] Server "${safeName}" from ${safeDir}/.mcp.json was not started: ` +
    `its workspace is trusted, but the headless auto-approval gate is ` +
    `blocked (projectSettings source disabled or an unmet approval ` +
    `requirement) and the server is not allowlisted. Add the server to ` +
    `enabledMcpjsonServers / enableAllProjectMcpServers in your user ` +
    `settings, or pass it via --mcp-config.\n`
  )
}

/**
 * Build the stderr line explaining why a project-scoped MCP server was not
 * started for a gRPC request (review 6520531862). gRPC requires explicit
 * per-request approval, so pending stays pending even for a trusted
 * workspace — the message must not claim the workspace is untrusted.
 */
export function getGrpcPendingServerWarning(
  serverName: string,
  sourceDirectory: string,
): string {
  const safeName = sanitizeForTerminal(serverName)
  const safeDir = sanitizeForTerminal(sourceDirectory)
  return (
    // No --mcp-config alternative here (review 6520636853): gRPC discovery
    // calls loadReexposedMcpTools(cwd), which resolves configs via
    // getAllMcpConfigs(workingDirectory) without CLI configs, so --mcp-config
    // cannot enable a server on that path.
    `[mcp] Server "${safeName}" from ${safeDir}/.mcp.json was not started: ` +
    `project-scoped servers require explicit approval from the gRPC ` +
    `client. Add the server to enabledMcpjsonServers / ` +
    `enableAllProjectMcpServers in a trusted user, flag, or policy ` +
    `settings source.\n`
  )
}

/**
 * Strip terminal control characters from untrusted strings (server names and
 * source directories come from the repo's .mcp.json) so an untrusted repo
 * cannot inject escape sequences into operator stderr.
 */
export function sanitizeForTerminal(value: string): string {
  return value.replace(/[\x00-\x1f\x7f]/g, '')
}
