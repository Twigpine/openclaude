import React from 'react';
import { MCPServerApprovalDialog } from '../components/MCPServerApprovalDialog.js';
import { MCPServerMultiselectDialog } from '../components/MCPServerMultiselectDialog.js';
import type { Root } from '../ink.js';
import { KeybindingSetup } from '../keybindings/KeybindingProviderSetup.js';
import { AppStateProvider } from '../state/AppState.js';
import { getMcpConfigsByScope } from './mcp/config.js';
import { getProjectMcpServerStatus, isSourceDirectoryTrusted } from './mcp/utils.js';

/**
 * Show MCP server approval dialogs for pending project servers.
 * Uses the provided Ink root to render (reusing the existing instance
 * from main.tsx instead of creating a separate one).
 */
export async function handleMcpjsonServerApprovals(root: Root): Promise<void> {
  const {
    servers: projectServers
  } = getMcpConfigsByScope('project');
  // Only offer the approval dialog when trust covers the directory that
  // supplied this server's .mcp.json entry. An approval saved by the dialog
  // lands in localSettings, which the loader's per-directory trust gate only
  // honors for a trusted supplier (#2753 review follow-up): offering
  // approval for a server merged from an untrusted ancestor would collect a
  // decision the loader then rejects, silently dropping the server.
  const pendingServers = Object.keys(projectServers).filter(serverName => {
    const sourceDirectory = projectServers[serverName]?.sourceDirectory;
    return (
      isSourceDirectoryTrusted(sourceDirectory) &&
      getProjectMcpServerStatus(serverName, undefined, false, sourceDirectory) === 'pending'
    );
  });
  if (pendingServers.length === 0) {
    return;
  }
  await new Promise<void>(resolve => {
    const done = (): void => void resolve();
    if (pendingServers.length === 1 && pendingServers[0] !== undefined) {
      const serverName = pendingServers[0];
      root.render(<AppStateProvider>
          <KeybindingSetup>
            <MCPServerApprovalDialog serverName={serverName} onDone={done} />
          </KeybindingSetup>
        </AppStateProvider>);
    } else {
      root.render(<AppStateProvider>
          <KeybindingSetup>
            <MCPServerMultiselectDialog serverNames={pendingServers} onDone={done} />
          </KeybindingSetup>
        </AppStateProvider>);
    }
  });
}
