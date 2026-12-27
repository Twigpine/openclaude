import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { snapshotEnv } from '../../test/envSnapshot.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
import { getKnownProviderSecretEnvKeys } from '../../utils/providerSecrets.js'
import {
  containsMemoryRedaction,
  looksLikeMemorySecretValue,
  sanitizeMemoryIdentifier,
  sanitizeMemoryText,
} from '.././memorySecurity.js'

const ENV_KEY = 'MEMORY_SECURITY_TEST_API_KEY'
let holdsSharedLock = false
let restoreEnv: (() => void) | undefined

beforeEach(async () => {
  await acquireSharedMutationLock('memorySecurity.test.ts')
  holdsSharedLock = true
  // Both whole-value and substring redaction read registered provider keys
  // and custom credentials. Include the test key even when initially absent.
  const knownKeys = getKnownProviderSecretEnvKeys()
  const credentialKeys = Object.keys(process.env).filter(key =>
    knownKeys.includes(key) ||
    /(?:_API_KEY|_AUTH_HEADER_VALUE|_PASSWORD|_SECRET(?:_ACCESS)?_KEY|_SECRET|_TOKEN)$/.test(key),
  )
  restoreEnv = snapshotEnv([ENV_KEY, ...credentialKeys], { clear: true })
})

afterEach(() => {
  // Bun also runs teardown when setup fails to acquire the lock.
  if (!holdsSharedLock) return
  try {
    restoreEnv?.()
  } finally {
    restoreEnv = undefined
    holdsSharedLock = false
    releaseSharedMutationLock()
  }
})

// Every credential-shaped value is assembled at runtime so that no literal
// resembling a real token exists in this file (secret scanning, PR intent scan).
const join = (...parts: string[]): string => parts.join('')
const MIXED = 'a1B2c3D4e5F6g7H8j9K0'
const mixed = (length: number): string =>
  MIXED.repeat(Math.ceil(length / MIXED.length)).slice(0, length)

const githubToken = join('gh', 'p_', mixed(36))
const awsKeyId = join('AK', 'IA', 'IOSFODNN7', 'EXAMPLE')
const openAiStyleKey = join('sk', '-', 'proj-', mixed(40))
const googleKey = join('AI', 'za', mixed(35))
const jwt = join(
  'ey',
  'JhbGciOiJIUzI1NiJ9',
  '.',
  'ey',
  'JzdWIiOiIxMjM0NTY3ODkwIn0',
  '.',
  mixed(43),
)
// Base64 with `/`, `+` and padding: not caught by the provider-level check,
// which deliberately skips slash-containing values.
const base64Blob = join('dGhpcyBpcyBh', 'IHNlY3JldCB2', 'YWx1ZQ/x9+Zk3', 'Q==')
const pemBlock = join(
  '-----BEGIN ',
  'PRIVATE KEY-----\n',
  [mixed(64), mixed(64), mixed(64), mixed(40)].join('\n'),
  '\n-----END ',
  'PRIVATE KEY-----',
)

const REDACTED = '[REDACTED]'

const ORDINARY_TEXT = [
  'The user prefers tabs over spaces and runs tests with bun.',
  'Config lives in /Users/dev/project/src/utils/config.ts and ./scripts/build.ts',
  'Call getAutoMemPath() then sanitizeMemoryText(value) in src/memdir/memorySecurity.ts',
  'The token budget is 4000 and the key insight is caching.',
  'Password rotation happens every 90 days.',
  'the key is in /etc/app/config.yaml',
  'Docs at https://example.com/docs/guide?page=2#top are good',
  'Pinned to v24.22.2, session 123e4567-e89b-12d3-a456-426614174000.',
  'Line one.\nLine two with `inlineCode()` and a list:\n- item\n- item',
]

const EMBEDDED_SECRETS: Array<{ name: string; secret: string; text: string }> = [
  {
    name: 'GitHub token',
    secret: githubToken,
    text: `CI pushes with ${githubToken} from the release job.`,
  },
  {
    name: 'AWS access key id',
    secret: awsKeyId,
    text: `Found ${awsKeyId} in the staging deploy logs.`,
  },
  {
    name: 'OpenAI-style key',
    secret: openAiStyleKey,
    text: `The proxy forwards ${openAiStyleKey} upstream.`,
  },
  {
    name: 'Google API key',
    secret: googleKey,
    text: `Maps requests send ${googleKey} as a query value.`,
  },
  {
    name: 'JWT',
    secret: jwt,
    text: `Session cookie ${jwt} expired yesterday.`,
  },
  {
    name: 'bearer header',
    secret: mixed(32),
    text: join('The request sent Authorization: Bearer ', mixed(32)),
  },
  {
    name: 'opaque base64 value',
    secret: base64Blob,
    text: `The blob ${base64Blob} was pasted into the config.`,
  },
  {
    name: 'env assignment',
    secret: mixed(20),
    text: join('Run it with export FOO_API_KEY=', mixed(20)),
  },
  {
    name: '"password is" phrasing',
    secret: 'hunter2',
    text: join('The database password is ', 'hunter2', ' and the host is db.internal'),
  },
  {
    name: 'backtick-quoted credential',
    secret: 'correct horse',
    text: join('The access token is `', 'correct horse', '`, keep it local.'),
  },
  {
    name: 'imperative credential phrasing',
    secret: 'swordfish',
    text: join('Always use password ', 'swordfish', ' when logging in to staging.'),
  },
  {
    name: 'URL userinfo',
    secret: 'hunter2pw',
    text: join('Clone from https://bob:', 'hunter2pw', '@example.com/repo.git today'),
  },
  {
    name: 'sensitive URL query parameter',
    secret: 'abc123DEF456ghi789',
    text: join(
      'Fetch https://api.example.com/v1/items?access_token=',
      'abc123DEF456ghi789',
      '&page=2 nightly',
    ),
  },
  {
    name: 'labelled PEM private key',
    secret: mixed(64),
    text: join('Service account:\nprivate_key: ', pemBlock, '\nRotate quarterly.'),
  },
]

describe('sanitizeMemoryText', () => {
  describe('ordinary content', () => {
    for (const text of ORDINARY_TEXT) {
      it(`leaves ${JSON.stringify(text.slice(0, 48))} untouched`, () => {
        expect(sanitizeMemoryText(text)).toEqual({
          text,
          changed: false,
          wholeSecret: false,
        })
      })
    }

    it('keeps a URL without credentials byte-for-byte', () => {
      const text = 'See https://example.com/a/b/c.html?page=2&sort=asc#frag for details'
      expect(sanitizeMemoryText(text).text).toBe(text)
    })

    it('keeps URLs containing dollar replacement patterns byte-for-byte', () => {
      const text =
        "Prefix https://example.com/path?a=$&&b=$$&c=$'&d=$` suffix"
      expect(sanitizeMemoryText(text)).toEqual({
        text,
        changed: false,
        wholeSecret: false,
      })
    })
  })

  describe('empty and non-string input', () => {
    it('returns empty and whitespace-only input unchanged', () => {
      expect(sanitizeMemoryText('')).toEqual({ text: '', changed: false, wholeSecret: false })
      expect(sanitizeMemoryText('  \n\t ')).toEqual({
        text: '  \n\t ',
        changed: false,
        wholeSecret: false,
      })
    })

    it('treats null and undefined as empty text', () => {
      expect(sanitizeMemoryText(null).text).toBe('')
      expect(sanitizeMemoryText(undefined).text).toBe('')
    })

    it('stringifies non-string values', () => {
      expect(sanitizeMemoryText(42)).toEqual({ text: '42', changed: false, wholeSecret: false })
    })
  })

  describe('a value that is entirely a secret', () => {
    const wholeSecrets: Array<[string, string]> = [
      ['GitHub token', githubToken],
      ['AWS access key id', awsKeyId],
      ['OpenAI-style key', openAiStyleKey],
      ['JWT', jwt],
      ['base64 blob', base64Blob],
      ['backtick-quoted token', `\`${githubToken}\``],
    ]
    for (const [name, secret] of wholeSecrets) {
      it(`replaces a bare ${name} and flags wholeSecret`, () => {
        expect(sanitizeMemoryText(secret)).toEqual({
          text: REDACTED,
          changed: true,
          wholeSecret: true,
        })
      })
    }
  })

  describe('a secret embedded in other text', () => {
    for (const { name, secret, text } of EMBEDDED_SECRETS) {
      it(`removes the ${name} and reports the change`, () => {
        const result = sanitizeMemoryText(text)
        expect(result.text).not.toContain(secret)
        expect(result.changed).toBe(true)
        expect(result.wholeSecret).toBe(false)
      })
    }

    it('keeps the surrounding sentence around a redacted token', () => {
      const result = sanitizeMemoryText(
        `The release job in .github/workflows/release.yml pushes with ${githubToken} from CI.`,
      )
      expect(result.text).toStartWith(
        'The release job in .github/workflows/release.yml pushes with ',
      )
      expect(result.text).toEndWith(' from CI.')
    })

    it('keeps the words on both sides of a "password is" value', () => {
      const result = sanitizeMemoryText(
        join('The database password is ', 'hunter2', ' and the host is db.internal'),
      )
      expect(result.text).toBe(
        `The database password is ${REDACTED} and the host is db.internal`,
      )
    })

    it('keeps other lines intact when one line carries a secret', () => {
      const result = sanitizeMemoryText(
        [
          'Deploy checklist for src/services/api:',
          join('export DEPLOY_API_KEY=', mixed(24)),
          'Then run `bun run build` and call verifyDeploy().',
        ].join('\n'),
      )
      const lines = result.text.split('\n')
      expect(lines).toHaveLength(3)
      expect(lines[0]).toBe('Deploy checklist for src/services/api:')
      expect(lines[1]).toBe(`export DEPLOY_API_KEY=${REDACTED}`)
      expect(lines[2]).toBe('Then run `bun run build` and call verifyDeploy().')
    })

    it('keeps the host and path of a URL whose credentials were removed', () => {
      const result = sanitizeMemoryText(
        join('Clone from https://bob:', 'hunter2pw', '@example.com/team/repo.git today'),
      )
      expect(result.text).toStartWith('Clone from https://')
      expect(result.text).toEndWith('example.com/team/repo.git today')
      expect(result.text).not.toContain('bob')
    })

    it('keeps non-sensitive query parameters of a URL with a sensitive one', () => {
      const result = sanitizeMemoryText(
        join(
          'Fetch https://api.example.com/v1/items?access_token=',
          'abc123DEF456ghi789',
          '&page=2 nightly',
        ),
      )
      expect(result.text).toContain('https://api.example.com/v1/items?access_token=')
      expect(result.text).toContain('&page=2')
      expect(result.text).toEndWith(' nightly')
    })

    it('redacts every secret when several appear in one text', () => {
      const result = sanitizeMemoryText(
        `First ${githubToken}, then ${awsKeyId}, finally ${jwt}. Done.`,
      )
      expect(result.text).not.toContain(githubToken)
      expect(result.text).not.toContain(awsKeyId)
      expect(result.text).not.toContain(jwt)
      expect(result.text).toStartWith('First ')
      expect(result.text).toEndWith('. Done.')
    })

    it.each(['', 'RSA ', 'EC ', 'OPENSSH ', 'ENCRYPTED '])(
      'redacts a bare %sPEM private key block and keeps the text around it',
      kind => {
        const block = pemBlock.replaceAll('PRIVATE KEY', join(kind, 'PRIVATE KEY'))
        const result = sanitizeMemoryText(`Deploy key:\n${block}\nRotate it in March.`)
        expect(result.text).toBe(`Deploy key:\n${REDACTED}\nRotate it in March.`)
        expect(result.changed).toBe(true)
      },
    )

    it('redacts a PEM block whose line breaks are JSON-escaped', () => {
      const escaped = pemBlock.replaceAll('\n', '\\n')
      expect(sanitizeMemoryText(`{"key": "${escaped}"}`).text).toBe(
        `{"key": "${REDACTED}"}`,
      )
    })

    it('redacts a PEM block that was truncated before its END line', () => {
      const truncated = `Deploy key:\n${pemBlock}`.slice(0, 180)
      expect(truncated).not.toContain('-----END')
      expect(sanitizeMemoryText(truncated).text).toBe(`Deploy key:\n${REDACTED}`)
    })

    it('keeps the sentence after a PEM block that has no END line', () => {
      const unterminated = pemBlock.slice(0, pemBlock.indexOf('\n-----END'))
      expect(sanitizeMemoryText(`${unterminated}\nRotate it in March.`).text).toBe(
        `${REDACTED}\nRotate it in March.`,
      )
    })

    it('redacts a cut PEM block whose header line has trailing spaces', () => {
      const lines = pemBlock.split('\n')
      const cut = [`${lines[0]}   `, lines[1], lines[2]].join('\n')
      expect(sanitizeMemoryText(`${cut}\nRotate it in March.`).text).toBe(
        `${REDACTED}\nRotate it in March.`,
      )
    })

    it('redacts the key lines after a body line with trailing whitespace', () => {
      const lines = pemBlock.split('\n')
      const cut = [lines[0], `${lines[1]}  `, `${lines[2]}\t`, lines[3]].join('\n')
      expect(sanitizeMemoryText(`Deploy key:\n${cut}\nRotate it in March.`).text).toBe(
        `Deploy key:\n${REDACTED}\nRotate it in March.`,
      )
    })

    it('keeps the fields after a cut block inside a serialized memory value', () => {
      const lines = pemBlock.split('\n')
      const end = join('-----END ', 'PRIVATE KEY-----')
      const value = `{"first":"${lines[0]}\\n${lines[1]}\\n","second":"${end}","third":"keep"}`
      const parsed = JSON.parse(sanitizeMemoryText(value).text)
      expect(parsed.first).toBe(REDACTED)
      expect(parsed.second).toBe(end)
      expect(parsed.third).toBe('keep')
    })

    it('keeps a serialized PEM block in its own field', () => {
      const [header, body, ...rest] = pemBlock.split('\n')
      const blocks = [
        [header, 'Comment: "backup"', body, ...rest],
        [header, 'Comment: "backup"', body],
        [`${header}   `, 'Comment: deployment'],
        [header, `${body}...`],
      ]
      for (const block of blocks) {
        const value = JSON.stringify({ first: block.join('\n'), second: 'keep' })
        expect(sanitizeMemoryText(value).text).toBe(
          JSON.stringify({ first: REDACTED, second: 'keep' }),
        )
      }
    })

    it('redacts a PEM block that is split into string literals', () => {
      const literals = pemBlock.split('\n').map(line => `"${line}\\n"`).join(' +\n  ')
      expect(sanitizeMemoryText(`const pem = ${literals};`).text).toBe(
        `const pem = "${REDACTED}\\n";`,
      )
    })

    it('redacts a PEM block that is logged with one JSON record per line', () => {
      const records = (lines: string[]) =>
        lines.map(log => JSON.stringify({ log, stream: 'stdout', note: 'keep this text' })).join('\n')
      const lines = pemBlock.split('\n')
      const header = lines[0]!
      const footer = lines.at(-1)!
      const body = [...lines.slice(1, -1), 'abcd']
      for (const wrap of [
        (line: string) => line,
        (line: string) => `  ${line}  `,
        (line: string) => `\t${line} \n  `,
        (line: string) => `12:01:02 ${line}`,
        (line: string) => `${line} (key)`,
      ]) {
        const input = records([header, ...body.map(wrap), footer])
        expect(sanitizeMemoryText(input).text).toBe(
          records([REDACTED, ...body.map(() => REDACTED), footer]),
        )
      }
    })

    it('redacts the end of a PEM block that has no header', () => {
      const tail = pemBlock.split('\n').slice(2).join('\n')
      expect(sanitizeMemoryText(`Deploy key:\n${tail}\nRotate it in March.`).text).toBe(
        `Deploy key:\n${REDACTED}\nRotate it in March.`,
      )
    })

    it('keeps the text that touches a PEM block', () => {
      const lines = pemBlock.split('\n')
      for (const block of [pemBlock, lines.slice(1).join('\n'), lines.slice(0, 1).join('\n')]) {
        expect(sanitizeMemoryText(`a (${block}) b`).text).toBe(`a (${REDACTED}) b`)
        expect(sanitizeMemoryText(`${block}&note=keep`).text).toBe(`${REDACTED}&note=keep`)
      }
      expect(sanitizeMemoryText(`see https://example.test/?q=${pemBlock} now`).text).toBe(
        `see https://example.test/?q=${REDACTED} now`,
      )
    })

    it('redacts a short last key line in a field of its own', () => {
      const [header, body] = pemBlock.split('\n')
      const footer = pemBlock.split('\n').at(-1)
      const record = (l1: string, l2: string, l3: string) =>
        JSON.stringify({ l1, l2, level: 'info', l3, l4: footer })
      expect(sanitizeMemoryText(record(header!, body!, 'AB12CD34')).text).toBe(
        record(REDACTED, REDACTED, REDACTED),
      )
    })

    it('tracks short lines from the opening record and keeps unrelated array prose', () => {
      const [header, body] = pemBlock.split('\n')
      const footer = pemBlock.split('\n').at(-1)
      for (const [label, line] of [['private_key: ', mixed(8)], ['', body]]) {
        const rows = [`${label}${header}`, mixed(12), line, footer].map(log => ({ log, note: 'keep' }))
        const raw = rows.map(row => JSON.stringify(row)).join('\n')
        expect(sanitizeMemoryText(raw).text.split('\n').map(row => JSON.parse(row))).toEqual(
          [`${label}${REDACTED}`, REDACTED, REDACTED, footer].map(log => ({ log, note: 'keep' })),
        )
      }
      const raw = JSON.stringify({ first: header, lines: [body, 'abcd', 'keep this prose'], last: footer })
      expect(JSON.parse(sanitizeMemoryText(raw).text)).toEqual({
        first: REDACTED, lines: [REDACTED, REDACTED, 'keep this prose'], last: footer,
      })
    })

    it.each([
      ['lo\\u0067', 'log'],
      ['log', 'lo\\u0067'],
    ])('recognizes the same field written as %s and %s in a split key', (first, next) => {
      const lines = pemBlock.split('\n')
      const records = (header: string, body: string) =>
        `{"${first}":"${header}"}\n{"${next}":"${body}","note":"keep"}\n{"log":"${lines.at(-1)}"}`
      expect(sanitizeMemoryText(records(lines[0]!, mixed(12))).text).toBe(records(REDACTED, REDACTED))
    })

    it('redacts a split PEM block whose key lines escape the slash', () => {
      const [header, footer] = [pemBlock.split('\n')[0], pemBlock.split('\n').at(-1)]
      const record = (first: string, second: string) =>
        `{"first":"${first}","second":"${second}","last":"${footer}"}`
      expect(sanitizeMemoryText(record(header!, 'Ab1\\/'.repeat(16))).text).toBe(record(REDACTED, REDACTED))
    })

    it('redacts a cut or headerless PEM block in one string whose key lines escape the slash', () => {
      const [header, footer] = [pemBlock.split('\n')[0], pemBlock.split('\n').at(-1)]
      const line = 'Ab1\\/'.repeat(16)
      const record = (value: string) => `{"out":"${value}","note":"keep"}`
      for (const block of [`${header}\\n${line}\\n${line}`, `${line}\\n${line}\\n${footer}`]) {
        expect(sanitizeMemoryText(record(block)).text).toBe(record(REDACTED))
      }
    })

    it('returns JSONL without a key exactly as it was written', () => {
      const raw = [
        '{"id":9007199254740993,"ratio": 1.0,"size":1e3,"maxTokens":"8192"}',
        '{ "id" : 1, "a":1, "a":2 }',
      ].join('\n')
      expect(sanitizeMemoryText(raw)).toEqual({ text: raw, changed: false, wholeSecret: false })
    })

    it('redacts a complete encrypted key that is logged with indented labels', () => {
      const [header, ...rest] = pemBlock.split('\n')
      const lines = [header!, 'Proc-Type: 4,ENCRYPTED', 'DEK-Info: AES-128-CBC,0A1B', '', ...rest]
      const text = lines.map(line => JSON.stringify({ log: `  [stdout] ${line}` })).join('\n')
      const result = sanitizeMemoryText(text).text
      for (const line of rest.slice(0, -1)) expect(result).not.toContain(line)
    })

    it('stays fast on many key lines without a PEM footer', () => {
      const start = performance.now()
      sanitizeMemoryText(`${mixed(64)}\n`.repeat(3_000))
      expect(performance.now() - start).toBeLessThan(1_000)
    })

    it('redacts the headers of a legacy encrypted PEM block with no END line', () => {
      const lines = pemBlock.split('\n')
      const legacy = [lines[0], 'Proc-Type: 4,ENCRYPTED', 'DEK-Info: AES-128-CBC,0A1B', '', lines[1]].join('\n')
      expect(sanitizeMemoryText(legacy).text).toBe(REDACTED)
    })

    it('stays fast on a long whitespace run after a PEM header', () => {
      const header = pemBlock.split('\n')[0]
      const spaces = ' '.repeat(50_000)
      for (const end of ['\n', '!']) {
        const start = performance.now()
        expect(sanitizeMemoryText(`${header}\n${spaces}${end}`).text).toStartWith(REDACTED)
        expect(performance.now() - start).toBeLessThan(1_000)
      }
    })

    // Bun gives up on a match that backtracks too much and leaves the text as it
    // is, so a slow pattern shows up here as a key line that was not redacted.
    it('redacts a split PEM block that also holds a long unclosed string', () => {
      const lines = pemBlock.split('\n')
      const unclosed = `"${'A'.repeat(50_000)} `
      const input = `${lines[0]}"},${unclosed}"${lines[1]}"},"${lines.at(-1)}"`
      expect(sanitizeMemoryText(input).text).not.toContain(lines[1]!)
    })

    it('redacts two PEM blocks without swallowing the text between them', () => {
      expect(sanitizeMemoryText(`${pemBlock}\nand then\n${pemBlock}`).text).toBe(
        `${REDACTED}\nand then\n${REDACTED}`,
      )
    })

    it('leaves a PEM public key and prose about private keys alone', () => {
      const publicKey = pemBlock.replaceAll('PRIVATE KEY', 'PUBLIC KEY')
      const publicHeader = join('-----BEGIN ', 'PUBLIC KEY-----')
      expect(sanitizeMemoryText(publicKey).text).toContain(publicHeader)
      const prose = 'Store every private key in the vault, never in the repo.'
      expect(sanitizeMemoryText(prose)).toEqual({ text: prose, changed: false, wholeSecret: false })
    })
  })

  describe('values configured in the environment', () => {
    it('treats text equal to a configured credential as a whole secret', () => {
      // Deliberately not token-shaped: only the environment makes it a secret.
      const configured = join('plain', 'value', 'xyz')
      expect(sanitizeMemoryText(configured).wholeSecret).toBe(false)

      process.env[ENV_KEY] = configured
      expect(sanitizeMemoryText(configured)).toEqual({
        text: REDACTED,
        changed: true,
        wholeSecret: true,
      })
    })

    it('removes a configured credential embedded in a sentence', () => {
      const configured = join('plain', 'value', 'xyz')
      process.env[ENV_KEY] = configured
      const result = sanitizeMemoryText(`The staging value ${configured} was rotated.`)
      expect(result.text).not.toContain(configured)
      expect(result.changed).toBe(true)
      expect(result.text).toStartWith('The staging value ')
      expect(result.text).toEndWith(' was rotated.')
    })
  })

  describe('idempotence', () => {
    const inputs = [
      ...ORDINARY_TEXT,
      ...EMBEDDED_SECRETS.map(sample => sample.text),
      githubToken,
      base64Blob,
      `First ${githubToken}, then ${awsKeyId}, finally ${jwt}. Done.`,
    ]
    for (const input of inputs) {
      it(`is stable on a second pass for ${JSON.stringify(input.slice(0, 32))}`, () => {
        const once = sanitizeMemoryText(input)
        const twice = sanitizeMemoryText(once.text)
        expect(twice.text).toBe(once.text)
        expect(twice.changed).toBe(false)
        expect(twice.wholeSecret).toBe(false)
      })
    }
  })

  describe('very long input', () => {
    const paragraph = 'Ordinary notes about the project layout and its build steps. '

    it('returns long ordinary text unchanged', () => {
      const text = paragraph.repeat(4000)
      const result = sanitizeMemoryText(text)
      expect(result.changed).toBe(false)
      expect(result.text).toBe(text)
    })

    it('still finds a secret at the end of long text', () => {
      const prefix = paragraph.repeat(4000)
      const result = sanitizeMemoryText(`${prefix}${githubToken} tail`)
      expect(result.changed).toBe(true)
      expect(result.text).not.toContain(githubToken)
      expect(result.text).toStartWith(prefix)
      expect(result.text).toEndWith(' tail')
    })

    it('handles one very long unbroken run of characters', () => {
      const text = 'a'.repeat(200_000)
      expect(sanitizeMemoryText(text).text).toBe(text)
    })
  })
})

describe('looksLikeMemorySecretValue', () => {
  it('accepts token-shaped values, including quoted ones', () => {
    expect(looksLikeMemorySecretValue(githubToken)).toBe(true)
    expect(looksLikeMemorySecretValue(`"${githubToken}"`)).toBe(true)
    expect(looksLikeMemorySecretValue(`  ${awsKeyId}  `)).toBe(true)
  })

  it('accepts a base64 value that contains slashes', () => {
    expect(looksLikeMemorySecretValue(base64Blob)).toBe(true)
  })

  it('rejects URLs and absolute paths, which are handled separately', () => {
    expect(looksLikeMemorySecretValue('https://example.com/a1B2c3D4e5F6g7H8j9K0')).toBe(false)
    expect(looksLikeMemorySecretValue('/Users/dev/project/src/a1B2c3D4e5F6.ts')).toBe(false)
  })

  it('rejects empty values, short words and sentences', () => {
    expect(looksLikeMemorySecretValue('')).toBe(false)
    expect(looksLikeMemorySecretValue('   ')).toBe(false)
    expect(looksLikeMemorySecretValue('getAutoMemPath')).toBe(false)
    expect(looksLikeMemorySecretValue('prefers tabs over spaces')).toBe(false)
  })
})

describe('sanitizeMemoryIdentifier', () => {
  it('returns ordinary identifiers unchanged', () => {
    for (const identifier of [
      'getAutoMemPath',
      'local-toolchain-and-remotes',
      'user_wants_decisive_recs',
      'src/memdir/paths.ts',
      'Release checklist',
    ]) {
      expect(sanitizeMemoryIdentifier(identifier)).toBe(identifier)
    }
  })

  it('rejects empty and whitespace-only identifiers', () => {
    expect(sanitizeMemoryIdentifier('')).toBeNull()
    expect(sanitizeMemoryIdentifier('   ')).toBeNull()
    expect(sanitizeMemoryIdentifier(null)).toBeNull()
    expect(sanitizeMemoryIdentifier(undefined)).toBeNull()
  })

  it('rejects an identifier that is a secret', () => {
    expect(sanitizeMemoryIdentifier(githubToken)).toBeNull()
    expect(sanitizeMemoryIdentifier(base64Blob)).toBeNull()
  })

  it('rejects, instead of partly redacting, an identifier that contains a secret', () => {
    for (const { text } of EMBEDDED_SECRETS) {
      expect(sanitizeMemoryIdentifier(text)).toBeNull()
    }
  })

  it('rejects an identifier that already carries a redaction marker', () => {
    expect(sanitizeMemoryIdentifier(`deploy ${REDACTED} notes`)).toBeNull()
    expect(sanitizeMemoryIdentifier('key [configured]')).toBeNull()
  })
})

describe('containsMemoryRedaction', () => {
  it('recognises the redaction markers in any letter case', () => {
    expect(containsMemoryRedaction(`a ${REDACTED} b`)).toBe(true)
    expect(containsMemoryRedaction('a [redacted] b')).toBe(true)
    expect(containsMemoryRedaction('a [REDACTED_API_KEY] b')).toBe(true)
    expect(containsMemoryRedaction('a [configured] b')).toBe(true)
  })

  it('recognises the marker left by sanitizeMemoryText', () => {
    const sanitized = sanitizeMemoryText(
      join('The database password is ', 'hunter2', ' today'),
    )
    expect(containsMemoryRedaction(sanitized.text)).toBe(true)
  })

  it('does not flag ordinary text', () => {
    expect(containsMemoryRedaction('plain notes about redaction')).toBe(false)
    expect(containsMemoryRedaction('array[0] and [link](docs.md)')).toBe(false)
    expect(containsMemoryRedaction('')).toBe(false)
  })
})
