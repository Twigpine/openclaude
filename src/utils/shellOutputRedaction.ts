/**
 * Best-effort secret redaction for shell tool output.
 *
 * `Read(...)` deny rules do not apply to what a shell command prints, so
 * `cat .env` or `printenv` would otherwise put raw credentials into the model's
 * context and the session transcript (#2704). This is not a security boundary:
 * a command can always encode a value before printing it.
 *
 * Shell output is also how the model reads code, hashes and logs, so only
 * values with a distinctive shape or an unambiguous name are redacted. There is
 * deliberately no "long hex/base64 string" rule: it would hit commit SHAs,
 * lockfile integrity hashes and checksums.
 */
import { stat, readFile, rename, unlink, writeFile } from 'fs/promises'
import { redactTokenSecrets } from '../services/teamMemorySync/secretScanner.js'
import { getSettingsForSource } from './settings/settings.js'

/** Names its origin so the model does not take it for the real file content. */
export const SHELL_REDACTION_MARKER = '[REDACTED by OpenClaude]'

// A header alone is common in source code, so key material must follow it.
// Lines may be real or JSON-escaped, and may carry a diff or quote prefix.
const PEM_BLOCK =
  /-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----((?:(?:\r?\n|\\r\\n|\\n)[ \t>|]{0,20}[+-]?[ \t]{0,20}(?:(?:Proc-Type|DEK-Info|Version|Comment): [^\r\n\\]*|[A-Za-z0-9+/=]*)[ \t]{0,20}(?=[\r\n\\"']|$))+)(?:(?:\r?\n|\\r\\n|\\n)[ \t>|]{0,20}[+-]?[ \t]{0,20}-----END[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----)?/g
const PEM_KEY_MATERIAL = /[A-Za-z0-9+/=]{20}/

// Whitespace runs are bounded so that long blank lines cannot cause quadratic
// backtracking.
// Optional `grep -Hn`, `cat -n` or diff prefix, then an optional export keyword.
const LINE_PREFIX =
  '^((?:[^\\s:=]{1,300}:)?[ \\t]{0,20}(?:\\d{1,9}[:\\t-])?[+-]?[ \\t]{0,20}(?:export[ \\t]{1,20}|declare -x[ \\t]{1,20})?)'
const VALUE = '("[^"\\r\\n]*"|\'[^\'\\r\\n]*\'|[^\\s"\'`]+)(?=[ \\t]{0,200}(?:#.*)?\\r?$)'

// Upper-case with no spaces around `=`: .env and printenv, not source code.
const ENV_ASSIGNMENT = new RegExp(
  `${LINE_PREFIX}((?:[A-Z][A-Z0-9_]*_)?(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|ACCESS_KEY|PRIVATE_KEY|SECRET_KEY|SECRET_KEY_BASE|ENCRYPTION_KEY|CREDENTIALS?)=)${VALUE}`,
  'gm',
)
// ~/.aws/credentials and .npmrc.
const CONFIG_ASSIGNMENT = new RegExp(
  `${LINE_PREFIX}((?:aws_secret_access_key|aws_session_token|(?://[^\\s=]{1,300}:)?_(?:authToken|password|auth))[ \\t]{0,20}=[ \\t]{0,20})${VALUE}`,
  'gm',
)
// Unescaped passwords may contain ":" and "@", so match up to the last "@".
const URL_PASSWORD =
  /\b([a-z][a-z0-9+.-]{1,30}:\/\/)([^\s:/@"'`]{0,200}):([^\s/"'`]{8,500})@([^\s:/@"'`,;)?#]{1,255})/gi

const PLACEHOLDER =
  /^(?:your|change|replace|example|placeholder|dummy|insert|password|x{3,}|\*{3,}|\.{3})|(?:your|here)$/i
// References and paths, which are not themselves secret.
const NON_LITERAL = /^(?:[$<([{%/~]|\.\.?\/|https?:\/\/|process\.env\b|os\.)|\(/

function isSecretLiteral(quotedValue: string): boolean {
  const value = quotedValue.replace(/^(["'])(.*)\1$/, '$2')
  return (
    value.length >= 8 && !PLACEHOLDER.test(value) && !NON_LITERAL.test(value)
  )
}

function redactAssignment(
  match: string,
  prefix: string,
  name: string,
  value: string,
): string {
  return isSecretLiteral(value)
    ? `${prefix}${name}${SHELL_REDACTION_MARKER}`
    : match
}

export function redactShellSecrets(text: string): string {
  if (!text) return text
  return redactTokenSecrets(
    text.replace(PEM_BLOCK, (match, body: string) =>
      PEM_KEY_MATERIAL.test(body) ? SHELL_REDACTION_MARKER : match,
    ),
    SHELL_REDACTION_MARKER,
  )
    .replace(ENV_ASSIGNMENT, redactAssignment)
    .replace(CONFIG_ASSIGNMENT, redactAssignment)
    .replace(
      URL_PASSWORD,
      (match, scheme: string, user: string, password: string, host: string) =>
        password === user ||
        !isSecretLiteral(password) ||
        /^(?:localhost|127\.0\.0\.1|(?:[a-z0-9-]+\.)*example\.(?:com|net|org))$/i.test(host)
          ? match
          : `${scheme}${user}:${SHELL_REDACTION_MARKER}@${host}`,
    )
}

/**
 * On unless managed, `--settings` or user settings turn it off. Project and
 * local settings are ignored: a cloned repository must not be able to disable
 * this.
 */
export function isShellSecretRedactionEnabled(): boolean {
  for (const source of [
    'policySettings',
    'flagSettings',
    'userSettings',
  ] as const) {
    const value = getSettingsForSource(source)?.redactShellSecrets
    if (value !== undefined) return value
  }
  return true
}

export function redactShellOutput(text: string): string {
  return isShellSecretRedactionEnabled() ? redactShellSecrets(text) : text
}

/** Redacts before cutting, so the cut cannot hide the name of a secret. */
export function redactedShellTail(text: string, maxLength: number): string {
  return redactShellOutput(text).slice(-maxLength)
}

/**
 * Redacts a saved copy of shell output. The copy can be a hard link to the
 * shell's own output file, so it is always replaced: a surviving child process
 * could otherwise append unredacted text to the copy later.
 * Throws if the redacted copy cannot be written; callers must then not offer
 * the file to the model.
 */
export async function redactShellOutputFile(path: string): Promise<void> {
  if (!isShellSecretRedactionEnabled()) return
  if ((await stat(path)).size === 0) return
  // latin1 round-trips every byte, so unmatched binary output is unchanged.
  const redacted = redactShellSecrets(await readFile(path, 'latin1'))
  const temporary = `${path}.redacting`
  try {
    await writeFile(temporary, redacted, { encoding: 'latin1', mode: 0o600 })
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}
