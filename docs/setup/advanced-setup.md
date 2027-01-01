# OpenClaude Advanced Setup

This guide is for users who want source builds, Bun workflows, provider profiles, diagnostics, or more control over runtime behavior.

## Install Options

OpenClaude requires Node.js `>=24.22.1` for npm installs and runtime (Node 26 recommended/default). Bun is
only required when building or running from source.

### Option A: npm

```bash
npm install -g @twigpine/openclaude@latest
```

### Option B: From source with Bun

Use Bun `1.4.4` for source builds. Older Bun versions can fail during `bun run build`.

```bash
git clone https://github.com/Twigpine/openclaude.git
cd openclaude

bun install
bun run build
npm link
```

### Option C: Run directly with Bun

```bash
git clone https://github.com/Twigpine/openclaude.git
cd openclaude

bun install
bun run dev
```

## Custom model picker option

Set `TWIGPINE_CUSTOM_MODEL_OPTION` to the model ID to add to OpenClaude's
model picker. Use `TWIGPINE_CUSTOM_MODEL_OPTION_NAME` for its label and
`TWIGPINE_CUSTOM_MODEL_OPTION_DESCRIPTION` for its description. The picker
skips duplicates and the GitHub provider uses its own list.

Each of these three settings falls back to its `ANTHROPIC_` spelling if
the corresponding `TWIGPINE_` name is absent in the same source. Using a
legacy shell setting triggers one deprecation notice per process.

## Provider Examples

An explicit `--provider` selection is reapplied after settings environment
variables are loaded. If the selection becomes invalid, reapplication raises a
validation error instead of continuing with another provider enabled by settings.
A runtime settings update rejected during provider validation keeps the
previously active provider and transport configuration.
For `--provider custom-anthropic`, keep `ANTHROPIC_BASE_URL` set to a non-Anthropic
endpoint and provide `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY`.

### OpenAI

```bash
export OPENCLAUDE_USE_OPENAI=1
export OPENAI_API_KEY=sk-...
export OPENAI_MODEL=gpt-6.2-sol
```

The direct OpenAI `/model` picker includes GPT-6.3 Astra, GPT-6.2 Sol,
GPT-6.1 Terra, GPT-6 Luna, and earlier Astra and Sol releases. These
[OpenAI API models](https://developers.openai.com/api/docs/models/all)
have a 1,050,000-token context window and a 128,000-token output limit.
Account access varies. Codex and ChatGPT plan use separate model lists.

On direct OpenAI and Azure deployments named with the exact API model ID,
GPT-6 Astra, Sol, and Terra default to Responses. GPT-5.4 Pro and GPT-5.2 Pro
require Responses. Custom Azure deployment names still need explicit settings.

GPT-6 Luna defaults to Chat Completions without a catalog effort setting.
[Luna requires reasoning to be disabled for Chat Completions tool calls](https://developers.openai.com/api/docs/models/gpt-6-luna),
so OpenClaude suppresses selected effort on those requests. Set
`OPENAI_API_FORMAT=responses` to use reasoning with tools.

### XML tool calls on OpenAI-compatible gateways

Some models, including GLM and Qwen, write `<tool_call>` blocks in a streamed
Chat Completions reply. OpenClaude can recover these calls even when the
gateway sends whitespace or part of the opening tag in a separate chunk.
Calls inside closed reasoning blocks are ignored. An unclosed `<think>` tag
alone does not suppress a later call.

A complete XML example in visible text can also be interpreted as a tool
request. Keep permission prompts enabled for tools such as `Bash`.

### Codex via ChatGPT auth

`codexplan` maps to GPT-5.6 Sol on the Codex backend with high reasoning.
`codexspark` maps to GPT-5.3 Codex Spark for faster loops.

Full Codex aliases such as `gpt-5.6-sol` also use the Codex backend when no
base URL is configured. To use the direct OpenAI API with those model names,
set `OPENAI_BASE_URL=https://api.openai.com/v1` explicitly. The `[1m]` context
tag preserves the same route, including when combined with a reasoning query.

Codex streams accept both LF and CRLF line endings. Text deltas reset the
query idle timer with either format. Keepalive comments alone do not.

If you use the in-app provider wizard, choose `Codex OAuth` to open ChatGPT sign-in in your browser and let OpenClaude store Codex credentials securely.

If you already use the Codex CLI, OpenClaude reads `~/.codex/auth.json` automatically. You can also point it elsewhere with `CODEX_AUTH_JSON_PATH` or override the token directly with `CODEX_API_KEY`.

For file-based automatic detection, an explicit `CODEX_AUTH_JSON_PATH` must
resolve both an access token and an account ID under the runtime's credential
rules. A missing, malformed, or incomplete file does not select Codex ahead of
another usable provider credential. The `CODEX_API_KEY`, `CHATGPT_ACCOUNT_ID`,
and `CODEX_ACCOUNT_ID` environment overrides take priority over file detection.

If you set `CODEX_API_KEY` manually and are not relying on `auth.json` or stored
Codex OAuth credentials, also set `CHATGPT_ACCOUNT_ID` (or
`CODEX_ACCOUNT_ID`).

```bash
export OPENCLAUDE_USE_OPENAI=1
export OPENAI_MODEL=codexplan

# optional if you do not already have ~/.codex/auth.json
export CODEX_API_KEY=...
export CHATGPT_ACCOUNT_ID=...

openclaude
```

### DeepSeek

```bash
export OPENCLAUDE_USE_OPENAI=1
export OPENAI_API_KEY=sk-...
export OPENAI_BASE_URL=https://api.deepseek.com/v1
export OPENAI_MODEL=deepseek-v4-flash
```

Use `deepseek-v4-pro` when you want the stronger model. `deepseek-chat` and `deepseek-reasoner` remain available as DeepSeek's legacy API aliases.

### Google Gemini

```bash
export OPENCLAUDE_USE_GEMINI=1
export GEMINI_API_KEY=...
export GEMINI_MODEL=gemini-3-flash-preview
```

Without `ANTHROPIC_DEFAULT_OPUS_MODEL` or `GEMINI_MODEL` set to a
non-empty value, the `opus` and `best` model aliases resolve to
`gemini-3.8-flash`, the replacement for the retired `gemini-2.5-pro`.

### Gemini on Vertex AI (native)

Use the native Gemini endpoint with an explicit CLI or environment selection:

```bash
# For global npm installs, install the optional ADC package:
npm i -g google-auth-library
gcloud auth application-default login
export GEMINI_VERTEX_PROJECT=my-gcp-project
export GEMINI_VERTEX_LOCATION=global
openclaude --provider gemini-vertex --model gemini-3.8-flash
```

Alternatively set `OPENCLAUDE_USE_GEMINI_VERTEX=1` and
`GEMINI_VERTEX_MODEL=gemini-3.8-flash`. Project aliases are checked in order:
`GEMINI_VERTEX_PROJECT`, `GOOGLE_CLOUD_PROJECT`, `GCLOUD_PROJECT`,
`GOOGLE_PROJECT_ID`. ADC may supply the project when none is set. ADC supports
`GOOGLE_APPLICATION_CREDENTIALS` and the ambient Google credential chain.

For bearer authentication, set `GEMINI_ACCESS_TOKEN` to a Google OAuth access
token and supply a project. `GEMINI_VERTEX_AUTH_MODE=adc` or `access-token`
selects the mode explicitly; otherwise a nonblank token selects access-token
mode and the default is ADC. An explicit `--model` or session `/model`
overrides `GEMINI_VERTEX_MODEL`. Location defaults to `global`;
`gemini-3.5-flash` requires the global endpoint.

This routing stage supports env/CLI selection. Saved native Vertex profiles,
the `/provider` setup preset, and profile launcher/bootstrap integration are
deferred to the profile/UI follow-up. Existing saved profiles for other providers
remain available. Native requests support text, tools, and base64 images/PDFs;
URL media sources must be supplied as base64. Streaming emits the completed
response as Anthropic-shaped events.

### Claude on Vertex AI

The Vertex route uses Anthropic's Claude-on-Vertex API. It is not a general
Vertex AI Model Garden adapter for Gemini or arbitrary partner models; use the
native Gemini-on-Vertex route above for Gemini on Vertex, the direct Gemini
provider for Google AI Studio, and OpenAI-compatible routes for compatible
third-party gateways.

Authentication uses Google Application Default Credentials through
`google-auth-library`. There is no `OPENAI_API_KEY`-style API key for this
route. **For global npm installs, install the auth package on demand** (it is
not bundled by default — see [Optional provider packages](#optional-provider-packages)):

```bash
npm i -g google-auth-library
```

Authenticate with either local Application Default Credentials (ADC) or a
service-account key file:

```bash
# Option 1 — local ADC (interactive, uses your own Google account):
gcloud auth application-default login

# Option 2 — service-account key file (headless / CI):
export GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json
```

Minimal setup:

```bash
export OPENCLAUDE_USE_VERTEX=1
export ANTHROPIC_VERTEX_PROJECT_ID=my-gcp-project
export GOOGLE_CLOUD_PROJECT=my-gcp-project
export CLOUD_ML_REGION=us-east5

openclaude --model claude-sonnet-4-6
```

`CLOUD_ML_REGION` is optional and defaults to `us-east5`. Model-specific
Vertex region override variables are also supported for Claude models; see
`src/utils/envUtils.ts` for the current override names.

### Gemini via OpenRouter

```bash
export OPENCLAUDE_USE_OPENAI=1
export OPENAI_API_KEY=sk-or-...
export OPENAI_BASE_URL=https://openrouter.ai/api/v1
export OPENAI_MODEL=google/gemini-2.5-pro
```

OpenRouter model availability changes over time. If a model stops working, try another current OpenRouter model before assuming the integration is broken.

When the configured base URL is on `openrouter.ai`, model requests carry OpenRouter's [app attribution headers](https://openrouter.ai/docs/app-attribution) (`HTTP-Referer`, `X-OpenRouter-Title` and `X-OpenRouter-Categories`), so usage shows up as OpenClaude in your OpenRouter activity and counts toward OpenClaude's public app ranking. They name the app only, and OpenClaude does not add them for any other base URL. To attribute usage to your own app instead, set your own `HTTP-Referer` in `ANTHROPIC_CUSTOM_HEADERS`; OpenClaude then sends none of its own.

For Claude models (`anthropic/claude-*`) on chat completions, OpenClaude also turns on OpenRouter's [prompt caching](https://openrouter.ai/docs/features/prompt-caching), so turns that reuse the cache read the repeated prompt at a cheaper price. The cache expires after five minutes without use, and writing it costs more than normal input (1.25x), so sessions with long pauses save less. These requests include OpenClaude's session ID as `session_id`, which asks OpenRouter to prefer the same upstream provider for the whole session (it can still fall back to another) and groups the session's requests in your OpenRouter logs. Set `DISABLE_PROMPT_CACHING=1` to turn this off.

### Ollama

```bash
ollama pull llama3.3:70b

export OPENCLAUDE_USE_OPENAI=1
export OPENAI_BASE_URL=http://localhost:11434/v1
export OPENAI_MODEL=llama3.3:70b
```

#### Ollama Context Length

OpenClaude sends the current conversation history to Ollama on each turn and
uses Ollama's native chat API for Ollama endpoints. Native chat lets OpenClaude
send `options.num_ctx` with each request, so Ollama receives a 32768-token
context window by default instead of falling back to the smaller context often
used by Ollama's OpenAI-compatible `/v1/chat/completions` shim.

To choose a different request-level context size, set
`OPENCLAUDE_OLLAMA_NUM_CTX` before launching OpenClaude:

```bash
export OPENCLAUDE_OLLAMA_NUM_CTX=65536
```

You can also start Ollama with a global context length:

macOS / Linux:

```bash
# Stop any existing Ollama app/server first, then run:
OLLAMA_CONTEXT_LENGTH=32768 ollama serve
```

Windows PowerShell:

```powershell
# Quit any existing Ollama app/server first, then run:
$env:OLLAMA_CONTEXT_LENGTH="32768"
ollama serve
```

After a chat request, verify the loaded model is using the requested context:

```bash
ollama ps
```

Check the `CONTEXT` column. If it still shows a small value such as `4K` after a
new OpenClaude request, stop the existing Ollama app/server, start it again, and
retry the request.

Use a concrete recall test after changing the setting, such as asking the model
to repeat the first topic from the current chat. Questions like "do you remember our
conversation?" can trigger generic local-model disclaimers even when history is
present.

#### Tool Calls Written As Text

Some local models, such as `qwen2.5-coder`, sometimes write a tool call into
their reply instead of returning a structured tool call. For streaming
responses from Ollama endpoints, OpenClaude tries to recover these calls and
runs them as normal tool calls, with the usual permission checks. It
recognizes:

- JSON in the shape `{"name": "...", "arguments": ...}` or
  `{"type": "function", "function": {"name": "...", "arguments": ...}}`,
  where `arguments` is an object or a JSON-encoded object string such as
  `"{\"command\":\"ls\"}"`. Any other `arguments` value (missing, `null`,
  an array, a number, a boolean, or a string that is not a JSON-encoded
  object) does not stop recovery: the call is still recovered, with `{}` as its
  input. The call must have `"name"` or `"type"` as its first key when it
  is not fenced, and can stand on its own or sit in a fenced block
  (with or without a `json` label), when it ends the reply or the text after
  it starts with `{` (even if that text is not JSON). The conditions listed
  for the last case below do not apply here.
- `<tool_call>` blocks used by Qwen-family templates.
- A fenced call followed by more explanation, but only when all of these
  hold:
  - The reply contains exactly two ```` ``` ```` markers anywhere, including
    inline backticks in prose.
  - Its only fence lines (lines starting with ```` ``` ```` or `~~~`) are
    an opening ```` ```json ```` or ```` ``` ```` line and a closing
    ```` ``` ```` line, each on its own line.
  - The lines between them contain only the call.
  - The call is exactly `{"name": "...", "arguments": {...}}`: a non-blank
    `name` string, an `arguments` object (not a JSON-encoded string), and no
    other keys.
  - The reply has no reasoning tags: `<think>`, `<thinking>`,
    `<reasoning>`, `<thought>` or `<reasoning_scratchpad>`, opening or
    closing.
  - The reply has no `<tool_call`, `<function=` or `<arg_key>` text
    anywhere.
  - Nothing else in the reply was recovered as a call.

  If any condition fails, the reply stays text for this case, even when the
  call itself looks valid.

This recovery is a heuristic based on the reply's text. It can run a call that
the model only meant as an example, for instance a single fenced example in
exactly the format above, even when the text after it says not to run it.
Keep permission prompts enabled for tools such as `Bash` when you use a model
that writes tool calls as text.

### Atomic Chat (local, Apple Silicon)

```bash
export OPENCLAUDE_USE_OPENAI=1
export OPENAI_BASE_URL=http://127.0.0.1:1337/v1
export OPENAI_MODEL=your-model-name
```

No API key is needed for Atomic Chat local models.

Or use the profile launcher:

```bash
bun run dev:atomic-chat
```

Download Atomic Chat from [atomic.chat](https://atomic.chat/). The app must be running with a model loaded before launching.

### LM Studio

```bash
export OPENCLAUDE_USE_OPENAI=1
export OPENAI_BASE_URL=http://localhost:1234/v1
export OPENAI_MODEL=your-model-name
```

### Together AI

```bash
export OPENCLAUDE_USE_OPENAI=1
export OPENAI_API_KEY=...
export OPENAI_BASE_URL=https://api.together.xyz/v1
export OPENAI_MODEL=meta-llama/Llama-3.3-70B-Instruct-Turbo
```

### Groq

```bash
export OPENCLAUDE_USE_OPENAI=1
export GROQ_API_KEY=gsk_...
export OPENAI_BASE_URL=https://api.groq.com/openai/v1
export OPENAI_MODEL=llama-3.3-70b-versatile
```

`GROQ_API_KEY` matches the built-in Groq gateway preset. `OPENAI_API_KEY` also works as a fallback on the generic OpenAI-compatible path, but `GROQ_API_KEY` is the preferred variable for Groq-specific setup.

### OpenCode Zen (pay-as-you-go)

```bash
export OPENCLAUDE_USE_OPENAI=1
export OPENCODE_API_KEY=...
export OPENAI_BASE_URL=https://opencode.ai/zen/v1
export OPENAI_MODEL=gpt-5.4

openclaude
```

OpenCode Zen is a pay-as-you-go AI gateway with models including GPT, Claude, Gemini,
Qwen, MiniMax, GLM, Kimi, Grok, Big Pickle, DeepSeek, and Nemotron. Uses the same
`OPENCODE_API_KEY` as OpenCode Go. Get your key from https://opencode.ai.

### OpenCode Go (subscription)

```bash
export OPENCLAUDE_USE_OPENAI=1
export OPENCODE_API_KEY=...
export OPENAI_BASE_URL=https://opencode.ai/zen/go/v1
export OPENAI_MODEL=glm-5.3

openclaude
```

OpenCode Go is a $10/mo subscription for open models (GLM, Kimi, DeepSeek,
MiMo, MiniMax, Qwen, and more). OpenClaude refreshes the model list from the
live `GET /zen/go/v1/models` endpoint, so newly launched models appear in the
picker without a release. Uses the same `OPENCODE_API_KEY` as OpenCode Zen.
OpenClaude automatically sends the session and product identity headers that
OpenCode Go requires for prompt caching and traffic attribution.

### Twigpine OpenGateway

```bash
export OPENCLAUDE_USE_OPENAI=1
export OPENAI_BASE_URL=https://api.twigpine.com/v1
export OPENGATEWAY_API_KEY=ogw_live_...
export OPENAI_MODEL=auto
```

The OpenGateway route is the fresh-install startup default and requires an API
key from https://twigpine.com/console/gateway/keys. Keep the base URL at `/v1`
and switch models with `/model` or `OPENAI_MODEL`. The older
`https://opengateway.gitlawb.com/v1` address still works for existing setups.

New setups default to `auto`, the gateway's smart routing: it may select an
eligible free model for a key with no credits, subject to free-usage quotas and
rate limits. For funded keys, routing starts with the cheapest model expected
to handle the request. The `x-gateway-served-model` response header names the
model that answered. OpenGateway setups keep a saved profile's model or an
`OPENAI_MODEL` you already set; settings tied to another provider's endpoint
are not adopted by the fresh-install default.

`/model` shows the gateway's list of active models from the public
`GET https://api.twigpine.com/v1/models` endpoint (no key needed). OpenClaude
caches that list for an hour and fetches it again at startup once the cache has
expired, so a model the gateway adds shows up on the next launch an hour or more
later; press `r` in `/model` to refresh it on demand. If the startup refresh
fails, the picker keeps showing the last cached list, so a model the gateway has
retired since then can stay listed until a refresh succeeds. A manual refresh
discards the cached list first, so if it fails only the catalog floor below
remains until the next successful refresh. `auto` (smart routing),
`mimo-v2.6-pro`, and `mimo-v2.6-flash` form the route's catalog floor, kept even
when the list has never been fetched. A saved provider profile's own model list
or an `availableModels` allowlist can still narrow what the picker shows.

### Xiaomi MiMo

```bash
export OPENCLAUDE_USE_OPENAI=1
export MIMO_API_KEY=...
export OPENAI_BASE_URL=https://api.xiaomimimo.com/v1
export OPENAI_MODEL=mimo-v2.5-pro
```

The `/provider` Xiaomi MiMo preset uses the same endpoint and stores the key as `MIMO_API_KEY`. `OPENAI_API_KEY` also works as a compatibility fallback, but `MIMO_API_KEY` keeps the profile tied to the MiMo route.

### NEAR AI

```bash
export OPENCLAUDE_USE_OPENAI=1
export NEARAI_API_KEY=...
export OPENAI_BASE_URL=https://cloud-api.near.ai/v1
export OPENAI_MODEL=anthropic/claude-sonnet-4-6

openclaude
```

NEAR AI is a unified OpenAI-compatible gateway that proxies Anthropic, OpenAI,
and Google models alongside TEE-hosted open models (GLM 5.1, Qwen3.5, Kimi K2.6).
All models are accessible from a single endpoint with one API key.
Get your key from https://cloud.near.ai/dashboard/organizations.

Model IDs use `provider/model-name` format (e.g. `anthropic/claude-opus-4-7`,
`openai/gpt-5.5`, `google/gemini-3.5-flash`, `zai-org/GLM-5.1-FP8`).

For direct TEE completions (lower latency, verifiable privacy):

```bash
export OPENAI_BASE_URL=https://qwen35-122b.completions.near.ai/v1
```

### Cloudflare Workers AI

```bash
export OPENCLAUDE_USE_OPENAI=1
export CLOUDFLARE_API_TOKEN=...
export OPENAI_BASE_URL=https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai/v1
export OPENAI_MODEL=@cf/meta/llama-3.3-70b-instruct-fp8-fast
```

Replace `<ACCOUNT_ID>` with your Cloudflare account id (visible in the Cloudflare dashboard URL). `OPENAI_API_KEY` also works as a compatibility fallback, but `CLOUDFLARE_API_TOKEN` keeps the profile tied to the Cloudflare preset. The `/provider` Cloudflare Workers AI preset stores the token under `CLOUDFLARE_API_TOKEN`.

### Mistral

```bash
export OPENCLAUDE_USE_MISTRAL=1
export MISTRAL_API_KEY=...
export MISTRAL_MODEL=devstral-latest
```

### Azure OpenAI

```bash
export OPENCLAUDE_USE_OPENAI=1
export OPENAI_API_KEY=your-azure-key
export OPENAI_BASE_URL=https://your-resource.openai.azure.com/openai/deployments/your-deployment/v1
export OPENAI_MODEL=gpt-4o
```

### Microsoft Foundry / Azure OpenAI (resource URL + deployment)

When your endpoint is the **resource base URL** (not the full `.../deployments/.../v1` path), set `OPENAI_MODEL` to the **deployment name** and `AZURE_OPENAI_API_VERSION` to your API version. The OpenAI shim builds:

`{base}/openai/deployments/{OPENAI_MODEL}/chat/completions?api-version={AZURE_OPENAI_API_VERSION}`

and sends the key in the `api-key` header for Azure hosts.

```bash
export OPENCLAUDE_USE_OPENAI=1
export OPENAI_API_KEY=your-azure-key
export OPENAI_BASE_URL=https://your-resource.openai.azure.com
export OPENAI_MODEL=your-deployment-name
export AZURE_OPENAI_API_VERSION=2024-12-01-preview
```

If your hostname is not detected as Azure (for example some inference endpoints), force Azure URL and header behavior:

```bash
export OPENAI_AZURE_STYLE=1
```

### Fireworks AI

Fireworks AI provides a fully OpenAI-compatible endpoint. Model IDs use the full path format `accounts/fireworks/models/<model-name>`.

```bash
export OPENCLAUDE_USE_OPENAI=1
export FIREWORKS_API_KEY=fw_your_key_here
export OPENAI_BASE_URL=https://api.fireworks.ai/inference/v1
export OPENAI_MODEL=accounts/fireworks/models/llama-v3p1-70b-instruct
```

The **OpenClaude VS Code extension** can store the key in Secret Storage and set these variables for you when you launch from the Control Center. See `vscode-extension/openclaude-vscode/README.md`.

## Optional provider packages

To keep the default `npm i -g @twigpine/openclaude` install small and
warning-free, a few provider SDKs and the native image library are **not
bundled**. They are loaded on demand, and the CLI prints an `npm install <pkg>`
hint (add `-g` for the global CLI) if you enable a feature whose package is
missing. Install only what you need:

**Image handling note:** default global installs do **not** ship `sharp`. Install it with `npm i -g sharp` when an image needs resizing, compression, or BMP-to-PNG conversion. Clipboard images, dragged image paths, and Read tool results can pass through without it when their format and size already meet the applicable API and token limits. Read may require compression even when the same image fits the clipboard's byte limit. Common uncompressed 24/32-bit BMP screenshots are converted after opting in; missing processing support produces installation guidance rather than an empty-clipboard message. This opt-in is intentional for published installs; it is not an accidental omission.

| Feature | Trigger | Install |
| --- | --- | --- |
| AWS Bedrock | `OPENCLAUDE_USE_BEDROCK=1` | `npm i -g @anthropic-ai/bedrock-sdk`. Profile-based auth (`~/.aws/credentials`) additionally needs `@aws-sdk/credential-providers` and `@aws-sdk/client-sts`; model listing needs `@aws-sdk/client-bedrock`. Proxy and skip-auth setups may also need `@aws-sdk/credential-provider-node`, `@smithy/node-http-handler`, or `@smithy/core`. The CLI prints the exact missing package if you hit one. |
| Azure Foundry | `OPENCLAUDE_USE_FOUNDRY=1` | `npm i -g @anthropic-ai/foundry-sdk @azure/identity` |
| Claude on Vertex AI / Gemini ADC / Gemini on Vertex AI | `OPENCLAUDE_USE_VERTEX=1` / Gemini ADC auth / `OPENCLAUDE_USE_GEMINI_VERTEX=1` | `npm i -g google-auth-library` |
| Image resizing, compression, and BMP clipboard conversion | image processing required to meet format, byte or token limits; in-budget supported images can pass through | `npm i -g sharp` (intentionally opt-in; prebuilt releases load it externally only when processing requires it) |
| Optional error reporting | `SENTRY_DSN` is set | `npm i -g @sentry/node@11.9.0`. Without this package installed, setting `SENTRY_DSN` has no effect and reporting is silently disabled. |

When installing OpenClaude from source (`bun install`), all of these are
already present as dev dependencies, so source/dev builds need no extra steps.

## Node.js heap size

The installed CLI relaunches Node with `--max-old-space-size=8192` unless a heap
limit is already present in `NODE_OPTIONS` or `process.execArgv`. On 32-bit Node
builds (for example `armv7l`) the default is `1024` instead, because 32-bit V8
wraps a value of `4096` or more into a heap of a few megabytes and aborts at
startup. Explicit heap settings are used as given, so keep them below `4096` on
32-bit hosts. That fixed cap is too large for small containers and too small for
high-RAM workstations.

To size the V8 old-space heap as a percentage of available memory (cgroup or OS
constraint when Node reports a real byte cap, otherwise total system RAM), pass
the percentage through the OpenClaude launcher. OpenClaude converts
`--max-old-space-size-percentage` and
`OPENCLAUDE_NODE_MAX_OLD_SPACE_SIZE_PERCENTAGE` to an explicit
`--max-old-space-size` in megabytes so the same command works on every supported
Node version, including `24.22.1`:

```bash
openclaude --max-old-space-size-percentage=50
openclaude --max-old-space-size-percentage=75
```

Heap size precedence, earlier wins:

1. `--max-memory=<MB>` (explicit megabyte override)
2. `--max-old-space-size-percentage`
3. `OPENCLAUDE_NODE_MAX_OLD_SPACE_SIZE_PERCENTAGE`
4. `OPENCLAUDE_NODE_MAX_OLD_SPACE_SIZE_MB`
5. Default `8192` (`1024` on 32-bit Node)

Putting the native flag in `NODE_OPTIONS` or
`node --max-old-space-size-percentage=…` only works on Node versions that accept
that option. When a supporting
Node already applied that native flag, OpenClaude leaves it in place and does
not append `8192`. Launcher-only flags (`--max-old-space-size-percentage`,
`--max-memory=`) are still stripped so Commander can start. That native-flag
short-circuit also skips OpenClaude’s numbered precedence, including
`--max-memory`. If a valid percentage is requested but available memory cannot
be measured, OpenClaude prints one warning on stderr and uses the default instead
of an unrelated megabyte environment value.

## Experimental Code Mode

Code Mode is an opt-in interactive mode in which the model writes JavaScript for the `REPL` tool instead of calling primitive tools one at a time. One script can chain dependent calls, run independent calls in parallel, transform intermediate results, and return only the reduced result the model needs.

Enable it for an interactive session from the process environment:

```bash
export OPENCLAUDE_EXPERIMENTAL_CODE_MODE=1
openclaude
```

A truthy user-level settings environment value can also enable it. An explicit falsy value in an accepted source wins over a truthy value elsewhere. Project and local settings are ignored for this variable, so cloning a repository cannot opt you in. The first interactive use asks for explicit acknowledgement. Print, SDK, MCP, and other programmatic entrypoints always keep the direct tool surface, even when the variable is set.

Code Mode is provider-neutral: it does not require an Anthropic account, a particular cloud provider, or a particular Claude model. Generated-code quality still depends on the active model, and weaker models may make more scripting mistakes.

Scripts run in a sealed QuickJS runtime. They can use documented tool functions and ordinary JavaScript data manipulation, including `async`/`await` and `Promise.all`, but they have no direct host filesystem, process-control, network, module-loader, or environment-variable access. Shell and file effects occur only through the same canonical tools available to the session. One script can contain at most 100,000 characters. Foreground scripts stop after ten minutes, excluding time spent waiting for permission answers. Timeout and runtime failures return a tool error to the model instead of ending the session. Background or detached inner execution is rejected in this version.

Programmatic fanout is bounded. One script can run at most 8 inner calls concurrently, 100 inner calls total, 50 mutation calls, 25 shell or process calls, and 5 Agent calls. Agent calls are synchronous foreground invocations. Inputs that request background execution, teams, worktree isolation, model overrides, or mode control are rejected rather than approximated.

Primitive tools are exposed under their exact names, such as `Read`, `Edit`, `Bash`, and `Agent`, and under lower-case ergonomic aliases such as `read`, `edit`, `bash`, and `agent`. MCP tools that are enabled for the session keep their canonical names and permission identities. When a canonical MCP name is not a legal JavaScript identifier, the model can invoke it through the generic `tool(name, input)` function. Tools that are unavailable to the session, recursive `REPL` calls, and control-plane tools fail closed instead of silently disappearing.

A typical orchestration can search, edit, and test in one model turn:

```js
await Read({ file_path: 'src/example.ts' })
await Edit({
  file_path: 'src/example.ts',
  old_string: 'const enabled = false',
  new_string: 'const enabled = true',
})
const test = await Bash({ command: 'bun test src/test/example.test.ts' })
return { updated: 'src/example.ts', test }
```

For permissions, a script like the one above can first require approval of the outer `REPL` call when your rules prompt for `REPL`. Approval of that script does not bypass inner rules: the `Edit` and `Bash` calls still use their usual tool names, validation, hooks, and permission prompts.

If the active agent's tool restrictions exclude `REPL`, the agent can still call its permitted tools directly. Session permission rules continue to apply.

Permissions and hooks keep their usual meaning. Rules and `PreToolUse` hooks for `REPL` apply to the script as a whole, and an interactive `REPL` prompt lets you inspect the code before approval. Rules and hooks for inner tools such as `Bash`, `Edit`, or MCP tools apply under those same tool names inside the script. In prompting permission modes, inner calls prompt as they would outside Code Mode. Plan mode allows the sealed outer script to run because the runtime itself has no direct side effects; each inner mutation is still denied under the inner tool's normal plan-mode check. In `dontAsk` mode, an unapproved script cannot prompt and is denied, so `REPL` is hidden and the direct primitive tools remain visible unless `REPL` itself is explicitly pre-approved. Refusing an inner call without a comment stops the script; a refusal with a comment can be returned to the script so it can choose different work. `PostToolUse` hooks for `REPL` receive structured script output, including the exact code, reduced result, stdout, stderr, error metadata, and tools used. A hook can replace that output with `hookSpecificOutput.updatedToolOutput` before it reaches model context, rendering, or session persistence. The legacy `updatedMCPToolOutput` field remains MCP-only.

When auto mode would classify a script for approval, its complete serialized classifier input must fit within 32,000 characters. The serialized form includes the tool name and can include JSON escaping. Calls eligible for classification that exceed this budget go to manual approval. Plan mode still permits the outer wrapper under its read-only policy, subject to explicit permission rules.

The main conversation emphasizes meaningful inner activity such as edits and command results rather than the JavaScript source. The transcript keeps a compact Code row for the outer script. Keyboard transcript navigation can expand that row to reveal the exact source, and click expansion is also available. Session transcripts store the outer script, its structured result, and virtual inner tool activity as audit provenance. Those virtual inner messages are not replayed to the model as independent direct tool calls; the model receives the reduced outer `REPL` result instead.

Audit provenance is bounded in aggregate as well as per message. One script has a conservative 256 KiB UTF-8 budget for virtual inner audit rows, including space reserved for an elision marker. Rows that no longer fit are represented in that marker with counts, tool-use IDs, error state, and compact mutation evidence rather than being dropped without a trace.

Large structured script output is also bounded before it enters live session state or the JSONL transcript. When the serialized structured output exceeds 16,000 UTF-8 bytes, the complete serialized output is written to the existing session `tool-results` artifact store. The inline structured result keeps status, duration, tool usage, error metadata, bounded excerpts, and the artifact path, size, and preview. `PostToolUse` replacement runs before this artifact spill, so a hook redaction cannot accidentally persist the pre-redaction output.

To resume a Code Mode session, enable Code Mode as shown above, then run `openclaude --resume` in an interactive terminal and select the session. If you know its ID, run `openclaude --resume <session-id>`. Clear any explicit Code Mode opt-out in your environment or user settings first. SDK resume rejects Code Mode sessions and points to this CLI workflow. A session created with direct tools keeps its original tool contract when resumed.

## Environment Variables

### Custom (Anthropic-compatible) APIs

For an endpoint that accepts Anthropic's native Messages API, set its base URL,
Bearer token, and model directly. Do not set `OPENCLAUDE_USE_OPENAI`; that
selects the OpenAI-compatible transport instead.

```bash
export ANTHROPIC_BASE_URL=https://anthropic-proxy.example
export ANTHROPIC_AUTH_TOKEN=your-provider-token
export ANTHROPIC_MODEL=your-model-name
openclaude
```

`ANTHROPIC_AUTH_TOKEN` is sent as `Authorization: Bearer ...`. The
`/provider` → `Add provider` menu uses that Bearer-token setup as **Custom
(Anthropic-compatible)**, including optional extra request headers. For a
directly configured endpoint that instead requires Anthropic's native
`x-api-key` authentication, set `ANTHROPIC_API_KEY` in place of the Bearer
token; do not set both credentials.

#### Auto mode on a self-hosted Messages API

To let a trusted server such as vLLM review tool calls, configure the custom
Anthropic endpoint and credentials above. Set the following variable in the
launching shell and request auto mode explicitly.

```bash
export OPENCLAUDE_AUTO_MODE_BASE_URL="$ANTHROPIC_BASE_URL"
openclaude --permission-mode auto
```

Trusting the endpoint alone leaves auto mode off. You can select auto mode
with the CLI flag above or set `permissions.defaultMode` to `"auto"` in
your user settings. OpenClaude ignores this default in shared project settings.

The URL must match exactly, including scheme, port and path. Use HTTP or
HTTPS without embedded credentials, a query or a fragment. Project settings
cannot set this trust decision. Unset `OPENCLAUDE_AUTO_MODE_BASE_URL` and
restart to restore normal provider selection for auto mode. This setting
does not grant access to Anthropic OAuth credentials.

The endpoint receives conversation context and proposed actions. It must
support `/v1/messages` and forced tool calls for the classifier. Its model
can approve unsafe actions without a prompt, so use an isolated environment.
The interactive CLI displays this warning when auto mode is active.

![Auto mode warning on a third-party provider](../images/self-hosted-auto-mode.png)

#### Keeping a subscription (OAuth) session through a local proxy

Pointing `ANTHROPIC_BASE_URL` at any host other than `api.anthropic.com`
normally switches the client to API-key mode, so a signed-in subscription
session is dropped. To route traffic through a **local, transparent** proxy
(compression, request inspection, caching) that forwards the `Authorization`
and `anthropic-beta` headers to Anthropic unchanged, opt in with
`ANTHROPIC_FIRST_PARTY_PROXY_HOSTS` — a comma-separated `host[:port]` allowlist
that extends first-party detection:

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:47821
export ANTHROPIC_FIRST_PARTY_PROXY_HOSTS=127.0.0.1:47821
openclaude   # OAuth session persists; traffic rides the local proxy
```

Only loopback hosts (`127.0.0.1`, `[::1]`, `localhost`) are ever honored, so
the setting can never route OAuth tokens off the machine — a non-loopback entry
is ignored. Write IPv6 in bracket form (`[::1]` or `[::1]:8080`). An entry with
a port matches that port only; an entry without a port matches any port on the
host. Without this variable the behavior is unchanged.

| Variable | Required | Description |
|----------|----------|-------------|
| `OPENCLAUDE_USE_OPENAI` | OpenAI-compatible only | Set to `1` to enable the OpenAI-compatible provider path |
| `OPENAI_API_KEYS` | One of `OPENAI_API_KEYS` or `OPENAI_API_KEY` for non-local OpenAI-compatible cloud routes* | Comma-separated OpenAI-compatible API key pool. Takes precedence over `OPENAI_API_KEY` and rotates to the next key on auth, quota, or rate-limit failures (`*` not needed for local models like Ollama, LM Studio, Atomic Chat, or other local OpenAI-compatible proxies). |
| `OPENAI_API_KEY` | Required only when `OPENAI_API_KEYS` is unset or empty for non-local OpenAI-compatible cloud routes* | Your API key (`*` not needed for local models like Ollama, LM Studio, Atomic Chat, or other local OpenAI-compatible proxies). A comma-separated list also enables key rotation. |
| `OPENAI_MODEL` | OpenAI-compatible only | Model name such as `gpt-4o`, `deepseek-v4-flash`, or `llama3.3:70b` |
| `OPENAI_BASE_URL` | No | API endpoint, defaulting to `https://api.openai.com/v1` |
| `OPENAI_API_BASE` | No | Compatibility alias for `OPENAI_BASE_URL` |
| `API_TIMEOUT_MS` | No | Request timeout in milliseconds, shared by the OpenAI-compatible and native Anthropic paths (default: `600000`, or 10 minutes). The value must be a safe positive integer; invalid, empty, zero, negative, or fractional values fall back to the applicable default, and values above `2147483647` are capped. For generic OpenAI-compatible requests, direct GitHub Copilot Responses, and Copilot chat-to-Responses fallback requests it is a time-to-response-headers deadline that is disarmed once headers arrive, so it does not limit response streaming. For native Anthropic clients it sets the Anthropic SDK request timeout, and for the non-streaming fallback it overrides that path's own default (`120000` on remote sessions, `300000` otherwise) under the same validation and clamping. Export this runtime setting from your shell or launcher; the provider env-file loader ignores runtime/debug settings, so a value configured only there leaves the default in effect. First-party Codex OAuth Responses retain their existing timeout handling. |
| `OPENCLAUDE_OLLAMA_NUM_CTX` | Ollama only | Request-level Ollama context window. Defaults to `32768`; set a larger value for longer same-session history if your model and hardware can handle it. |
| `OLLAMA_BASE_URL` | Ollama only | Optional Ollama server base URL used for model discovery and the signed-in local Web Search proxy. The Ollama provider profile normally supplies the equivalent `OPENAI_BASE_URL`. |
| `OLLAMA_API_KEY` | Ollama Web Search only | Enables hosted Ollama search at `https://ollama.com/api/web_search` and acts as a fallback when the configured local Ollama search endpoint is unavailable. |
| `OPENCLAUDE_NODE_MAX_OLD_SPACE_SIZE_MB` | No | Explicit V8 old-space heap cap in megabytes for the Node launcher. Used only when `--max-memory`, `--max-old-space-size-percentage`, and `OPENCLAUDE_NODE_MAX_OLD_SPACE_SIZE_PERCENTAGE` are all unset. Default `8192` (`1024` on 32-bit Node). |
| `OPENCLAUDE_NODE_MAX_OLD_SPACE_SIZE_PERCENTAGE` | No | Size the V8 old-space heap as a percentage (greater than 0, up to 100) of constrained/container memory when Node reports it, otherwise total system RAM. Converted to `--max-old-space-size` for compatibility across supported Node versions. Precedence, earlier wins: `--max-memory` → `--max-old-space-size-percentage` → this variable → `OPENCLAUDE_NODE_MAX_OLD_SPACE_SIZE_MB` → default `8192` (`1024` on 32-bit Node). |
| `OPENCLAUDE_OPENAI_CONTEXT_WINDOWS` | No | JSON map of OpenAI-compatible model names to context windows, such as `{"custom-model":1000000}`. Use this when a custom provider does not expose context metadata from `/v1/models`. |
| `OPENCLAUDE_OPENAI_MAX_OUTPUT_TOKENS` | No | JSON map of OpenAI-compatible model names to max output tokens, such as `{"custom-model":32768}`. Use this when a custom provider does not expose output-limit metadata from `/v1/models`. |
| `OPENCODE_API_KEY` | OpenCode Zen / Go | Shared API key for OpenCode Zen (pay-as-you-go) and OpenCode Go (subscription); get yours from https://opencode.ai |
| `MIMO_API_KEY` | Xiaomi MiMo route | Xiaomi MiMo API key for `https://api.xiaomimimo.com/v1`; mirrored into the OpenAI-compatible auth env when the MiMo route is active |
| `OPENCLAUDE_USE_GEMINI` | Gemini only | Set to `1` to enable the direct Gemini provider path |
| `GEMINI_API_KEY` / `GOOGLE_API_KEY` | Gemini API-key auth | Gemini API key for direct Gemini setup |
| `GEMINI_MODEL` | Gemini only | Model name such as `gemini-3-flash-preview` or `gemini-3.8-flash` |
| `GEMINI_BASE_URL` | No | Override the Gemini base URL |
| `OPENCLAUDE_USE_MISTRAL` | Mistral only | Set to `1` to enable the dedicated Mistral provider path |
| `MISTRAL_API_KEY` | Mistral only | Mistral API key |
| `MISTRAL_MODEL` | Mistral only | Model name such as `devstral-latest` |
| `MISTRAL_BASE_URL` | No | Override the Mistral base URL |
| `CODEX_API_KEY` | Codex only | Codex or ChatGPT access token override |
| `CHATGPT_ACCOUNT_ID` / `CODEX_ACCOUNT_ID` | Codex only | Required for manual Codex env setup when the account id is not coming from `auth.json` or stored OAuth credentials |
| `CODEX_AUTH_JSON_PATH` | Codex only | Path to a Codex CLI `auth.json` file |
| `CODEX_HOME` | Codex only | Alternative Codex home directory |
| `OPENCLAUDE_EXPERIMENTAL_CODE_MODE` | No | Set to `1` to opt interactive sessions into experimental Code Mode. Project and local settings cannot enable it. See Experimental Code Mode above for consent, permission, timeout, visibility, and resume behavior. |
| `OPENCLAUDE_MAX_RETRIES` | No | Maximum retry attempts for retryable API failures, capped at 100 (default: 10). Set to `0` to disable retries after the initial request. If unset, deprecated `CLAUDE_CODE_MAX_RETRIES` is still honored for compatibility. |
| `OPENCLAUDE_MAX_TURNS` | No | Per-prompt **local** interactive REPL turn cap for the in-process query loop. Defaults to `50`. Set a larger positive integer for long autonomous local interactive sessions (for example models that take many small tool steps). CLI `--max-turns 0` explicitly disables this cap and prints a cautionary warning. Precedence for a valid override: CLI `--max-turns` → this env var → legacy `CLAUDE_CODE_MAX_TURNS` (only when this var is unset/empty) → `/config` → Max turns (interactive) → `50`. If this env var is set but invalid (zero, negative, non-integer), the default `50` is used and lower layers are not consulted — same pattern as `OPENCLAUDE_MAX_RETRIES`. Does not apply to remote-backed interactive sessions (`connect` / `ssh` / `--remote`). |
| `OPENCLAUDE_CONTINUATION_NUDGE` | No | Controls the automatic "Continue with the task" nudge when the model stops without tool calls. `full` (default) nudges on high-confidence truncation signals (an unclosed Markdown fence, unbalanced brackets, a trailing connector or non-terminal punctuation) and the prose-intent heuristics ("Let me...", "next step is to...", a trailing colon, or `◻`). `structural` nudges only on the high-confidence truncation signals. `off` disables the nudge entirely. Export it from your shell or launcher. Provider profiles and `--provider-env-file` do not support it. |
| `OPENCLAUDE_RETRY_DELAY_MS` | No | Base retry delay in milliseconds for APIs that do not send `Retry-After`; exponential backoff starts from this value, capped at 60000 (default: 500) |
| `OPENCLAUDE_QUERY_IDLE_TIMEOUT_MS` | No | Foreground QueryGuard inactivity timeout in milliseconds. Defaults to 300000 (5 minutes) and can also be changed interactively through `/config` → Query idle timeout; this environment variable takes precedence over the saved preference. The saved preference applies to the next foreground query. Use a larger positive integer to allow longer gaps between observable query activity. This does not change provider transport stream watchdogs, lease expiry, or human-interaction suspension. The hard maximum below still wins, so raise `OPENCLAUDE_QUERY_HARD_MAX_MS` too when the desired idle interval exceeds it. Invalid, zero, negative, fractional, or timer-overflow environment values are ignored with a warning and use the default rather than the saved preference. |
| `OPENCLAUDE_QUERY_HARD_MAX_MS` | No | Foreground query hard maximum in milliseconds. Defaults to 1800000 (30 minutes). Each `/goal` continuation turn starts a fresh hard-maximum window, so a goal run is bounded by its turn limit rather than by one window. Use a larger positive integer for long autonomous sessions; invalid, zero, negative, fractional, or timer-overflow values are ignored with a warning. |
| `OPENCLAUDE_INTERRUPT_TRACE` | No | Set to `1` or `true` to retain a bounded, privacy-safe interruption lifecycle trace in memory. Disabled by default. The trace contains only allowlisted lifecycle metadata—never prompts, responses, tool arguments, credentials, or raw error messages. |
| `OPENCLAUDE_INTERRUPT_TRACE_FILE` | No | Optional absolute JSONL output path used only when `OPENCLAUDE_INTERRUPT_TRACE` is enabled. On Linux, missing parent directories are created privately and every parent is opened through `/proc/self/fd` without following symbolic links before the final regular file is appended. If the file already exists, its mode is reset to `0600` on every append, so do not configure a shared file. Other platforms retain the bounded trace in memory but do not write this file because Node does not expose an equivalent safe descriptor-relative traversal API there. Writes are best-effort and never change request behavior. Use a separate path per OpenClaude process and keep the resulting diagnostic file private. |
| `OPENCLAUDE_DISABLE_CO_AUTHORED_BY` | No | Suppress the default `Co-Authored-By` trailer in generated git commits |
| `OPENCLAUDE_LOG_TOKEN_USAGE` | No | When truthy (e.g. `verbose`), emits one JSON line on stderr per API request with input/output/cache tokens and the resolved provider. **User-facing debug output** — complements the REPL display controlled by `/config showCacheStats`. Distinct from `OPENCLAUDE_ENABLE_TOKEN_USAGE_ATTACHMENT`, which is **model-facing** (injects context usage info into the prompt itself). Both can run together. |

Repeated identical tool calls are blocked starting with the third call. If a model
ignores that feedback, five consecutive doom-loop blocks force-terminate its turn
without another model request. A non-blocked call or successful tool result resets
the consecutive-block count; each agent and new user turn tracks its own streak.
Headless runs (`--bare -p`) print the terminal error and exit with status 1. Change
the approach or tool arguments before retrying. This safeguard applies even when
the general tool-failure threshold or turn limit is disabled.

Model env vars are provider-scoped: first-party Anthropic sessions read
`ANTHROPIC_MODEL`, OpenAI-compatible sessions read `OPENAI_MODEL`, Gemini reads
`GEMINI_MODEL`, Gemini on Vertex reads `GEMINI_VERTEX_MODEL`, and Mistral reads
`MISTRAL_MODEL`. For manual Bedrock, Claude on Vertex,
or Foundry launches, select the model with `--model`.

An OpenAI-compatible provider profile's maximum context length applies to every
model in its configured list and the supported saved `/model` selection restored
for that profile. Query options such as `?reasoning=high` or `?thinking=disabled`
remain in the selected model, but context-limit keys use the model name before
`?`. For example, `gpt-5.4?reasoning=high` uses the `gpt-5.4` context limit.

### Long prompts on local OpenAI-compatible servers

For streaming Chat Completions, `OPENCLAUDE_STREAM_IDLE_TIMEOUT_MS` sets how
long OpenClaude waits without output, including before the first token. The
default is `300000` ms for local URLs (including loopback, private IP addresses
and `.local` names) and `90000` ms otherwise. If processing the prompt can take
more than five minutes, raise both this limit and the separate interactive
`OPENCLAUDE_QUERY_IDLE_TIMEOUT_MS` above the expected wait.

On servers that cache only one prompt prefix, background requests and changes
to the tool list can force the server to process the whole conversation again.

- `OPENCLAUDE_DISABLE_TERMINAL_TITLE=1` disables terminal title updates and
  skips the background title request. By default, the interactive CLI tries
  once on the first eligible prompt, even if the model returns no usable title.
- `ENABLE_TOOL_SEARCH=0` sends available tool definitions from the first turn.
  This uses more context up front but avoids changing the prompt prefix when
  the model would otherwise load a deferred tool through `ToolSearch`.

### Session behavior

| Variable | Required | Description |
|----------|----------|-------------|
| `OPENCLAUDE_DISABLE_ULTRATHINK` | No | Set truthy to stop the `ultrathink` keyword from raising the turn to high effort |
| `OPENCLAUDE_DISABLE_AGENT_PROGRESS_SUMMARIES` | No | Set truthy to stop periodic forked-agent progress-summary requests for running agents |
| `OPENCLAUDE_DISABLE_FILE_MENTIONS` | No | Set truthy so `@`-mentioned files pass their path only; contents are not read into context |
| `OPENCLAUDE_DISABLE_MCP_TASK_BACKGROUND` | No | Set truthy to stop advertising MCP task support, so tools/call never returns a server-side task. Tools a server marks `taskSupport: "required"` become unavailable |
| `OPENCLAUDE_RESUME_HINT_COMMAND` | No | Override the program name printed in the exit-time resume hint (default: `openclaude`) |

### Web search

[Exa](https://exa.ai) is the default web search backend. With no setup, searches
on non-Anthropic models use Exa's keyless free tier, which has per-second and
daily limits. Run `/search` to pick a backend, add or remove an API key in a
hidden input, check which backend is active (`/search status`), or run a test
search (`/search test`). `/search` saves its choices to the `env` block of
`~/.openclaude.json`; an `env` entry for the same variable in any
`settings.json` takes precedence, and `/search` says so when that happens.

| Variable | Required | Description |
|----------|----------|-------------|
| `WEB_SEARCH_PROVIDER` | No | `auto` (default): keyed Exa first, then other configured backends in the auto chain, then the Exa free tier, then DuckDuckGo. Anthropic first-party, Vertex, Foundry, and Codex keep their built-in search in `auto`. Set one backend (`exa`, `anysearch`, `keenable`, `aimlapi`, `tavily`, `brave`, `firecrawl`, `you`, `jina`, `bing`, `mojeek`, `linkup`, `ollama`, `ddg`, `custom`, or `native`) to use only that backend and fail instead of falling back. AnySearch, Keenable and AI/ML API (`aimlapi`, billed per search, uses `AIMLAPI_API_KEY`) are explicit-only and do not join `auto`. |
| `ANYSEARCH_API_KEY` | No | Optional AnySearch API key. Without one, `/search anysearch` sends anonymous requests without an Authorization header. Add or remove a saved key with `/search key anysearch` or `/search remove-key anysearch`. |
| `ANYSEARCH_MAX_RESULTS` | No | Requested AnySearch results, integer 1–10 (default `10`; invalid values use the default). |
| `KEENABLE_API_KEY` | No | Optional Keenable API key for higher rate limits. Without one, `/search keenable` uses the keyless endpoint. Add or remove a saved key with `/search key keenable` or `/search remove-key keenable`. |
| `EXA_API_KEY` | No | Exa API key for higher limits than the free tier. Free keys: https://dashboard.exa.ai/api-keys |
| `EXA_SEARCH_TYPE` | No | Exa search type with a key: `auto` (default), `instant`, `fast`, `deep-lite`, `deep`, or `deep-reasoning`. The deep types can need a higher `WEB_SEARCH_TIMEOUT_SEC`. |
| `EXA_NUM_RESULTS` | No | Results per Exa search, 1–50 (default `15`). |
| `EXA_FREE_TIER` | No | Set to `0` so searches never go to Exa without a key. |
| `WEB_SEARCH_TIMEOUT_SEC` | No | Timeout for built-in search backends in seconds (default `15`). |

See [Web Search Providers](../../src/tools/WebSearchTool/README_SEARCH_PROVIDERS.md)
for every backend, its key, and the custom-API options.

### Per-model limit overrides (`settings.json`)

When a custom OpenAI-compatible provider does not expose context metadata from
`/v1/models`, you can pin a model's context window and max output tokens. In
addition to the `OPENCLAUDE_OPENAI_CONTEXT_WINDOWS` /
`OPENCLAUDE_OPENAI_MAX_OUTPUT_TOKENS` env vars above, you can set a
`modelLimits` map in your `settings.json` (the same file `/config` writes, e.g.
`~/.openclaude/settings.json`):

```json
{
  "modelLimits": {
    "my-custom-deployment": { "contextWindow": 262144, "maxOutputTokens": 32768 },
    "api.private-llm.test:my-custom-deployment": { "contextWindow": 1000000 }
  }
}
```

- **Key matching** — keys match the model api-name exactly, or by prefix (e.g.
  `my-custom` matches `my-custom-deployment-v2`). An **exact** key always wins
  over a **prefix** key. A host-qualified key (`<host>:<model>`) only wins over a
  bare key **within the same match kind** — a host-qualified exact key beats a
  bare exact key, and a host-qualified prefix beats a bare prefix, but a bare
  exact key still beats a host-qualified prefix. So to give the same model
  different limits per endpoint, use host-qualified **exact** keys for each
  endpoint. `<host>` is the `OPENAI_BASE_URL` host **including the port when the
  URL has one** (`new URL(baseUrl).host`): for `http://localhost:4000/v1` the
  key is `localhost:4000:my-model`, not `localhost:my-model`. Either field may be
  omitted to override only one limit.
- **Precedence** — from highest to lowest: an **exact** env-var override → the
  built-in catalog value → a **prefix** env-var override → `modelLimits` → the
  discovery-cache value → the descriptor default. So env-var overrides and
  `modelLimits` both win over discovery. A known catalog model keeps its catalog
  limit unless you set an *exact* env override for it.
- **llama.cpp servers** — on the custom OpenAI-compatible route, OpenClaude
  prefers a positive integer `meta.n_ctx` from `/v1/models` over `context_length`
  and other reported limits. The window per slot (`meta.n_ctx`) can be smaller
  than the total context (`-c`) when you use multiple slots (`-np`). The
  precedence above still applies to this discovered value.

  Start OpenClaude after the model loads. Until then, `meta` can be missing
  or null. Older routers can report only the training limit in
  `context_length`, which can be much larger than the slot. If no limit is
  available, proactive compaction stays off.
- **Refreshing the window** — at startup, OpenClaude checks local custom servers
  (`localhost`, `.local` names and private or loopback IP addresses) in the
  background. Restart OpenClaude after changing the local window. For other
  hosts, such as `host.docker.internal`, it caches the result for a day. Press
  `r` in `/model` to refresh those hosts sooner.

  With `OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC=1`, discovery skips the request.
  If the request is skipped or fails, a cached window up to a day old can still
  apply, even if you reduced the server's window. Check the window and its
  source with `/ctx` after discovery finishes and set `modelLimits` if needed.
- **Small windows** — part of the window is kept free for the reply and the
  summary, so automatic compaction starts at 75% of a small window, and at 30,000
  tokens for windows from 40,000 to about 80,000. OpenClaude's own instructions
  and tools need about 13,000 tokens, so use a window of at least 24,000. With
  less, start OpenClaude with `--bare`.
- **When a gateway advertises the wrong window** — some OpenAI-compatible
  gateways report a flat `context_length` (often `128000`) for every model they
  proxy. Except for the slot override above, OpenClaude keeps that value because
  it can be a real per-deployment cap, and budgeting above the endpoint's true
  limit turns early auto-compact into a mid-session API failure. If you know the
  real window, use an **exact** `OPENCLAUDE_OPENAI_CONTEXT_WINDOWS` entry for a
  catalogued model. For a custom or discovered model, use `modelLimits` or an
  exact env entry. Use `/set-context-window <tokens>` for the current session
  only. NVIDIA NIM's `z-ai/glm-5.2` is already pinned in that route's catalog:
  the endpoint serves 202,752 context tokens and at most 32,768 output tokens.
  Its model card and `/v1/models` payload can still say 1M, because Z.AI's 1M
  window is the separate `glm-5.2[1m]` id, which NIM does not offer. An exact
  env override still raises that catalog cap.
- **Saving from the command** — `/set-context-window [model] <tokens> --save`
  applies the session override and also writes
  `modelLimits["<model>"].contextWindow` to your user `settings.json`, keeping
  other settings and the entry's `maxOutputTokens`. The saved value follows the
  precedence above after a restart; if an env override, the catalog, or another
  `modelLimits` entry would take precedence, the command says so. It also
  lists any other invalid settings in the file, because they make the whole
  file ignored after a restart. If the save makes a previously invalid file
  valid, the command names the file's `env` settings that the current session
  did not load: they can apply after a restart, and the precedence check does
  not account for them. If the save fails, the override still applies to the
  current session.
- **Checking the active source** — `/ctx` shows a **Window source** line naming
  the step that supplied the current window (for example an env override,
  `modelLimits`, provider discovery, or the fallback for an unknown model).
- **Unknown window disables proactive compaction** — when the source is
  `fallback for unknown model`, OpenClaude does not guess a capacity for
  token-based auto-compaction, so proactive compaction is skipped. Set an exact
  env entry, a `modelLimits` entry, or a session override with
  `/set-context-window` to enable it. Provider-reported context-overflow
  recovery still runs without a known window.

### Exact-model pricing overrides (`settings.json`)

Use `modelPricing` when a gateway's real price differs from OpenClaude's
built-in price or unknown-model estimate. Keys match the exact, case-sensitive
model identifier sent to the API. They are not prefixes, aliases, globs, or
route/profile-qualified keys.

The four token fields are USD per 1,000,000 tokens. `webSearchRequests` is USD
per request; it defaults to `$0.01` when omitted. All four token fields are
required so an omitted cache rate never falls through to an unrelated built-in
price. Explicit zero is supported, including fully free gateways. The GLM
entry below is an illustrative paid estimate; replace it with your actual
gateway rates:

```json
{
  "modelPricing": {
    "nvidia/llama-3.1-nemotron-70b-instruct": {
      "inputTokens": 0,
      "outputTokens": 0,
      "promptCacheReadTokens": 0,
      "promptCacheWriteTokens": 0,
      "webSearchRequests": 0
    },
    "z-ai/glm-5.2": {
      "inputTokens": 0.6,
      "outputTokens": 2.2,
      "promptCacheReadTokens": 0.06,
      "promptCacheWriteTokens": 0.75,
      "webSearchRequests": 0.01
    }
  }
}
```

Set this in user settings (`~/.openclaude/settings.json`), local gitignored
settings (`.openclaude/settings.local.json`), a `--settings`/SDK settings
source, or managed settings. Shared project settings
(`.openclaude/settings.json`) are deliberately ignored for `modelPricing`, so
repository content cannot silently change personal USD accounting. Under the
current architecture, one key applies to that exact model id across every
route and profile; route-specific prices are not represented yet.

Pricing precedence is:

1. exact trusted `modelPricing` entry;
2. built-in known-model pricing, including fast-mode pricing;
3. the existing unknown-model estimate and warning.

For ordinary provider routes, find the exact pre-canonicalization identifier by
running with `OPENCLAUDE_LOG_TOKEN_USAGE=verbose` and copying the JSON log
line's `model` field. Use that value verbatim. Bedrock application inference
profiles are the exception: cost calculation uses the profile's resolved
backing model id. For example, an override for `claude-opus-4-8` does not match
a resolved id such as `claude-opus-4-8-20260815`; dated, backing, or
provider-suffixed ids need their own exact keys.

Rates must be finite and nonnegative. Token rates are capped at `$100,000` per
million tokens, web-search rates at `$1,000` per request, model ids at 512
characters, and the map at 256 entries. These deliberately generous bounds
reject accidental absurd values. An invalid pricing map is ignored without
discarding unrelated settings from the same file. `/config` does not currently
edit record-valued settings, so edit the JSON file directly.

## Update Notice

When a newer release is available, OpenClaude shows a short notice in the footer
at startup with your version and the latest one. It never installs anything by
itself; run `/update` when you want to upgrade.

The npm registry is checked at most once a day for each release channel you use
(`latest` or `stable`). To turn off the check and the notice, set
`DISABLE_AUTOUPDATER=1` or `OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC=1`.

## Optional Error Reporting (Sentry)

OpenClaude can optionally report sanitized error events to Sentry. This is
disabled by default and opt-in only.

```bash
export SENTRY_DSN=https://your-key@your-org.ingest.sentry.io/your-project
openclaude
```

Notes:

- Reporting only activates when `SENTRY_DSN` is set. Unset, this is a no-op.
- Reporting is skipped even when `SENTRY_DSN` is set if `DISABLE_TELEMETRY` or
  `OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC` is set, matching the same privacy
  levels used for existing telemetry (see [Runtime Hardening](#runtime-hardening)).
- Automatic integrations, tracing, message stack traces, and SDK data collection
  are disabled. Self-hosted Sentry requires version 26.4.2 or later.
- Only sanitized, telemetry-safe error messages are sent — never raw error
  messages, which may contain file paths or other identifying information.
- `@sentry/node` is an optional dev dependency and is **not included** in the
  default `npm install -g @twigpine/openclaude` install (see
  [Optional provider packages](#optional-provider-packages)). If you set
  `SENTRY_DSN` without installing it separately, reporting is silently
  disabled (no error, no crash). Install it explicitly with:

```bash
  npm i -g @sentry/node@11.9.0
```

  Source builds (`bun install`) already include it as a dev dependency, so no
  extra step is needed there.

## OpenTelemetry logs (opt-in)

OpenClaude can emit `claude_code.*` log events to your own OTLP collector over
OTLP/HTTP JSON. This is off by default; nothing is sent anywhere unless you
enable it and point it at an endpoint:

```bash
export OPENCLAUDE_ENABLE_TELEMETRY=1
export OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
```

Events are batched and POSTed to `<endpoint>/v1/logs`. Supported variables:

- `OPENCLAUDE_ENABLE_TELEMETRY`: master switch, required.
- `OTEL_LOGS_EXPORTER`: `otlp` (default), `console` (print each event as a JSON
  line to stdout, no endpoint needed), or `none`.
- `OTEL_EXPORTER_OTLP_ENDPOINT`: base endpoint; `/v1/logs` is appended.
- `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`: full logs endpoint, takes precedence.
- `OTEL_EXPORTER_OTLP_HEADERS` / `OTEL_EXPORTER_OTLP_LOGS_HEADERS`:
  `key=value,key2=value2` request headers (for collector auth).
- `OTEL_LOGS_EXPORT_INTERVAL`: batch flush interval in ms (default 5000).
- `OTEL_EXPORTER_OTLP_TIMEOUT`: export request timeout in ms (default 10000).
- `OTEL_RESOURCE_ATTRIBUTES`: `key=value,key2=value2` resource attributes added
  to every batch.
- `OTEL_LOG_USER_PROMPTS`: include prompt text in `user_prompt` events.
  Without it prompts are sent as `<REDACTED>`.
- `OTEL_LOG_TOOL_DETAILS`: include tool parameters (bash commands, MCP server
  and tool names, MCP server URLs), raw error output, and free-text safety
  reasons in tool and safety events. Off by default; MCP tool names are
  reported as `mcp_tool`, errors are sent as a classified category, and
  safety reasons are limited to categorical values.

Emitted events include `claude_code.user_prompt`, `claude_code.api_request`
and `claude_code.api_error` (with `gen_ai.*` semantic-convention attributes),
`claude_code.tool_result`, `claude_code.safety_event` (which mechanism denied
or prompted on a tool call), and hook lifecycle events. Tool events from
subagents carry `agent_id` and `parent_agent_id`.

## Safety strictness

OpenClaude runs several "safety" checks: a model-level refusal directive, bash
command-injection validation, and sensitive-file / auto-edit guards. These are
conservative by design, but a few of them can surface as refusals or approval
prompts for entirely benign, routine coding tasks (e.g. editing `.gitmodules`,
running a build script that contains `$(date)`, or writing a CTF port scanner).
See [issue #1616](https://github.com/Twigpine/openclaude/issues/1616).

Set `OPENCLAUDE_SAFETY_LEVEL` to dial strictness without changing behavior for
everyone:

| Value | Behavior |
|-------|----------|
| `strict` | Current/default-equivalent non-permissive behavior. |
| `balanced` | Default. Same behavior as `strict`. |
| `permissive` | Opt-in mode for users who prefer fewer false-positive stops. It bypasses the legacy bash command-injection validation path entirely, keeps ordinary interpreter allow-rules (`Bash(python:*)`, `Bash(npm run:*)`, …) when entering auto mode, and skips prompts for routine edits to filenames on the broad sensitive-file list. Dangerous directory, Windows-path, symlink-resolved path, and UNC guards remain active. The model-level prompt is not weakened by this flag. |

```bash
export OPENCLAUDE_SAFETY_LEVEL=permissive   # relax benign-task false positives
```

## Secrets in shell output

OpenClaude replaces likely secrets in Bash and PowerShell output with
`[REDACTED by OpenClaude]` before the model sees them. This covers private
keys, known token formats (GitHub, AWS, Slack and others), `.env`-style lines
such as `DB_PASSWORD=...`, and passwords in URLs. It also applies to saved
copies of large output and to the TaskOutput tool. Where long output is cut, the
text next to the cut is dropped, because half a secret cannot be recognized. This
is usually the partial line; only part of a very long line is dropped.

This is best effort, not a security boundary. A command can encode a secret
before printing it, and secrets in other formats are not recognized. The raw
output file of a background command is not redacted. To stop the model from
reading a file, also restrict the commands that can reach it.

To turn it off, set this in your user settings, managed settings or a
`--settings` file. Project settings cannot turn it off:

```json
{ "redactShellSecrets": false }
```

## Runtime Hardening

Run the development diagnostics under Bun. Their subprocess probes capture output and
check exit status before reporting results; the installed CLI still runs under Node.
Use these commands to validate your setup and catch mistakes early:

```bash
# quick startup sanity check
bun run smoke

# validate provider env + reachability
bun run doctor:runtime

# print machine-readable runtime diagnostics
bun run doctor:runtime:json

# persist a diagnostics report to reports/doctor-runtime.json
bun run doctor:report

# print a redacted public issue report
openclaude doctor report --markdown

# write a redacted JSON issue report for attachment
openclaude doctor report --json --out openclaude-report.json

# write a deterministic task report from a session transcript
openclaude report --json --transcript ~/.openclaude/projects/-path-to-project/session-id.jsonl --out task-report.json

# print a human-readable task report from the latest session in the current project
openclaude report --markdown

# full local hardening check (smoke + runtime doctor)
bun run hardening:check

# strict hardening (includes project-wide typecheck)
bun run hardening:strict
```

Notes:

- `doctor:runtime` fails fast if `OPENCLAUDE_USE_OPENAI=1` with a placeholder key or a missing key for non-local providers.
- `doctor:runtime` also validates the dedicated Gemini and Mistral env paths when `OPENCLAUDE_USE_GEMINI=1` or `OPENCLAUDE_USE_MISTRAL=1`.
- Local providers such as `http://localhost:11434/v1`, `http://10.0.0.1:11434/v1`, and `http://127.0.0.1:1337/v1` can run without `OPENAI_API_KEY`.
- Codex profiles validate `CODEX_API_KEY` or the Codex CLI auth file and probe `POST /responses` instead of `GET /models`.
- `openclaude doctor report` is redacted by default and is intended for GitHub issues. It summarizes provider/runtime/build/settings state without prompts, transcripts, raw settings files, API keys, MCP command details, or full home-directory paths.
- `openclaude report --json` and `openclaude report --markdown` summarize observed session facts such as tool uses, Bash commands, validation commands, changed files, branch metadata, warnings, and linked issue/PR references. Use `--transcript <file>` for an explicit transcript, `--session <id>` for a stored session, or omit both to report the latest session for the current project. Large previews are truncated and credential-shaped strings are redacted. When no validation command is observed, the report keeps `validations` empty and includes a warning instead of claiming checks passed.

## Provider Launch Profiles

Use profile launchers to avoid repeated environment setup. The profile defaults
to `auto` when omitted. Put launcher options (`--fast` and `--goal`) before CLI
arguments; the first CLI argument starts passthrough, so prompts and option values
are forwarded unchanged. A leading provider name such as `ollama` still selects
that profile. To use it as a prompt, pass it as a CLI argument, for example
`bun run scripts/provider-launch.ts -p ollama`, or pass a `--` separator through
to the launcher before the prompt (some Bun invocations consume that separator):

```bash
# one-time profile bootstrap (prefer viable local Ollama, otherwise OpenAI)
bun run profile:init

# preview the best provider/model for your goal
bun run profile:recommend -- --goal coding --benchmark

# auto-apply the best available local/openai provider/model for your goal
bun run profile:auto -- --goal latency

# codex bootstrap (defaults to codexplan and ~/.codex/auth.json)
bun run profile:codex

# openai bootstrap with explicit key
bun run profile:init -- --provider openai --api-key sk-...

# gemini bootstrap with explicit key
bun run profile:init -- --provider gemini --api-key ...

# ollama bootstrap with custom model
bun run profile:init -- --provider ollama --model llama3.1:8b

# ollama bootstrap with intelligent model auto-selection
bun run profile:init -- --provider ollama --goal coding

# atomic-chat bootstrap (auto-detects running model)
bun run profile:init -- --provider atomic-chat

# codex bootstrap with a fast model alias
bun run profile:init -- --provider codex --model codexspark

# launch using persisted user-level provider profile
bun run dev:profile

# codex profile (uses CODEX_API_KEY or ~/.codex/auth.json)
bun run dev:codex

# OpenAI profile (uses the saved OpenAI profile, or OPENAI_API_KEYS / OPENAI_API_KEY from your shell)
bun run dev:openai

# Gemini profile (uses the saved Gemini profile, or GEMINI_API_KEY / GOOGLE_API_KEY from your shell)
bun run dev:gemini

# Ollama profile (defaults: localhost:11434, llama3.1:8b)
bun run dev:ollama

# Atomic Chat profile (Apple Silicon local LLMs at 127.0.0.1:1337)
bun run dev:atomic-chat
```

`profile:recommend` ranks installed Ollama models for `latency`, `balanced`, or `coding`, and `profile:auto` can persist the recommendation directly.

If no profile exists yet, `dev:profile` uses the same goal-aware defaults when picking the initial model.

Profiles activated through `/provider` for canonical MiniMax, Venice, and MiMo
endpoints retain a provider-specific key, including profiles configured as generic
OpenAI-compatible providers. On the same route, that saved key takes precedence over an ambient
`OPENAI_API_KEY` or `OPENAI_API_KEYS` pool. To override it for a launch, set
`MINIMAX_API_KEY`, `VENICE_API_KEY`, or `MIMO_API_KEY` in your shell; the live
provider-specific value takes precedence over the saved value. This applies to
both MiMo API and token-plan routes.

For DeepSeek models on Venice, OpenClaude translates the thinking toggle to
Venice's `reasoning.enabled` field and preserves `reasoning_effort` when thinking
is enabled. Venice does not accept DeepSeek's top-level `thinking` field. This
translation applies only to `api.venice.ai`; direct DeepSeek endpoints and other
gateways retain their own request format.

The Venice model picker also lists `obliteratus-kimi-k3-1-pro`, with a
1,000,000-token context window, 131,072 maximum output tokens, and `/effort`
levels `low`, `high`, and `max` (defaulting to `high`).

Launch reconstruction retains these dedicated keys only for their matching
routes. A shell override to another provider's URL does not carry the saved
source provider's dedicated key into the new launch.

### Provider Profile Model Picker Mode

When a saved provider profile is active, `/model` can either show the provider's
catalog/discovered models or only the models explicitly listed in the profile.
MiniMax text-model retirement applies to the direct MiniMax route; other
providers retain the MiniMax IDs their own catalogs or discovery advertise.
OpenCode Zen excludes its obsolete `minimax-m3-free` and
`minimax-m3.1-flash-free` suggestions. Saved or explicitly configured selections
remain available.

Configure this in `~/.openclaude.json`:

```json
{
  "providerProfileModelPickerMode": "auto"
}
```

Supported values:

- `auto` (default): single-model profiles show the provider catalog; multi-model
  profiles show the explicit profile list; native vendor routes keep their full
  provider catalog.
- `provider`: show the provider catalog/discovery list first and append
  profile-only custom model IDs.
- `profile`: show only explicitly configured profile models.

When the provider-profile env workflow is active (i.e. a profile has been
applied and `OPENCLAUDE_PROVIDER_PROFILE_ENV_APPLIED=1` is set — as it is after
launching with a saved profile) and you have more than one saved provider
profile, `/model` also lists models from your **inactive** profiles, grouped
under their profile name. Selecting one activates that provider profile and
switches to the chosen model in a single step, reconciling fast mode if the
target provider cannot run it. These cross-profile entries appear only in the
interactive `/model` picker — they are never returned to SDK/automation callers
and are hidden from inline pickers (such as the prompt hotkey or Settings),
which cannot switch the active profile. Simply having multiple profiles
configured without the env workflow active does not surface them.

### Provider Profile Compaction Model

Each saved provider profile can name the model that summarizes the conversation
during compaction. Use this when a profile's endpoint does not serve the global
**Compaction model** from `/config`.

Run `/provider`, choose **Set compaction model**, pick a profile and enter a
model ID that its endpoint serves. The same field is in **Edit provider** and in
the custom provider setup form.

OpenClaude picks the compaction model in this order:

1. the compaction model of the provider profile the session is using
2. the global compaction model from `/config`
3. the session's main model

Submit an empty value to clear a profile's setting and return to the global one.
A profile's setting does not apply when startup flags or environment variables
point the session at a different endpoint.

Use `--provider ollama` when you want a local-only path. Auto mode falls back to OpenAI when no viable local chat model is installed.

Use `--provider atomic-chat` when you want Atomic Chat as the local Apple Silicon provider.

Use `profile:codex` or `--provider codex` when you want the ChatGPT Codex backend.

`dev:openai`, `dev:gemini`, `dev:ollama`, `dev:atomic-chat`, and `dev:codex`
run `doctor:runtime` first and only launch the app if checks pass.

For `dev:ollama`, make sure Ollama is running locally before launch.

For `dev:atomic-chat`, make sure Atomic Chat is running with a model loaded before launch.

## Message-Count Compaction Threshold

By default, OpenClaude compacts conversations based on token usage and also
applies a safety hard cap of 1000 active messages. The hard cap catches long
sessions that accumulate many small messages with negligible token cost.

This hard cap is a safety net: it can still trigger compaction even when
`DISABLE_COMPACT`, `DISABLE_AUTO_COMPACT`, or a disabled auto-compact setting
would otherwise prevent it. Set `OPENCLAUDE_MAX_ACTIVE_MESSAGES_HARD_CAP=0`
only when you need to suppress that safety cap for diagnostics.

If you frequently resume long sessions that accumulate hundreds of small
tool-result messages with negligible token cost, adjust message-count
compaction via the in-app `/config` command:

```text
/config
```

Message-count compaction defaults to `200` messages. Select
**Message-count compaction** to choose a different threshold (`100`, `500`, or
`1000`), or set it to `off` to disable the setting's proactive guard. A custom
whole number of at least `100` saved as `maxMessagesCompactionThreshold` in the
global config (for example `"350"`) is also honored, stays selectable in
`/config`, and is limited to the active-message hard cap when that cap is
enabled; `/config` shows the capped value in that case. Smaller, negative,
fractional, or malformed values fall back to the `200` default. The
built-in hard cap remains, and an `OPENCLAUDE_MAX_ACTIVE_MESSAGES` override
remains active when configured. The configurable guard requires meaningful
token pressure: it only fires once the token count reaches at least half the
model's auto-compact threshold (the `Auto-compact at` value in `/ctx`), so a
tool-heavy session with hundreds of tiny messages and low context usage is not
summarized by it. With a large context window that half-threshold point can be
far below the token threshold. For example, a 384K-token (393,216) window has
an auto-compact threshold of 343,216 tokens, so the 200-message default
compacts as soon as a session passes 200 messages at 171,608 tokens — less than
half of the window — instead of waiting for the token threshold. Raise
**Message-count compaction** to `1000` (the maximum preset) or set
`maxMessagesCompactionThreshold` to `1000` when you want the token threshold to
govern a long session; the hard cap then only applies above 1000 messages. The
1000-message hard cap is exempt from the token requirement and still compacts
token-light histories when the model's context window is known; for an unknown
window, proactive compaction is skipped and the session stops after it exceeds
the hard cap. This also applies to resumed print-mode sessions
(`-p --resume`). If OpenClaude reports an unknown window, it stopped before
sending the next request. Set the model's actual context window in
`modelLimits` or `OPENCLAUDE_OPENAI_CONTEXT_WINDOWS` and retry, or run
`/compact` manually.

After any automatic compaction, at least two
query-loop iterations must pass before another one can run. Tool execution can
advance that count before a user request finishes; provider-confirmed
context-overflow recovery is exempt.

The legacy `OPENCLAUDE_MAX_ACTIVE_MESSAGES` environment variable is honored
when the setting is unset or `off`. An explicit numeric setting takes
precedence over that legacy value. `OPENCLAUDE_MAX_ACTIVE_MESSAGES_HARD_CAP`
can override the safety cap; set it to `0` only for diagnostics.

`/ctx` shows the resolved message-count threshold next to the token threshold,
including `off` when neither the setting nor the hard cap applies. When the
configurable threshold can fire below the hard cap, it also shows the
message-count guard: the token count below which that trigger is deferred
(half the model's auto-compact threshold). Its
**Last compaction** line shows whether the most recent compaction was manual or
automatic and, for automatic compaction, which trigger fired: token threshold,
message count, memory pressure, or context-overflow recovery. It shows `none`
before the first compaction and `reason not recorded` for automatic compactions
saved by earlier versions.

### Token-percent compaction

Select **Token-percent compaction** in `/config` to auto-compact earlier, at a
percentage of effective context (the context window after the output
reservation and any `OPENCLAUDE_AUTO_COMPACT_WINDOW` cap). Presets run from
`50%` through `90%`; a whole-number value from `1` through `99` saved as
`"autoCompactTokenPercent"` in `~/.openclaude.json` is also kept. The setting
only moves compaction earlier: OpenClaude uses the lower of the percentage
threshold and the normal threshold, so a high percentage never postpones
compaction. It does not turn auto-compact on or off.

A saved percentage takes precedence over the
`OPENCLAUDE_AUTOCOMPACT_PCT_OVERRIDE` environment variable. **Default / use
environment** clears the saved value, so that variable applies when set (its
percentage is shown on the option) and the normal threshold applies otherwise.
`/ctx` shows the resulting token threshold as **Auto-compact at**.

### Idle compaction

A session left idle for roughly 54 minutes with at least 200,000 estimated
tokens compacts automatically, posting a notice when it does. Any activity (a
new turn) resets the timer, and a session already compacted at its current
size is not compacted again until new content arrives.

Idle compaction is on by default. Turn it off with the **Idle compact** option
in `/config`, or set `"idleCompaction": false` in `~/.openclaude.json`.
`DISABLE_COMPACT` disables it along with the other compaction paths. Lower or
raise the size threshold with `OPENCLAUDE_IDLE_COMPACT_MIN_TOKENS`.

### Long-session memory guard validation

For changes that touch auto-compact, provider request conversion, transcript
retention, or in-process teammates, run the focused long-session guard checks:

```bash
bun test --feature=UNATTENDED_RETRY src/query/test/autoCompactCooldown.test.ts src/utils/test/maxActiveMessages.test.ts src/services/api/test/openaiShim.test.ts
```

These tests cover repeated over-cap turns, auto-compact cooldown blocking,
teammate active-message compaction, malformed hard-cap overrides, and
pruned-history tool-call/tool-result pairing. They are not a substitute for a
multi-hour manual soak, but they pin the bounded-history and conversion
invariants that previously let long sessions grow until Node/V8 OOM.

## MCP enable/disable scope

Disabling an MCP server through `/mcp` records its name in the project's
`disabledMcpServers` list and the global list in `.openclaude.json`. Projects
without their own list inherit the global disables. Existing project lists,
including an explicit empty list, take precedence over the global list.

Enabling a server affects only the current project and preserves other disabled
servers. The first state change starts from the inherited list, then saves a project
override; that project no longer inherits later global changes. Remove the
project's `disabledMcpServers` key to restore inheritance. Builtin servers that
are disabled by default keep their separate project-level `enabledMcpServers`
allowlist. Existing running sessions are not forcibly disconnected by a toggle
in another project.

## MCP resource templates

Ask OpenClaude to list resource templates to discover parameterized resources
that do not appear in the concrete resource list. `ListMcpResourceTemplatesTool`
queries connected servers on demand. Use the optional `server` argument to
limit the request to one server. Listing a template such as `file:///{path}`
does not open a file. Reading requires a separate `ReadMcpResourceTool` call
with the server name and a concrete URI.

## MCP server tasks

A server that supports the MCP tasks extension may answer a `tools/call` with
a task handle instead of a result when the tool's listing marks it
`execution.taskSupport`. When that happens, OpenClaude registers a
`mcp_server` background task, returns a "task started" result immediately,
and delivers the real result as a task notification when the server finishes.
The task list (`/tasks` or the background-tasks dialog) shows these under
"Server tasks"; `x` sends `tasks/cancel` to the server. If the server
rejects the cancel, the task stays in the list with the reason and `x` can be
pressed again. When a subagent exits, OpenClaude sends `tasks/cancel` for the
tasks it started, since nothing remains to receive their completion. If the
server rejects that cancel, the local task is marked failed and its
notification is dropped, but the server may keep running it.

The client polls `tasks/get` at the interval the server suggests and also
listens for `notifications/tasks/status`. A disconnect before the task
finishes marks the local task failed. When the server reports a task as
failed or cancelled, OpenClaude also asks for `tasks/result` and, if the server
returns diagnostic content, saves it to the task output file; otherwise the
notification and output rely on the server's `statusMessage`. If the server
reports the task as `input_required`, OpenClaude marks the local task failed
with an explanation instead of polling until the server's TTL: taskified
server-initiated requests (elicitation and sampling) are not advertised by the
client, so no path exists to supply that input. The server task may keep
running until its TTL. Set `OPENCLAUDE_DISABLE_MCP_TASK_BACKGROUND` and rerun
the tool to use the synchronous `tools/call` path, where elicitation is
supported. With that opt-out the tasks capability is not advertised at all and
every tool call stays synchronous. A tool the server marks
`execution.taskSupport: "required"` is then unavailable because the server
rejects a plain call to it; tools that allow plain calls still run
synchronously.
