import { readFileSync } from 'node:fs'
import { parseEnvFile } from '../../src/utils/envFile.js'
import { redactLikelySecrets } from '../../src/utils/redaction.js'

/**
 * Words that mark a credential, matched in lowercase with `-` and `_`
 * removed. Both the variable-name check (which values to redact wherever they
 * appear) and the JSON field-name check (which fields to blank) use them, so a
 * word added here covers both.
 */
const CREDENTIAL_WORDS = ['token', 'secret', 'password', 'passwd', 'passphrase', 'credential', 'cookie', 'bearer']
/** Variable names also count any KEY or AUTH (OPENAI_API_KEY, GH_AUTH...). */
const SECRET_NAME_WORDS = [...CREDENTIAL_WORDS, 'key', 'auth']
/**
 * JSON field names count only specific key and auth words: fields such as
 * `key` (the run key) or `author` are not credentials.
 */
const SENSITIVE_FIELD_WORDS = [...CREDENTIAL_WORDS, 'apikey', 'accesskey', 'privatekey', 'authorization']
const MIN_SECRET_LENGTH = 8
export const REDACTED = '[REDACTED]'

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, '')
}

/** Whether a variable name says its value is a credential. */
export function isSecretName(name: string): boolean {
  const normalized = normalizeKey(name)
  return SECRET_NAME_WORDS.some(word => normalized.includes(word))
}

/** Values of secret-named variables, longest first, for exact-match redaction. */
export function collectSecretValues(
  env: Record<string, string | undefined>,
  extra: Iterable<string> = [],
): string[] {
  const values = new Set<string>()
  for (const [name, value] of Object.entries(env)) {
    if (value && value.length >= MIN_SECRET_LENGTH && isSecretName(name)) {
      values.add(value)
    }
  }
  for (const value of extra) {
    if (value.length >= MIN_SECRET_LENGTH) values.add(value)
  }
  return [...values].sort((a, b) => b.length - a.length)
}

/**
 * Secret-named values from a --provider-env-file, parsed with the CLI's own
 * env-file parser. The values are only held in memory for redaction; they are
 * never printed or written.
 */
export function secretValuesFromEnvFile(path: string): string[] {
  const parsed = parseEnvFile(readFileSync(path, 'utf8'))
  return Object.entries(parsed)
    .filter(([name]) => isSecretName(name))
    .map(([, value]) => value)
}

/**
 * Token counters that CLI results report (Anthropic and
 * OpenAI usage shapes, in snake_case or camelCase). Their names contain
 * "token", but they are counts, not credentials. Compared after lowercasing
 * and removing `-` and `_`.
 */
const USAGE_COUNTER_KEYS = new Set([
  'inputtokens',
  'outputtokens',
  'totaltokens',
  'cachecreationinputtokens',
  'cachereadinputtokens',
  'ephemeral5minputtokens',
  'ephemeral1hinputtokens',
  'prompttokens',
  'completiontokens',
  'cachedtokens',
  'reasoningtokens',
  'audiotokens',
  'acceptedpredictiontokens',
  'rejectedpredictiontokens',
  'maxtokens',
  'maxoutputtokens',
])
/** Breakdown objects such as `output_tokens_details`; their fields are checked one by one. */
const USAGE_DETAIL_KEYS = new Set([
  'inputtokensdetails',
  'outputtokensdetails',
  'prompttokensdetails',
  'completiontokensdetails',
])

/**
 * Whether a field's value must be blanked. A credential-like name hides any
 * value, numbers included, except a known usage counter holding a number or a
 * known usage breakdown holding an object.
 */
function isSensitiveField(key: string, value: unknown): boolean {
  const normalized = normalizeKey(key)
  if (typeof value === 'number' && USAGE_COUNTER_KEYS.has(normalized)) return false
  if (isPlainObject(value) && USAGE_DETAIL_KEYS.has(normalized)) return false
  return SENSITIVE_FIELD_WORDS.some(word => normalized.includes(word))
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export type Sanitizer = {
  text(value: string): string
  json(value: unknown): unknown
}

/**
 * A PEM private key block, with or without a `private_key:` label (the shared
 * rules only catch the labelled form). With no END line, everything from BEGIN
 * on is key material.
 */
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g

/**
 * Redact exact known secret values, PEM private key blocks (also a bare
 * block, or one cut off before its END line), then well-known credential
 * shapes (API keys, bearer tokens, JWTs, credential assignments) using the
 * CLI's shared redaction rules. In JSON, any value under a credential-like key is replaced,
 * numbers included; only known token-usage counters keep their numbers.
 */
export function createSanitizer(secretValues: readonly string[]): Sanitizer {
  const text = (value: string): string => {
    let out = value
    for (const secret of secretValues) {
      if (out.includes(secret)) out = out.split(secret).join(REDACTED)
    }
    return redactLikelySecrets(out.replace(PRIVATE_KEY_BLOCK, REDACTED))
  }
  const json = (value: unknown, key?: string): unknown => {
    if (value === null || value === undefined || typeof value === 'boolean') return value
    if (key !== undefined && isSensitiveField(key, value)) return REDACTED
    if (typeof value === 'number') return value
    if (typeof value === 'string') return text(value)
    if (Array.isArray(value)) return value.map(item => json(item))
    if (isPlainObject(value)) {
      const out: Record<string, unknown> = {}
      for (const [childKey, child] of Object.entries(value)) {
        // An own property even for a key such as __proto__, which plain
        // assignment would treat as the prototype setter.
        Object.defineProperty(out, text(childKey), {
          value: json(child, childKey),
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
      return out
    }
    return REDACTED
  }
  return { text, json: value => json(value) }
}
