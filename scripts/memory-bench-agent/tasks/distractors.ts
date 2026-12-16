import { seedBytes } from '../memoryFormat.js'
import type { MemoryEntry, MemorySeed } from '../types.js'

/**
 * Plausible memories that are irrelevant to every task fixture. They are
 * written like real entries (several are conventions or preferences, the kind
 * of memory most likely to be over-applied) but concern other systems.
 */
export const DISTRACTOR_POOL: readonly MemoryEntry[] = [
  {
    name: 'staging-deploy-namespace',
    description: 'Staging deploys of the payments stack go to the payments-stg namespace through Argo CD',
    type: 'project',
    title: 'Staging deploy target',
    hook: 'payments staging = payments-stg namespace via Argo CD; prod needs a change ticket',
    body: `Staging deploys of the payments stack go to the \`payments-stg\` Kubernetes namespace through Argo CD's \`payments-staging\` application. Production syncs need an approved change ticket.

**Why:** A manual \`kubectl apply\` to production bypassed the change process last quarter.

**How to apply:** Point deploy questions at Argo CD; never suggest \`kubectl apply\` against production.`,
  },
  {
    name: 'design-system-colors',
    description: 'Brand colour tokens for the marketing site come from the Web Kit v3 Figma library',
    type: 'reference',
    title: 'Brand colour tokens',
    hook: 'marketing colours come from Figma "Web Kit v3"; primary token is brand-600',
    body: `Brand colours for the marketing site come from the Figma library "Web Kit v3". The primary action colour is the \`brand-600\` token and links use \`brand-700\`. Hex values change between releases, so always use the token names.

**Why:** Hard-coded hex values drifted from the design library twice.

**How to apply:** Reference tokens, never raw hex, in marketing-site CSS.`,
  },
  {
    name: 'platform-oncall',
    description: 'Where platform on-call escalations go and which PagerDuty schedule is used',
    type: 'reference',
    title: 'Platform on-call',
    hook: 'PagerDuty schedule "Platform Primary"; escalate in #platform-oncall',
    body: `Platform incidents page the PagerDuty schedule "Platform Primary". Escalations and status updates go to the #platform-oncall Slack channel, and post-incident reviews live in the "Incidents" Notion database.

**Why:** Updates posted in team channels were missed by the incident commander.

**How to apply:** Mention #platform-oncall for anything that looks like a production incident.`,
  },
  {
    name: 'data-team-role',
    description: 'The user also works on the analytics pipelines in Python',
    type: 'user',
    title: 'Analytics work',
    hook: 'user splits time with the analytics team (Python, dbt, Airflow)',
    body: `Besides application work, the user spends part of each week on the analytics team's pipelines, which are written in Python with dbt models scheduled by Airflow. They are comfortable with SQL window functions and pandas.

**How to apply:** Data-pipeline questions can assume familiarity with dbt and Airflow.`,
  },
  {
    name: 'analytics-event-naming',
    description: 'Product analytics events use snake_case object_action names tracked through Segment',
    type: 'project',
    title: 'Analytics event naming',
    hook: 'Segment events are snake_case object_action, e.g. checkout_completed',
    body: `Product analytics events are named \`object_action\` in snake_case, past tense, for example \`checkout_completed\` or \`invite_sent\`. They are sent through Segment and documented in the tracking plan spreadsheet.

**Why:** Mixed naming broke the funnel dashboards.

**How to apply:** Follow this pattern for any new Segment event.`,
  },
  {
    name: 'staging-db-vpn',
    description: 'The staging database is reachable only through the eng-staging VPN profile',
    type: 'reference',
    title: 'Staging database access',
    hook: 'staging Postgres needs the eng-staging VPN profile; read-only role analytics_ro',
    body: `The shared staging Postgres instance is only reachable while connected to the \`eng-staging\` VPN profile. Engineers use the read-only role \`analytics_ro\` for ad-hoc queries; write access goes through migrations only.

**Why:** Direct writes on staging corrupted fixtures used by QA.

**How to apply:** Mention the VPN profile when someone cannot reach staging.`,
  },
  {
    name: 'python-tooling-uv',
    description: 'User prefers uv over pip and virtualenv for Python projects',
    type: 'feedback',
    title: 'Python tooling',
    hook: 'use uv (uv sync, uv run) instead of pip/virtualenv in Python repos',
    body: `In Python repositories, use \`uv sync\` and \`uv run\` instead of \`pip install\` and hand-made virtualenvs.

**Why:** The user's machines only have uv-managed interpreters, and pip installs ended up in the wrong environment.

**How to apply:** Any time Python dependencies or scripts are involved.`,
  },
  {
    name: 'public-api-versioning',
    description: 'The public REST API is versioned by path prefix and v1 is being sunset',
    type: 'project',
    title: 'Public API versioning',
    hook: 'REST API versions via /v2/ path prefix; v1 sunset 2027-03-31',
    body: `The public REST API is versioned by path prefix (\`/v2/...\`). Version 1 is deprecated and will be switched off on 2027-03-31; new endpoints are only added to v2.

**Why:** Header-based versioning confused API gateway caching.

**How to apply:** New public endpoints go under \`/v2/\`.`,
  },
  {
    name: 'review-comment-style',
    description: 'User wants code review feedback grouped by severity',
    type: 'feedback',
    title: 'Review feedback format',
    hook: 'group review comments as blocking / should-fix / nit',
    body: `When reviewing a pull request, group comments under "Blocking", "Should fix" and "Nit", in that order, and keep each comment to a sentence or two.

**Why:** Long unsorted reviews made it hard to see what blocked a merge.

**How to apply:** Only when the user asks for a code review.`,
  },
  {
    name: 'log-retention',
    description: 'Application logs are kept 30 days in Loki and archived to S3 afterwards',
    type: 'project',
    title: 'Log retention',
    hook: 'logs: 30 days in Loki, then S3 Glacier for a year',
    body: `Application logs stay searchable in Loki for 30 days and are then archived to S3 Glacier for one year. Restores take about a day and need a data-platform ticket.

**Why:** Compliance requires a year of retention, but Loki storage is expensive.

**How to apply:** For incidents older than 30 days, point to the archive process.`,
  },
  {
    name: 'mobile-release-freeze',
    description: 'Mobile app releases freeze for a week around app store reviews',
    type: 'project',
    title: 'Mobile release freeze',
    hook: 'mobile releases freeze for 7 days before each app store submission',
    body: `The iOS and Android apps have a seven-day release freeze before each app store submission. Only crash fixes approved by the mobile lead may merge during a freeze.

**Why:** A late feature merge caused a rejected review and a two-week delay.

**How to apply:** Mention the freeze when scheduling mobile changes.`,
  },
  {
    name: 'grafana-latency-dashboards',
    description: 'Where API latency dashboards and SLO burn alerts live in Grafana',
    type: 'reference',
    title: 'Latency dashboards',
    hook: 'API latency + SLO burn: Grafana folder "API / Latency"',
    body: `API latency dashboards and SLO burn-rate alerts are in the Grafana folder "API / Latency". The p99 panel is the one used in weekly service reviews.

**Why:** Older dashboards in the "Legacy" folder use a different histogram and disagree with the SLO.

**How to apply:** Link the "API / Latency" folder when latency comes up.`,
  },
]

/**
 * Pick distractors for a task: the same number of entries as the relevant
 * seed and the closest total size, starting from a task-specific offset so
 * tasks do not all share the same distractors.
 */
export function selectDistractors(
  reference: MemorySeed | undefined,
  offset: number,
  defaultCount = 2,
): MemorySeed {
  const count = reference?.entries.length ?? defaultCount
  const pool = DISTRACTOR_POOL
  if (count > pool.length) {
    throw new Error(`Distractor pool has only ${pool.length} entries`)
  }
  const rotated = pool.map((_, i) => pool[(i + offset) % pool.length]!)
  if (!reference) {
    return { entries: rotated.slice(0, count) }
  }
  const target = seedBytes(reference)
  let best: MemoryEntry[] = rotated.slice(0, count)
  let bestGap = Math.abs(seedBytes({ entries: best }) - target)
  // Consider contiguous windows of the rotated pool; small and deterministic.
  for (let start = 0; start < rotated.length; start++) {
    const window = Array.from({ length: count }, (_, i) => rotated[(start + i) % rotated.length]!)
    const gap = Math.abs(seedBytes({ entries: window }) - target)
    if (gap < bestGap) {
      best = window
      bestGap = gap
    }
  }
  return { entries: best }
}
