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

const KEY_BEGIN = /-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----/g
const KEY_END = /-----END[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----/g
const KEY_HEADER = /^(.{0,400}?)(?:Proc-Type|DEK-Info|Version|Comment): /
/** Shortest full line of key text. Only the last line of a key is shorter. */
const MIN_KEY_LINE = 20
const MAX_LINE_PREFIX = 400
// `cat -n`, `grep -n`, diff and quote prefixes.
const PLAIN_PREFIX = /^[ \t>|+-]*(?:\d{1,9}[:\t-])?[ \t>|+-]*$/

// ASCII whitespace. `\s` also matches U+00A0, which is a byte of "à" and others
// when UTF-8 is scanned as latin1. Whitespace and name runs are bounded so that
// long lines cannot cause quadratic backtracking.
const WS = ' \\t\\r\\n\\v\\f'
// Optional file name, line number, diff or log prefix, then an optional export
// keyword.
const LINE_PREFIX =
  '^((?:[^\\r\\n=]{1,300}[:-])?[ \\t]{0,20}(?:\\d{1,9}\\t)?[+-]?[ \\t]{0,20}(?:export[ \\t]{1,20}|declare -x[ \\t]{1,20})?)'
const VALUE = `("[^"\\r\\n]*"|'[^'\\r\\n]*'|[^${WS}"'\`]+)(?=[ \\t]{0,200}(?:#.*)?\\r?$)`

// Upper-case with no spaces around `=`: .env and printenv, not source code.
const ENV_ASSIGNMENT = new RegExp(
  `${LINE_PREFIX}((?:[A-Z][A-Z0-9_]*_)?(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|ACCESS_KEY|PRIVATE_KEY|SECRET_KEY|SECRET_KEY_BASE|ENCRYPTION_KEY|CREDENTIALS?)=)${VALUE}`,
  'gm',
)
// ~/.aws/credentials and .npmrc.
const CONFIG_ASSIGNMENT = new RegExp(
  `${LINE_PREFIX}((?:aws_secret_access_key|aws_session_token|(?://[^${WS}=]{1,300}:)?_(?:authToken|password|auth))[ \\t]{0,20}=[ \\t]{0,20})${VALUE}`,
  'gm',
)
// Unescaped passwords may contain ":" and "@", so match up to the last "@".
const URL_PASSWORD = new RegExp(
  `\\b([a-z][a-z0-9+.-]{1,30}://)([^${WS}:/@"'\`]{0,200}):([^${WS}/"'\`]{8,})@([^${WS}:/@"'\`,;)?#]{1,255})`,
  'gi',
)

// Each pattern must describe the whole value. Matching only a prefix or one
// character would exempt real passwords that happen to contain it.
const PLACEHOLDER =
  /^(?:(?:your|change|replace|example|placeholder|dummy|insert)[a-z_ -]*|password|.*[-_ ]here|[x*._-]{3,})$/i
const REFERENCE = new RegExp(
  [
    // $NAME, ${NAME}, ${{ secrets.NAME }}, $(command), $HOME/file, ${A}-${B}
    '^(?=[^$]*\\$[\\w{(])(?:\\$\\w+|\\$\\{[^}]*\\}\\}?|\\$\\([^)]*\\)|/\\w*(?:[.-]\\w+)*|[.:@-])+$',
    // <token>, [token], {{ token }}, %NAME%
    '^<[^<>]*>$|^\\[[^\\[\\]]*\\]$|^\\{\\{?[^{}]*\\}?\\}$|^%\\w+%$',
    // Paths and links. One leading "/" is common in base64 secrets.
    '^(?:~|\\.\\.?)(?:/[\\w.@-]+)+/?$|^(?:/[\\w.@-]+){2,}/?$|^https?://[^ ]+$',
    '^process\\.env(?:\\.\\w+|\\[[^\\]]*\\])[;,]?$',
    '^os\\.(?:environ|getenv)(?:\\.\\w+)?(?:\\([^)]*\\)|\\[[^\\]]*\\])[;,]?$',
  ].join('|'),
)
// Only when unquoted: TOKEN=get_token() is code, "get_token()" is a value.
const CALL = /^[a-z_]+(?:\.[a-z_]+)*\([\w, .=]*\)[;,]?$/i

function isSecretLiteral(quotedValue: string): boolean {
  const value = quotedValue.replace(/^(["'])(.*)\1$/, '$2')
  return (
    value.length >= 8 && !PLACEHOLDER.test(value) && !REFERENCE.test(value)
  )
}

/** Makes the prefixes of a file's lines equal: `f.pem:1:` and `f.pem-12-`. */
function normalizePrefix(prefix: string): string {
  return prefix
    .replace(/^[ \t>]+/, '')
    .replace(/\d+/g, '0')
    .replace(/[:-]/g, ':')
}

/** A plain prefix, or the one on the key's marker line, whatever its file name. */
function isKeyLinePrefix(prefix: string, markerPrefix: string): boolean {
  return (
    prefix.length <= MAX_LINE_PREFIX &&
    (PLAIN_PREFIX.test(prefix) || normalizePrefix(prefix) === markerPrefix)
  )
}

// JSON-escaped "/" and "+" at the end of a line of key text: "\/", "\u002f"
// and "\u002b" (any hex case). JSON output writes key text with these escapes.
const KEY_TEXT_ESCAPE = /(?:\\\/|\\u002[fFbB])$/

/** Width of the key text character ending at `end`, or 0 for any other text. */
function keyTextCharWidth(
  line: string,
  end: number,
  markerPrefix: string,
): number {
  const escape = KEY_TEXT_ESCAPE.exec(line.slice(Math.max(0, end - 6), end))
  if (escape) {
    const width = escape[0].length
    // The backslash of a prefix such as "C:\" does not escape the key text.
    const prefix = line.slice(0, end - width + 1)
    if (
      prefix.length > MAX_LINE_PREFIX ||
      normalizePrefix(prefix) !== markerPrefix
    ) {
      return width
    }
  }
  return /[A-Za-z0-9+/=]/.test(line[end - 1]!) ? 1 : 0
}

/**
 * Number of key text characters at the end of a line, or -1 if the line cannot
 * be part of a key.
 */
function keyTextLength(line: string, markerPrefix: string): number {
  const header = KEY_HEADER.exec(line)
  let end = line.length
  while (end > 0 && ' \t\r'.includes(line[end - 1]!)) end--
  let start = end
  // Counted apart from the width: an escape such as "\u002f" is one character.
  let length = 0
  while (start > 0) {
    const width = keyTextCharWidth(line, start, markerPrefix)
    if (width === 0) break
    start -= width
    length++
  }
  const prefix = header ? header[1]! : line.slice(0, start)
  if (!isKeyLinePrefix(prefix, markerPrefix)) return -1
  return header ? 0 : length
}

/** Text between the start of the marker's line and the marker. */
function getMarkerPrefix(text: string, index: number): string {
  const before = text.slice(Math.max(0, index - MAX_LINE_PREFIX), index)
  return normalizePrefix(before.slice(before.lastIndexOf('\n') + 1))
}

/**
 * Redacts private keys. A marker alone is common in source code, so key text
 * must be next to it. Lines are separated by real or by JSON-escaped breaks;
 * the text next to the marker shows which.
 */
function redactKeys(text: string): string {
  let result = ''
  let kept = 0
  for (const begin of text.matchAll(KEY_BEGIN)) {
    if (begin.index < kept) continue
    let end = begin.index + begin[0].length
    const lineBreak = /^[ \t]{0,20}(?:\r?(\n)|(?:\\r)?(\\n))/.exec(
      text.slice(end, end + 30),
    )
    if (!lineBreak) continue
    const separator = lineBreak[1] ?? lineBreak[2]!
    const markerPrefix = getMarkerPrefix(text, begin.index)
    let next = end + lineBreak[0].length
    let hasKeyText = false
    while (next <= text.length) {
      const found = text.indexOf(separator, next)
      const lineEnd = found < 0 ? text.length : found
      let line = text.slice(next, lineEnd)
      if (separator === '\\n') line = line.replace(/\\r$/, '')
      // matchAll keeps no state in the shared pattern, unlike exec.
      const marker = line
        .slice(0, MAX_LINE_PREFIX + 200)
        .matchAll(KEY_END)
        .next().value
      if (marker) {
        if (isKeyLinePrefix(line.slice(0, marker.index), markerPrefix)) {
          end = next + marker.index + marker[0].length
        }
        break
      }
      // A quote ends the string that holds the key.
      const quote = line.search(/["']/)
      if (quote >= 0) line = line.slice(0, quote)
      const length = keyTextLength(line, markerPrefix)
      if (length < 0) break
      hasKeyText ||= length >= MIN_KEY_LINE
      end = next + line.length
      if (quote >= 0) break
      next = lineEnd + separator.length
    }
    if (!hasKeyText) continue
    result += text.slice(kept, begin.index) + SHELL_REDACTION_MARKER
    // Leave the line break of the last line in place.
    while (text[end - 1] === '\r') end--
    kept = end
  }
  return result + text.slice(kept)
}

/** Redacts the end of a key whose start is missing, as in `tail key.pem`. */
function redactKeyEnds(text: string): string {
  let result = ''
  let kept = 0
  for (const marker of text.matchAll(KEY_END)) {
    const isEscaped = text.startsWith('\\n', marker.index - 2)
    const separator = isEscaped ? '\\n' : '\n'
    const before = text.slice(
      Math.max(kept, marker.index - MAX_LINE_PREFIX),
      marker.index,
    )
    const lineBreak = before.lastIndexOf(separator)
    if (lineBreak < 0) continue
    const markerPrefix = normalizePrefix(
      before.slice(lineBreak + separator.length),
    )
    // Start of the lines known to belong to the key, and the break before it.
    let start = marker.index
    let breakIndex = marker.index - before.length + lineBreak
    let hasKeyText = false
    let isLastLine = true
    while (breakIndex > kept) {
      const found = text.lastIndexOf(separator, breakIndex - 1)
      const previous = Math.max(kept, found < 0 ? 0 : found + separator.length)
      let line = text.slice(previous, breakIndex)
      if (isEscaped) line = line.replace(/\\r$/, '')
      const length = keyTextLength(line, markerPrefix)
      if (length < 1 || (length < MIN_KEY_LINE && !isLastLine)) break
      hasKeyText ||= length >= MIN_KEY_LINE
      isLastLine = false
      start = previous
      if (found < kept) break
      breakIndex = found
    }
    if (!hasKeyText) continue
    result += text.slice(kept, start) + SHELL_REDACTION_MARKER
    kept = marker.index + marker[0].length
  }
  return result + text.slice(kept)
}

function redactAssignment(
  match: string,
  prefix: string,
  name: string,
  value: string,
): string {
  return isSecretLiteral(value) && !CALL.test(value)
    ? `${prefix}${name}${SHELL_REDACTION_MARKER}`
    : match
}

export function redactShellSecrets(text: string): string {
  if (!text) return text
  return redactTokenSecrets(
    redactKeyEnds(redactKeys(text)),
    SHELL_REDACTION_MARKER,
  )
    .replace(ENV_ASSIGNMENT, redactAssignment)
    .replace(CONFIG_ASSIGNMENT, redactAssignment)
    .replace(
      URL_PASSWORD,
      (match, scheme: string, user: string, password: string, host: string) =>
        password === user ||
        !isSecretLiteral(password) ||
        // After "?" or "#", the last "@" can belong to an email address.
        (!/[?#]/.test(password) &&
          /^(?:[a-z0-9-]+\.)*example\.(?:com|net|org)$/i.test(host))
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

/** Longest partial line that is dropped whole at a cut. */
const MAX_PARTIAL_LINE = 4096

/**
 * Drops the text next to a cut, because half a token, or a value without its
 * name, is not recognized as a secret. This is normally the partial line. Part
 * of a very long line is kept, so that one-line output such as minified JSON
 * does not disappear. Runs after redaction: the new cut could otherwise split a
 * secret that was complete. The limits use the length before redaction.
 */
function trimCut(
  text: string,
  cut: 'start' | 'end',
  originalLength: number,
): string {
  const lineBreak = cut === 'end' ? text.lastIndexOf('\n') : text.indexOf('\n')
  const partial = cut === 'end' ? text.length - lineBreak - 1 : lineBreak + 1
  const drop =
    lineBreak >= 0 && partial <= Math.min(MAX_PARTIAL_LINE, originalLength / 2)
      ? partial
      : Math.floor(Math.min(MAX_PARTIAL_LINE, text.length) / 4)
  return cut === 'end' ? text.slice(0, text.length - drop) : text.slice(drop)
}

/** `cut` says which end of the text was cut off before it got here. */
export function redactShellOutput(
  text: string,
  cut?: 'start' | 'end',
): string {
  if (!isShellSecretRedactionEnabled()) return text
  const redacted = redactShellSecrets(text)
  return cut ? trimCut(redacted, cut, text.length) : redacted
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
 * the file to the model. `truncated` means the copy stops at a size cap.
 */
export async function redactShellOutputFile(
  path: string,
  truncated = false,
): Promise<void> {
  if (!isShellSecretRedactionEnabled()) return
  if ((await stat(path)).size === 0) return
  // latin1 round-trips every byte, so unmatched binary output is unchanged.
  const content = await readFile(path, 'latin1')
  const redacted = redactShellOutput(content, truncated ? 'end' : undefined)
  const temporary = `${path}.redacting`
  try {
    await writeFile(temporary, redacted, { encoding: 'latin1', mode: 0o600 })
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}
