<div align="center">
  <img src="docs/assets/openclaude-wordmark.png" alt="OpenClaude — Open terminal for any LLM" width="830">

  <p>
    <a href="https://trendshift.io/repositories/25807?utm_source=trendshift-badge&amp;utm_medium=badge&amp;utm_campaign=badge-trendshift-25807" target="_blank" rel="noopener noreferrer"><img src="https://trendshift.io/api/badge/trendshift/repositories/25807/daily?language=TypeScript" alt="Twigpine%2Fopenclaude | Trendshift" width="250" height="55"/></a>
    <a href="https://trendshift.io/repositories/25807?utm_source=trendshift-badge&amp;utm_medium=badge&amp;utm_campaign=badge-trendshift-25807" target="_blank" rel="noopener noreferrer"><img src="https://trendshift.io/api/badge/trendshift/repositories/25807/monthly?language=TypeScript" alt="Twigpine%2Fopenclaude | Trendshift" width="250" height="55"/></a>
    <a href="https://trendshift.io/repositories/25807?utm_source=repository-badge&amp;utm_medium=badge&amp;utm_campaign=badge-repository-25807" target="_blank" rel="noopener noreferrer"><img src="https://trendshift.io/api/badge/repositories/25807" alt="Twigpine%2Fopenclaude | Trendshift" width="250" height="55"/></a>
  </p>
</div>

OpenClaude is an open-source coding-agent CLI for cloud and local model providers.

Use OpenAI-compatible APIs, Gemini, GitHub Models, Codex OAuth, Codex, Ollama, Atomic Chat, and other supported backends while keeping one terminal-first workflow: prompts, tools, agents, MCP, slash commands, and streaming output.

[![PR Checks](https://github.com/Twigpine/openclaude/actions/workflows/pr-checks.yml/badge.svg?branch=main)](https://github.com/Twigpine/openclaude/actions/workflows/pr-checks.yml)
[![Release](https://img.shields.io/github/v/tag/Twigpine/openclaude?label=release&color=0ea5e9)](https://github.com/Twigpine/openclaude/tags)
[![npm downloads](https://img.shields.io/npm/dm/@twigpine/openclaude)](https://www.npmjs.com/package/@twigpine/openclaude)
[![Discussions](https://img.shields.io/badge/discussions-open-7c3aed)](https://github.com/Twigpine/openclaude/discussions)
[![Discord](https://img.shields.io/badge/Discord-join-5865F2?logo=discord&logoColor=white)](https://discord.gg/k68zFR6AcB)
[![X](https://img.shields.io/badge/X-@twigpine-000000?logo=x&logoColor=white)](https://x.com/twigpine)
[![Security Policy](https://img.shields.io/badge/security-policy-0f766e)](SECURITY.md)
[![License](https://img.shields.io/badge/license-MIT-2563eb)](LICENSE)

OpenClaude is also mirrored to Twigpine:
[gitlawb.com/node/repos/z6MkqDnb/openclaude](https://gitlawb.com/node/repos/z6MkqDnb/openclaude)

[Quick Start](#quick-start) | [Setup Guides](#setup-guides) | [Providers](#supported-providers) | [Development](#development) | [VS Code Extension](#vs-code-extension) | [Partners](#partners) | [Community](#community)

## Partners

<table align="center">
  <tr>
    <td align="center" width="150" height="80">
      <a href="https://twigpine.com">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="https://twigpine.com/logo-dark.png">
          <img src="https://twigpine.com/logo.png" alt="Twigpine logo" width="72">
        </picture>
      </a>
    </td>
    <td align="center" width="150" height="80">
      <a href="https://bankr.bot">
        <img src="https://bankr.bot/favicon.svg" alt="Bankr.bot logo" width="72">
      </a>
    </td>
    <td align="center" width="150" height="80">
      <a href="https://atomic.chat/">
        <img src="docs/assets/atomic-chat-logo.png" alt="Atomic Chat logo" width="72">
      </a>
    </td>
    <td align="center" width="150" height="80">
      <a href="https://mimo.mi.com">
        <img src="https://mimo.xiaomi.com/mimo-v2-pro/assets/logo.svg" alt="Xiaomi MiMo logo" width="136">
      </a>
    </td>
    <td align="center" width="150" height="80">
      <a href="https://www.atlascloud.ai/">
        <img src="docs/assets/atlas-cloud-banner.png" alt="Atlas Cloud logo" width="136">
      </a>
    </td>
  </tr>
  <tr>
    <td align="center"><a href="https://twigpine.com"><strong>Twigpine</strong></a></td>
    <td align="center"><a href="https://bankr.bot"><strong>Bankr.bot</strong></a></td>
    <td align="center"><a href="https://atomic.chat/"><strong>Atomic Chat</strong></a></td>
    <td align="center"><a href="https://mimo.mi.com"><strong>Xiaomi MiMo</strong></a></td>
    <td align="center"><a href="https://www.atlascloud.ai/"><strong>Atlas Cloud</strong></a></td>
  </tr>
  <tr>
    <td align="center" width="150" height="80">
      <a href="https://aimlapi.com/">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="docs/assets/aimlapi-logo-dark.svg">
          <img src="docs/assets/aimlapi-logo.svg" alt="AI/ML API logo" width="136">
        </picture>
      </a>
    </td>
    <td align="center" width="150" height="80">
      <a href="https://novita.ai/">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="docs/assets/novita-logo-dark.svg">
          <img src="docs/assets/novita-logo.svg" alt="Novita AI logo" width="136">
        </picture>
      </a>
    </td>
    <td align="center" width="150" height="80">
      <a href="https://www.apismart.ai">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="docs/assets/apismart-logo-dark.png">
          <img src="docs/assets/apismart-logo.png" alt="ApiSmart logo" width="120">
        </picture>
      </a>
    </td>
    <td align="center" width="150" height="80">
      <a href="https://concentrate.ai/">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="docs/assets/concentrate-logo-dark.svg">
          <img src="docs/assets/concentrate-logo.svg" alt="Concentrate logo" width="64">
        </picture>
      </a>
    </td>
    <td align="center" width="150" height="80">
      <a href="https://exa.ai/">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="docs/assets/exa-logo-dark.svg">
          <img src="docs/assets/exa-logo.svg" alt="Exa logo" width="110">
        </picture>
      </a>
    </td>
  </tr>
  <tr>
    <td align="center"><a href="https://aimlapi.com/"><strong>AI/ML API</strong></a></td>
    <td align="center"><a href="https://novita.ai/"><strong>Novita AI</strong></a></td>
    <td align="center"><a href="https://www.apismart.ai"><strong>ApiSmart</strong></a></td>
    <td align="center"><a href="https://concentrate.ai/"><strong>Concentrate</strong></a></td>
    <td align="center"><a href="https://exa.ai/"><strong>Exa</strong></a></td>
  </tr>
  <tr>
    <td align="center" width="150" height="80">
      <a href="https://www.gmicloud.ai/">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="docs/assets/gmi-cloud-logo-dark.svg">
          <img src="docs/assets/gmi-cloud-logo.svg" alt="GMI Cloud logo" width="120">
        </picture>
      </a>
    </td>
  </tr>
  <tr>
    <td align="center"><a href="https://www.gmicloud.ai/"><strong>GMI Cloud</strong></a></td>
  </tr>
</table>

## Why OpenClaude

- One CLI across cloud APIs and local model backends — no per-provider tooling
- Guided provider setup and saved profiles with `/provider`
- Coding-agent workflows in one place: bash, file tools, grep, glob, agents, tasks, MCP, and web tools
- A bundled VS Code extension for launch integration and theme support
- A pixel-art hero companion who reacts to what the agent is doing and plays its own signature move when you press Enter, from an arrow to an acorn (see [Meet your buddy](#meet-your-buddy))

## Quick Start

### Install

OpenClaude requires Node.js `>=24.22.1` for npm installs and runtime (Node 26 recommended/default). Bun is
only needed for source builds and local development.

```bash
npm install -g @twigpine/openclaude@latest
```

**Upgrading from `@gitlawb/openclaude`?** The package moved to the `@twigpine`
scope and the old one is no longer updated. Both packages provide the
`openclaude` command, so npm refuses to install one over the other — remove
the old one first:

```bash
npm uninstall -g @gitlawb/openclaude
npm install -g @twigpine/openclaude@latest
```

Your settings and sessions (`~/.openclaude` and `~/.openclaude.json`) are not
touched. Don't use `--force` to install over the old package instead: a later
uninstall of the old one would then remove the `openclaude` command. If that
happens, uninstall `@twigpine/openclaude` and install it again.

If you're on Arch Linux, you can install OpenClaude from the community-maintained [AUR package](https://aur.archlinux.org/packages/openclaude):
```bash
paru -S openclaude
```

If the install later reports `ripgrep not found`, install ripgrep system-wide and confirm `rg --version` works in the same terminal before starting OpenClaude.

**Verify / troubleshoot installed version:**

```bash
openclaude --version
npm view @twigpine/openclaude dist-tags
npm install -g @twigpine/openclaude@latest
```

**Update-lock recovery:** Global updates use `.update.lock` in the OpenClaude
configuration directory (`OPENCLAUDE_CONFIG_DIR`, or `~/.openclaude`). Existing
locks are never removed automatically, even when old, to avoid overlapping
package-manager installations. If an update was interrupted, first confirm that
all OpenClaude update processes and their package-manager children have stopped;
then remove only `.update.lock` from that directory and retry `openclaude update`.
Do not remove the lock while an update is running.

### Start

```bash
openclaude
```

Inside OpenClaude:

- run `/provider` for guided provider setup and saved profiles
- run `/onboard-github` for GitHub Models onboarding
- run `/search` to choose the web search backend (Exa by default) or add a search API key

> **Note:** OpenClaude does not automatically load project `.env` files. We recommend using the `/provider` command for setup, which saves provider profiles and credentials in `.openclaude-profile.json`. If you prefer environment variables, export them explicitly or run `openclaude --provider-env-file .env` for provider/setup variables. Export runtime/debug knobs from your shell or launcher.

### Resume or fork a conversation

Resume an existing conversation by session ID, or continue the most recent
conversation in the current directory:

```bash
openclaude --resume <session-id>
openclaude --continue
```

Add `--fork-session` to branch the conversation history into a new session ID
instead of reusing the original transcript:

```bash
openclaude --resume <session-id> --fork-session
openclaude --continue --fork-session
```

Forking is conversation branching only. It does not create filesystem isolation,
copy your working tree, or create a git worktree branch.

### Manage saved conversations

Run `/sessions` inside OpenClaude to list this project's saved conversations.
Press Enter on one to **Resume**, **Delete** (asks for confirmation, defaulting
to Cancel), or go **Back** to the list. As a shortcut, press `d` on a row and
then `d` again to delete it; any other key in between cancels. Deleting removes
the transcript and its sidecar files from disk and cannot be undone. The
session you are currently in is not listed and cannot be deleted.

In `/resume`, type a search query, then press Down and Enter on **Search deeply
using a background model** to search conversation contents with the background
search model, which can differ from the active chat model. This explicit action
sends transcript excerpts and session metadata to the model provider, including
from loaded sessions that do not match the query locally. Ordinary filtering
stays local. Deep search considers up to 100 loaded sessions within the active
filters, so older history may not be included. Transcript extraction uses up to
100 messages (the first 50 and last 50 for longer sessions), then keeps only the
first 2,000 extracted characters. Matches outside that excerpt may be missed.
Results remain available as more history loads; changing the query or active
filters clears the previous search. If a search fails, the picker shows an error
and lets you retry the same query.

### Background shells in print mode

After `openclaude -p` (`--print`) finishes a turn, it waits up to 60 seconds
for background shells to finish once input is closed, no commands are queued
and no other background work is active. A new turn restarts the wait.
When time runs out, OpenClaude stops the remaining shells and writes a notice
to stderr.

This also applies to shell commands started by `Monitor`. A notification
that starts a new turn resets the wait. A quiet monitor can therefore stop
after 60 seconds, even if the command is still running.

Set `OPENCLAUDE_PRINT_BACKGROUND_SHELL_WAIT_MS` in milliseconds (default
`60000`). Use `0` to stop the shells immediately or a negative value to wait
indefinitely, for example when a long build must finish.

### Workspace trust in headless runs

Non-interactive runs (`-p`/`--print`, the Agent SDK, and `stream-json`) do not
show the workspace trust dialog. Repository-controlled hooks and settings shell
helpers (`.openclaude/settings.json` and `.openclaude/settings.local.json`
`hooks`, `apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`,
`gcpAuthRefresh`, `otelHeadersHelper`, `statusLine`, and `fileSuggestion`) run
only after the workspace is trusted. The same applies to the `headersHelper` of
MCP servers in project and local scope.

To opt in explicitly: run `openclaude` interactively in the directory and
accept the trust dialog, run `openclaude --trust-workspace` once (this records
trust for the current workspace), or set `OPENCLAUDE_TRUST_WORKSPACE=1` for a
single headless process. With a subcommand, put the flag first:
`openclaude --trust-workspace mcp list`. Only trust directories you have
reviewed. When a repository-controlled helper is blocked, OpenClaude prints the
reason and these options to stderr.

In an SDK process, project hooks come only from the project the process was
started in. A query for another directory does not load that directory's project
hooks, even when it is trusted.

### Background sessions

Run long non-interactive prompts detached from the current terminal:

```bash
openclaude --bg "fix failing tests"
openclaude --bg --name auth-refactor "refactor auth middleware"
openclaude ps
openclaude logs auth-refactor
openclaude logs auth-refactor -f
openclaude kill auth-refactor
openclaude wait auth-refactor --timeout 30m --json
```

Wait for one local background session to reach a terminal state, for shell
scripts and CI jobs. `wait` prints nothing while waiting. Without `--json`
it prints one line for the terminal outcome (`exited with code 0`,
`failed with exit code <code>`, `failed after <signal>`, `was killed`, or
`became stale without an observable child outcome`); with `--json` it prints
a newline-terminated JSON result (schema version 1) with the keys
`version`, `id`, `status`, `exitCode`, `signal`, `terminalReason`,
`finishedAt`, `waitResult`, `error`, and `waitSignal`. If the waiter receives
SIGINT or SIGTERM while flushing a timeout result, it appends an interrupted
result. Read the last JSON line as the final outcome. The selector is a
session ID, session name, or unambiguous ID prefix, resolved once and then
pinned, so a reused name cannot retarget an active waiter. `--timeout`
accepts positive integer durations with `ms`, `s`, `m`, or `h` suffixes
(maximum 2147483647ms); without it, `wait` blocks until the session ends.
Exit codes are command-owned: 0 for a child exit code of 0; 1 for a failed,
signalled, killed, or stale child; 2 for invalid arguments, an unknown or
ambiguous selector, a build with background sessions disabled, or an internal
wait error (`waitResult`/`error` `internal_error` in JSON); 3 when
the process state is still unreadable when the timeout boundary is
classified (after the grace poll); 4 for missing,
unreadable, malformed, or replaced session metadata; 124 when the wait times
out without confirming a terminal result; 130 on SIGINT and 143 on SIGTERM to the
waiting client. There is no `--follow` flag; `openclaude logs <id-or-name>
-f` remains the log command.

Background sessions are local child processes. OpenClaude does not start a daemon
or network service, and permission/provider/model/settings flags are passed to
the child process the same way they are for a foreground `--print` run. Session
metadata and logs are stored under the resolved OpenClaude config directory,
usually `~/.openclaude/bg-sessions/`; `OPENCLAUDE_CONFIG_DIR` can point
OpenClaude somewhere else. `CLAUDE_CONFIG_DIR` is ignored for OpenClaude
background-session storage. Session names can be reused after older sessions
reach a terminal state; use the session ID to inspect older logs with the same
name. A naturally finished session is recorded as `exited` when its process
returns zero and `failed` when it returns nonzero or handles a termination
signal. `stale` remains the conservative result when the process disappears
without an observed outcome; an explicit successful `openclaude kill` is
recorded as `killed`, and `killed` takes precedence over a natural `exited` or
`failed` outcome for the same process. Terminal outcomes are stored separately
under `bg-sessions/terminal/`; deleting that directory makes finished sessions
fall back to liveness-derived status. OpenClaude does not infer POSIX signal
names on Windows.
Unobservable force termination, host crashes, and power loss remain `stale` on
every platform.

`openclaude logs <id-or-name> -f` follows the session selected at startup,
even if its name is later reused. It drains the final log bytes and stops when
that session reaches `exited`, `failed`, `killed`, or `stale`. Missing or
unreadable session metadata keeps the follower running; interrupt it to stop.
The command remains a log viewer and does not return the child's exit code.

`openclaude attach <id-or-name>` currently reports the matching session and
points to `openclaude logs <id> -f`; full terminal reattach is not implemented
for local background sessions yet.

`openclaude agents <prompt>` dispatches a background agent session the same way
`--bg` does, with flags that configure the spawned session:

```bash
openclaude agents "review the auth module" --model gpt-4o --permission-mode acceptEdits
openclaude agents "run the test suite" --add-dir ../lib --mcp-config ./mcp.json
```

Supported dispatch flags: `--add-dir`, `--settings`, `--mcp-config`,
`--plugin-dir`, `--permission-mode`, `--model`, `--effort`,
`--dangerously-skip-permissions`, and `-n/--name`. Bare `openclaude agents`
(with no prompt) still lists configured agents.

### OpenClaude config cutover

OpenClaude stores its own config under `~/.openclaude` and `~/.openclaude.json`
by default. It does not read `~/.claude`, project `.claude/` directories, or
`CLAUDE_CONFIG_DIR`; new users can start with an empty OpenClaude config and do
not need Claude Code installed.

If you previously used OpenClaude with `.claude` paths, migrate intentionally:
copy only the settings, commands, agents, skills, scheduled tasks, or other files
you personally created for OpenClaude into the matching `.openclaude` location.
Do not blanket-copy `.claude`, and do not copy Claude Code credentials or auth
files. For provider authentication, prefer running OpenClaude's provider setup
again or exporting provider-specific environment variables.

### Fastest OpenAI setup

With the direct OpenAI API, leaving `OPENAI_MODEL` unset uses `gpt-6-luna`
for the main conversation and background tasks. Set `OPENAI_MODEL` to override it.
Luna uses `reasoning_effort: "none"` for Chat Completions requests with tools.

macOS / Linux:

```bash
export OPENCLAUDE_USE_OPENAI=1
export OPENAI_API_KEY=sk-your-key-here

openclaude
```

Windows PowerShell:

```powershell
$env:OPENCLAUDE_USE_OPENAI="1"
$env:OPENAI_API_KEY="sk-your-key-here"

openclaude
```

### Fastest local Ollama setup

macOS / Linux:

```bash
export OPENCLAUDE_USE_OPENAI=1
export OPENAI_BASE_URL=http://localhost:11434/v1
export OPENAI_MODEL=qwen2.5-coder:7b

openclaude
```

Windows PowerShell:

```powershell
$env:OPENCLAUDE_USE_OPENAI="1"
$env:OPENAI_BASE_URL="http://localhost:11434/v1"
$env:OPENAI_MODEL="qwen2.5-coder:7b"

openclaude
```

For Ollama, OpenClaude uses Ollama's native chat API and requests a 32768-token
context window on each chat request so same-session history is not silently
truncated by Ollama's OpenAI-compatible shim. Set `OPENCLAUDE_OLLAMA_NUM_CTX`
or `OLLAMA_CONTEXT_LENGTH` if you need a different request-level context size.
See [Advanced Setup](docs/setup/advanced-setup.md#ollama-context-length) for
verification with `ollama ps`.

## Setup Guides

Beginner-friendly guides:

- [Non-Technical Setup](docs/getting-started/non-technical-setup.md)
- [Windows Quick Start](docs/getting-started/quick-start-windows.md)
- [macOS / Linux Quick Start](docs/getting-started/quick-start-mac-linux.md)

Advanced and source-build guides:

- [Advanced Setup](docs/setup/advanced-setup.md)
- [Smart Auto-Routing](docs/guides/smart-routing.md)
- [Agent Routing and Step Limits](docs/guides/agent-routing.md)
- [Headless gRPC Server](docs/guides/grpc-server.md)
- [Repo Map (codebase intelligence)](docs/guides/repo-map.md)
- [Skills](docs/guides/skills.md)
- [Android Install](docs/getting-started/android-install.md)
- [Local Agent Playbook (Ollama)](docs/guides/playbook.md)

## Supported Providers

| Provider | Setup Path | Notes |
| --- | --- | --- |
| OpenAI-compatible | `/provider` or env vars | Works with OpenAI, OpenRouter, DeepSeek, Groq, Mistral, LM Studio, and other compatible `/v1` servers |
| Z.AI GLM Coding Plan | `/provider` or OpenAI-compatible env vars | Uses `OPENAI_API_KEY` at `https://api.z.ai/api/coding/paas/v4`, defaults to `glm-5.2`, and offers the vision-capable `glm-5.3-flash` option |
| AI/ML API | `/provider` or `AIMLAPI_API_KEY` ([setup guide](docs/setup/aimlapi-setup.md)) | Uses `https://api.aimlapi.com/v1`, auto-detects the OpenAI-compatible route from `AIMLAPI_API_KEY`, sends OpenClaude attribution headers, and discovers chat-capable models from the public `/models` catalog |
| Merge Gateway | `/provider` or `MERGE_GATEWAY_API_KEY` ([setup guide](docs/setup/merge-gateway-setup.md)) | Multi-provider model router at `https://api-gateway.merge.dev/v1/openai`; supports Chat Completions, Responses, authenticated model discovery, and routing policies |
| Concentrate | `/provider` or `CONCENTRATE_API_KEY` | Unified OpenAI-compatible gateway at `https://api.concentrate.ai/v1`; defaults to `deepseek-v4-flash` and auto-discovers the chat model catalog |
| LLMTR | `/provider` or OpenAI-compatible env vars | Multi-model gateway at `https://llmtr.com/v1`; `/provider` and `--provider llmtr` default to `deepseek/deepseek-v4-flash`, while raw env setup must set `OPENAI_BASE_URL=https://llmtr.com/v1` and `OPENAI_MODEL`; accepts `LLMTR_API_KEY` or `OPENAI_API_KEY` after the route is selected and discovers tool-capable Chat Completions models from the public catalog |
| Command Code | `/provider` or OpenAI-compatible env vars | Hybrid OpenAI-compatible gateway at `https://api.commandcode.ai/provider/v1`; `/provider` and `--provider commandcode` default to `deepseek/deepseek-v4-flash`, while raw env setup must set `OPENAI_BASE_URL=https://api.commandcode.ai/provider/v1` and `OPENAI_MODEL`; requires `CMD_API_KEY`, `COMMANDCODE_API_KEY`, or the official `COMMAND_CODE_API_KEY` after the route is selected and discovers Chat Completions models from the public catalog. Claude models are unsupported by this Chat Completions integration |
| ApiSmart | `/provider` or `APISMART_API_KEY` | Uses `https://gw.apismart.ai/v1`, defaults to `DEEPSEEK_V4_FLASH`, and supports optional `APISMART_MODEL` plus authenticated model discovery |
| API Route | `/provider` or `API_ROUTE_API_KEY` | Uses `https://global.api-route.com/v1`, defaults to `claude-sonnet-4-6`, and supports optional `API_ROUTE_MODEL` plus authenticated model discovery |
| GMI Cloud | `/provider`, `--provider gmi-cloud`, or env vars | Uses `GMI_API_KEY` at `https://api.gmi-serving.com/v1` and defaults to `Qwen/Qwen3.8-Max`; `--provider gmi-cloud` also reads an optional `GMI_MODEL`, and the model list comes from authenticated discovery |
| OrcaRouter | `/provider`, or `ORCAROUTER_API_KEY` with `--provider orcarouter` | OpenAI-compatible model routing gateway at `https://api.orcarouter.ai/v1`, defaults to `openai/gpt-5.5`, with `orcarouter/auto` smart routing and authenticated model discovery. Existing environment setups must replace `OPENAI_API_KEY` with `ORCAROUTER_API_KEY`, even when a custom authentication header supplies the request credential. Custom headers remain supported. |
| Runcrate | `/provider` or `RUNCRATE_API_KEY` with `--provider runcrate` | OpenAI-compatible aggregating gateway at `https://api.runcrate.ai/v1`, defaults to `deepseek-ai/DeepSeek-V4.1-Flash`, with curated open models (DeepSeek, GLM, Qwen, GPT-OSS). Existing environment setups must replace `OPENAI_API_KEY` with `RUNCRATE_API_KEY`. Custom headers remain supported. |
| Hicap | `/provider` or OpenAI-compatible env vars | Uses `api-key` auth, discovers models from unauthenticated `/models`, and supports Responses mode for `gpt-` models |
| Requesty | `/provider` or OpenAI-compatible env vars | OpenAI-compatible gateway at `https://router.requesty.ai/v1` (regional: `https://router.eu.requesty.ai/v1`, `https://router.us.requesty.ai/v1`, `https://router.ap.requesty.ai/v1`); `/provider` and `--provider requesty` default to `openai/gpt-5-mini`, while raw env setup must set `OPENCLAUDE_USE_OPENAI=1`, `OPENAI_BASE_URL`, and `OPENAI_MODEL`; accepts `REQUESTY_API_KEY` or `OPENAI_API_KEY` after the route is selected, but sends `REQUESTY_API_KEY` only to these four Requesty URLs (any other `OPENAI_BASE_URL` uses `OPENAI_API_KEY`), and discovers chat models from the public `/models` catalog |
| Straitly | `/provider` or OpenAI-compatible env vars | OpenAI-compatible gateway at `https://api.straitly.ai/v1` providing access to more than 100 models; `/provider` and `--provider straitly` default to `deepseek/deepseek-v4-1-flash-1017`, while raw env setup must set `OPENCLAUDE_USE_OPENAI=1`, `OPENAI_BASE_URL`, and `OPENAI_MODEL`; accepts `STRAITLY_API_KEY` or `OPENAI_API_KEY` after the route is selected, sends `STRAITLY_API_KEY` only to `https://api.straitly.ai/v1` (any other `OPENAI_BASE_URL` uses `OPENAI_API_KEY`), and discovers chat models from the public `/models` catalog |
| Fireworks AI | `/provider` or env vars | First-class provider with 276 curated models (DeepSeek, Qwen, Llama, Gemma, and more); uses `FIREWORKS_API_KEY` |
| LongCat | `/provider` or env vars | Meituan LongCat OpenAI-compatible API at `https://api.longcat.chat/openai/v1`; uses `LONGCAT_API_KEY` and defaults to `LongCat-2.0` |
| ClinePass | `/provider` or env vars | AI model gateway with usage limits (5hr, weekly, monthly); uses `CLINE_API_KEY` at `https://api.cline.bot/api/v1` |
| Gemini | `/provider` or env vars | Supports API key only |
| Gemini on Vertex AI | `--provider gemini-vertex` or env vars | Native Gemini requests with Google ADC or an access token; [setup](docs/setup/advanced-setup.md#gemini-on-vertex-ai-native) |
| GitHub Models | `/onboard-github` | Interactive onboarding with saved credentials |
| ChatGPT plan | `/provider` → Add provider → OpenAI → ChatGPT plan, or `openclaude auth chatgpt-plan login` | Grant **Use your ChatGPT plan** in the local browser. List model IDs with `openclaude auth chatgpt-plan models`, then start `openclaude --provider chatgpt-plan --model <id>`. Uses the [public Responses API preview](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations). |
| Codex OAuth | `/provider` | Signs in to the ChatGPT Codex backend and stores Codex credentials securely |
| Codex | `/provider` | Uses existing Codex CLI auth, OpenClaude secure storage, or env credentials |
| Twigpine OpenGateway | Startup default, `/provider`, or env vars | Smart gateway at `https://api.twigpine.com/v1`; requires an API key from https://twigpine.com/console/gateway/keys and routes Xiaomi MiMo and other partner models by `OPENAI_MODEL` |
| OpenCode Zen | `/provider` or env vars | Pay-as-you-go AI gateway; uses `OPENCODE_API_KEY` via `https://opencode.ai/zen/v1`; shared key with OpenCode Go |
| OpenCode Go | `/provider` or env vars | $10/mo subscription for open models; discovers the live catalog from `https://opencode.ai/zen/go/v1`; uses `OPENCODE_API_KEY`; shared key with OpenCode Zen |
| Xiaomi MiMo | `/provider` or env vars | OpenAI-compatible API at `https://mimo.mi.com`; uses `MIMO_API_KEY` and defaults to `mimo-v2.5-pro` |
| NEAR AI | `/provider` or env vars | Unified gateway (Claude, GPT, Gemini + TEE open models); uses `NEARAI_API_KEY` at `https://cloud-api.near.ai/v1` |
| Cloudflare Workers AI | `/provider` or env vars | OpenAI-compatible API at `https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai/v1`; uses `CLOUDFLARE_API_TOKEN`. Replace `<ACCOUNT_ID>` with your Cloudflare account id. |
| Ollama | `/provider` or env vars | Local inference with no API key |
| Atomic Chat | `/provider`, env vars, or `bun run dev:atomic-chat` | Local Model Provider; auto-detects loaded models |
| Rapid-MLX | `/provider` or `--provider rapid-mlx` | Local Apple Silicon server at `http://localhost:8000/v1`; no API key; used only when explicitly selected (does not claim port 8000 from vLLM or other local servers) |
| Bedrock / Vertex / Foundry | env vars | Anthropic-family cloud routes; Vertex is for Claude on Vertex AI, not arbitrary Model Garden models |

ChatGPT plan sign-in is for local use. In `/provider`, choose a model after sign-in to save the plan as your active provider. Use **Disconnect ChatGPT plan** to sign out. OpenClaude stores one registration and its tokens in `chatgpt-plan.json` in your OpenClaude config directory (owner-only on Unix). Keep this file private. Running `openclaude auth chatgpt-plan logout` clears the local tokens and attempts to revoke the remote session. If OpenClaude cannot confirm revocation, check ChatGPT Settings and disconnect the app there if it is still connected. The host and client IDs remain for future sign-ins. If the refresh token expires or is revoked, run `openclaude auth chatgpt-plan login` again. Codex stays signed in.

## What Works

- **Tool-driven coding workflows**: Bash, file read/write/edit, grep, glob, agents, tasks, MCP, and slash commands
- **Streaming responses**: Real-time token output and tool progress
- **Tool calling**: Multi-step tool loops with model calls, tool execution, and follow-up responses
- **Images**: URL and base64 image inputs for providers that support vision. Paste from the clipboard with Ctrl+V (Alt+V on Windows). 1080p/4K screenshots still attach. If processing fails and the image is over the 5MB payload limit or the 8000px API edge, the prompt shows that error instead of "No image found". For Anthropic requests containing more than 20 images (including retained conversation history and tool results), local images must fit within 2000×2000 pixels. On Amazon Bedrock and Google Cloud Vertex AI, document blocks also count toward that 20-block threshold. OpenClaude attempts to resize them before sending; if processing cannot produce a compliant image, it reports an actionable error rather than silently dropping attachments. Resize the affected images or start a new conversation with fewer images (or documents on those partners).
- **Provider profiles**: Guided setup plus saved user-level provider profile support
- **Local and remote model backends**: Cloud APIs, local servers, and Apple Silicon local inference
- **Codebase intelligence (repo map)**: Structural map of the repository ranked by PageRank importance, auto-injected into context when the `REPO_MAP` flag is enabled or the `REPO_MAP` environment variable is set. Inspect with `/repomap` (2048-token default). See [docs/guides/repo-map.md](docs/guides/repo-map.md) for details.
- **A companion with signature moves**: A truecolor pixel-art hero who lives beside your prompt and reacts when you work. See below.

## Meet Your Buddy

Run `/buddy` to hatch a companion — a truecolor pixel-art hero who stands
beside your prompt and plays their signature move when you submit a message
(each form has its own move). In the full color sprite, its mood follows the
agent: it thinks while the model streams, gets busy while tools run, hops
when a turn finishes, celebrates after a long task, flinches when a request
fails, and dozes off after five quiet minutes. The line-art and one-line
fallbacks don't show moods.

In terminals that support the kitty graphics protocol (iTerm2 3.6+, kitty,
Ghostty, WezTerm; not inside tmux or screen) the buddy is drawn as a smooth,
anti-aliased image about 4 rows tall instead of the pixel sprite. The CLI
asks the terminal at startup; `/buddy images off` keeps the pixel sprite.

```
/buddy                  hatch (first run) or pet your companion
/buddy set twig         the pine marten, OpenClaude's flagship — acorn lob
/buddy set robin        the green archer — arrow shot on every Enter
/buddy set nova         little astronaut — charges a full-width energy wave
/buddy set inky         octopus — long-reach punch that snaps back
/buddy set merlin       twinkling sparkle stream
/buddy set kage         spinning shuriken
/buddy set ember        dragon fire with a real heat gradient
/buddy set corsair      cannonball with smoke trail
/buddy set keynote      leather-jacket stage presenter — tosses a glowing chip
/buddy dance            a few seconds of dancing
/buddy images off       always use the pixel sprite (on to undo)
/buddy name Pip         rename your companion
/buddy set random       back to your rolled hero
```

Forms also accept their old ids (`robinhood`, `kaio`, `strawhat`). Companions
respect `prefersReducedMotion` (no animation or Enter move), degrade gracefully
to line art in low-color terminals, and can be silenced with `/buddy mute`.
The full sprite (24 columns × 10 rows) and the Enter move need a terminal at
least 100 columns wide; narrower terminals show a one-line face.

## Provider Notes

OpenClaude supports multiple providers, but behavior is not identical across all of them.

- Anthropic-specific features may not exist on other providers
- Tool quality depends heavily on the selected model
- Smaller local models can struggle with long multi-step tool flows
- Some providers impose lower output caps than the CLI defaults, and OpenClaude adapts where possible
- AI/ML API uses the OpenAI-compatible route, defaults to `gpt-4o`, and only surfaces chat-capable models from its public catalog
- Twigpine OpenGateway is the fresh-install startup default and requires an API key from https://twigpine.com/console/gateway/keys. It uses one OpenAI-compatible base URL (`https://api.twigpine.com/v1`; the older `opengateway.gitlawb.com` address still works) and defaults to `auto`, the gateway's smart routing. `/model` lists the gateway's active models from a cached copy of its live list, on top of a catalog floor of `auto`, `mimo-v2.6-pro`, and `mimo-v2.6-flash`; see [Advanced Setup](docs/setup/advanced-setup.md#twigpine-opengateway) for how the list is cached and refreshed, and what happens when a refresh fails. Do not pin the base URL to `/v1/xiaomi-mimo`.
- Z.AI GLM Coding Plan uses `https://api.z.ai/api/coding/paas/v4` with `glm-5.2` by default. On that direct route, GLM-5.3-Flash is selectable as `glm-5.3-flash` and accepts image input. Its OpenClaude effort choices are `low`, `high`, and `xhigh`, with `xhigh` requesting Z.AI `max`; GLM-5.3 and the existing GLM-5.2 query controls remain supported. These capabilities are not claimed for gateways that happen to carry the same model name.
- Xiaomi MiMo uses `api-key` header auth on the direct OpenAI-compatible route and currently does not support `/usage` reporting in OpenClaude
- GitHub Copilot serializes sub-agent execution by default to reduce Premium Request consumption — see [Agent Routing and Step Limits](docs/guides/agent-routing.md#github-copilot-sub-agent-optimization) for tuning

For best results, use models with strong tool/function calling support.



## Agents

Route different agents to different models (cost optimization, splitting work
by model strength), cap sub-agent tool steps with `maxSteps`, and tune GitHub
Copilot sub-agent behavior. Configured via settings, agent frontmatter, and
environment variables:

- per-agent provider/model overrides via `agentModels` + `agentRouting` in `~/.openclaude/settings.json`
- model-only routes that reuse your current provider's credentials
- built-in agents (`Explore` and `Plan` [feature-gated], `verification` [feature-gated: requires `VERIFICATION_AGENT` + `tengu_hive_evidence`], `code-reviewer` [requires diff inline]) routable by type name

See [Agent Routing and Step Limits](docs/guides/agent-routing.md) for the full guide.

## Web Search and Fetch

[Exa](https://exa.ai) is the default web search backend. With no setup, `WebSearch` on non-Anthropic models uses Exa's keyless free tier, which has per-second and daily limits. Run `/search` to pick a backend, add an API key, or test search:

```text
/search              # pick a backend
/search key exa      # add an Exa API key (hidden input) for higher limits
/search remove-key   # remove a saved Exa key
/search status       # show which backend handles searches
/search test         # run a test search
/search anysearch    # select AnySearch (works without a key)
/search key anysearch # optionally add an AnySearch API key in the hidden input
/search keenable     # select Keenable (works without a key)
/search key keenable # optionally add a Keenable API key in the hidden input
```

Other backends in the auto chain that you configure with a key (Tavily, Brave, Firecrawl, …) run before the Exa free tier, and DuckDuckGo is the last-resort fallback. When the active provider is Ollama, OpenClaude uses the signed-in local Ollama Web Search endpoint ahead of the free tier. Set `OLLAMA_API_KEY` to enable the hosted Ollama endpoint as a fallback. Set `EXA_FREE_TIER=0` if searches should never go to Exa without a key. See [Web Search Providers](src/tools/WebSearchTool/README_SEARCH_PROVIDERS.md) for every backend and option.

If you use AI/ML API as your model provider, `/search aimlapi` (or `WEB_SEARCH_PROVIDER=aimlapi`) runs searches through the AI/ML API Toolbox `web/search` tool with your configured AI/ML API credential: `AIMLAPI_API_KEY`, or `OPENAI_API_KEY` when `OPENAI_BASE_URL` is the canonical `https://api.aimlapi.com/v1` endpoint. Each search is billed to your AI/ML API balance at a variable price, and every run requests a $0.025 cost limit. It is only used when you select it and never joins the `auto` order. See [Web Search Providers](src/tools/WebSearchTool/README_SEARCH_PROVIDERS.md#aiml-api-toolbox-websearch) for credential restrictions and request details.

AnySearch is available as an explicit backend with `/search anysearch` or `WEB_SEARCH_PROVIDER=anysearch`. `ANYSEARCH_API_KEY` is optional; anonymous access has lower service limits. Set `ANYSEARCH_MAX_RESULTS` to an integer from 1 to 10 (default 10) to control the requested result count. AnySearch does not change the `auto` search order.

Keenable is available as an explicit backend with `/search keenable` or `WEB_SEARCH_PROVIDER=keenable`. `KEENABLE_API_KEY` is optional; keyless access is rate-limited per IP. Keenable does not change the `auto` search order.

> **Note:** DuckDuckGo fallback works by scraping search results and may be rate-limited, blocked, or subject to DuckDuckGo's Terms of Service.

For Anthropic-native backends and Codex responses, OpenClaude keeps the native provider web search behavior unless you pick a specific backend with `/search` (for example `/search exa`).

To select Ollama search explicitly, use `WEB_SEARCH_PROVIDER=ollama`. A local Ollama route uses its configured `OPENAI_BASE_URL` or `OLLAMA_BASE_URL`; hosted search sends `OLLAMA_API_KEY` only to `https://ollama.com/api/web_search`.

`WebFetch` works, but its basic HTTP plus HTML-to-markdown path can still fail on JavaScript-rendered sites or sites that block plain HTTP requests.

Set a [Firecrawl](https://firecrawl.dev) API key if you want Firecrawl-powered search/fetch behavior:

```bash
export FIRECRAWL_API_KEY=your-key-here
```

With Firecrawl enabled:

- `WebSearch` can use Firecrawl's search API while the Exa free tier remains the default free path for non-Claude models
- `WebFetch` uses Firecrawl's scrape endpoint instead of raw HTTP, handling JS-rendered pages correctly

Free tier at [firecrawl.dev](https://firecrawl.dev) includes 500 credits. The key is optional.

`WebFetch` can also scrape pages through the [AI/ML API](https://aimlapi.com) Toolbox with your AI/ML API key. Each fetched page is one paid Toolbox run (about $0.0013; each run requests a $0.005 cost limit), so it is used only when you choose it:

```bash
export AIMLAPI_API_KEY=your-aimlapi-key
export WEB_FETCH_PROVIDER=aimlapi
```

`WEB_FETCH_PROVIDER=aimlapi` takes precedence over a Firecrawl key for `WebFetch`. Having `AIMLAPI_API_KEY` set without it does not change how pages are fetched. See [AI/ML API Setup](docs/setup/aimlapi-setup.md#webfetch-through-the-aiml-api-toolbox).

## Headless gRPC Server

OpenClaude can run as a headless gRPC service with bidirectional streaming —
integrate its agentic capabilities into other applications, CI/CD pipelines,
or custom UIs. Start it with `npm run dev:grpc`; a test CLI client ships with
the repo. See [Headless gRPC Server](docs/guides/grpc-server.md) for configuration
and client generation from `src/proto/openclaude.proto`.

## Development

Use Node.js `>=24.22.1` (Node 26 recommended/default) and Bun `1.4.4` for source builds.

```bash
bun install
bun run build
node dist/cli.mjs
```

Day-to-day commands:

- `bun run dev` — build and launch from source
- `bun test` — full unit suite (Bun's built-in runner)
- `bun test path/to/file.test.ts` — focused runs for the areas you touch
- `bun run test:coverage` — coverage to `coverage/lcov.info` plus a visual report at `coverage/index.html` (`bun run test:coverage:ui` rebuilds just the UI)
- `bun run smoke` — smoke checks
- `bun run doctor:runtime`, `bun run verify:privacy`; for PR intent scanning, use the fresh-upstream, explicit-ref workflow in the [local pre-push validation contract](CONTRIBUTING.md#validation)

Focused suites: `bun run test:provider`, `bun run test:provider-recommendation`.

To benchmark the launcher module compile cache, build the CLI and run:

```bash
bun run build
bun run benchmark:startup
```

The benchmark and built OpenClaude launcher require Node `>=24.22.1`;
Node 26 is recommended/default.

The benchmark defaults to 30 separate-process warm runs and 10 isolated
empty-cache runs. It reports the median, IQR, MAD, first cache-populating run,
first warm-up, Node/OS/CPU details, bundle size, and commit. Direct bundle
timings are included only as a secondary diagnostic; the full launcher result
is the decision signal. Use
`bun run benchmark:startup -- --warm-runs 40 --cold-runs 10` to request a
larger sample set. The benchmark records results without enforcing a timing
threshold in CI.

OpenClaude leaves Node's standard compile-cache controls authoritative. Set
`NODE_DISABLE_COMPILE_CACHE=1` to disable the optimization, including for V8
coverage runs that require uncached compilation.

Before opening or updating a PR, run the authoritative [local pre-push validation contract](CONTRIBUTING.md#validation). The commands below are useful for narrow iteration, but they do not replace that required preflight:

- `bun run build`
- `bun run smoke`
- `bun run test:coverage` when your change affects shared runtime or provider logic
- focused `bun test ...` runs for the files and flows you changed

## Repository Structure

- `src/` - core CLI/runtime
- `scripts/` - build, verification, and maintenance scripts and tests
- `tests/` - bin, build, and SDK suites
- `docs/` - setup, contributor, and project documentation
- `web/` - documentation website
- `vscode-extension/openclaude-vscode/` - VS Code extension
- `.github/` - repo automation, templates, and CI configuration
- `bin/` - CLI launcher entrypoints
- `vendor/` - vendored runtime shims

## VS Code Extension

The repo includes a VS Code extension in [`vscode-extension/openclaude-vscode`](vscode-extension/openclaude-vscode) for OpenClaude launch integration, provider-aware Control Center, in-editor chat, theme support, and optional **Microsoft Foundry / Azure OpenAI** configuration (endpoint, API version, deployment, API key via Secret Storage) injected into launched terminals. The CLI installs this extension automatically in a supported editor terminal instead of installing Anthropic's `anthropic.claude-code` extension. See that folder's [README](vscode-extension/openclaude-vscode/README.md).

## Security

If you believe you found a security issue, see [SECURITY.md](SECURITY.md).

## Community

- Use [GitHub Discussions](https://github.com/Twigpine/openclaude/discussions) for Q&A, ideas, and community conversation
- Use [GitHub Issues](https://github.com/Twigpine/openclaude/issues) for confirmed bugs and actionable feature work
- Join the [Discord](https://discord.gg/k68zFR6AcB) to chat with the community in real time
- Follow [@twigpine on X](https://x.com/twigpine) for updates and announcements

## Contributing

Contributions are welcome. For larger changes, open an issue first so the
scope is clear before implementation. See [Development](#development) for the
build, test, and pre-PR validation commands.

## Disclaimer

OpenClaude is an independent community project and is not affiliated with, endorsed by, or sponsored by Anthropic.

OpenClaude originated from the Claude Code codebase and has since been substantially modified to support multiple providers and open use. "Claude" and "Claude Code" are trademarks of Anthropic PBC. See [LICENSE](LICENSE) for details.

## License

MIT for OpenClaude contributors' modifications; the derived Claude Code remains Anthropic's. [See more](LICENSE).
