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

// JSON-escaped "/", "+" and "=" at the end of a line of key text: "\/",
// "\u002f", "\u002b" and "\u003d" (any hex case). JSON output writes key text
// with these escapes.
const KEY_TEXT_ESCAPE = /(?:\\\/|\\u002[fFbB]|\\u003[dD])$/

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

const MAX_JSON_GAP_STRINGS = 12
const MAX_JSON_SKIPPED_ITEMS = 16
const MAX_JSON_STRING_LENGTH = 16_384
// Accept \n, \r\n, or lone \r (e.g., `jq -R .` on a CRLF key file).
const JSON_STRING_TAIL = /^[ \t]{0,20}(?:\\r(?:\\n)?|\\n)?(?=")/
const KEY_BEGIN_TEST = /-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----/
const KEY_END_TEST = /-----END[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----/
const JSON_PRIMITIVE_FWD = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=[\s,:\]{}]|$)/
const JSON_PRIMITIVE_BWD = /(?:^|[\s,:\[{}])(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/

type JsonStringToken = {
  openQuote: number
  closeQuote: number
  raw: string
  fieldName: string | undefined
}

function hasKeyMarker(raw: string): boolean {
  return (
    raw.includes('-----') &&
    (KEY_BEGIN_TEST.test(raw) || KEY_END_TEST.test(raw))
  )
}

function isEscapedQuote(text: string, index: number): boolean {
  let slashes = 0
  let pos = index - 1
  while (pos >= 0 && text[pos] === '\\') {
    slashes++
    pos--
  }
  return slashes % 2 === 1
}

function readJsonFieldBefore(
  text: string,
  openQuote: number,
  minStart: number,
): string | undefined {
  let pos = openQuote - 1
  while (pos >= minStart && ' \t\r\n'.includes(text[pos]!)) pos--
  if (pos < minStart || text[pos] !== ':') return undefined
  pos--
  while (pos >= minStart && ' \t\r\n'.includes(text[pos]!)) pos--
  if (pos < minStart || text[pos] !== '"' || isEscapedQuote(text, pos)) {
    return undefined
  }
  const keyEnd = pos
  pos--
  const limit = Math.max(minStart, keyEnd - MAX_LINE_PREFIX)
  while (pos >= limit) {
    const ch = text[pos]!
    if (ch === '\n' || ch === '\r') return undefined
    if (ch === '"' && !isEscapedQuote(text, pos)) {
      return text.slice(pos + 1, keyEnd)
    }
    pos--
  }
  return undefined
}

function findJsonMarkerString(
  text: string,
  markerIndex: number,
  markerEnd: number,
  minStart: number,
): {
  openQuote: number
  closeQuote: number
  innerPrefix: string
  fieldName: string | undefined
} | null {
  const tail = JSON_STRING_TAIL.exec(text.slice(markerEnd, markerEnd + 30))
  if (!tail) return null
  const closeQuote = markerEnd + tail[0].length
  // A JSON property name (`"-----BEGIN PRIVATE KEY-----": ...`) is not a value.
  let after = closeQuote + 1
  while (after < text.length && ' \t\r\n'.includes(text[after]!)) after++
  if (text[after] === ':') return null
  const limit = Math.max(minStart, markerIndex - MAX_LINE_PREFIX - 1)
  let openQuote = -1
  for (let pos = markerIndex - 1; pos >= limit; pos--) {
    const ch = text[pos]!
    if (ch === '\n' || ch === '\r') return null
    if (ch === '"' && !isEscapedQuote(text, pos)) {
      openQuote = pos
      break
    }
  }
  if (openQuote < 0) return null
  return {
    openQuote,
    closeQuote,
    innerPrefix: normalizePrefix(text.slice(openQuote + 1, markerIndex)),
    fieldName: readJsonFieldBefore(text, openQuote, minStart),
  }
}

// From inside a container, find its edge in either direction. Nested values
// are opaque unless we're looking for a specific object field in this record.
function jsonContainerEdge(
  text: string,
  start: number,
  step: 1 | -1,
  minStart: number,
  field?: string,
): number {
  const opening = step === 1 ? '{[' : '}]'
  const closing = step === 1 ? '}]' : '{['
  const stack: number[] = []
  let quoted = false
  for (let pos = start + step; pos >= minStart && pos < text.length; pos += step) {
    if (Math.abs(pos - start) >= MAX_JSON_STRING_LENGTH) break
    const ch = text[pos]!
    if (ch === '"' && !isEscapedQuote(text, pos)) quoted = !quoted
    if (quoted) continue
    if (opening.includes(ch)) {
      stack.push(pos)
    } else if (closing.includes(ch)) {
      const other = stack.pop()
      if (other === undefined) return field === undefined ? pos : -1
      if (opening.indexOf(text[other]!) !== closing.indexOf(ch)) break
      if (
        field !== undefined &&
        stack.length === 0 &&
        ch === closing[0] &&
        readJsonFieldBefore(text, Math.min(pos, other), minStart) === field
      ) {
        return other
      }
    }
  }
  return -1
}

// A comma separates array records. A newline can include a cat -n prefix.
function adjacentRecord(text: string, brace: number, step: 1 | -1): number {
  let pos = brace + step
  while (pos >= 0 && pos < text.length && /[ \t\r\n,0-9]/.test(text[pos]!)) {
    pos += step
  }
  if (text[pos] !== (step === 1 ? '{' : '}')) return -1
  const gap = text.slice(Math.min(brace, pos) + 1, Math.max(brace, pos))
  return /^(?:\s*,\s*|[ \t\r]*\n\s*(?:\d{1,9}\t[ \t]*)?)$/.test(gap) ? pos : -1
}

function adjacentFieldContainer(
  text: string,
  brace: number,
  step: 1 | -1,
  minStart: number,
): number {
  const adjacent = adjacentRecord(text, brace, step)
  if (adjacent >= minStart) return adjacent

  // For records like {"data":{"log":"..."}}, move between the two
  // "data" objects only. A sibling or a differently named parent won't do.
  const open = step === 1 ? jsonContainerEdge(text, brace, -1, minStart) : brace
  if (text[open] !== '{') return -1
  const field = readJsonFieldBefore(text, open, minStart)
  if (field === undefined) return -1
  const outer = jsonContainerEdge(text, brace, step, minStart)
  if (text[outer] !== text[brace]) return -1
  const neighbor = adjacentRecord(text, outer, step)
  if (neighbor < minStart) return -1
  return jsonContainerEdge(text, neighbor, step, minStart, field)
}

function readNextJsonString(
  text: string,
  start: number,
  recordField?: string,
): {
  token: JsonStringToken
  nextCursor: number
} | null {
  let pos = start
  let pendingField: string | undefined
  let crossedContainer = false
  let skippedItems = 0
  while (pos < text.length) {
    const ch = text[pos]!
    if (ch === '{' || ch === '[') {
      if (
        recordField === undefined ||
        pendingField === undefined ||
        pendingField === recordField
      ) return null
      if (++skippedItems > MAX_JSON_SKIPPED_ITEMS) return null
      pos = jsonContainerEdge(text, pos, 1, start)
      if (text[pos] !== (ch === '{' ? '}' : ']')) return null
      pendingField = undefined
      pos++
      continue
    }
    if (ch === '}') {
      if (recordField === undefined || crossedContainer) return null
      pos = adjacentFieldContainer(text, pos, 1, 0)
      if (pos < 0) return null
      crossedContainer = true
      pendingField = undefined
      pos++
      continue
    }
    if (' \t\r\n,:'.includes(ch)) {
      if (ch === ',') pendingField = undefined
      pos++
      continue
    }
    if (ch === '"') {
      if (!/[,\r\n]/.test(text.slice(start, pos))) return null
      const openQuote = pos
      pos++
      const maxEnd = Math.min(text.length, openQuote + MAX_JSON_STRING_LENGTH)
      let closeQuote = -1
      while (pos < maxEnd) {
        const cur = text[pos]!
        if (cur === '\\') {
          pos += 2
          continue
        }
        if (cur === '\n' || cur === '\r') return null
        if (cur === '"') {
          closeQuote = pos
          pos++
          break
        }
        pos++
      }
      if (closeQuote < 0) return null
      // Check if this string is a property key (`"name":`).
      let after = pos
      while (after < text.length && ' \t\r\n'.includes(text[after]!)) after++
      if (text[after] === ':') {
        const propName = text.slice(openQuote + 1, closeQuote)
        if (hasKeyMarker(propName)) return null
        if (++skippedItems > MAX_JSON_SKIPPED_ITEMS) return null
        pendingField = propName
        pos = after + 1
        continue
      }
      return {
        token: {
          openQuote,
          closeQuote,
          raw: text.slice(openQuote + 1, closeQuote),
          fieldName: pendingField,
        },
        nextCursor: pos,
      }
    }
    const prim = JSON_PRIMITIVE_FWD.exec(text.slice(pos, pos + 40))
    if (prim) {
      if (++skippedItems > MAX_JSON_SKIPPED_ITEMS) return null
      pendingField = undefined
      pos += prim[0].length
      continue
    }
    return null
  }
  return null
}

function readPrevJsonString(
  text: string,
  end: number,
  minStart: number,
  recordField?: string,
): {
  token: JsonStringToken
  prevCursor: number
} | null {
  let pos = end - 1
  let crossedContainer = false
  let skippedItems = 0
  while (pos >= minStart) {
    const ch = text[pos]!
    if (ch === '}' || ch === ']') {
      if (recordField === undefined || ++skippedItems > MAX_JSON_SKIPPED_ITEMS) return null
      pos = jsonContainerEdge(text, pos, -1, minStart)
      if (text[pos] !== (ch === '}' ? '{' : '[')) return null
      const field = readJsonFieldBefore(text, pos, minStart)
      if (field === undefined || field === recordField) return null
      pos--
      continue
    }
    if (ch === '{') {
      if (recordField === undefined || crossedContainer) return null
      pos = adjacentFieldContainer(text, pos, -1, minStart)
      if (pos < minStart) return null
      crossedContainer = true
      pos--
      continue
    }
    if (' \t\r\n,:'.includes(ch)) {
      pos--
      continue
    }
    if (ch === '"' && !isEscapedQuote(text, pos)) {
      const closeQuote = pos
      pos--
      const limit = Math.max(minStart, closeQuote - MAX_JSON_STRING_LENGTH)
      let openQuote = -1
      while (pos >= limit) {
        const cur = text[pos]!
        if (cur === '\n' || cur === '\r') return null
        if (cur === '"' && !isEscapedQuote(text, pos)) {
          openQuote = pos
          break
        }
        pos--
      }
      if (openQuote < 0) return null
      // Skip property keys (`"name":`) when scanning backwards.
      let after = closeQuote + 1
      while (after < end && ' \t\r\n'.includes(text[after]!)) after++
      if (text[after] === ':') {
        const propName = text.slice(openQuote + 1, closeQuote)
        if (hasKeyMarker(propName)) return null
        if (++skippedItems > MAX_JSON_SKIPPED_ITEMS) return null
        pos = openQuote - 1
        continue
      }
      if (!/[,\r\n]/.test(text.slice(closeQuote + 1, end))) return null
      const fieldName = readJsonFieldBefore(text, openQuote, minStart)
      return {
        token: {
          openQuote,
          closeQuote,
          raw: text.slice(openQuote + 1, closeQuote),
          fieldName,
        },
        prevCursor: openQuote,
      }
    }
    const sliceStart = Math.max(minStart, pos - 40)
    const prim = JSON_PRIMITIVE_BWD.exec(text.slice(sliceStart, pos + 1))
    if (prim) {
      if (++skippedItems > MAX_JSON_SKIPPED_ITEMS) return null
      const matched = prim[0].replace(/^[\s,:\[{}]/, '')
      pos -= matched.length
      continue
    }
    return null
  }
  return null
}

type JsonKeyValueKind = 'begin' | 'end' | 'header' | 'key-long' | 'key-short' | 'non-key'

function classifyJsonKeyValue(
  raw: string,
  innerPrefix: string,
): JsonKeyValueKind {
  const trimmed = raw.replace(/(?:\\r(?:\\n)?|\\n)$/, '')
  const sublines = trimmed.split(/(?:\\r(?:\\n)?|\\n)/)
  let maxLen = -1
  let sawHeader = false
  let sawEnd = false
  for (const subline of sublines) {
    if (subline.slice(0, MAX_LINE_PREFIX + 200).matchAll(KEY_BEGIN).next().value) {
      return 'begin'
    }
    const endMarker = subline
      .slice(0, MAX_LINE_PREFIX + 200)
      .matchAll(KEY_END)
      .next().value
    if (endMarker) {
      if (!isKeyLinePrefix(subline.slice(0, endMarker.index), innerPrefix)) {
        return 'non-key'
      }
      sawEnd = true
      continue
    }
    if (subline.trim() === '') {
      sawHeader = true
      continue
    }
    const length = keyTextLength(subline, innerPrefix)
    if (length < 0) return 'non-key'
    if (length === 0) {
      sawHeader = true
    } else if (length > maxLen) {
      maxLen = length
    }
  }
  if (sawEnd) return 'end'
  if (maxLen >= MIN_KEY_LINE) return 'key-long'
  if (maxLen >= 1) return 'key-short'
  return sawHeader ? 'header' : 'non-key'
}

// A two-character prefix such as MC also matches names like MCPServer.
// Inspect just the opening bytes of a DER sequence for a version integer
// or an encrypted key's algorithm identifier (a sequence starting with an OID).
function hasKeyPreamble(chars: string): boolean {
  if (chars.startsWith('b3BlbnNzaC1rZXkt')) return true // openssh-key-
  if (!chars.startsWith('M')) return false
  const bytes = Buffer.from(chars.slice(0, 12), 'base64')
  if (bytes[0] !== 0x30) return false
  const length = bytes[1]!
  const first = length < 0x80 ? 2 : 2 + (length & 0x7f)
  return (
    (bytes[first] === 2 && bytes[first + 1] === 1 && bytes[first + 2]! <= 1) ||
    (bytes[first] === 0x30 && bytes[first + 2] === 6)
  )
}

type CrossFieldKeyLineQuality = 'recognized' | 'strict' | 'non-hex' | 'none'

/**
 * Classifies a candidate key-text string appearing in a different JSON field
 * than the marker (e.g., `{"l0":"-----BEGIN...","l1":"MIIE..."}`).
 * - `'recognized'`: starts with a DER or OpenSSH key header.
 * - `'strict'`: non-hex base64 with upper, lower, and digit/symbol variety.
 * - `'non-hex'`: non-hex base64 (e.g., a letters-only line inside an already
 *   confirmed key body).
 * - `'none'`: pure hex (commit SHAs, trace IDs, container IDs) or not key text.
 */
function classifyCrossFieldKeyLine(
  raw: string,
  innerPrefix: string,
): CrossFieldKeyLineQuality {
  const trimmed = raw.replace(/(?:\\r(?:\\n)?|\\n)$/, '')
  const sublines = trimmed.split(/(?:\\r(?:\\n)?|\\n)/)
  let best: CrossFieldKeyLineQuality = 'none'
  for (const subline of sublines) {
    if (subline.trim() === '' || KEY_HEADER.test(subline)) continue
    if (keyTextLength(subline, innerPrefix) < MIN_KEY_LINE) continue
    const decoded = subline
      .trimEnd()
      .replace(/\\\/|\\u002[fF]/g, '/')
      .replace(/\\u002[bB]/g, '+')
      .replace(/\\u003[dD]/g, '=')
    const match = /[A-Za-z0-9+/=]+$/.exec(decoded)
    if (!match) continue
    const keyChars = match[0]
    if (/^[0-9a-fA-F]+$/.test(keyChars)) continue
    if (hasKeyPreamble(keyChars)) return 'recognized'
    if (
      /[A-Z]/.test(keyChars) &&
      /[a-z]/.test(keyChars) &&
      /[0-9+/=]/.test(keyChars)
    ) {
      best = 'strict'
    } else if (best === 'none') {
      best = 'non-hex'
    }
  }
  return best
}

function isNextLineField(previous: string, next: string): boolean {
  if (/^[a-yA-Y]$/.test(previous)) {
    return next === String.fromCharCode(previous.charCodeAt(0) + 1)
  }
  const numbered = /^(\D*)(\d+)$/.exec(previous)
  return numbered !== null && next === numbered[1] + String(Number(numbered[2]) + 1)
}

function applySpans(
  text: string,
  start: number,
  spans: ReadonlyArray<readonly [number, number]>,
): { built: string; end: number } {
  let built = ''
  let pos = start
  for (const [spanStart, spanEnd] of spans) {
    built += text.slice(pos, spanStart) + SHELL_REDACTION_MARKER
    pos = spanEnd
  }
  return { built, end: pos }
}

function scanJsonSplitForwardSameField(
  text: string,
  beginIndex: number,
  bounds: {
    openQuote: number
    closeQuote: number
    innerPrefix: string
    fieldName: string | undefined
  },
  kept: number,
): { built: string; nextKept: number } | null {
  const spans: Array<[number, number]> = [[beginIndex, bounds.closeQuote]]
  let cursor = bounds.closeQuote + 1
  let hasKeyText = false
  let gapStrings = 0

  while (cursor < text.length) {
    const read = readNextJsonString(text, cursor, bounds.fieldName)
    if (!read) break
    const { token, nextCursor } = read
    if (token.fieldName !== bounds.fieldName) {
      gapStrings++
      if (gapStrings > MAX_JSON_GAP_STRINGS) break
      cursor = nextCursor
      continue
    }
    const kind = classifyJsonKeyValue(token.raw, bounds.innerPrefix)
    if (kind === 'begin' || kind === 'non-key') break
    if (kind === 'end') {
      spans.push([token.openQuote + 1, token.closeQuote])
      break
    }
    if (kind === 'key-long') {
      spans.push([token.openQuote + 1, token.closeQuote])
      hasKeyText = true
      gapStrings = 0
      cursor = nextCursor
      continue
    }
    // header or key-short in the marker's own field / array
    spans.push([token.openQuote + 1, token.closeQuote])
    gapStrings = 0
    cursor = nextCursor
  }

  if (!hasKeyText) return null
  const { built, end } = applySpans(text, kept, spans)
  return { built, nextKept: end }
}

function scanJsonSplitForwardCrossField(
  text: string,
  beginIndex: number,
  bounds: {
    openQuote: number
    closeQuote: number
    innerPrefix: string
    fieldName: string
  },
  kept: number,
): { built: string; nextKept: number } | null {
  const spans: Array<[number, number]> = [[beginIndex, bounds.closeQuote]]
  let cursor = bounds.closeQuote + 1
  let lastBodyField: string | undefined
  let sawEnd = false
  let sawPemHeader = false
  let confirmedKey = false
  let pendingShort: [number, number] | null = null
  let inShortTail = false

  while (cursor < text.length) {
    const read = readNextJsonString(text, cursor)
    if (!read) break
    const { token, nextCursor } = read
    if (token.fieldName === undefined) break
    const kind = classifyJsonKeyValue(token.raw, bounds.innerPrefix)
    if (kind === 'end') {
      if (pendingShort) {
        spans.push(pendingShort)
        pendingShort = null
      }
      spans.push([token.openQuote + 1, token.closeQuote])
      sawEnd = true
      break
    }
    // After a short line, only the same series or END can continue the key.
    // Otherwise a host and a mixed-case build ID can look like two more lines.
    const continuesSeries = lastBodyField !== undefined &&
      isNextLineField(lastBodyField, token.fieldName)
    if (inShortTail && !continuesSeries) break
    if (kind === 'key-long') {
      const quality = classifyCrossFieldKeyLine(token.raw, bounds.innerPrefix)
      if (quality === 'none' || (quality === 'non-hex' && !confirmedKey)) break
      if (lastBodyField === undefined && quality === 'recognized') confirmedKey = true
      if (pendingShort) {
        spans.push(pendingShort)
        pendingShort = null
      }
      spans.push([token.openQuote + 1, token.closeQuote])
      lastBodyField = token.fieldName
      cursor = nextCursor
      continue
    }
    // PEM headers precede the body. A later metadata field cannot confirm
    // that an earlier identifier was key material.
    if (kind === 'header' && lastBodyField === undefined) {
      if (KEY_HEADER.test(token.raw)) {
        sawPemHeader = true
        confirmedKey = true
        spans.push([token.openQuote + 1, token.closeQuote])
        cursor = nextCursor
        continue
      }
      if (
        sawPemHeader &&
        token.raw.replace(/(?:\\r(?:\\n)?|\\n)$/, '').trim() === ''
      ) {
        spans.push([token.openQuote + 1, token.closeQuote])
        cursor = nextCursor
        continue
      }
      break
    }
    if (kind === 'key-short' && lastBodyField !== undefined && !pendingShort) {
      // A line sequence identifies a continuation even before metadata or a
      // cut. Other short values (like host: "prod") still need a following line.
      if (continuesSeries) {
        spans.push([token.openQuote + 1, token.closeQuote])
        lastBodyField = token.fieldName
        inShortTail = true
      } else {
        pendingShort = [token.openQuote + 1, token.closeQuote]
      }
      cursor = nextCursor
      continue
    }
    break
  }

  // Several unrelated identifiers can all pass the mixed-character test.
  // Require a key header or the closing marker before committing their spans.
  if (lastBodyField === undefined || (!sawEnd && !confirmedKey)) return null
  const { built, end } = applySpans(text, kept, spans)
  return { built, nextKept: end }
}

/**
 * Redacts a private key whose lines are split across separate JSON strings
 * (e.g., `jq -R .`, Docker `json-file` logs, JSON arrays, or separate object
 * fields). Requires real key text (`>= MIN_KEY_LINE`) so source code or JSON
 * containing only marker strings is left untouched.
 */
function redactJsonSplitKeyForward(
  text: string,
  beginIndex: number,
  beginEnd: number,
  kept: number,
): { built: string; nextKept: number } | null {
  const bounds = findJsonMarkerString(text, beginIndex, beginEnd, kept)
  if (!bounds) return null
  const sameField = scanJsonSplitForwardSameField(text, beginIndex, bounds, kept)
  if (sameField) return sameField
  if (bounds.fieldName === undefined) return null
  return scanJsonSplitForwardCrossField(
    text,
    beginIndex,
    { ...bounds, fieldName: bounds.fieldName },
    kept,
  )
}

function scanJsonSplitBackwardSameField(
  text: string,
  endIndex: number,
  bounds: {
    openQuote: number
    closeQuote: number
    innerPrefix: string
    fieldName: string | undefined
  },
  kept: number,
): { built: string; nextKept: number } | null {
  const reversedSpans: Array<[number, number]> = [[endIndex, bounds.closeQuote]]
  let cursor = bounds.openQuote
  let hasKeyText = false
  let isLastLine = true
  let gapStrings = 0

  while (cursor > kept) {
    const read = readPrevJsonString(text, cursor, kept, bounds.fieldName)
    if (!read) break
    const { token, prevCursor } = read
    if (token.fieldName !== bounds.fieldName) {
      gapStrings++
      if (gapStrings > MAX_JSON_GAP_STRINGS) break
      cursor = prevCursor
      continue
    }
    const kind = classifyJsonKeyValue(token.raw, bounds.innerPrefix)
    if (kind === 'begin' || kind === 'end' || kind === 'non-key') break
    if (kind === 'key-long') {
      reversedSpans.push([token.openQuote + 1, token.closeQuote])
      hasKeyText = true
      isLastLine = false
      gapStrings = 0
      cursor = prevCursor
      continue
    }
    if (kind === 'key-short' && isLastLine) {
      reversedSpans.push([token.openQuote + 1, token.closeQuote])
      isLastLine = false
      gapStrings = 0
      cursor = prevCursor
      continue
    }
    break
  }

  if (!hasKeyText) return null
  reversedSpans.reverse()
  const { built, end } = applySpans(text, kept, reversedSpans)
  return { built, nextKept: end }
}

function scanJsonSplitBackwardCrossField(
  text: string,
  endIndex: number,
  bounds: {
    openQuote: number
    closeQuote: number
    innerPrefix: string
    fieldName: string
  },
  kept: number,
): { built: string; nextKept: number } | null {
  const reversedSpans: Array<[number, number]> = [[endIndex, bounds.closeQuote]]
  let cursor = bounds.openQuote
  let confirmedSpans = 0
  let pendingLetters: string | undefined
  let isLastLine = true

  while (cursor > kept) {
    const read = readPrevJsonString(text, cursor, kept)
    if (!read) break
    const { token, prevCursor } = read
    if (token.fieldName === undefined) break
    const kind = classifyJsonKeyValue(token.raw, bounds.innerPrefix)
    if (kind === 'key-long') {
      const quality = classifyCrossFieldKeyLine(token.raw, bounds.innerPrefix)
      if (quality === 'none') break
      reversedSpans.push([token.openQuote + 1, token.closeQuote])
      // A letters-only line needs an earlier key header or a strong line
      // in the same series. A build ID and author are insufficient.
      if (quality === 'non-hex') {
        pendingLetters = token.fieldName
      } else if (
        quality === 'recognized' ||
        pendingLetters === undefined ||
        isNextLineField(token.fieldName, pendingLetters)
      ) {
        confirmedSpans = reversedSpans.length
        pendingLetters = undefined
        // Fields before the key's own preamble are unrelated metadata.
        if (quality === 'recognized') break
      }
      isLastLine = false
      cursor = prevCursor
      continue
    }
    if (kind === 'key-short' && isLastLine) {
      reversedSpans.push([token.openQuote + 1, token.closeQuote])
      isLastLine = false
      cursor = prevCursor
      continue
    }
    break
  }

  if (confirmedSpans === 0) return null
  reversedSpans.length = confirmedSpans
  reversedSpans.reverse()
  const { built, end } = applySpans(text, kept, reversedSpans)
  return { built, nextKept: end }
}

function redactJsonSplitKeyBackward(
  text: string,
  endIndex: number,
  endEnd: number,
  kept: number,
): { built: string; nextKept: number } | null {
  const bounds = findJsonMarkerString(text, endIndex, endEnd, kept)
  if (!bounds) return null
  const sameField = scanJsonSplitBackwardSameField(text, endIndex, bounds, kept)
  if (sameField) return sameField
  if (bounds.fieldName === undefined) return null
  return scanJsonSplitBackwardCrossField(
    text,
    endIndex,
    { ...bounds, fieldName: bounds.fieldName },
    kept,
  )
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
    const beginEnd = begin.index + begin[0].length
    let end = beginEnd
    const lineBreak = /^[ \t]{0,20}(?:\r?(\n)|(?:\\r)?(\\n))/.exec(
      text.slice(end, end + 30),
    )
    let hasKeyText = false
    if (lineBreak) {
      const separator = lineBreak[1] ?? lineBreak[2]!
      const markerPrefix = getMarkerPrefix(text, begin.index)
      let next = end + lineBreak[0].length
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
    }
    if (!hasKeyText) {
      const jsonSplit = redactJsonSplitKeyForward(text, begin.index, beginEnd, kept)
      if (!jsonSplit) continue
      result += jsonSplit.built
      kept = jsonSplit.nextKept
      continue
    }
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
    if (marker.index < kept) continue
    const markerEnd = marker.index + marker[0].length
    const isEscaped = text.startsWith('\\n', marker.index - 2)
    const separator = isEscaped ? '\\n' : '\n'
    const before = text.slice(
      Math.max(kept, marker.index - MAX_LINE_PREFIX),
      marker.index,
    )
    const lineBreak = before.lastIndexOf(separator)
    let start = marker.index
    let hasKeyText = false
    if (lineBreak >= 0) {
      const markerPrefix = normalizePrefix(
        before.slice(lineBreak + separator.length),
      )
      // Start of the lines known to belong to the key, and the break before it.
      let breakIndex = marker.index - before.length + lineBreak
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
    }
    if (!hasKeyText) {
      const jsonSplit = redactJsonSplitKeyBackward(
        text,
        marker.index,
        markerEnd,
        kept,
      )
      if (!jsonSplit) continue
      result += jsonSplit.built
      kept = jsonSplit.nextKept
      continue
    }
    result += text.slice(kept, start) + SHELL_REDACTION_MARKER
    kept = markerEnd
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
