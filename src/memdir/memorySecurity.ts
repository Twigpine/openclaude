import {
  getKnownProviderSecretEnvKeys,
  looksLikeSecretValue,
  redactSecretSubstringsForDisplay,
} from '../utils/providerSecrets.js'
import {
  redactLikelySecrets,
  redactUrlForDisplay,
  shouldRedactUrlQueryParam,
} from '../utils/redaction.js'

export interface SanitizedMemoryText {
  text: string
  changed: boolean
  wholeSecret: boolean
}

const REDACTED_VALUE = '[REDACTED]'
const REDACTION_MARKER = /\[(?:redacted[^\]]*|configured)\]/i

function isConfiguredSecretValue(value: string): boolean {
  const candidate = value.trim().replace(/^[`'\"]|[`'\"]$/g, '')
  if (!candidate) return false
  const knownKeys = new Set(getKnownProviderSecretEnvKeys())
  for (const [key, rawValue] of Object.entries(process.env)) {
    if (
      !knownKeys.has(key) &&
      !/(?:_API_KEY|_AUTH_HEADER_VALUE|_PASSWORD|_SECRET(?:_ACCESS)?_KEY|_SECRET|_TOKEN)$/.test(key)
    ) {
      continue
    }
    if (!rawValue) continue
    if (rawValue.trim() === candidate) return true
    if (rawValue.split(',').some(part => part.trim() === candidate)) return true
  }
  return false
}

// Provider-level secret detection deliberately avoids slash-containing values
// because URLs and paths are common configuration values. Memory extraction has
// more context: a standalone base64-shaped value must not become a durable fact,
// while URL/path handling happens separately and preserves safe structure.
export function looksLikeMemorySecretValue(value: string): boolean {
  const trimmed = value.trim().replace(/^[`'\"]|[`'\"]$/g, '')
  if (!trimmed || trimmed.includes('://') || trimmed.startsWith('/')) return false
  if (looksLikeSecretValue(trimmed)) return true

  return (
    trimmed.length >= 20 &&
    /^[A-Za-z0-9+/_=-]+$/.test(trimmed) &&
    /[+/=]/.test(trimmed) &&
    /[A-Za-z]/.test(trimmed) &&
    /[0-9]/.test(trimmed)
  )
}

function redactCredentialContext(value: string): string {
  const credentialName =
    '(?:api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|password|passwd|passphrase|pwd|access[-_ ]?token|refresh[-_ ]?token|auth[-_ ]?token|token|credential|secret)'
  const credentialValue = '(?:`[^`\\n]+`|"[^"\\n]+"|\'[^\'\\n]+\'|[^\\s,;.!?]+)'

  // Explicit assignment language: "password is ...", "token: ...", etc.
  let redacted = value.replace(
    new RegExp(`(\\b${credentialName}\\b\\s*(?::|=|\\bis\\b|\\bwas\\b|\\bare\\b|\\bwere\\b)\\s*)${credentialValue}`, 'gi'),
    `$1${REDACTED_VALUE}`,
  )

  // Imperative/use language without a separator: "Always use password ...".
  redacted = redacted.replace(
    new RegExp(`(\\b(?:use|using|with|set|enter|supply|provide|send|store|save|remember|implement|configure)\\s+(?:the\\s+|my\\s+)?${credentialName}\\b\\s+(?:to\\s+|as\\s+)?)${credentialValue}`, 'gi'),
    `$1${REDACTED_VALUE}`,
  )

  return redacted
}

// A private key is the whole block, so the generic passes (which stop at
// whitespace) would leave most of the body behind. A block can also reach this
// function without its END line, because callers truncate memory bodies before
// sanitizing them, so the second pass redacts the key lines that follow a lone
// BEGIN header. Line breaks may be real or JSON-escaped. The negative lookaheads
// make each run match in full or not at all, which keeps matching linear. The
// patterns and redactPemBlock are kept identical to the block passes in
// src/utils/redaction.ts (see the notes there), which run later through
// redactLikelySecrets: this pass must not replace a lone header and leave its
// key lines for that later pass, which no longer sees the header.
const PEM_HEADER = '-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----'
const PEM_FOOTER = '-----END[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----'
const PEM_BLANK = String.raw`(?:[ \t]|\\t)*`
const PEM_LINE_BREAK = String.raw`(?:\r?\n|\\r\\n|\\n)`
const PEM_FIELD = '(?:Proc-Type|DEK-Info|Version|Comment): '
const PEM_BLOCK = new RegExp(
  String.raw`${PEM_HEADER}(?:(?!-----BEGIN)[\s\S])*?${PEM_FOOTER}`,
  'gi',
)
const JSON_FIELD_END = /(?<!\\)(?:\\\\)*"(?=\s*(?:[}\]]|,\s*"(?:[^"\\]|\\[\s\S])*"\s*:))/
const PEM_KEY_RUN = /[A-Za-z0-9+/=]{16}/
const PEM_SHORT_LINE = /(?:^|\\[nrt]|\s)(?:[A-Za-z0-9+/]{2,}={1,2}|=[A-Za-z0-9+/]{4})(?=$|\\[nrt]|\s)/
const PEM_RECORD_TOKEN = /"((?:[^"\\]|\\[\s\S])*)("|$)(\s*:\s*)?|[^\s"[\]{},:]+/g
const UNTERMINATED_PEM_BLOCK = new RegExp(
  String.raw`${PEM_HEADER}${PEM_BLANK}(?:\r?\n${PEM_BLANK}${PEM_FIELD}[^\r\n]*|(?:\\r)?\\n${PEM_BLANK}${PEM_FIELD}(?:\\(?![rn])[^\r\n]|[^"\\\r\n])*|${PEM_LINE_BREAK}${PEM_BLANK}(?![ \t]|\\t)[A-Za-z0-9+/=]*(?:${PEM_BLANK}\.{3}[A-Za-z0-9+/=]*)?(?![A-Za-z0-9+/=])${PEM_BLANK}(?=["'\r\n\\]|$))*`,
  'gi',
)
const HEADLESS_PEM_BLOCK = new RegExp(
  String.raw`(?=[A-Za-z0-9+/=]{16})(?<=^|\\[nrt]|[^A-Za-z0-9+/=\\])(?<![A-Za-z0-9+/=]{16}${PEM_BLANK}${PEM_LINE_BREAK}${PEM_BLANK})(?:[A-Za-z0-9+/=]{16,}${PEM_BLANK}${PEM_LINE_BREAK}${PEM_BLANK})+(?:[A-Za-z0-9+/=]+${PEM_BLANK}${PEM_LINE_BREAK}${PEM_BLANK}){0,2}${PEM_FOOTER}`,
  'gi',
)

function redactPemBlock(block: string): string {
  const fieldEnd = JSON_FIELD_END.exec(block)
  if (!fieldEnd) return REDACTED_VALUE
  const rest = block.slice(fieldEnd.index + fieldEnd[0].length)
  const keyFields = new Set<string | undefined>()
  let field: string | undefined
  let result = REDACTED_VALUE + '"'
  let start = 0
  for (const token of rest.matchAll(PEM_RECORD_TOKEN)) {
    const [part, value, close, colon] = token
    const end = token.index + part.length
    if (value === undefined) {
      if (/^(?:true|false|null)$/.test(part) || Number.isFinite(Number(part))) continue
      return REDACTED_VALUE
    }
    if (colon) {
      field = rest[end] === '"' ? value : undefined
      continue
    }
    const name = field
    field = undefined
    if (PEM_KEY_RUN.test(value)) {
      keyFields.add(name)
    } else if (!PEM_SHORT_LINE.test(value) && (!keyFields.has(name) || value.startsWith('-----END'))) {
      continue
    }
    const tail = value.replace(HEADLESS_PEM_BLOCK, REDACTED_VALUE)
    const masked = tail !== value && !PEM_KEY_RUN.test(tail) ? tail : REDACTED_VALUE
    result += rest.slice(start, token.index) + '"' + masked + close
    start = end
  }
  return result + rest.slice(start)
}

function redactPrivateKeyBlocks(value: string): string {
  return value
    .replace(PEM_BLOCK, redactPemBlock)
    .replace(UNTERMINATED_PEM_BLOCK, REDACTED_VALUE)
    .replace(HEADLESS_PEM_BLOCK, REDACTED_VALUE)
}

function redactOpaqueBase64Tokens(value: string): string {
  return value.replace(
    /(?<![A-Za-z0-9+/_=-])[A-Za-z0-9+_-]{8,}\/[A-Za-z0-9+/_=-]{8,}(?![A-Za-z0-9+/_=-])/g,
    candidate => looksLikeMemorySecretValue(candidate) ? REDACTED_VALUE : candidate,
  )
}

function sanitizeMemoryUrl(rawUrl: string): string {
  const providerRedacted = redactSecretSubstringsForDisplay(rawUrl, process.env) ?? rawUrl
  try {
    const parsed = new URL(providerRedacted)
    const hasSensitiveQuery = [...parsed.searchParams.keys()]
      .some(shouldRedactUrlQueryParam)
    if (parsed.username || parsed.password || hasSensitiveQuery) {
      return redactUrlForDisplay(providerRedacted)
    }
    return providerRedacted
  } catch {
    if (
      /\/\/[^\s/]+@/.test(providerRedacted) ||
      /[?&][^&=#]*(?:token|key|secret|password|passwd|pwd|auth|signature|sig)[^&=#]*=/i.test(providerRedacted)
    ) {
      return redactUrlForDisplay(providerRedacted)
    }
    return providerRedacted
  }
}

function protectUrls(value: string): { text: string; restore: (text: string) => string } {
  const urls: string[] = []
  const text = value.replace(/(?:https?:)?\/\/[^\s"'`,<>()]+/gi, rawUrl => {
    const index = urls.push(sanitizeMemoryUrl(rawUrl)) - 1
    return `__OPENCLAUDE_MEMORY_URL_${index}__`
  })
  return {
    text,
    restore: sanitized => urls.reduce(
      (current, url, index) => current.replace(`__OPENCLAUDE_MEMORY_URL_${index}__`, url),
      sanitized,
    ),
  }
}

/**
 * Sanitizes untrusted text before it is written to persistent memory.
 *
 * `wholeSecret` lets callers drop fields that carry no useful context (for
 * example a legacy summary whose complete value is a password). Embedded
 * credentials are redacted so the surrounding diagnostic context can survive.
 */
export function sanitizeMemoryText(value: unknown): SanitizedMemoryText {
  const input = String(value ?? '')
  if (!input.trim()) return { text: input, changed: false, wholeSecret: false }

  const wholeSecret = looksLikeMemorySecretValue(input) || isConfiguredSecretValue(input)
  if (wholeSecret) {
    return { text: REDACTED_VALUE, changed: true, wholeSecret: true }
  }

  const protectedUrls = protectUrls(redactPrivateKeyBlocks(input))
  let text = redactSecretSubstringsForDisplay(protectedUrls.text, process.env) ?? protectedUrls.text
  text = redactLikelySecrets(text)
  text = redactCredentialContext(text)
  text = redactOpaqueBase64Tokens(text)
  text = protectedUrls.restore(text)

  return { text, changed: text !== input, wholeSecret: false }
}

/** Identifiers are persisted in titles and filenames, so partial redaction is unsafe. */
export function sanitizeMemoryIdentifier(value: unknown): string | null {
  const sanitized = sanitizeMemoryText(value)
  if (
    !sanitized.text.trim() ||
    sanitized.changed ||
    sanitized.wholeSecret ||
    REDACTION_MARKER.test(sanitized.text)
  ) {
    return null
  }
  return sanitized.text
}

export function containsMemoryRedaction(value: string): boolean {
  return REDACTION_MARKER.test(value)
}
