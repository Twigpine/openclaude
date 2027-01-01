import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import {
  appendFile,
  link,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
import {
  redactedShellTail,
  redactShellOutput,
  redactShellOutputFile,
  redactShellSecrets,
  SHELL_REDACTION_MARKER as MARK,
} from '../shellOutputRedaction.js'

// Keep these tests independent of the developer's own redactShellSecrets value.
const realSettings = (await import(
  `../settings/settings.js?redactionReal=${Date.now()}-${Math.random()}`
)) as typeof import('../settings/settings.js')
const settings = new Map<string, { redactShellSecrets: boolean }>()
beforeEach(async () => {
  await acquireSharedMutationLock('utils/shellOutputRedaction.test.ts')
  mock.module('../settings/settings.js', () => ({
    ...realSettings,
    getSettingsForSource: (source: string) => settings.get(source) ?? null,
  }))
})
afterEach(() => {
  try {
    settings.clear()
    mock.module('../settings/settings.js', () => realSettings)
  } finally {
    releaseSharedMutationLock()
  }
})

test.each(['projectSettings', 'localSettings'])(
  '%s cannot turn off shell redaction',
  source => {
    settings.set(source, { redactShellSecrets: false })
    expect(redactShellOutput('API_KEY=abcdef123456')).toBe(`API_KEY=${MARK}`)
  },
)

test.each(['userSettings', 'flagSettings'])(
  'managed policy overrides the redaction opt-out in %s',
  source => {
    const secret = 'API_KEY=abcdef123456'
    settings.set(source, { redactShellSecrets: false })
    expect(redactShellOutput(secret)).toBe(secret)
    settings.set('policySettings', { redactShellSecrets: true })
    expect(redactShellOutput(secret)).toBe(`API_KEY=${MARK}`)
  },
)

// Assembled at runtime so secret scanners do not flag this file.
const GITHUB_TOKEN = ['ghp', 'a1B2c3D4e5F6'.repeat(3)].join('_')
const pem = (word: string) => `-----${word} OPENSSH PRIVATE KEY-----`
const KEY_LINE = 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB'
const KEY = [pem('BEGIN'), KEY_LINE, KEY_LINE, 'AAEC', pem('END')].join('\n')

const numbered = (separator: string, prefix = '') =>
  KEY.split('\n').map((line, i) => `${prefix}${i + 1}${separator}${line}`).join('\n')

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'shell-redaction-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

test.each([
  ['private key', `before\n${KEY}\nafter`, `before\n${MARK}\nafter`],
  ['truncated key', `${pem('BEGIN')}\n${KEY_LINE}\nb3Bl`, MARK],
  ['escaped key', `{"k":"${KEY.replaceAll('\n', '\\n')}"}`, `{"k":"${MARK}"}`],
  ['CRLF key', KEY.replaceAll('\n', '\r\n'), MARK],
  ['known token', `remote: ${GITHUB_TOKEN} ok`, `remote: ${MARK} ok`],
  ['cat -n key', numbered('\t', '     '), `     1\t${MARK}`],
  ['grep -n key', numbered(':'), `1:${MARK}`],
  ['grep -n -A key', numbered('-'), `1-${MARK}`],
  ['grep -rn -A key', numbered('-', 'my-certs/id-rsa.pem-'), `my-certs/id-rsa.pem-1-${MARK}`],
  ['grep -r key', KEY.replace(/^/gm, 'certs/key.pem:'), `certs/key.pem:${MARK}`],
  ['Select-String key', numbered(':', 'C:\\certs\\key.pem:'), `C:\\certs\\key.pem:1:${MARK}`],
  ['end of a key', `x\n${KEY.split('\n').slice(1).join('\n')}\ny`, `x\n${MARK}\ny`],
  ['numbered end of a key', numbered('\t').split('\n').slice(2).join('\n'), MARK],
  ['key in a path with spaces', numbered(':', 'C:\\Program Files\\rob\\node\\key.pem:'), `C:\\Program Files\\rob\\node\\key.pem:1:${MARK}`],
  ['end of a key in a path with spaces', numbered('-', 'certs\\release 2\\key.pem-').split('\n').slice(2).join('\n'), MARK],
  ['end of an escaped key', `${KEY.split('\n').slice(1).join('\\n')}\\n","id":1}`, `${MARK}\\n","id":1}`],
  ['key with headers', [pem('BEGIN'), 'Proc-Type: 4,ENCRYPTED', 'DEK-Info: AES-256-CBC,AB12', '', KEY_LINE, 'AAEC', pem('END')].join('\n'), MARK],
  ['indented YAML key', KEY.replace(/^/gm, '    '), `    ${MARK}`],
  ['key as an env value', `TLS_KEY="${KEY}"`, `TLS_KEY="${MARK}"`],
  ['two keys', `${KEY}\n${KEY}\n`, `${MARK}\n${MARK}\n`],
  ['.env line', 'A=1\nDB_PASSWORD=hunter2hunter2\nB=2', `A=1\nDB_PASSWORD=${MARK}\nB=2`],
  ['CRLF .env line', 'API_KEY=abcdef123456\r\nB=2', `API_KEY=${MARK}\r\nB=2`],
  ['quoted value', "JWT_SECRET='correct horse battery'", `JWT_SECRET=${MARK}`],
  ['export', 'export SESSION_TOKEN="abcdef123456"', `export SESSION_TOKEN=${MARK}`],
  ['grep prefix', '.env:3:API_KEY=abcdef123456', `.env:3:API_KEY=${MARK}`],
  ['cat -n prefix', '     3\tAPI_KEY=abcdef123456', `     3\tAPI_KEY=${MARK}`],
  ['grep context prefix', '.env-3-API_KEY=abcdef123456', `.env-3-API_KEY=${MARK}`],
  ['Windows path prefix', 'C:\\Program Files\\rob\\node\\.env:3:API_KEY=abcdef123456', `C:\\Program Files\\rob\\node\\.env:3:API_KEY=${MARK}`],
  ['log prefix', 'loaded env: API_KEY=abcdef123456', `loaded env: API_KEY=${MARK}`],
  ['text after a reference', "DB_PASSWORD='${A}q7r9v2m4'\nDB_PASSWORD='~/q7 r9v2m4'\nDB_PASSWORD='process.env.A q7r9'", `DB_PASSWORD=${MARK}\nDB_PASSWORD=${MARK}\nDB_PASSWORD=${MARK}`],
  ['quoted value with "("', 'DB_PASSWORD="q7r9(v2m4"', `DB_PASSWORD=${MARK}`],
  ['value with "("', 'DB_PASSWORD=q7r9(v2m4', `DB_PASSWORD=${MARK}`],
  ['quoted value like a call', 'DB_PASSWORD="hunter(two)"', `DB_PASSWORD=${MARK}`],
  ['value starting like a reference', 'DB_PASSWORD="(q7r9v2m4"\nDB_PASSWORD=%q7r9v2m4\nAPI_KEY=/q7r9v2m4+x', `DB_PASSWORD=${MARK}\nDB_PASSWORD=${MARK}\nAPI_KEY=${MARK}`],
  ['value of one "/" and a word', 'API_KEY=/q7r9v2m4', `API_KEY=${MARK}`],
  ['long URL password', `postgres://app:${'q7r9v2m4'.repeat(75)}@db.internal/x`, `postgres://app:${MARK}@db.internal/x`],
  ['value starting like a placeholder', 'DB_PASSWORD=Password123!\nDB_PASSWORD=insert7coin9', `DB_PASSWORD=${MARK}\nDB_PASSWORD=${MARK}`],
  ['aws credentials', 'aws_secret_access_key = abc/def+123456', `aws_secret_access_key = ${MARK}`],
  ['npmrc', '//registry.npmjs.org/:_authToken=abcdef123456', `//registry.npmjs.org/:_authToken=${MARK}`],
  ['URL password', 'DATABASE_URL=postgres://app:s3cr3tpass@db.internal/x', `DATABASE_URL=postgres://app:${MARK}@db.internal/x`],
  ['URL password with "@"', 'postgres://app:firstpart@secondpart@db.internal/x', `postgres://app:${MARK}@db.internal/x`],
  ['URL password with ":"', 'postgres://app:first:secondpart@db.internal/x', `postgres://app:${MARK}@db.internal/x`],
  ['URL password with "("', 'postgres://app:q7r9(v2m4@db.internal/x', `postgres://app:${MARK}@db.internal/x`],
  ['URL password before a query with an example address', 'postgres://app:s3cr3tpass@db.internal?name=ops@example.com', `postgres://app:${MARK}@example.com`],
  ['localhost URL password', 'postgres://app:s3cr3tpass@localhost:5432/x', `postgres://app:${MARK}@localhost:5432/x`],
  ['127.0.0.1 URL password', 'postgres://app:s3cr3tpass@127.0.0.1:5432/x', `postgres://app:${MARK}@127.0.0.1:5432/x`],
  ['host that only starts like a local one', 'postgres://app:s3cr3tpass@localhost-prod.internal/x', `postgres://app:${MARK}@localhost-prod.internal/x`],
])('redacts %s', (_name, input, expected) => {
  expect(redactShellSecrets(input)).toBe(expected)
  expect(redactShellSecrets(expected)).toBe(expected)
})

test.each([
  ['commit SHA', 'commit 98dbd2b3759b868598a65141e2c9b23e562ea4ca'],
  ['checksum', `${'ab12'.repeat(16)}  dist/cli.mjs`],
  ['integrity hash', '"integrity": "sha512-kEuoKt/XVAJLyD3rT4kXabcdefghijklmnop=="'],
  ['placeholder', 'API_KEY=your-api-key-here\nDB_PASSWORD=changeme'],
  ['reference', 'API_KEY=$OTHER_KEY\nTOKEN=${{ secrets.TOKEN }}\nAPI_KEY=process.env.API_KEY'],
  ['more references', 'API_KEY=${OTHER_KEY}\nAPI_KEY=$(op read x)\nTOKEN=<your-token>\nTOKEN="{{ vault_token }}"\nTOKEN=%API_TOKEN%\nTOKEN=~/.config/token\nTOKEN=get_token(name)\nTOKEN=os.environ.get(x)'],
  ['combined references', 'API_KEY=${A}-${B}\nTOKEN=$HOME/.config/token\nTOKEN="${{ secrets.TOKEN }}"'],
  ['example URL', 'postgres://app:s3cr3tpass@db.example.com/x'],
  ['path lines after a key header', `${pem('BEGIN')}\nsrc/components/shell/index: ok then`],
  ['code before an end marker', `const a = 1\n${pem('END')}`],
  ['code', "const API_KEY = 'abcdef123456'\nTOKEN=get_token('production')"],
  ['non-secret name', 'MAX_TOKENS=1234567890\nAWS_ACCESS_KEY_ID_FILE=abcdefghijk'],
  ['token file path', 'GITHUB_TOKEN=/run/secrets/github_token'],
  ['local database', 'postgres://postgres:postgres@localhost:5432/dev'],
  ['public certificate', `-----BEGIN CERTIFICATE-----\n${KEY_LINE}\n-----END CERTIFICATE-----`],
  ['code between key markers', `if (s.includes('${pem('BEGIN')}')) {\n${'  doSomethingUseful()\n'.repeat(8)}}\ns.includes('${pem('END')}')`],
  ['source constants for key markers', `const BEGIN = "${pem('BEGIN')}"\nconst END = "${pem('END')}"`],
  ['JSON markers without key text', `{"begin":"${pem('BEGIN')}","note":"not a key","end":"${pem('END')}"}`],
  ['JSON array markers with prose', JSON.stringify([pem('BEGIN'), 'hello world not a key line', pem('END')])],
  [
    'Docker json-file marker without key text',
    [
      JSON.stringify({ log: `${pem('BEGIN')}\n`, stream: 'stdout', time: '2026-12-28T12:00:00Z' }),
      JSON.stringify({ log: 'plain log message\n', stream: 'stdout', time: '2026-12-28T12:00:01Z' }),
      JSON.stringify({ log: `${pem('END')}\n`, stream: 'stdout', time: '2026-12-28T12:00:02Z' }),
    ].join('\n'),
  ],
])('leaves %s unchanged', (_name, input) => {
  expect(redactShellSecrets(input)).toBe(input)
})

test('replaces a hard-linked copy without changing the original', async () => {
  const source = join(dir, 'source')
  const copy = join(dir, 'copy')
  await writeFile(source, `x\n${KEY}\n`)
  await link(source, copy)
  await redactShellOutputFile(copy)
  expect(await readFile(copy, 'utf8')).toBe(`x\n${MARK}\n`)
  expect(await readFile(source, 'utf8')).toBe(`x\n${KEY}\n`)
  expect((await readdir(dir)).sort()).toEqual(['copy', 'source'])
})

test('detaches a clean copy from output that is still being written', async () => {
  const source = join(dir, 'source')
  const copy = join(dir, 'copy')
  await writeFile(source, 'clean\n')
  await link(source, copy)
  await redactShellOutputFile(copy)
  await appendFile(source, 'DB_PASSWORD=hunter2hunter2\n')
  expect(await readFile(copy, 'utf8')).toBe('clean\n')
})

test('redacts a tail before cutting it', () => {
  const secret = 'abcdef123456'.repeat(200)
  const tail = redactedShellTail(`API_KEY=${secret}\nContinue? (y/n)`, 1024)
  expect(tail).toBe(`API_KEY=${MARK}\nContinue? (y/n)`)
})

test('preserves UTF-8 and binary bytes around a redaction', async () => {
  const path = join(dir, 'mixed')
  const around = Buffer.concat([Buffer.from('héllo ✓\n'), Buffer.from([0xff, 0, 0x80, 10])])
  await writeFile(path, Buffer.concat([around, Buffer.from(GITHUB_TOKEN)]))
  await redactShellOutputFile(path)
  expect(await readFile(path)).toEqual(Buffer.concat([around, Buffer.from(MARK)]))
})

test('redacts non-ASCII values in saved copies', async () => {
  const path = join(dir, 'accents')
  await writeFile(path, 'DB_PASSWORD=voilà-hunter2\npostgres://app:voilà-hunter2@db.internal/x\n')
  await redactShellOutputFile(path)
  expect(await readFile(path, 'utf8')).toBe(
    `DB_PASSWORD=${MARK}\npostgres://app:${MARK}@db.internal/x\n`,
  )
})

test('drops a token split by the size cap of a saved copy', async () => {
  const path = join(dir, 'capped')
  await writeFile(path, `${'routine output\n'.repeat(5)}${GITHUB_TOKEN.slice(0, 20)}`)
  await redactShellOutputFile(path, true)
  expect(await readFile(path, 'utf8')).toBe('routine output\n'.repeat(5))
})

test('keeps no state between calls', () => {
  redactShellSecrets(KEY)
  expect(redactShellSecrets(`${KEY_LINE.slice(0, 24)}\n${pem('END')}`)).toBe(MARK)
})

test('redacts before trimming a long line', () => {
  const token = (rest: number) => `${'x '.repeat(14_000)}${GITHUB_TOKEN}${' y'.repeat(rest)}`
  expect(redactShellOutput(token(502), 'end')).not.toContain('ghp_')
  const reversed = `${'y '.repeat(502)}${GITHUB_TOKEN}${' x'.repeat(14_000)}`
  expect(redactShellOutput(reversed, 'start')).not.toContain(GITHUB_TOKEN.slice(-10))
})

// "/" and "+" so that JSON-escaped forms change the key text.
const ESCAPED_KEY_LINE = 'b3BlbnNzaC1rZXktZ/+A1B2C3+/'
const ESCAPED_KEY = [pem('BEGIN'), ESCAPED_KEY_LINE, ESCAPED_KEY_LINE, 'AAEC', pem('END')].join('\n')
const jsonKey = (escape: (line: string) => string) =>
  `{"k":"${escape(ESCAPED_KEY.replaceAll('\n', '\\n'))}"}`

test.each([
  ['escaped slashes', jsonKey(line => line.replaceAll('/', '\\/')), `{"k":"${MARK}"}`],
  [
    'lower-case unicode escapes',
    jsonKey(line => line.replaceAll('/', '\\u002f').replaceAll('+', '\\u002b')),
    `{"k":"${MARK}"}`,
  ],
  [
    'upper-case unicode escapes',
    jsonKey(line => line.replaceAll('/', '\\u002F').replaceAll('+', '\\u002B')),
    `{"k":"${MARK}"}`,
  ],
  [
    'end of key with escaped slashes',
    ESCAPED_KEY.split('\n').slice(1).join('\\n').replaceAll('/', '\\/'),
    MARK,
  ],
  [
    'escaped equals sign',
    `{"k":"${[pem('BEGIN'), ESCAPED_KEY_LINE, 'AAEC\\u003d\\u003d', pem('END')].join('\\n')}"}`,
    `{"k":"${MARK}"}`,
  ],
])('redacts a JSON key with %s', (_name, input, expected) => {
  expect(redactShellSecrets(input)).toBe(expected)
})

const ESCAPED_LINES = ESCAPED_KEY.split('\n')
const dockerLog = (lines: string[]) =>
  lines
    .map((line, i) =>
      JSON.stringify({
        log: `${line}\n`,
        stream: 'stdout',
        time: `2026-12-28T12:00:0${i}.000Z`,
      }),
    )
    .join('\n')

test.each([
  ['complete', ESCAPED_LINES],
  ['without BEGIN', ESCAPED_LINES.slice(1)],
  ['without END', ESCAPED_LINES.slice(0, -1)],
] as const)('redacts %s Docker records without changing nested metadata', (_, lines) => {
  const records = (redacted: boolean) => lines.map(line => JSON.stringify({
    tags: ['web', { note: 'quoted "]}', log: 'unrelated' }],
    log: redacted ? MARK : `${line}\n`,
    stream: 'stdout',
    attrs: { tag: 'web', meta: {} },
  })).join('\n')
  expect(redactShellSecrets(records(false))).toBe(records(true))
})

test.each([
  ['numbered records', (log: string, i: number) => `${String(i + 1).padStart(6)}\t${JSON.stringify({ log })}`],
  ['nested log field', (log: string) => JSON.stringify({ data: { log } })],
] as const)('redacts %s in either direction', (_, record) => {
  for (const lines of [ESCAPED_LINES.slice(1), ESCAPED_LINES.slice(0, -1)]) {
    const input = lines.map(record).join('\r\n')
    expect(redactShellSecrets(input)).toBe(lines.map((_, i) => record(MARK, i)).join('\r\n'))
  }
})

test.each([
  [
    'one JSON string per line (jq -R .)',
    ESCAPED_LINES.map(l => JSON.stringify(l)).join('\n'),
    ESCAPED_LINES.map(() => JSON.stringify(MARK)).join('\n'),
  ],
  [
    'one JSON string per line with escaped slashes',
    ESCAPED_LINES.map(l => JSON.stringify(l).replaceAll('/', '\\/')).join('\n'),
    ESCAPED_LINES.map(() => JSON.stringify(MARK)).join('\n'),
  ],
  [
    'Docker json-file log records',
    dockerLog(ESCAPED_LINES),
    ESCAPED_LINES.map((_, i) =>
      JSON.stringify({
        log: MARK,
        stream: 'stdout',
        time: `2026-12-28T12:00:0${i}.000Z`,
      }),
    ).join('\n'),
  ],
  [
    'compact JSON array of lines',
    JSON.stringify(ESCAPED_LINES),
    JSON.stringify(ESCAPED_LINES.map(() => MARK)),
  ],
  [
    'pretty JSON array of lines',
    JSON.stringify(ESCAPED_LINES, null, 2),
    JSON.stringify(ESCAPED_LINES.map(() => MARK), null, 2),
  ],
  [
    'key lines in separate JSON object fields',
    JSON.stringify(Object.fromEntries(ESCAPED_LINES.map((l, i) => [`l${i}`, l]))),
    JSON.stringify(Object.fromEntries(ESCAPED_LINES.map((_, i) => [`l${i}`, MARK]))),
  ],
  [
    'truncated numbered fields ending in a short line',
    JSON.stringify({ l0: pem('BEGIN'), l1: KEY_LINE, l2: KEY_LINE, l3: 'AAEC' }),
    JSON.stringify({ l0: MARK, l1: MARK, l2: MARK, l3: MARK }),
  ],
  [
    'truncated fields followed by unrelated metadata',
    JSON.stringify({ l0: pem('BEGIN'), l1: KEY_LINE, host: 'prod' }),
    JSON.stringify({ l0: MARK, l1: MARK, host: 'prod' }),
  ],
  [
    'short numbered line before metadata',
    JSON.stringify({
      l0: pem('BEGIN'), l1: KEY_LINE, l2: 'AbCdEf12',
      host: 'prod', BuildId: 'BuildPipelineRun123456789',
    }),
    JSON.stringify({
      l0: MARK, l1: MARK, l2: MARK,
      host: 'prod', BuildId: 'BuildPipelineRun123456789',
    }),
  ],
  [
    'consecutive short numbered lines without END',
    JSON.stringify({ l0: pem('BEGIN'), l1: KEY_LINE, l2: 'AAEC', l3: 'XY' }),
    JSON.stringify({ l0: MARK, l1: MARK, l2: MARK, l3: MARK }),
  ],
  [
    'short final line in alphabetically ordered fields',
    JSON.stringify({ a: pem('BEGIN'), b: KEY_LINE, c: KEY_LINE, d: 'AAEC' }),
    JSON.stringify({ a: MARK, b: MARK, c: MARK, d: MARK }),
  ],
  [
    'headless letters-only continuation in alphabetically ordered fields',
    JSON.stringify({ a: 'AbCdEfGhIjKlMnOpQr12', b: 'AbCdEfGhIjKlMnOpQrSt', c: pem('END') }),
    JSON.stringify({ a: MARK, b: MARK, c: MARK }),
  ],
  [
    'headless sibling key beside a nested marker',
    JSON.stringify({ outer: { log: pem('BEGIN') }, log: KEY_LINE, end: pem('END') }),
    JSON.stringify({ outer: { log: pem('BEGIN') }, log: MARK, end: MARK }),
  ],
  [
    'single-line Ed25519 key in separate JSON object fields without END',
    JSON.stringify({
      l0: pem('BEGIN'),
      l1: 'MC4CAQAwBQYDK2VwBCIEIBw5M2x1bW15LWVkMjU1MTkta2V5',
    }),
    JSON.stringify({ l0: MARK, l1: MARK }),
  ],
  [
    'encrypted RSA key with PEM headers and empty separator in separate JSON fields without END',
    JSON.stringify({
      l0: '-----BEGIN RSA PRIVATE KEY-----',
      l1: 'Proc-Type: 4,ENCRYPTED',
      l2: 'DEK-Info: AES-256-CBC,0123456789ABCDEF0123456789ABCDEF',
      l3: '',
      l4: 'ABCDEFGHIJKLMNOPQRSTUVWX',
      l5: KEY_LINE,
    }),
    JSON.stringify({
      l0: MARK,
      l1: MARK,
      l2: MARK,
      l3: MARK,
      l4: MARK,
      l5: MARK,
    }),
  ],
  [
    'separate JSON fields with letters-only continuation line after DER key start',
    JSON.stringify({
      l0: pem('BEGIN'),
      l1: 'MC4CAQAwBQYDK2VwBCIE',
      l2: 'AbCdEfGhIjKlMnOpQrSt',
      l3: pem('END'),
    }),
    JSON.stringify({ l0: MARK, l1: MARK, l2: MARK, l3: MARK }),
  ],
  [
    'headless separate fields ending with a letters-only continuation',
    JSON.stringify({
      BuildId: 'BuildPipelineRun123456789',
      l1: 'MC4CAQAwBQYDK2VwBCIE',
      l2: 'AbCdEfGhIjKlMnOpQrSt',
      l3: pem('END'),
    }),
    JSON.stringify({ BuildId: 'BuildPipelineRun123456789', l1: MARK, l2: MARK, l3: MARK }),
  ],
  [
    'key lines with PEM headers in JSON array',
    JSON.stringify([pem('BEGIN'), 'Proc-Type: 4,ENCRYPTED', 'DEK-Info: AES-256-CBC,AB12', '', KEY_LINE, 'AAEC', pem('END')]),
    JSON.stringify([MARK, MARK, MARK, MARK, MARK, MARK, MARK]),
  ],
  [
    'truncated JSON-lines key without END',
    ESCAPED_LINES.slice(0, 3).map(l => JSON.stringify(l)).join('\n'),
    ESCAPED_LINES.slice(0, 3).map(() => JSON.stringify(MARK)).join('\n'),
  ],
  [
    'headless JSON-lines key without BEGIN',
    ESCAPED_LINES.slice(1).map(l => JSON.stringify(l)).join('\n'),
    ESCAPED_LINES.slice(1).map(() => JSON.stringify(MARK)).join('\n'),
  ],
  [
    'headless Docker json-file key without BEGIN',
    dockerLog(ESCAPED_LINES.slice(1)),
    ESCAPED_LINES.slice(1)
      .map((_, i) =>
        JSON.stringify({
          log: MARK,
          stream: 'stdout',
          time: `2026-12-28T12:00:0${i}.000Z`,
        }),
      )
      .join('\n'),
  ],
  [
    'one JSON string per line (jq -R .) with CRLF line endings',
    ESCAPED_LINES.map(l => JSON.stringify(`${l}\r`)).join('\n'),
    ESCAPED_LINES.map(() => JSON.stringify(MARK)).join('\n'),
  ],
  [
    'Docker json-file log records with hex traceId and container metadata',
    ESCAPED_LINES.map((line, i) =>
      JSON.stringify({
        log: `${line}\n`,
        stream: 'stdout',
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        container: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        time: `2026-12-28T12:00:0${i}.000Z`,
      }),
    ).join('\n'),
    ESCAPED_LINES.map((_, i) =>
      JSON.stringify({
        log: MARK,
        stream: 'stdout',
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        container: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        time: `2026-12-28T12:00:0${i}.000Z`,
      }),
    ).join('\n'),
  ],
  [
    'headless Docker json-file key with hex traceId and container metadata',
    ESCAPED_LINES.slice(1)
      .map((line, i) =>
        JSON.stringify({
          log: `${line}\n`,
          stream: 'stdout',
          traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
          container: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
          time: `2026-12-28T12:00:0${i}.000Z`,
        }),
      )
      .join('\n'),
    ESCAPED_LINES.slice(1)
      .map((_, i) =>
        JSON.stringify({
          log: MARK,
          stream: 'stdout',
          traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
          container: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
          time: `2026-12-28T12:00:0${i}.000Z`,
        }),
      )
      .join('\n'),
  ],
])('redacts multi-string JSON key: %s', (_name, input, expected) => {
  expect(redactShellSecrets(input)).toBe(expected)
  expect(redactShellSecrets(expected)).toBe(expected)
})

test.each([
  [
    'header-like metadata after a build ID',
    JSON.stringify({ Match: pem('BEGIN'), BuildId: 'BuildPipelineRun123456789', note: 'Proc-Type: 4,ENCRYPTED' }),
  ],
  [
    'different parent fields across records',
    [{ data: { log: pem('BEGIN') } }, { other: { log: KEY_LINE } }, { data: { log: pem('END') } }]
      .map(value => JSON.stringify(value)).join('\n'),
  ],
  [
    'mixed build ID and letters-only author beside a marker',
    JSON.stringify({ Match: pem('BEGIN'), BuildId: 'BuildPipelineRun123456789', Author: 'JohnMichaelFitzgerald' }),
  ],
  [
    'mixed build ID and letters-only author before END',
    JSON.stringify({ BuildId: 'BuildPipelineRun123456789', Author: 'JohnMichaelFitzgerald', Match: pem('END') }),
  ],
  [
    'two build identifiers beside a marker',
    JSON.stringify({ Match: pem('BEGIN'), BuildId: 'BuildPipelineRun123456789', JobId: 'ProductionBuildRun123456789' }),
  ],
  [
    'rule name starting with MC',
    JSON.stringify({ Match: pem('BEGIN'), Rule: 'MCPServerPrivateKeyRule' }),
  ],
  [
    'component name starting with MI before END',
    JSON.stringify({ Component: 'MICROSERVICECONFIGURATION', Match: pem('END') }),
  ],
  [
    'same field outside a nested BEGIN',
    JSON.stringify({ outer: { log: pem('BEGIN') }, log: KEY_LINE }),
  ],
  [
    'same field outside a nested END',
    JSON.stringify({ log: KEY_LINE, outer: { log: pem('END') } }),
  ],
  [
    'strings in separate nested arrays',
    JSON.stringify([[pem('BEGIN')], [KEY_LINE], [pem('END')]]),
  ],
  [
    'adjacent source literals without JSON separators',
    `["${pem('BEGIN')}" "${KEY_LINE}" "${pem('END')}"]`,
  ],
  [
    'secret scanner report with commit SHA and author',
    `{"Match":"${pem('BEGIN')}","Secret":"REDACTED","File":"k.pem","Commit":"da39a3ee5e6b4b0d3255bfef95601890afd80709","Author":"dev"}`,
  ],
  [
    'object with lone marker directly followed by a commit SHA',
    `{"Match":"${pem('BEGIN')}","Commit":"da39a3ee5e6b4b0d3255bfef95601890afd80709","Author":"dev"}`,
  ],
  [
    'object with hex commit SHA before a lone END marker',
    `{"Commit":"da39a3ee5e6b4b0d3255bfef95601890afd80709","Match":"${pem('END')}"}`,
  ],
])('leaves non-key JSON unchanged: %s', (_name, input) => {
  expect(redactShellSecrets(input)).toBe(input)
})

test('counts an escape as one character of key text', () => {
  // 5 characters of text, but 20 characters wide when escaped.
  const text = `{"k":"${pem('BEGIN')}\\n\\u002f\\u002f\\u002fab"}`
  expect(redactShellSecrets(text)).toBe(text)
})

// The backslash ends the prefix, so "\/" and "\u002f" are not escapes here.
test.each(['/', 'u002f'])('redacts a key with prefix "C:\\" and text starting with "%s"', first => {
  const prefix = 'C:\\'
  const line = `${prefix}${first}${KEY_LINE}`
  expect(redactShellSecrets(`${prefix}${pem('BEGIN')}\n${line}`)).toBe(`${prefix}${MARK}`)
  expect(redactShellSecrets(`before\n${line}\n${prefix}${pem('END')}`)).toBe(`before\n${MARK}`)
})

test('trims only the text next to a cut', () => {
  expect(redactShellOutput('one\ntwo\nthr', 'end')).toBe('one\ntwo\n')
  expect(redactShellOutput('ne\ntwo\nthree', 'start')).toBe('two\nthree')
  const oneLine = 'x'.repeat(30_000)
  expect(redactShellOutput(oneLine, 'end')).toHaveLength(30_000 - 1024)
  expect(redactShellOutput(oneLine, 'start')).toHaveLength(30_000 - 1024)
  expect(redactShellOutput(`a\n${oneLine}`, 'end').length).toBeGreaterThan(28_000)
})

test.each([
  ['spaces', ' '],
  ['name characters', 'A_'],
  ['key headers', `${pem('BEGIN')}\n`],
  ['JSON key headers', `"${pem('BEGIN')}"\n`],
  ['JSON key header property names', `"${pem('BEGIN')}":1,`],
  ['JSON key header value followed by property-name markers', `{"a":"${pem('BEGIN')}","${pem('BEGIN')}":1}`],
  ['Docker JSON key headers', `{"log":"${pem('BEGIN')}\\n","stream":"stdout"}\n`],
  ['URL prefixes', 'https://a:'],
  ['key ends', `${pem('END')}\n`],
  ['JSON key ends', `"${pem('END')}"\n`],
  ['JSON key end property names', `"${pem('END')}":1,`],
  ['key ends on one line', pem('END')],
  ['key lines', `${KEY_LINE}\n`],
  ['file prefixes', 'a-'],
  ['numbered lines', '1-a:'],
  ['open references', 'API_KEY=${'],
  ['URL passwords', 'a://b:c@'],
  ['"@" characters', '@'],
])('stays fast on long runs of %s', (_name, unit) => {
  const input = unit.repeat(100_000 / unit.length)
  const start = performance.now()
  redactShellSecrets(input)
  // Takes a few milliseconds; quadratic matching takes many seconds.
  expect(performance.now() - start).toBeLessThan(2_000)
})
