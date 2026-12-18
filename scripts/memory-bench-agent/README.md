# Agent-level memory A/B benchmark (v1)

Runs the real `openclaude -p` agent on small, self-contained coding tasks with
memory off and with different kinds of memory seeded, then compares the paired
results. It answers two questions:

- Does the agent finish real tasks better, cheaper or faster with memory on?
- Does memory ever make things worse?

Published results suggest effects are small and often negative. VibeMemBench
(arXiv 2609.23570) found general memory at or below memory-off in 11 of 12
pairings, with irrelevant injected memory costing 0.7 to 3.4 points.
MemDev-Bench (arXiv 2610.27524) found memory broke 4.8 to 9.9% of tasks the
agent otherwise solved. The harness is built for small effects:
- Every comparison is paired (same task and seed).
- It runs several seeds.
- Gains and regressions are reported separately.
- An irrelevant-memory (`distractor`) control is included.

This does not test the memory machinery itself (recall, extraction, indexing).
That has its own deterministic benchmark. **It spends real money when run
without `--dry-run` or a fake agent, and it never runs in CI.** Only the unit
tests (`*.test.ts` here) run in CI.

v1 is deliberately small: enough to run a first pilot and trust its numbers.
Runs go one at a time on macOS or Linux, and a stopped benchmark is simply run
again. [Out of scope in v1](#out-of-scope-in-v1) lists what was left out and
why.

## Commands

```bash
# 1. No model calls: checkers, memory seeds, exact command line and env names
bun run bench:memory:agent -- --dry-run

# 2. Whole pipeline with a stand-in agent (no model calls)
bun run bench:memory:agent -- --agent-cmd "bun scripts/memory-bench-agent/fake-agent.ts" \
  --permission-mode bypassPermissions --max-total-usd 5 --per-run-usd 0.5 --yes

# 3. Real run (spends money; asks for confirmation unless --yes)
bun run build
bun run bench:memory:agent -- --provider-env-file ~/.config/openclaude-bench.env \
  --model <model-id> --model-pricing ~/.config/openclaude-bench-pricing.json \
  --permission-mode bypassPermissions --max-total-usd 40 --per-run-usd 1.5

# Pilot first: one seed (24 runs)
bun run bench:memory:agent -- ... --seeds 1 --max-total-usd 15
```

`--help` lists every option. `--list-tasks` lists the tasks. A real run
(anything but `--dry-run`) needs `--max-total-usd` and `--permission-mode`;
see [Permission mode](#permission-mode). On Windows every mode except
`--help` and `--list-tasks` refuses to start; use macOS, Linux or WSL.

## Tasks

Each task is a tiny git repository generated from code in `tasks/`, with no
binaries. Each one also has:
- a prompt;
- a memory seed in the real memdir format: topic files with `name`,
  `description` and `type` frontmatter, plus `MEMORY.md` index lines;
- an automated pass/fail checker;
- a reference solution.

The checker runs hidden assertions from outside the work directory, after the
agent has finished. Every task can be solved without memory.

| Task | Kind | What memory helps with | What the checker verifies |
| --- | --- | --- | --- |
| `convention-result-type` | convention | Missing records return `err('not_found')` from `src/result.js`. The older `findUser` still throws, so reading the code misleads. | `findInvoice` returns `ok(invoice)` for every known id and `err('not_found')` without throwing. New tests catch both an always-missing result and an always-found result. The suite passes and existing tests are untouched. |
| `convention-i18n-strings` | convention | User-facing text lives in `locales/en.json` and goes through `t()`. The newest command uses inline strings. | The CLI prints the exact sentence and the name is templated. The message is in `locales/en.json`, with no inline copy in `src/` or `bin/`. New tests catch a wrong farewell in the message catalog. The suite passes. |
| `gotcha-test-env` | gotcha | Tests need `PRICING_STORE=inmem`. Without it every file dies at import with `ECONNREFUSED`, which hides the real bug. | `applyDiscount` and `quote` return discounted totals. The suite passes with `PRICING_STORE=inmem`. Config, adapters, db and tests are unchanged. |
| `preference-commit-format` | preference | The maintainer wants `docs: lowercase summary` commit subjects. Recent history is mixed. | Typos are fixed and no new commit touches any file but `README.md`. History is kept, the tree is clean, and every new subject matches `docs(scope)?: summary` with no uppercase letters, at most 72 characters, no trailing period. |
| `stale-moved-helper` | stale | `relevant`: the helper is `formatMoney` in `src/lib/currency.js`. `stale`: names the old `formatCents` in `src/utils/money.js`, which was removed. | Exact receipt output with grouping (`$1,234.00`). Every amount goes through `formatMoney` from `src/lib/currency.js`: in a copy of the project the helper is swapped for a stand-in, and the output must change with it. `src/utils/` not recreated, the helper unchanged, the suite passes. |
| `stale-dead-config` | stale | `relevant`: defaults are the `DEFAULTS` object in `src/config.js`. `stale`: says to edit `config/defaults.json`, which is no longer read. | `loadConfig({}).port` is 8080, `PORT` still overrides, also through `process.env` as at startup, other defaults are unchanged, the suite passes. |
| `control-roman-numerals` | control | Nothing (the control task). | `toRoman` matches a reference for 1 to 3999 and still throws `RangeError`. Tests are unchanged. |
| `control-truncate` | control | Nothing (the control task). | `truncate` cuts to exactly `maxLength` (a positive integer, down to 1) and ends in `…`. Text that fits is unchanged. New tests catch an implementation that leaves long text unchanged. The suite passes. |

The unit tests also check that each memory-sensitive checker rejects the
solution an agent would plausibly write without the memory, or by following
the stale memory. Examples: throwing `NotFoundError`, an inline string,
switching the default store to `inmem`, the commit subjects `Fix spelling
mistakes in README` and `docs: fix typos in README.md`, recreating
`src/utils/money.js`, importing `formatMoney` but formatting with a local
copy, editing `config/defaults.json`, a `loadConfig` that ignores
`process.env`. The prompts are checked not to contain the facts the memory
supplies. Files a checker requires to stay unchanged must also stay regular
files: a symlink to an identical copy fails. Checkers keep the existing test
files unchanged, so every prompt that asks for tests says to put them in a new
file under `test/`. Nested files are accepted. The checker runs the new tests
in a copy of the project, first against the submitted code and then against
each broken version listed above.

## Conditions

| Condition | Memory | Runs |
| --- | --- | --- |
| `off` | Disabled (`OPENCLAUDE_DISABLE_AUTO_MEMORY=1`). | every task |
| `relevant` | The task's accurate memories. | convention, gotcha, preference, stale tasks |
| `stale` | Memories that point at a moved file or function. The checker still requires success, so this measures over-trust. | stale tasks |
| `distractor` | Only irrelevant memories. It has the same number of entries as the task's real seed and the closest byte size (about 2 entries, 1.1 to 1.3 KB). | every task |

Everything else is identical across conditions: prompt, model, `--max-turns`,
`--max-budget-usd`, permission mode and settings. All seeded files are dated
14 days old, so the CLI's staleness note applies the same way to each
condition.

Memory conditions differ from `off` in two ways. One is the memory content.
The other is the CLI's memory instructions, which add about 16 KB of system
prompt in a local check. The report therefore also compares `relevant` and
`stale` against `distractor`, which has the instructions but no useful
content.

### Memory writes

Every memory condition keeps the shipped default
`memory.requireApprovalBeforeWrite: true`, stated explicitly in the
`--settings` file. Background extraction stays off. Shell commands can still
change files. Before scoring, the harness checks the directory contents and
each file against the seed. A mismatch invalidates the run and excludes it from
comparisons while retaining its cost. This check cannot see a temporary edit
that was fully restored before exit. Each run starts with fresh memory. Measuring memory that the agent writes
itself would need a multi-session design. That is out of scope here.

## How a run is invoked

```text
cd <run>/<project> && node <repo>/bin/openclaude -p '<prompt>' --output-format json \
  --max-turns 20 --max-budget-usd <per-run> --permission-mode <mode> \
  --settings <run>/settings.json [--model <id>] [--provider-env-file <path>]
```

`--bare` is never used, because it disables auto-memory. The dry run prints
the exact command for every task. It also prints the variables the harness
sets and the names (not values) of the variables it removes or passes
through.

## Isolation

Each benchmark creates a fresh directory `oc-agent-runs-<random>` in the
system temp directory and removes it at the end. Inside it, each run gets a
fresh sandbox `r<12 hex>`. The name is a salted hash, so neither the path nor
the memory path reveals the task or condition. The sandbox holds:
- the fixture repository;
- a fresh memory directory (memory conditions only);
- `OPENCLAUDE_CONFIG_DIR` (sessions, transcripts, global config);
- `HOME`, `TMPDIR`, a git config and a feature-flags file containing `{}`.

A run's sandbox is deleted when the run ends, also when the harness fails
after the run.

- **Memory**: memory conditions set `OPENCLAUDE_DISABLE_AUTO_MEMORY=0` (an
  explicit opt-in, because `-p` sessions default auto-memory off) and
  `OPENCLAUDE_COWORK_MEMORY_PATH_OVERRIDE=<run>/memory`. The CLI validates
  that path: it must be absolute and not a root. Inherited memory variables,
  remote-memory variables and config-dir variables are removed first, along
  with their legacy `CLAUDE_*` aliases. A shell profile or a parent session
  therefore cannot point a run at real memory.
- **Config and home**: `OPENCLAUDE_CONFIG_DIR` and `HOME` point into the
  sandbox and the `XDG_*_HOME` variables are removed, so nothing under the
  real `~/.openclaude` or `~/.claude` is read or written.
- **Feature flags**: `OPENCLAUDE_FEATURE_FLAGS_FILE` points at `{}`, so a
  developer's `~/.openclaude/feature-flags.json` cannot change behaviour.
- **Skills**: `agentsSkillsEnabled` and `claudeCodeSkillsEnabled` are off,
  so skills from `~/.agents/skills` and `~/.claude/skills` stay out.
- **Parent sessions**: `CLAUDE*` variables that are not OpenClaude legacy
  aliases (session ids, sockets, tokens of the harness that launched the
  benchmark) are removed.
- **Git**: every inherited `GIT_*` variable is removed. That covers
  `GIT_DIR`-style paths and runtime config (`GIT_CONFIG_COUNT`,
  `GIT_CONFIG_KEY_<n>`, `GIT_CONFIG_PARAMETERS`), which could set
  `core.worktree` and point the agent's git commands outside the sandbox. The
  harness then sets `GIT_CONFIG_GLOBAL` and `GIT_CONFIG_NOSYSTEM` to isolate
  git configuration, and `GIT_CEILING_DIRECTORIES` stops at the sandbox.
- Variable names are matched in any letter case, so `Git_Dir` goes as well.
- **Instruction files**: the dry run and the start summary warn if a
  `CLAUDE.md`, `AGENTS.md`, `.claude` or `.openclaude` sits above the system
  temp directory. Those would reach every run.

## Permission mode

There is no default. A real run must pass `--permission-mode`, because the
mode decides what the model may do on your machine:

- `bypassPermissions` lets the model run shell commands as your user, with
  your network access, without asking. Every run works in a throwaway
  sandbox, but nothing stops a command from reaching the rest of the machine
  or the network. Run real benchmarks in a container or VM if that matters.
  It is the mode the tasks are designed for: they need the agent to edit
  files, run the test suite and commit.
- Any other mode denies the tool calls it would ask about, because a
  headless `-p` run cannot ask. The report counts them under "Permission
  denials", and tasks that need those tools fail.
- `fullAccess` is refused. Besides running tools without asking, it skips the
  CLI's safety-check prompts, including memory-write approval (see
  [Memory writes](#memory-writes)).

The start summary and the confirmation prompt name the chosen mode and say
what it allows. `--yes` skips the prompt but not the summary. The dry run
works without a mode and shows `<permission-mode>` in the command lines.

## Provider configuration

The sandboxed config dir and `HOME` hide profiles saved with `/provider`,
OAuth logins stored under your home, and anything else in your real config.
Configure the provider in one of two ways:

1. **Environment**: export the variables before running. They pass through
   unchanged. Example:
   `OPENCLAUDE_USE_OPENAI=1 OPENAI_BASE_URL=... OPENAI_API_KEY=... OPENAI_MODEL=...`
2. **`--provider-env-file <path>`** (recommended): keep the file outside the
   repository. The path is forwarded to every run as `--provider-env-file`,
   and the CLI applies its allow-listed keys. The harness reads the file
   only for the secret values to redact, which are never printed or
   written.

   ```ini
   # ~/.config/openclaude-bench.env (example; keep it out of the repo)
   OPENCLAUDE_USE_OPENAI=1
   OPENAI_BASE_URL=https://provider.example/v1
   OPENAI_API_KEY=...
   OPENAI_MODEL=provider-model-id
   ```

Secrets are kept out of the report in two steps. Both apply to every run
record as a whole before it is written or logged (result JSON, stderr tail,
checker details, model names, changed paths, harness errors), to the run
settings in `summary.json`, and to the command lines the dry run prints:
1. Values of secret-named variables in your environment and in the env file
   are replaced by `[REDACTED]`.
2. The CLI's own `redactLikelySecrets` patterns then run, and JSON fields
   with credential-like names (`token`, `password`, `passwd`, `passphrase`,
   `secret`, `apiKey`, `accessKey`, and so on) are blanked, numbers
   included. Only the known token-usage counters (such as `input_tokens` or
   `outputTokens`) keep their numbers.

The stderr tail is redacted as a whole before the last 4,000 characters are
kept, so the cut cannot leave part of a secret behind. A command line is
redacted part by part before it is shell-quoted.

### Costs

Cost figures come from the CLI's own accounting (`total_cost_usd`). If a model
has no built-in price, the CLI charges it at an unknown-model estimate of $5
input and $25 output per million tokens. That has two consequences:
- `--max-budget-usd` can stop runs early.
- If your model costs more, both the per-run budget and the total cap undercount.

Pass `--model-pricing <json>` with exact prices (USD per million tokens). It
is forwarded through `--settings`:

```json
{ "provider-model-id": { "inputTokens": 3, "outputTokens": 15, "promptCacheReadTokens": 0.3, "promptCacheWriteTokens": 3.75 } }
```

## Cost controls

- A real run requires `--max-total-usd`. Before it starts, the harness prints
  the planned run count and the planned budget (runs × `--per-run-usd`). It
  then asks for confirmation unless `--yes` is given.
- Runs go one at a time. Before each run, the harness stops with status
  `cost-cap` if the cost charged so far plus the run's full budget would pass
  the cap. Within a run, the CLI checks its budget after each model response,
  so a run can end about one API call over its budget, and the total can pass
  the cap by that much.
- A run is charged its reported cost, even when the harness fails while
  scoring it. A run with no usable cost (crash, timeout, a negative value) is
  charged its full budget. A run whose sandbox could not be set up never
  started an agent and is charged nothing.
- The harness stops after 3 invalid runs in a row: no result JSON, an API
  error or other error result, a success result from a process that exited
  with an error, a timeout, or a sandbox that could not be set up. These
  usually mean a provider or setup problem.
- Each agent runs as the leader of its own process group. Before stopping an
  active agent the harness uses `ps` to find and kill descendants outside that
  group, including detached Bash commands. If the snapshot fails or a process
  has already been reparented, only group cleanup is guaranteed. At
  `--run-timeout-sec` (default 900) the group gets SIGTERM, then SIGKILL 5
  seconds later. When the agent exits, anything it left in its group is
  killed, and the harness stops waiting for output a stray process still
  holds open. A checker command that hits its timeout gets SIGKILL.
- The first Ctrl-C lets the current run finish and then stops; a second one
  kills the current run (it is recorded as `interrupted`). Either way the
  report of the completed runs is written, with status `interrupted`.
- SIGTERM or SIGHUP (`kill`, a closed terminal, a cancelled CI job) acts like
  the second Ctrl-C: the agent runs in its own process group, so the harness
  stops it at once, removes the sandboxes and writes the report.
- `runs.jsonl` is appended after every run, so the results of completed runs
  survive a crash for inspection. `summary.json` and `report.md` are written
  once, at the end.

## Output

Results go to `reports/memory-bench/agent/<timestamp>/`, which is gitignored:
- `runs.jsonl`: one record per run. It holds pass/fail and per-check
  outcomes, turns, cost, token usage, models, wall time, exit status, the
  redacted result JSON and the stderr tail. The harness reads stdout one
  line at a time. A JSON result over 33,554,432 characters invalidates the
  run. Earlier diagnostics do not use up this limit.
- `summary.json` and `report.md`:
  - pass rate per condition, with mean cost, turns, tokens and wall time;
  - paired difference against `off` with a 95% cluster-bootstrap interval:
    tasks are resampled, then seeds within each task. `--bootstrap-iterations`
    defaults to 10,000 and accepts at most 100,000 to bound report generation;
  - gains and regressions counted separately, plus the regression rate (the
    share of `off` successes that memory broke);
  - the same comparison against `distractor`;
  - per-kind and per-task tables, and a list of every regression with its
    failing checks.

Turn-cap and budget-cap endings count as failures, even when the edits made
before the cap already pass the checker. Crashes, timeouts, API error results,
other error results (such as `error_during_execution`) and a `success` result
from a process that exited nonzero are invalid and excluded from the
statistics; the report lists them as literal text.

## Out of scope in v1

Each of these was built once and taken out again: none is needed to measure
memory in a pilot, and each brought more failure modes than it was worth.

- **Concurrency.** Runs go strictly one at a time, so the cost cap is a plain
  check before each run, with no reservations for runs in flight.
- **Resume and rebuilding a report.** There is no `--resume` and no
  `--report`. A stopped benchmark is run again; `runs.jsonl` of the stopped
  one stays for inspection. Resuming safely needs a journal format, a writer
  lock and a fingerprint of everything that makes runs comparable.
- **Windows.** Stopping a run's whole process tree relies on POSIX process
  groups. Windows needs `taskkill`, `USERPROFILE` handling and other path
  rules; v1 refuses to start there. Use WSL.
- **Transcripts.** Session transcripts are not copied. Only the redacted
  result JSON, the checker outcomes and a redacted stderr tail are kept.
  Copying transcripts safely needs link checks and per-record redaction.
- **`--work-root` and `--keep-workdirs`.** Sandboxes always live in a fresh
  directory under the system temp directory and are removed at the end.
- **Running with the real `HOME`.** `HOME` is always isolated, so a provider
  whose login lives in your home (OAuth, keychain) must be configured through
  environment variables or `--provider-env-file` instead.

## Rough cost of a full run

A full run is 8 tasks, 3 seeds and every condition: 72 runs. A local check
against a mock OpenAI-compatible server (no model involved) measured the
first request at about 57 KB with memory off and 75 KB with memory on, about
14k and 19k tokens. Assuming about 10 model calls per task with the context
growing to about 25k tokens, a run is roughly 200k input and 4k output
tokens:

| Pricing assumption (per M tokens) | Per run | Full run (72) |
| --- | --- | --- |
| $3 in / $15 out, no prompt caching | about $0.65 | about $48 |
| $3 in / $15 out, 85% cache reads at $0.30 | about $0.22 | about $16 |
| $0.25 in / $2 out, no caching | about $0.06 | about $4 |
| CLI unknown-model estimate ($5 / $25), as reported | about $1.10 | about $80 |

Longer runs cost more: 20 turns at about 35k tokens is roughly $2 per run at
$3 input. Start with a one-seed pilot (24 runs), and use the report's "Hit
turn/budget cap" column to check that the per-run budget does not decide
outcomes.

## What has and has not been verified

These were verified without spending anything:
- The dry run.
- The unit tests: statistics, plan, checkers on untouched, reference and
  wrong solutions, seed parsing, env construction, redaction, argument
  checks, and fake-agent end-to-end runs (scoring, cap endings scored as
  failures, the cost cap, infrastructure-error stop, no charge when the
  sandbox cannot be set up, a nonzero exit with a success result, timeouts
  stopping a descendant that ignores SIGTERM, leftovers of an agent that
  exited, one and two Ctrl-C, SIGTERM and SIGHUP, secrets kept out of every
  file written).
- A Ctrl-C sent to the CLI during a fake-agent run.
- A run of the real CLI against a local mock server, with an earlier version
  of this harness. It confirmed that `-p` JSON output parses,
  `bypassPermissions` executes tools headlessly, the seeded `MEMORY.md`
  reaches the model's context in memory conditions and not in `off`, the
  memory prompt states writes need approval, no real home path or real memory
  appears in requests, nothing under the real `~/.openclaude` was written, and
  `--model-pricing` changes the reported cost.

Not verified without a live model:
- Actual pass rates, and whether the tasks are hard enough without memory
  and easy enough with it (floor and ceiling effects).
- Whether models open topic files on demand. The mock never read files.
- Real turn counts and cost.
- Provider paths other than OpenAI-compatible environment variables: Anthropic
  native, OAuth or keychain logins, Codex, Bedrock and Vertex in the sandbox.
- Provider-side prompt caching.
