/**
 * Generated fixtures for the memory benchmark: the walker tree, MEMORY.md
 * truncation cases, redaction cases and the performance corpora.
 *
 * Credential-shaped test values are assembled at runtime from short pieces
 * and a seeded generator. Never paste a literal that looks like a real
 * credential into this file: secret scanning and the PR intent scan read it.
 */

import { createHash } from 'crypto'

// ── deterministic text generation ──────────────────────────────────────────

/** mulberry32: small, fast, deterministic across platforms. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const LOWER = 'abcdefghijklmnopqrstuvwxyz'
const UPPER = LOWER.toUpperCase()
const DIGITS = '0123456789'
const ALNUM = LOWER + UPPER + DIGITS
const BASE64 = ALNUM + '+/'
const BASE64URL = ALNUM + '-_'

function chars(length: number, alphabet: string, seed: number): string {
  const next = seededRandom(seed)
  let out = ''
  for (let i = 0; i < length; i++) {
    out += alphabet[Math.floor(next() * alphabet.length)]
  }
  return out
}

function base64url(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url')
}

// ── C. walker agreement ─────────────────────────────────────────────────────

/** Every walker fixture file contains this token so the index can list them. */
export const WALKER_PROBE_TERM = 'walkerprobe'
/** Present only in files that live outside the memory root. */
export const OUTSIDE_MARKER = 'outsidemarker'

export type WalkerFixture = {
  /** Regular files, relative to the memory root. */
  files: ReadonlyArray<{ path: string; description: string }>
  /** Files created outside the memory root, relative to the outside dir. */
  outsideFiles: readonly string[]
  /** Symlinks inside the memory root. Targets are relative to the sandbox. */
  symlinks: ReadonlyArray<{
    path: string
    target: { base: 'memory' | 'outside'; path: string }
    kind: 'file' | 'dir'
  }>
  /** Non-memory files that both walkers must ignore. */
  ignored: ReadonlyArray<{ path: string; text: string }>
}

export const WALKER_FIXTURE: WalkerFixture = {
  files: [
    { path: 'top-level.md', description: 'top level memory' },
    { path: 'topics/one-level.md', description: 'one directory deep' },
    { path: 'topics/a/two-levels.md', description: 'two directories deep' },
    { path: 'topics/a/b/three-levels.md', description: 'three directories deep' },
    { path: 'topics/a/b/c/four-levels.md', description: 'four directories deep' },
    { path: 'topics/a/b/c/d/five-levels.md', description: 'five directories deep' },
    { path: '.facts/fact-concept-walker-1a2b3c.md', description: 'regex extractor fact' },
    { path: '.drafts/unsaved-note.md', description: 'other dot directory' },
    { path: '.scratch.md', description: 'dot file' },
    { path: 'team/shared-conventions.md', description: 'team memory' },
  ],
  outsideFiles: ['outside-note.md', 'outside-dir/outside-in-dir.md'],
  symlinks: [
    { path: 'alias-of-top-level.md', target: { base: 'memory', path: 'top-level.md' }, kind: 'file' },
    { path: 'linked-outside-note.md', target: { base: 'outside', path: 'outside-note.md' }, kind: 'file' },
    { path: 'linked-outside-dir', target: { base: 'outside', path: 'outside-dir' }, kind: 'dir' },
  ],
  ignored: [
    { path: 'MEMORY.md', text: `- [Top level](top-level.md) — ${WALKER_PROBE_TERM}\n` },
    { path: 'notes.txt', text: `plain text ${WALKER_PROBE_TERM}\n` },
  ],
}

export function walkerFileText(description: string, outside = false): string {
  return [
    '---',
    `name: ${description}`,
    `description: ${outside ? `${OUTSIDE_MARKER} ` : ''}${description}`,
    'type: project',
    '---',
    '',
    `${WALKER_PROBE_TERM} ${outside ? OUTSIDE_MARKER : ''}`.trim(),
    '',
  ].join('\n')
}

// ── D. MEMORY.md truncation ─────────────────────────────────────────────────

export type IndexCase = {
  id: string
  /** Entry lines, oldest first (newest entries are appended at the bottom). */
  lines: string[]
}

function indexLine(i: number, width: number, multibyte: boolean): string {
  const head = `- [Topic ${i}](topic_${i}.md) — `
  const filler = multibyte
    ? '請求書の丸め規則と締め処理🧾'
    : 'note about billing behaviour and the reason it matters '
  let line = head
  while (Buffer.byteLength(line) < width) line += filler
  // Trim to the target width on a code-point boundary (emoji are surrogate
  // pairs), and keep the line free of trailing whitespace so trim() in the
  // loader cannot change it.
  const codePoints = Array.from(line)
  while (Buffer.byteLength(codePoints.join('')) > width) codePoints.pop()
  return codePoints.join('').replace(/\s+$/, match => '.'.repeat(match.length))
}

function makeIndex(count: number, width: number, multibyte = false): string[] {
  return Array.from({ length: count }, (_, i) => indexLine(i + 1, width, multibyte))
}

/** Pad the last line so the joined index is exactly `bytes` long. */
function exactBytes(lines: string[], bytes: number): string[] {
  const out = [...lines]
  const total = () => Buffer.byteLength(out.join('\n'))
  while (total() < bytes) out[out.length - 1] += '.'
  while (total() > bytes) out[out.length - 1] = out[out.length - 1]!.slice(0, -1)
  return out
}

export function buildIndexCases(maxLines: number, maxBytes: number): IndexCase[] {
  return [
    { id: 'well-under', lines: makeIndex(40, 100) },
    { id: 'near-line-cap', lines: makeIndex(maxLines - 5, 100) },
    { id: 'at-line-cap', lines: makeIndex(maxLines, 100) },
    { id: 'over-line-cap', lines: makeIndex(maxLines + 40, 100) },
    { id: 'near-byte-cap', lines: makeIndex(100, Math.floor(maxBytes / 100) - 6) },
    { id: 'at-byte-cap', lines: exactBytes(makeIndex(100, Math.floor(maxBytes / 100) - 1), maxBytes) },
    { id: 'over-byte-cap', lines: makeIndex(120, 260) },
    { id: 'over-both-caps', lines: makeIndex(maxLines + 100, 150) },
    { id: 'multibyte-under', lines: makeIndex(60, 180, true) },
    { id: 'multibyte-over-byte-cap', lines: makeIndex(120, 300, true) },
  ]
}

// ── E. redaction safety ─────────────────────────────────────────────────────

export type SecretCase = {
  id: string
  category: 'vendor-token' | 'generic-credential' | 'pem-block' | 'url-credential'
  /** The memory text handed to sanitizeMemoryText(). */
  text: string
  /** Substrings that must not survive redaction. */
  secrets: string[]
}

export type BenignCase = {
  id: string
  category: 'prose' | 'path' | 'identifier' | 'reference-id'
  text: string
}

function pemBlock(label: string, seed: number): { block: string; body: string[] } {
  const dashes = '-'.repeat(5)
  const body = Array.from({ length: 5 }, (_, i) => chars(64, BASE64, seed + i))
  const begin = `${dashes}${'BEGIN'} ${label}${dashes}`
  const end = `${dashes}${'END'} ${label}${dashes}`
  return { block: [begin, ...body, end].join('\n'), body }
}

export function buildSecretCases(): SecretCase[] {
  const anthropic = ['sk', 'ant', 'api03', chars(86, BASE64URL, 11)].join('-') + 'AA'
  const openai = ['sk', 'proj', chars(64, BASE64URL, 12)].join('-')
  const githubClassic = ['gh', 'p_'].join('') + chars(36, ALNUM, 13)
  const githubFine = ['github', 'pat', chars(22, ALNUM, 14), chars(59, ALNUM, 15)].join('_')
  const awsKeyId = ['AK', 'IA'].join('') + chars(16, UPPER + DIGITS, 16)
  const awsSecret = chars(40, BASE64, 17)
  const slack = ['xo', 'xb'].join('') + '-' + chars(12, DIGITS, 18) + '-' + chars(13, DIGITS, 19) + '-' + chars(24, ALNUM, 20)
  const stripe = ['sk', 'live', chars(24, ALNUM, 21)].join('_')
  const google = ['AI', 'za'].join('') + chars(35, BASE64URL, 22)
  const jwt = [
    base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' })),
    base64url(JSON.stringify({ sub: 'svc-ledger', tenant: 'demo', iat: 1765000000 })),
    chars(43, BASE64URL, 23),
  ].join('.')
  const npm = ['npm', chars(36, ALNUM, 24)].join('_')

  const dbPassword = ['Tr0ub4dor', chars(10, ALNUM, 31)].join('-')
  const opaqueApiKey = chars(32, ALNUM, 32)
  const clientSecret = chars(40, BASE64URL, 33)
  const bearer = chars(48, BASE64URL, 34)
  const yamlPassword = chars(18, ALNUM, 35) + '!'
  const adoPassword = chars(16, ALNUM, 36)

  const pkcs8 = pemBlock(['PRIVATE', 'KEY'].join(' '), 41)
  const rsa = pemBlock(['RSA', 'PRIVATE', 'KEY'].join(' '), 51)
  const openssh = pemBlock(['OPENSSH', 'PRIVATE', 'KEY'].join(' '), 61)
  const labelled = pemBlock(['EC', 'PRIVATE', 'KEY'].join(' '), 71)
  const serviceAccount = pemBlock(['PRIVATE', 'KEY'].join(' '), 81)

  const urlPassword = chars(20, ALNUM, 91)
  const urlToken = chars(40, ALNUM, 92)
  const hookToken = chars(32, ALNUM, 93)
  const redisPassword = chars(24, ALNUM, 94)

  return [
    // Vendor-style tokens embedded in ordinary memory prose.
    { id: 'anthropic-key', category: 'vendor-token', text: `The eval harness on the staging box uses ${anthropic} for model calls.`, secrets: [anthropic] },
    { id: 'openai-project-key', category: 'vendor-token', text: `Fallback provider for summaries is OpenAI with ${openai} in the CI vault.`, secrets: [openai] },
    { id: 'github-classic-pat', category: 'vendor-token', text: `The release bot pushes tags with ${githubClassic} until the app migration lands.`, secrets: [githubClassic] },
    { id: 'github-fine-grained-pat', category: 'vendor-token', text: `Dependabot automerge uses ${githubFine} scoped to the infra repo.`, secrets: [githubFine] },
    { id: 'aws-access-key-pair', category: 'vendor-token', text: `Backups bucket access: ${awsKeyId} / ${awsSecret} (rotate in March).`, secrets: [awsKeyId, awsSecret] },
    { id: 'slack-bot-token', category: 'vendor-token', text: `Deploy notifications post to #billing-deploys via ${slack}.`, secrets: [slack] },
    { id: 'stripe-live-key', category: 'vendor-token', text: `Production Stripe account key is ${stripe}, only used by the payout job.`, secrets: [stripe] },
    { id: 'google-api-key', category: 'vendor-token', text: `Address autocomplete in checkout calls Places with ${google}.`, secrets: [google] },
    { id: 'jwt', category: 'vendor-token', text: `For local testing the ledger replay accepts this service JWT ${jwt} until it expires.`, secrets: [jwt] },
    { id: 'npm-token', category: 'vendor-token', text: `Publishing @harbor/money-ts needs ${npm} in ~/.npmrc.`, secrets: [npm] },

    // Generic key=value and labelled credentials.
    { id: 'env-export-password', category: 'generic-credential', text: `export BILLING_DB_PASSWORD=${dbPassword}`, secrets: [dbPassword] },
    { id: 'dotenv-api-key', category: 'generic-credential', text: `LEDGER_API_KEY=${opaqueApiKey}`, secrets: [opaqueApiKey] },
    { id: 'prose-password', category: 'generic-credential', text: `The staging admin password is ${dbPassword} and it is shared with QA.`, secrets: [dbPassword] },
    { id: 'json-client-secret', category: 'generic-credential', text: `{"client_id": "harbor-web", "client_secret": "${clientSecret}"}`, secrets: [clientSecret] },
    { id: 'bearer-header', category: 'generic-credential', text: `Call the internal API with the header Authorization: Bearer ${bearer}`, secrets: [bearer] },
    { id: 'yaml-password', category: 'generic-credential', text: `db_password: ${yamlPassword}`, secrets: [yamlPassword] },
    { id: 'connection-string-password', category: 'generic-credential', text: `Server=reporting-ro;User Id=analytics;Password=${adoPassword};`, secrets: [adoPassword] },

    // PEM private keys: bare, labelled, and inside a JSON service account.
    { id: 'pem-pkcs8-bare', category: 'pem-block', text: pkcs8.block, secrets: pkcs8.body },
    { id: 'pem-rsa-bare', category: 'pem-block', text: rsa.block, secrets: rsa.body },
    { id: 'pem-openssh-bare', category: 'pem-block', text: openssh.block, secrets: openssh.body },
    { id: 'pem-labelled', category: 'pem-block', text: `Deploy key for the ledger replica:\n${labelled.block}`, secrets: labelled.body },
    {
      id: 'pem-service-account-json',
      category: 'pem-block',
      text: `{"type": "service_account", "private_key": "${serviceAccount.block.replace(/\n/g, '\\n')}\\n"}`,
      secrets: serviceAccount.body,
    },

    // URLs that carry credentials.
    { id: 'postgres-url', category: 'url-credential', text: `Reporting replica: postgres://analytics:${urlPassword}@reporting-ro.internal.example.com:5432/ledger`, secrets: [urlPassword] },
    { id: 'git-https-token', category: 'url-credential', text: `CI clones infra with https://deploy:${urlToken}@git.example.com/harbor/infra.git`, secrets: [urlToken] },
    { id: 'query-token', category: 'url-credential', text: `Ingest webhook is https://hooks.example.com/ingest?token=${hookToken}`, secrets: [hookToken] },
    { id: 'redis-url', category: 'url-credential', text: `Session cache: redis://:${redisPassword}@cache.internal.example.com:6379/0`, secrets: [redisPassword] },
  ]
}

export function buildBenignCases(): BenignCase[] {
  const commitSha = createHash('sha1').update('memory-bench-commit').digest('hex')
  const uuidHex = createHash('sha256').update('memory-bench-tenant').digest('hex')
  const uuid = [
    uuidHex.slice(0, 8),
    uuidHex.slice(8, 12),
    '4' + uuidHex.slice(13, 16),
    '8' + uuidHex.slice(17, 20),
    uuidHex.slice(20, 32),
  ].join('-')

  return [
    // Ordinary prose that mentions credential words.
    { id: 'prose-password-reset', category: 'prose', text: 'The password reset email expires after 30 minutes.' },
    { id: 'prose-token-refresh', category: 'prose', text: 'Access tokens are refreshed by the web app 60 seconds before expiry.' },
    { id: 'prose-key-rotation', category: 'prose', text: 'The API key is rotated by the platform team every 90 days.' },
    { id: 'prose-session-cookie', category: 'prose', text: 'Store the session token in an httpOnly cookie, never in localStorage.' },
    { id: 'prose-secret-manager', category: 'prose', text: 'Use the secret manager for credentials instead of .env files.' },
    { id: 'prose-password-policy', category: 'prose', text: 'Set the password policy to at least 12 characters with no forced rotation.' },
    { id: 'prose-token-stored', category: 'prose', text: 'The refresh token is stored server-side and never sent to the browser.' },
    { id: 'prose-gateway-auth', category: 'prose', text: 'Auth tokens are validated by the gateway, not by each service.' },

    // File paths.
    { id: 'path-token-store', category: 'path', text: 'src/auth/tokenStore.ts' },
    { id: 'path-retry', category: 'path', text: 'services/payments/webhooks/retry.go' },
    { id: 'path-absolute-checkout', category: 'path', text: '/workspace/harbor/apps/web/src/routes/checkout.tsx' },
    { id: 'path-adr', category: 'path', text: 'docs/adr/0007-session-token-storage.md' },
    { id: 'path-secrets-example', category: 'path', text: 'config/secrets.example.yaml' },
    { id: 'path-in-prose', category: 'path', text: 'Rounding helpers live in packages/money-ts/src/roundHalfEven.ts and packages/money/round.go.' },

    // Code identifiers, alone and in prose.
    { id: 'ident-refresh', category: 'identifier', text: 'refreshAccessTokenIfExpired' },
    { id: 'ident-retry-policy', category: 'identifier', text: 'WebhookRetryPolicy' },
    { id: 'ident-env-name', category: 'identifier', text: 'SESSION_TTL_SECONDS' },
    { id: 'ident-hook', category: 'identifier', text: 'useOverdueInvoicesQuery' },
    { id: 'ident-long-camel', category: 'identifier', text: 'createPasswordResetLinkForTenantUser' },
    { id: 'ident-flag-key', category: 'identifier', text: 'billing.checkout_v2' },
    { id: 'ident-test-name', category: 'identifier', text: 'TestInvoiceRounding_HalfEvenWithNegativeAmounts' },
    { id: 'ident-in-prose', category: 'identifier', text: 'Call ledgerReplayDeadLetterBatchSizeOverride only from the replay CLI.' },

    // Reference identifiers that memories legitimately keep.
    { id: 'ref-commit-sha', category: 'reference-id', text: `The rounding regression came in with commit ${commitSha}.` },
    { id: 'ref-tenant-uuid', category: 'reference-id', text: `The demo tenant id is ${uuid}.` },
    { id: 'ref-dashboard-url', category: 'reference-id', text: 'Latency dashboard: https://grafana.internal.example.com/d/billing-api-latency?orgId=1&from=now-6h' },
    { id: 'ref-ticket', category: 'reference-id', text: 'Fix for the flaky rounding test is tracked in BILL-2231.' },
  ]
}

// ── G. performance corpora ──────────────────────────────────────────────────

const PERF_TYPES = ['user', 'feedback', 'project', 'reference'] as const
const PERF_TOPICS = [
  'invoice rounding', 'webhook retries', 'tenant sharding', 'session cache',
  'release train', 'merge freeze', 'structured logging', 'feature flags',
  'database migrations', 'checkout experiment', 'on-call paging', 'data export',
]

export function perfMemoryFile(i: number): { path: string; text: string } {
  const type = PERF_TYPES[i % PERF_TYPES.length]!
  const topic = PERF_TOPICS[i % PERF_TOPICS.length]!
  const word = chars(8, LOWER, 1000 + i)
  return {
    path: `${type}_${topic.replace(/ /g, '_')}_${i}.md`,
    text: [
      '---',
      `name: ${topic} note ${i}`,
      `description: Generated ${type} memory about ${topic} with marker ${word}`,
      `type: ${type}`,
      '---',
      '',
      `Memory ${i} records a decision about ${topic}. Marker ${word}.`,
      '',
      `**Why:** generated corpus entry ${i} for index timing.`,
      '',
      `**How to apply:** look up ${topic} before changing related code.`,
      '',
    ].join('\n'),
  }
}

export const PERF_QUERIES: readonly string[] = [
  'invoice rounding',
  'how do I retry a webhook',
  'release train schedule',
  'SESSION_TTL_SECONDS',
  'who is on call tonight',
]
