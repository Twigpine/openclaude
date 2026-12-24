# OpenClaude VS Code Extension

A practical VS Code companion for OpenClaude with a project-aware **Control Center**, predictable terminal launch behavior, and quick access to useful OpenClaude workflows.

## Features

- **Real Control Center status** in the Activity Bar:
  - whether the configured `openclaude` command is installed
  - the launch command being used
  - whether the launch shim injects `OPENCLAUDE_USE_OPENAI=1`
  - the current workspace folder
  - the launch cwd that will be used for terminal sessions
  - whether `.openclaude-profile.json` exists in the current workspace root
  - a conservative provider summary derived from the workspace profile or known environment flags
- **Project-aware launch behavior**:
  - `Launch OpenClaude` launches from the active editor's workspace when possible
  - falls back to the first workspace folder when needed
  - avoids launching from an arbitrary default cwd when a project is open
- **Practical sidebar actions**:
  - Launch OpenClaude
  - Launch in Workspace Root
  - Open Workspace Profile
  - Open Repository
  - Open Setup Guide
  - Open Command Palette
- **Built-in dark theme**: `OpenClaude Terminal Black`
- **Microsoft Foundry / Azure OpenAI**: optional wizard and settings store endpoint, API version, deployment name, and API key (Secret Storage); launch injects `OPENAI_*` and `AZURE_OPENAI_API_VERSION` into the OpenClaude terminal (see `docs/setup/advanced-setup.md` on the repo).

## Requirements

- VS Code `1.95+`
- `openclaude` available in your terminal PATH (`npm install -g @twigpine/openclaude@latest`)

## Automatic installation from the CLI

When `openclaude` starts in a VS Code, Cursor, Windsurf, or Antigravity
integrated terminal, it installs this extension from the VSIX that ships with
the CLI. It does not install Anthropic's `anthropic.claude-code` extension.

- Disable the automatic install with `autoInstallIdeExtension: false` in
  OpenClaude config, or `OPENCLAUDE_IDE_SKIP_AUTO_INSTALL=1` in the environment.
- Point the CLI at a trusted local build with
  `OPENCLAUDE_VSCODE_EXTENSION_VSIX=/path/to/openclaude-vscode.vsix`.
  The CLI checks the manifest's publisher and extension name. These fields
  do not authenticate the archive's author.
- `bun run build` in the repository root removes the previous
  `dist/openclaude-vscode.vsix` and builds a fresh archive. If the extension's
  `package.json` is absent, the build skips packaging with a warning. A malformed
  manifest or packaging error fails the build. Neither case leaves a bundled VSIX.

## Resuming sessions

**OpenClaude: Resume Session** reads the current workspace's saved conversations
from `~/.openclaude/projects/`, including long workspace paths. When a session lives in an alternate runtime directory, resume passes its resolved transcript path to the CLI so continued messages stay with that history. If you use
`OPENCLAUDE_CONFIG_DIR`, start VS Code with the same environment override as the
CLI so both read the same history. Claude Code's `CLAUDE_CONFIG_DIR` and
`~/.claude/` are separate and are not used for OpenClaude session discovery.

The chat's **New Chat** button and **OpenClaude: New Chat** command clear the
active session and displayed history. The next message starts a fresh conversation;
saved transcripts remain available through Resume Session. Switching to a saved
conversation during a response keeps Send disabled until that session starts.

## Commands

- `OpenClaude: Open Control Center`
- `OpenClaude: Launch in Terminal`
- `OpenClaude: Launch in Workspace Root`
- `OpenClaude: Open Repository`
- `OpenClaude: Open Setup Guide`
- `OpenClaude: Open Workspace Profile`
- `OpenClaude: New Chat` / `OpenClaude: Open Chat Panel` / `OpenClaude: Resume Session` / `OpenClaude: Abort Generation`
- `OpenClaude: Configure Azure / Foundry Chat (wizard)`
- `OpenClaude: Set Azure / Foundry API Key (Secret Storage)`
- `OpenClaude: Clear Azure / Foundry API Key`
- `OpenClaude: Open Azure / Foundry Settings`

## Microsoft Foundry / Azure OpenAI (terminal chat)

1. Command Palette → **OpenClaude: Configure Azure / Foundry Chat (wizard)** and enter endpoint, API version, deployment name, and API key; or set `openclaude.azure.*` in Settings and use **OpenClaude: Set Azure / Foundry API Key**.
2. Enable **OpenClaude: Azure: Enabled** (the wizard turns this on).
3. **OpenClaude: Launch in Terminal** — the extension merges env vars the OpenAI shim expects (`OPENCLAUDE_USE_OPENAI`, `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_MODEL`, `AZURE_OPENAI_API_VERSION`, and `OPENAI_AZURE_STYLE` when forced).

If you use `.openclaude-profile.json` for the same workspace, leave Azure injection off to avoid conflicting provider configuration.

## Settings

- `openclaude.launchCommand` (default: `openclaude`)
- `openclaude.terminalName` (default: `OpenClaude`)
- `openclaude.useOpenAIShim` (default: `false`)
- `openclaude.azure.*` — Foundry / Azure OpenAI terminal injection (see Settings UI)
- `openclaude.permissionMode` — chat permission mode

`openclaude.useOpenAIShim` only injects `OPENCLAUDE_USE_OPENAI=1` when Azure injection did not already set it. It does not configure endpoints or keys by itself.

On Windows, chat launches through `cmd.exe` to support npm's `.cmd` shims.
The configured launch command is trusted shell text; quote executable paths that
contain spaces. Model names, resume targets, and additional CLI arguments are
passed as literal arguments. CR/LF in those arguments is rejected because
`cmd.exe` cannot represent it safely. Custom batch wrappers must preserve quoted
arguments (as npm's `%*` forwarding does); wrappers that re-evaluate arguments
with `CALL` or delayed expansion are not supported by this quoting contract.

## Notes on Status Detection

- Provider status prefers the real workspace `.openclaude-profile.json` file when present.
- If no saved profile exists, the extension falls back to known environment flags available to the VS Code extension host.
- If the source of truth is unclear, the extension shows `unknown` instead of guessing.

## Development

From this folder:

```bash
npm run test
npm run lint
```

To package (optional):

```bash
npm run package
```

