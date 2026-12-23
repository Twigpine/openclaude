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
  redactedShellTail,
  redactShellOutputFile,
  redactShellSecrets,
  SHELL_REDACTION_MARKER as MARK,
} from '../shellOutputRedaction.js'

// Keep these tests independent of the developer's own redactShellSecrets value.
const realSettings = (await import(
  `../settings/settings.js?redactionReal=${Date.now()}-${Math.random()}`
)) as typeof import('../settings/settings.js')
beforeEach(() => {
  mock.module('../settings/settings.js', () => ({
    ...realSettings,
    getSettingsForSource: () => null,
  }))
})
afterEach(() => {
  mock.module('../settings/settings.js', () => realSettings)
})

// Assembled at runtime so secret scanners do not flag this file.
const GITHUB_TOKEN = ['ghp', 'a1B2c3D4e5F6'.repeat(3)].join('_')
const pem = (word: string) => `-----${word} OPENSSH PRIVATE KEY-----`
const KEY_LINE = 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB'
const KEY = [pem('BEGIN'), KEY_LINE, KEY_LINE, 'AAEC', pem('END')].join('\n')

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
  ['.env line', 'A=1\nDB_PASSWORD=hunter2hunter2\nB=2', `A=1\nDB_PASSWORD=${MARK}\nB=2`],
  ['CRLF .env line', 'API_KEY=abcdef123456\r\nB=2', `API_KEY=${MARK}\r\nB=2`],
  ['quoted value', "JWT_SECRET='correct horse battery'", `JWT_SECRET=${MARK}`],
  ['export', 'export SESSION_TOKEN="abcdef123456"', `export SESSION_TOKEN=${MARK}`],
  ['grep prefix', '.env:3:API_KEY=abcdef123456', `.env:3:API_KEY=${MARK}`],
  ['cat -n prefix', '     3\tAPI_KEY=abcdef123456', `     3\tAPI_KEY=${MARK}`],
  ['aws credentials', 'aws_secret_access_key = abc/def+123456', `aws_secret_access_key = ${MARK}`],
  ['npmrc', '//registry.npmjs.org/:_authToken=abcdef123456', `//registry.npmjs.org/:_authToken=${MARK}`],
  ['URL password', 'DATABASE_URL=postgres://app:s3cr3tpass@db.internal/x', `DATABASE_URL=postgres://app:${MARK}@db.internal/x`],
  ['URL password with "@"', 'postgres://app:firstpart@secondpart@db.internal/x', `postgres://app:${MARK}@db.internal/x`],
  ['URL password with ":"', 'postgres://app:first:secondpart@db.internal/x', `postgres://app:${MARK}@db.internal/x`],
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
  ['code', "const API_KEY = 'abcdef123456'\nTOKEN=get_token('production')"],
  ['non-secret name', 'MAX_TOKENS=1234567890\nAWS_ACCESS_KEY_ID_FILE=abcdefghijk'],
  ['token file path', 'GITHUB_TOKEN=/run/secrets/github_token'],
  ['local database', 'postgres://postgres:postgres@localhost:5432/dev'],
  ['public certificate', `-----BEGIN CERTIFICATE-----\n${KEY_LINE}\n-----END CERTIFICATE-----`],
  ['code between key markers', `if (s.includes('${pem('BEGIN')}')) {\n${'  doSomethingUseful()\n'.repeat(8)}}\ns.includes('${pem('END')}')`],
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

test.each([
  ['spaces', ' '],
  ['name characters', 'A_'],
  ['key headers', `${pem('BEGIN')}\n`],
  ['URL prefixes', 'https://a:'],
])('stays fast on long runs of %s', (_name, unit) => {
  const input = unit.repeat(100_000 / unit.length)
  const start = performance.now()
  redactShellSecrets(input)
  // Takes a few milliseconds; quadratic matching takes many seconds.
  expect(performance.now() - start).toBeLessThan(2_000)
})
