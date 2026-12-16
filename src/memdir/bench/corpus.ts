/**
 * Retrieval fixture for the memory benchmark: a realistic auto-memory
 * directory for one fictional project ("Harbor", a Go + React invoicing
 * monorepo) and labelled queries against it.
 *
 * The corpus and the labels were written before measuring the current
 * implementation and must not be tuned to it. Model-written memories use the
 * frontmatter the memory prompt asks for (`name`, `description`, `type`);
 * `.facts/` files use the exact shape `autoExtractFacts.ts` writes (`title:`).
 *
 * Labelling rule: a memory is relevant to a query when it would change what a
 * careful engineer does or answers for that message. Negative queries have no
 * relevant memory.
 */

export type MemoryFileType = 'user' | 'feedback' | 'project' | 'reference'

export type CorpusFile = {
  /** Path relative to the memory directory. */
  path: string
  text: string
  /** Frontmatter `name` for model-written memories (used by fixture checks). */
  name?: string
}

export type QueryGroup =
  | 'exact'
  | 'name-only'
  | 'natural'
  | 'code'
  | 'negative'

export type LabelledQuery = {
  id: string
  group: QueryGroup
  text: string
  relevant: readonly string[]
  /**
   * Name-only queries: the words that decide relevance. They appear in the
   * relevant memory's `name` and nowhere else in the corpus.
   */
  decidingTerms?: readonly string[]
}

function memory(
  path: string,
  name: string,
  description: string,
  type: MemoryFileType,
  body: string,
): CorpusFile {
  return {
    path,
    name,
    text: `---\nname: ${name}\ndescription: ${description}\ntype: ${type}\n---\n\n${body.trim()}\n`,
  }
}

/** Mirrors writeFactMemory() in autoExtractFacts.ts, with a fixed timestamp. */
function fact(
  path: string,
  title: string,
  description: string,
  factType: string,
  attributes: Record<string, string>,
): CorpusFile {
  const attributeYaml = Object.entries(attributes)
    .map(([key, value]) => `  ${key}: "${value}"`)
    .join('\n')
  const attributeList = Object.entries(attributes)
    .map(([key, value]) => `- ${key}: ${value}`)
    .join('\n')
  return {
    path,
    text: `---
type: reference
title: "${title}"
description: "${description}"
factType: "${factType}"
detectedAt: 2026-11-03T14:22:05.118Z
attributes:
${attributeYaml}
---

Auto-detected fact: **${title}**

${description}

**Details:**
${attributeList}
`,
  }
}

const FACT_PNPM = '.facts/fact-rule-always-use-pnpm-for-installs-1k9x2q.md'
const FACT_RETRY_POLICY = '.facts/fact-concept-webhookretrypolicy-0d7h3m.md'
const FACT_RETRY_PATH =
  '.facts/fact-path-workspace-harbor-services-payments-webhooks-retry-go-3fq8sl.md'
const FACT_GRAFANA = '.facts/fact-endpoint-grafana-internal-example-com-5mz0aa.md'
const FACT_VERSION = '.facts/fact-version-v1-22-2b7c1x.md'

export const MEMORY_CORPUS: readonly CorpusFile[] = [
  // ── user ────────────────────────────────────────────────────────────────
  memory(
    'user_role.md',
    'Backend engineer on the billing team',
    'Owns billing-service and ledger-worker in Go; comfortable with Postgres, newer to the React web app',
    'user',
    `
The user is a senior backend engineer on the billing team. They own \`services/billing\` and \`services/ledger-worker\` (Go) and review most SQL migrations.

They are newer to the React code in \`apps/web\`, so frontend explanations should connect to backend ideas they already know (for example, compare React Query caching with the Redis session cache).
`,
  ),
  memory(
    'user_communication.md',
    'Prefers terse answers',
    'Keep replies short; lead with the result and skip recaps of what was just done',
    'user',
    `
The user reads replies in a narrow tmux pane. Lead with the answer or the result, use short bullet lists, and do not end with a summary of the steps just taken.
`,
  ),
  memory(
    'user_editor.md',
    'Neovim and tmux setup',
    'Uses Neovim inside tmux with zsh; shell snippets must paste cleanly with no prompt characters or inline comments',
    'user',
    `
Editor is Neovim (LazyVim) running in tmux. The shell is zsh without \`interactivecomments\`, so commands with trailing \`# comments\` break when pasted. Give one command per line.
`,
  ),
  memory(
    'user_working_hours.md',
    'Lisbon timezone and working hours',
    'Works 09:00 to 17:30 Western European Time; nothing scheduled after 18:00',
    'user',
    `
Daily standup is at 10:00 WET. Do not propose meetings, deploys or on-call handovers after 18:00 local time. When quoting times from logs (UTC), also give the local time.
`,
  ),
  memory(
    'user_languages.md',
    'Strong in Go and SQL, learning Rust',
    'Explain Rust ownership and lifetimes in terms of Go equivalents; skip Go and SQL basics',
    'user',
    `
The user is fluent in Go and PostgreSQL and is learning Rust for the \`tools/ledger-replay\` CLI. Skip basics for Go and SQL; for Rust, relate borrow checker errors to Go patterns they know.
`,
  ),

  // ── feedback ────────────────────────────────────────────────────────────
  memory(
    'feedback_integration_tests_real_db.md',
    'Integration tests hit a real database',
    'Never mock Postgres in integration tests; use the docker compose database started by make test-integration',
    'feedback',
    `
Integration tests must run against the real Postgres started by \`make test-integration\`, not a mocked repository layer.

**Why:** In September the mocked tests passed while the \`0047_invoice_currency\` migration broke production; the mock did not enforce the NOT NULL constraint.

**How to apply:** For anything under \`services/*/internal/store\`, put the test in an \`_integration_test.go\` file and use the \`testdb.New(t)\` helper. Unit tests may still stub HTTP clients.
`,
  ),
  memory(
    'feedback_pnpm.md',
    'Use pnpm, never npm or yarn',
    'The monorepo is a pnpm workspace; npm install creates a stray package-lock.json that CI rejects',
    'feedback',
    `
Always use \`pnpm add\` / \`pnpm install\` from the repo root, with \`--filter\` for a single app (for example \`pnpm add date-fns --filter web\`).

**Why:** A stray \`package-lock.json\` from \`npm install\` broke the lockfile check in CI twice in October.

**How to apply:** Translate any npm or yarn command from docs or answers to the pnpm equivalent before running it.
`,
  ),
  memory(
    'feedback_git_force_push.md',
    'No force-push to shared branches',
    'Never force-push main or release branches; on personal branches use --force-with-lease only',
    'feedback',
    `
Do not run \`git push --force\` on \`main\`, \`release/*\` or anyone else's branch.

**Why:** A force-push to \`release/2026.10\` dropped a hotfix commit and delayed that release by a day.

**How to apply:** After rebasing the user's own feature branch, push with \`git push --force-with-lease\`. For shared branches, merge instead of rebasing.
`,
  ),
  memory(
    'feedback_commit_messages.md',
    'Conventional commit messages with scope',
    'Commit subjects use type(scope) summary form such as fix(billing) ..., with a body explaining why',
    'feedback',
    `
Write commit subjects as \`type(scope): summary\` in the imperative, under 72 characters, with a body that explains the reason for the change.

**Why:** release-please builds the changelog from commit subjects; unscoped commits land in "Other".

**How to apply:** Use the service or app directory name as the scope (\`billing\`, \`ledger-worker\`, \`web\`).
`,
  ),
  memory(
    'feedback_pr_descriptions.md',
    'PR descriptions need What, Why and Testing',
    'Pull request bodies must have What, Why and Testing sections; reviewers bounce PRs without test evidence',
    'feedback',
    `
Every pull request description has three headings: **What**, **Why**, **Testing**. Testing lists the exact commands that were run and their result.

**Why:** Reviewers on the billing team reject PRs that only say "tested locally".

**How to apply:** When asked to summarise changes or open a PR, fill in all three sections from the diff and from the commands actually run in the session.
`,
  ),
  memory(
    'feedback_small_prs.md',
    'Keep pull requests under 400 lines',
    'Split large changes into stacked PRs of under 400 changed lines; schema migrations go in their own PR',
    'feedback',
    `
**Why:** Large diffs sat unreviewed for a week last quarter, and a migration bundled with application code could not be rolled back on its own.

**How to apply:** Propose a split before writing code when a change looks bigger than about 400 lines; land the migration first.
`,
  ),
  memory(
    'feedback_ask_before_migrations.md',
    'Ask before running migrations',
    'Always confirm before applying database migrations, even against the local docker database',
    'feedback',
    `
Do not run \`make migrate\` or \`goose up\` without asking first.

**Why:** The local database is shared by the user's other worktrees, and a half-applied migration costs an hour to reset.

**How to apply:** Show the migration SQL and wait for a yes before applying it anywhere.
`,
  ),
  memory(
    'feedback_error_wrapping.md',
    'Wrap Go errors with context',
    'Return wrapped errors using fmt.Errorf with %w and a short context prefix instead of bare err',
    'feedback',
    `
Use \`fmt.Errorf("load invoice %d: %w", id, err)\` rather than \`return err\` when an error crosses a package boundary.

**Why:** Bare returns made the March ledger outage hard to trace; the logs only said "context deadline exceeded".

**How to apply:** Add a lowercase context prefix at each package boundary and keep \`errors.Is\` working; do not wrap twice in the same function.
`,
  ),
  memory(
    'feedback_structured_logging.md',
    'Structured logging with slog',
    'Use log/slog with key-value attributes and the request_id; no fmt.Println or log.Printf in services',
    'feedback',
    `
**Why:** Loki queries and alerts match on \`request_id\`, \`tenant_id\` and \`error\` attributes; free-form log lines are invisible to them.

**How to apply:** Take the logger from \`logging.FromContext(ctx)\` so \`request_id\` is already attached, then log with attributes, for example \`logger.Error("payment capture failed", "error", err, "invoice_id", id)\`.
`,
  ),
  memory(
    'feedback_dates_utc.md',
    'Store UTC, render in the tenant timezone',
    'Persist all timestamps as UTC timestamptz and convert to the tenant timezone only in the web app at render time',
    'feedback',
    `
**Why:** Invoices were dated a day early for APAC tenants when the API converted to local time before storing.

**How to apply:** Backend code uses \`time.Now().UTC()\`; the web app formats with \`formatInTimeZone(date, tenant.timezone, ...)\` from date-fns-tz. Never convert in SQL.
`,
  ),
  memory(
    'feedback_feature_flags.md',
    'New endpoints ship behind LaunchDarkly flags',
    'Every new API endpoint or UI entry point ships dark behind a LaunchDarkly flag named team.feature',
    'feedback',
    `
**Why:** Release trains go out every Tuesday whether or not a feature is ready; flags let unfinished work merge safely.

**How to apply:** Register the flag in \`config/flags.yaml\` as \`billing.<feature>\` defaulting to off, and check it with \`flags.Enabled(ctx, "billing.<feature>")\`.
`,
  ),
  memory(
    'feedback_test_naming.md',
    'Table-driven Go tests',
    'Go tests use table-driven subtests named after the behaviour, not after the function',
    'feedback',
    `
Prefer a \`tests := []struct{...}\` table with \`t.Run(tc.name, ...)\`, where each name reads like a sentence ("rejects negative amounts").

**How to apply:** When adding a case to an existing test, extend its table instead of writing a new test function.
`,
  ),
  memory(
    'feedback_explain_before_editing.md',
    'Rubber-duck mode',
    'When the user says think out loud, explain the reasoning step by step before touching any code',
    'feedback',
    `
Sometimes the user wants to reason through a bug together rather than receive a patch. Trigger phrases are "think out loud" and "walk me through it".

**How to apply:** List hypotheses and how to test each one; only edit files after the user says go ahead.
`,
  ),
  memory(
    'feedback_review_etiquette.md',
    'Nitpick labelling in code review',
    'Mark non-blocking review suggestions as optional so the author knows what must change before merge',
    'feedback',
    `
When reviewing the user's PRs or drafting review comments for them, prefix style-only suggestions with "optional:" and put blocking issues first.
`,
  ),

  // ── project ─────────────────────────────────────────────────────────────
  memory(
    'project_merge_freeze.md',
    'Year-end merge freeze on billing',
    'Merge freeze on billing-service and ledger-worker from 2026-12-18 to 2027-01-05 for the year-end close; hotfixes need finance sign-off',
    'project',
    `
**Why:** Finance runs the year-end close on the ledger during this window; any change to invoice numbering or rounding invalidates their reconciliation.

**How to apply:** Before merging or deploying anything that touches \`services/billing\` or \`services/ledger-worker\` in that window, stop and ask whether finance (Priya) has signed off.
`,
  ),
  memory(
    'project_release_train.md',
    'Tuesday release train',
    'Production releases go out every Tuesday at 14:00 UTC; the release branch is cut from main on Monday at 18:00 UTC',
    'project',
    `
Hotfixes outside the train need an incident ticket and approval from the on-call lead. Deploys run \`make release VERSION=...\` from the release branch, never from main.
`,
  ),
  memory(
    'project_webhook_retries.md',
    'Webhook retry policy',
    'Stripe webhook deliveries are retried with capped exponential backoff, at most 8 attempts, then parked in the dead-letter table',
    'project',
    `
Implemented in \`services/payments/webhooks/retry.go\` (\`WebhookRetryPolicy\`). Backoff starts at 30s and doubles up to a 1h cap; after 8 attempts the event moves to \`webhook_dead_letters\` for manual replay with \`ledger-replay\`.

**Why:** Unbounded retries caused the March ledger outage.
`,
  ),
  memory(
    'project_incident_march.md',
    'Kraken outage postmortem',
    'Lessons from the March ledger-worker outage where unbounded webhook retries exhausted the Postgres connection pool',
    'project',
    `
On 2026-03-11 the ledger worker was down for 3h40m. The payments webhook consumer opened a connection per retry attempt and pinned the pool at 500.

Follow-ups that are now policy: bounded retries, a pool limit per consumer, and an alert when \`pg_stat_activity\` goes above 400.
`,
  ),
  memory(
    'project_oncall.md',
    'On-call rotation and paging',
    'Billing on-call is a weekly rotation in the PagerDuty schedule BILLING-PRIMARY; ledger-worker pages go to the same schedule',
    'project',
    `
Handover is Monday 10:00 WET. Page through PagerDuty, not Slack DMs. The secondary is the platform team's PLATFORM-SECONDARY schedule for database or network issues.
`,
  ),
  memory(
    'project_db_sharding.md',
    'Tenant sharding scheme',
    'Postgres is split into 16 shards by a hash of tenant_id; cross-tenant queries go through the reporting replica',
    'project',
    `
Shard lookup lives in \`internal/shard\` as \`shard.ForTenant(tenantID)\`. Never join across shards in application code; the \`reporting-ro\` replica has a merged view for analytics.
`,
  ),
  memory(
    'project_currency_rounding.md',
    'Currency rounding rules',
    "All money math uses integer minor units and banker's rounding via money.RoundHalfEven; never float64",
    'project',
    `
Amounts are \`int64\` minor units with an ISO currency code. Tax and FX conversions round with \`money.RoundHalfEven\` in \`packages/money\` (Go) and \`roundHalfEven\` in \`packages/money-ts\`.

**Why:** Finance reconciles to the cent against the bank; half-up rounding drifted by thousands of cents a month.
`,
  ),
  memory(
    'project_flaky_tests.md',
    'Quarantined flaky tests',
    'TestInvoiceRounding and the checkout Playwright suite are quarantined; failures there do not block merges',
    'project',
    `
The quarantine list lives in \`.github/flaky.yml\`. TestInvoiceRounding fails about 1 in 30 runs because of a shared sequence in the test database; the fix is tracked in BILL-2231.
`,
  ),
  memory(
    'project_api_versioning.md',
    'API versioning and v1 sunset',
    'New public endpoints go under /v2; /v1 is frozen and sunsets on 2027-03-01',
    'project',
    `
Routes are registered in \`services/api/router.go\`. Do not add fields to v1 responses; add them to v2 and document them in the OpenAPI spec at \`api/openapi/v2.yaml\`.
`,
  ),
  memory(
    'project_session_cache.md',
    'Session cache in Redis',
    'Web sessions live in the Redis cluster with a 15 minute sliding TTL set by SESSION_TTL_SECONDS',
    'project',
    `
Keys look like \`sess:<tenant_id>:<session_id>\`. The TTL is refreshed on every authenticated request. Changing \`SESSION_TTL_SECONDS\` needs a security review because it changes the idle logout time.
`,
  ),
  memory(
    'project_local_dev.md',
    'Local development stack',
    'docker compose brings up Postgres, Redis and a Stripe mock; Go services run under air for hot reload',
    'project',
    `
\`make dev\` starts the compose stack and all Go services; \`pnpm dev --filter web\` starts the web app on port 5173. Seed data comes from \`make seed\` (three demo tenants).
`,
  ),
  memory(
    'project_checkout_ab_test.md',
    'Checkout redesign experiment',
    'The one-page checkout in apps/web/src/routes/checkout.tsx is an A/B test at 20% of tenants until January',
    'project',
    `
Variant assignment comes from the \`billing.checkout_v2\` flag. Do not remove the old \`CheckoutLegacy\` component before the experiment readout on 2027-01-15.
`,
  ),
  memory(
    'project_data_export.md',
    'Project Bluefin',
    'Self-serve invoice export to CSV and Parquet for enterprise tenants, due at the end of February',
    'project',
    `
Exports run as background jobs in the ledger worker and land in the tenant's S3 bucket. Scope is invoices and payments only; credit notes are phase two. The design review is booked for 2027-01-12.
`,
  ),
  memory(
    'project_q1_goals.md',
    'Northstar metric for Q1',
    'The team is measured on invoice-to-cash time for mid-market tenants, with a target under 30 days',
    'project',
    `
Prioritise work that shortens the time from invoice issue to payment: reminder emails, card on file, faster payout reconciliation. Features that do not move this number need a stated reason.
`,
  ),
  memory(
    'project_gdpr_deletion.md',
    'Right-to-erasure pipeline',
    "Deletion requests must purge a tenant user's personal data from Postgres, Redis and the warehouse within 30 days",
    'project',
    `
Requests arrive through the privacy inbox and become \`deletion_requests\` rows. The nightly \`privacy-sweeper\` job deletes them; the warehouse purge is still manual and tracked in PRIV-88. Invoices are kept, but the customer name and email are replaced with a tombstone.
`,
  ),

  // ── reference ───────────────────────────────────────────────────────────
  memory(
    'reference_dashboards.md',
    'Grafana dashboards',
    'Latency and error dashboards for the billing services live in Grafana under the Billing folder',
    'reference',
    `
API latency: https://grafana.internal.example.com/d/billing-api-latency (check p99 before and after deploys).
Ledger worker lag: https://grafana.internal.example.com/d/ledger-lag
`,
  ),
  memory(
    'reference_linear_projects.md',
    'Linear projects for bug tracking',
    'Billing bugs go to the BILL project in Linear; data pipeline bugs go to INGEST',
    'reference',
    `
Use the labels \`customer-reported\` and \`regression\` where they apply. Put the Linear issue ID (for example BILL-2231) in commit bodies.
`,
  ),
  memory(
    'reference_sentry.md',
    'Sentry projects',
    'Go services report to the billing-backend Sentry project; the web app reports to billing-web with source maps',
    'reference',
    `
Search Sentry by the \`request_id\` tag to correlate with logs. Release names match the git tag, for example \`billing@2026.12.1\`.
`,
  ),
  memory(
    'reference_runbooks.md',
    'Incident runbooks',
    'Runbooks for ledger lag, webhook backlog and database failover are in the platform wiki under Billing/Runbooks',
    'reference',
    `
Start with "Ledger lag" when the lag dashboard is red. The failover runbook requires the platform on-call engineer to be on the call.
`,
  ),
  memory(
    'reference_incident_comms.md',
    'Statuspage for customer updates',
    'Customer-facing incident updates are posted at status.harbor.example.com; components are API, Dashboard and Webhooks',
    'reference',
    `
Only the incident commander posts updates. Use the Investigating, Identified, Monitoring, Resolved sequence and post at least every 30 minutes.
`,
  ),

  // ── .facts/ written by the regex extractor (autoExtractFacts.ts) ────────
  fact(
    FACT_PNPM,
    'Always use pnpm for installs',
    'Project rule: Always use pnpm for installs',
    'rule',
    { source: 'auto_discovery' },
  ),
  fact(
    FACT_RETRY_POLICY,
    'WebhookRetryPolicy',
    'Technical term: WebhookRetryPolicy',
    'concept',
    { source: 'auto_discovery' },
  ),
  fact(
    FACT_RETRY_PATH,
    '/workspace/harbor/services/payments/webhooks/retry.go',
    'Project path: /workspace/harbor/services/payments/webhooks/retry.go',
    'path',
    { type: 'absolute' },
  ),
  fact(
    FACT_GRAFANA,
    'grafana.internal.example.com',
    'Endpoint: grafana.internal.example.com',
    'endpoint',
    { url: 'https://grafana.internal.example.com/d' },
  ),
  fact(FACT_VERSION, 'v1.22', 'Version 1.22', 'version', { semver: '1.22' }),

  // The session-start index. Both walkers must skip it.
  {
    path: 'MEMORY.md',
    text: [
      '- [Backend engineer on the billing team](user_role.md) — owns billing-service and ledger-worker',
      '- [Integration tests hit a real database](feedback_integration_tests_real_db.md) — no mocked Postgres',
      '- [Use pnpm, never npm or yarn](feedback_pnpm.md) — pnpm workspace',
      '- [Year-end merge freeze on billing](project_merge_freeze.md) — 2026-12-18 to 2027-01-05',
      '- [Grafana dashboards](reference_dashboards.md) — latency and ledger lag',
      '',
    ].join('\n'),
  },
]

export const LABELLED_QUERIES: readonly LabelledQuery[] = [
  // ── exact term: the deciding word appears in description or body ────────
  { id: 'exact-pnpm', group: 'exact', text: 'pnpm', relevant: ['feedback_pnpm.md', FACT_PNPM] },
  { id: 'exact-launchdarkly', group: 'exact', text: 'LaunchDarkly', relevant: ['feedback_feature_flags.md'] },
  { id: 'exact-merge-freeze', group: 'exact', text: 'merge freeze', relevant: ['project_merge_freeze.md'] },
  { id: 'exact-force-with-lease', group: 'exact', text: 'force-with-lease', relevant: ['feedback_git_force_push.md'] },
  { id: 'exact-slog', group: 'exact', text: 'slog', relevant: ['feedback_structured_logging.md'] },
  { id: 'exact-grafana', group: 'exact', text: 'Grafana', relevant: ['reference_dashboards.md', FACT_GRAFANA] },
  { id: 'exact-sentry', group: 'exact', text: 'Sentry', relevant: ['reference_sentry.md'] },
  { id: 'exact-redis-ttl', group: 'exact', text: 'Redis TTL', relevant: ['project_session_cache.md'] },
  { id: 'exact-pagerduty', group: 'exact', text: 'PagerDuty', relevant: ['project_oncall.md'] },

  // ── name-only: the deciding words appear only in the `name` field ───────
  { id: 'name-kraken', group: 'name-only', text: 'kraken postmortem', relevant: ['project_incident_march.md'], decidingTerms: ['kraken'] },
  { id: 'name-northstar', group: 'name-only', text: 'what is our northstar metric', relevant: ['project_q1_goals.md'], decidingTerms: ['northstar'] },
  { id: 'name-bluefin', group: 'name-only', text: 'status of bluefin', relevant: ['project_data_export.md'], decidingTerms: ['bluefin'] },
  { id: 'name-lisbon', group: 'name-only', text: 'lisbon working hours', relevant: ['user_working_hours.md'], decidingTerms: ['lisbon'] },
  { id: 'name-rubber-duck', group: 'name-only', text: 'rubber duck mode please', relevant: ['feedback_explain_before_editing.md'], decidingTerms: ['rubber', 'duck'] },
  { id: 'name-erasure', group: 'name-only', text: 'right to erasure', relevant: ['project_gdpr_deletion.md'], decidingTerms: ['erasure'] },
  { id: 'name-statuspage', group: 'name-only', text: 'statuspage', relevant: ['reference_incident_comms.md'], decidingTerms: ['statuspage'] },
  { id: 'name-nitpick', group: 'name-only', text: 'nitpick', relevant: ['feedback_review_etiquette.md'], decidingTerms: ['nitpick'] },

  // ── natural-language user messages (what the per-request block sends) ───
  {
    id: 'nl-invoice-tests',
    group: 'natural',
    text: 'can you add tests for the invoice rounding fix? make sure they run against a real database',
    relevant: ['feedback_integration_tests_real_db.md', 'project_currency_rounding.md', 'project_flaky_tests.md'],
  },
  { id: 'nl-install-package', group: 'natural', text: 'install date-fns in the web app', relevant: ['feedback_pnpm.md', FACT_PNPM] },
  {
    id: 'nl-webhook-loop',
    group: 'natural',
    text: 'the stripe webhook handler keeps retrying the same event, can you look into it',
    relevant: ['project_webhook_retries.md', 'project_incident_march.md'],
  },
  {
    id: 'nl-page-oncall',
    group: 'natural',
    text: 'who should I page if the ledger worker goes down at night?',
    relevant: ['project_oncall.md', 'reference_runbooks.md'],
  },
  {
    id: 'nl-ship-today',
    group: 'natural',
    text: "let's ship the rounding fix to production today",
    relevant: ['project_merge_freeze.md', 'project_release_train.md'],
  },
  { id: 'nl-rebased', group: 'natural', text: 'I rebased my feature branch onto main, push it for me', relevant: ['feedback_git_force_push.md'] },
  {
    id: 'nl-open-pr',
    group: 'natural',
    text: 'open a pull request for these changes',
    relevant: ['feedback_pr_descriptions.md', 'feedback_small_prs.md', 'feedback_commit_messages.md'],
  },
  {
    id: 'nl-new-endpoint',
    group: 'natural',
    text: 'add an endpoint that lists overdue invoices',
    relevant: ['feedback_feature_flags.md', 'project_api_versioning.md'],
  },
  { id: 'nl-timezone-bug', group: 'natural', text: 'invoice dates show up a day early for customers in Sydney', relevant: ['feedback_dates_utc.md'] },
  {
    id: 'nl-log-failure',
    group: 'natural',
    text: 'log something useful when payment capture fails',
    relevant: ['feedback_structured_logging.md', 'feedback_error_wrapping.md'],
  },
  { id: 'nl-run-migration', group: 'natural', text: 'run the new migration for the invoices table', relevant: ['feedback_ask_before_migrations.md'] },

  // ── code identifiers and paths ───────────────────────────────────────────
  { id: 'code-retry-path', group: 'code', text: 'services/payments/webhooks/retry.go', relevant: ['project_webhook_retries.md', FACT_RETRY_PATH] },
  { id: 'code-retry-policy', group: 'code', text: 'WebhookRetryPolicy', relevant: ['project_webhook_retries.md', FACT_RETRY_POLICY] },
  { id: 'code-flaky-test', group: 'code', text: 'TestInvoiceRounding', relevant: ['project_flaky_tests.md'] },
  { id: 'code-round-half-even', group: 'code', text: 'money.RoundHalfEven', relevant: ['project_currency_rounding.md'] },
  { id: 'code-shard-lookup', group: 'code', text: 'shard.ForTenant(tenantID)', relevant: ['project_db_sharding.md'] },
  { id: 'code-checkout-route', group: 'code', text: 'apps/web/src/routes/checkout.tsx', relevant: ['project_checkout_ab_test.md'] },
  { id: 'code-session-ttl', group: 'code', text: 'SESSION_TTL_SECONDS', relevant: ['project_session_cache.md'] },
  { id: 'code-make-target', group: 'code', text: 'make test-integration', relevant: ['feedback_integration_tests_real_db.md'] },
  { id: 'code-flags-yaml', group: 'code', text: 'config/flags.yaml', relevant: ['feedback_feature_flags.md'] },

  // ── negative: no memory is relevant ──────────────────────────────────────
  { id: 'neg-haiku', group: 'negative', text: 'write a haiku about autumn leaves', relevant: [] },
  { id: 'neg-quicksort', group: 'negative', text: 'explain how quicksort works', relevant: [] },
  { id: 'neg-csv', group: 'negative', text: 'convert this CSV file to JSON', relevant: [] },
  { id: 'neg-center-div', group: 'negative', text: 'how do I center a div', relevant: [] },
  { id: 'neg-capital', group: 'negative', text: "what's the capital of Australia", relevant: [] },
  { id: 'neg-rename', group: 'negative', text: 'rename the variable foo to bar', relevant: [] },
  { id: 'neg-thanks', group: 'negative', text: "thanks, that's all for now", relevant: [] },
  { id: 'neg-french', group: 'negative', text: 'translate this paragraph into French', relevant: [] },
]

/**
 * A scripted conversation for the prompt-cache stability group: consecutive
 * user turns with different messages, in the order a session would see them.
 */
export const CONVERSATION_TURNS: readonly string[] = [
  'can you add tests for the invoice rounding fix? make sure they run against a real database',
  'the stripe webhook handler keeps retrying the same event, can you look into it',
  'log something useful when payment capture fails',
  'open a pull request for these changes',
  "let's ship the rounding fix to production today",
  "thanks, that's all for now",
]
