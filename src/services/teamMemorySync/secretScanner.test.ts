import { describe, expect, test } from 'bun:test'
import {
  getSecretLabel,
  redactSecrets,
  scanForSecrets,
} from './secretScanner.js'

// Every sample token is assembled at runtime from short pieces and generated
// filler, so no literal resembling a real credential exists in this file
// (repository secret scanning, PR intent scan).
const join = (...parts: string[]): string => parts.join('')
const fill = (alphabet: string, length: number): string =>
  alphabet.repeat(Math.ceil(length / alphabet.length)).slice(0, length)
const alnum = (length: number): string => fill('a1B2c3D4e5F6g7H8j9K0', length)
const hex = (length: number): string => fill('0a1b2c3d4e5f6789', length)
const letters = (length: number): string => fill('aBcDeFgHjKmNpQrStUvW', length)
const digits = (length: number): string => fill('1029384756', length)
const base32Upper = (length: number): string => fill('ABCD2345EFGH67IJ', length)

const privateKeyBlock = (label: string, bodyLength = 200): string =>
  join(
    '-----BEGIN ',
    label,
    '-----\n',
    (alnum(bodyLength).match(/.{1,64}/g) ?? []).join('\n'),
    '\n-----END ',
    label,
    '-----',
  )

const anthropicPrefix = join('sk', '-', 'ant', '-')
const openAiMarker = join('T3Blbk', 'FJ')

/** One positive sample per rule, keyed by the gitleaks rule id it must hit. */
const SAMPLES: Record<string, string> = {
  // Cloud providers
  'aws-access-token': join('AK', 'IA', base32Upper(16)),
  'gcp-api-key': join('AI', 'za', alnum(35)),
  'azure-ad-client-secret': join(alnum(3), '7', 'Q', '~', alnum(32)),
  'digitalocean-pat': join('dop', '_v1_', hex(64)),
  'digitalocean-access-token': join('doo', '_v1_', hex(64)),
  // AI APIs
  'anthropic-api-key': join(anthropicPrefix, 'api', '03-', alnum(93), 'AA'),
  'anthropic-admin-api-key': join(anthropicPrefix, 'admin', '01-', alnum(93), 'AA'),
  'openai-api-key': join('sk', '-', alnum(20), openAiMarker, alnum(20)),
  'huggingface-access-token': join('hf', '_', letters(34)),
  // Version control
  'github-pat': join('gh', 'p_', alnum(36)),
  'github-fine-grained-pat': join('github', '_pat_', alnum(82)),
  'github-app-token': join('gh', 's_', alnum(36)),
  'github-oauth': join('gh', 'o_', alnum(36)),
  'github-refresh-token': join('gh', 'r_', alnum(36)),
  'gitlab-pat': join('gl', 'pat-', alnum(20)),
  'gitlab-deploy-token': join('gl', 'dt-', alnum(20)),
  // Communication
  'slack-bot-token': join('xo', 'xb-', digits(11), '-', digits(11), alnum(24)),
  'slack-user-token': join(
    'xo',
    'xp-',
    digits(11),
    '-',
    digits(11),
    '-',
    digits(11),
    '-',
    alnum(30),
  ),
  'slack-app-token': join('xa', 'pp-', '1-', 'A0B1C2', '-', digits(12), '-', hex(32)),
  'twilio-api-key': join('S', 'K', hex(32)),
  'sendgrid-api-token': join('S', 'G.', alnum(66)),
  // Dev tooling
  'npm-access-token': join('np', 'm_', alnum(36)),
  'pypi-upload-token': join('py', 'pi-', 'AgEIcHlw', 'aS5vcmc', alnum(60)),
  'databricks-api-token': join('da', 'pi', hex(32)),
  'hashicorp-tf-api-token': join(alnum(14), '.atlas', 'v1.', alnum(64)),
  'pulumi-api-token': join('pu', 'l-', hex(40)),
  'postman-api-token': join('PM', 'AK-', hex(24), '-', hex(34)),
  // Observability
  'grafana-api-key': join('eyJr', 'Ijoi', alnum(80)),
  'grafana-cloud-api-token': join('gl', 'c_', alnum(40)),
  'grafana-service-account-token': join('gl', 'sa_', alnum(32), '_', hex(8)),
  'sentry-user-token': join('sntry', 'u_', hex(64)),
  'sentry-org-token': join(
    'sntry',
    's_',
    'eyJp',
    'YXQiO',
    alnum(20),
    'LCJyZWdp',
    'b25fdXJs',
    alnum(20),
    '_',
    alnum(43),
  ),
  // Payment / commerce
  'stripe-access-token': join('sk', '_', 'live', '_', alnum(24)),
  'shopify-access-token': join('sh', 'pat_', hex(32)),
  'shopify-shared-secret': join('sh', 'pss_', hex(32)),
  // Crypto
  'private-key': privateKeyBlock(join('RSA ', 'PRIVATE KEY')),
}

const ruleIdsFor = (content: string): string[] =>
  scanForSecrets(content).map(match => match.ruleId)

describe('scanForSecrets', () => {
  describe('detects one sample per rule', () => {
    for (const [ruleId, sample] of Object.entries(SAMPLES)) {
      test(ruleId, () => {
        expect(ruleIdsFor(sample)).toEqual([ruleId])
      })

      test(`${ruleId} inside a memory note`, () => {
        const note = `# Deploy notes\n\nThe value is "${sample}"\nRotate it quarterly.\n`
        expect(ruleIdsFor(note)).toContain(ruleId)
      })
    }
  })

  describe('leaves ordinary content alone', () => {
    const clean = [
      '',
      'The team prefers tabs over spaces and squashes commits before merging.',
      '# Conventions\n\n- run `bun run check:static` before pushing\n- see src/memdir/paths.ts',
      'commit 8df9a7161234567890abcdef1234567890abcdef fixed the flaky shard',
      'Request id 123e4567-e89b-12d3-a456-426614174000 timed out at https://example.com/a?b=1',
      'Set GITHUB_TOKEN, NPM_TOKEN and STRIPE_SECRET_KEY in CI; values live in the vault.',
      'const skillCount = getSkills().length // SKIP_SLOW=1 skips the slow suite',
    ]
    for (const content of clean) {
      test(JSON.stringify(content.slice(0, 48)), () => {
        expect(scanForSecrets(content)).toEqual([])
      })
    }
  })

  describe('rejects near misses', () => {
    const nearMisses: Array<[string, string]> = [
      ['GitHub PAT one character short', join('gh', 'p_', alnum(35))],
      ['GitHub token with an unknown prefix letter', join('gh', 'x_', alnum(36))],
      ['GitHub fine-grained PAT too short', join('github', '_pat_', alnum(40))],
      ['AWS key id one character short', join('AK', 'IA', base32Upper(15))],
      ['AWS key id with an unknown prefix', join('AK', 'IB', base32Upper(16))],
      ['AWS key id in lower case', join('ak', 'ia', base32Upper(16).toLowerCase())],
      ['AWS key id inside a longer word', join('X', 'AK', 'IA', base32Upper(16), 'X')],
      ['GCP key too short', join('AI', 'za', alnum(20))],
      ['GitLab PAT too short', join('gl', 'pat-', alnum(12))],
      ['Slack bot token with short numeric parts', join('xo', 'xb-', digits(5), '-', digits(5))],
      ['Stripe key for an unknown environment', join('sk', '_', 'dev', '_', alnum(24))],
      ['Stripe key too short', join('sk', '_', 'live', '_', alnum(6))],
      ['npm token one character short', join('np', 'm_', alnum(35))],
      ['Anthropic key with a truncated body', join(anthropicPrefix, 'api', '03-', alnum(40), 'AA')],
      ['OpenAI-style key without the marker', join('sk', '-', alnum(48))],
      ['Hugging Face token containing digits', join('hf', '_', alnum(34))],
      ['Twilio key with non-hex characters', join('S', 'K', letters(32))],
      ['Shopify token too short', join('sh', 'pat_', hex(16))],
      ['DigitalOcean PAT too short', join('dop', '_v1_', hex(32))],
      ['Databricks token too short', join('da', 'pi', hex(16))],
      ['public key block', privateKeyBlock('PUBLIC KEY')],
      ['certificate block', privateKeyBlock('CERTIFICATE')],
      [
        'private key header with almost no body',
        join('-----BEGIN ', 'PRIVATE KEY-----\n', alnum(16), '\n-----END ', 'PRIVATE KEY-----'),
      ],
      [
        'private key header without a footer',
        join('-----BEGIN ', 'PRIVATE KEY-----\n', alnum(200)),
      ],
    ]
    for (const [name, content] of nearMisses) {
      test(name, () => {
        expect(scanForSecrets(content)).toEqual([])
      })
    }
  })

  describe('private key blocks', () => {
    const labels = [
      'PRIVATE KEY',
      join('RSA ', 'PRIVATE KEY'),
      join('EC ', 'PRIVATE KEY'),
      join('OPENSSH ', 'PRIVATE KEY'),
      join('ENCRYPTED ', 'PRIVATE KEY'),
      join('PGP ', 'PRIVATE KEY BLOCK'),
    ]
    for (const label of labels) {
      test(`detects a multi-line ${label} block`, () => {
        const block = privateKeyBlock(label, 400)
        expect(block.split('\n').length).toBeGreaterThan(5)
        expect(ruleIdsFor(block)).toEqual(['private-key'])
      })
    }

    test('detects a block surrounded by other lines', () => {
      const content = [
        '## Deploy key',
        '',
        privateKeyBlock(join('OPENSSH ', 'PRIVATE KEY'), 400),
        '',
        'Used by the release job.',
      ].join('\n')
      expect(ruleIdsFor(content)).toEqual(['private-key'])
    })

    test('detects a block with CRLF line endings', () => {
      const block = privateKeyBlock(join('RSA ', 'PRIVATE KEY'), 400).replace(/\n/g, '\r\n')
      expect(ruleIdsFor(block)).toEqual(['private-key'])
    })
  })

  describe('reported matches', () => {
    test('expose only the rule id and a label, never the matched value', () => {
      for (const [ruleId, sample] of Object.entries(SAMPLES)) {
        const matches = scanForSecrets(`before ${sample} after`)
        expect(matches.length).toBeGreaterThan(0)
        for (const match of matches) {
          expect(Object.keys(match).sort()).toEqual(['label', 'ruleId'])
          expect(match.label).toBe(getSecretLabel(match.ruleId))
        }
        expect(matches.map(match => match.ruleId)).toContain(ruleId)
        const serialized = JSON.stringify(matches)
        expect(serialized).not.toContain(sample)
        // Not even a recognisable slice of the value.
        expect(serialized).not.toContain(sample.slice(-12))
      }
    })

    test('report a rule once however many times it fires', () => {
      const first = join('gh', 'p_', alnum(36))
      const second = join('gh', 'p_', letters(36))
      expect(ruleIdsFor(`${first}\n${second}\n${first}`)).toEqual(['github-pat'])
    })

    test('report every distinct rule that fires, in rule order', () => {
      const content = [
        SAMPLES['stripe-access-token'],
        SAMPLES['github-pat'],
        SAMPLES['aws-access-token'],
        SAMPLES['private-key'],
      ].join('\n')
      expect(ruleIdsFor(content)).toEqual([
        'aws-access-token',
        'github-pat',
        'stripe-access-token',
        'private-key',
      ])
    })

    test('are the same on repeated scans of the same content', () => {
      const content = `${SAMPLES['github-pat']} and ${SAMPLES['npm-access-token']}`
      const first = scanForSecrets(content)
      expect(scanForSecrets(content)).toEqual(first)
      expect(scanForSecrets(content)).toEqual(first)
      // Redacting in between uses separate global regexes and must not disturb scanning.
      redactSecrets(content)
      expect(scanForSecrets(content)).toEqual(first)
    })
  })

  test('scans a large clean document and finds a secret at its end', () => {
    const filler = 'Ordinary notes about the project layout and its build steps.\n'.repeat(4000)
    expect(scanForSecrets(filler)).toEqual([])
    expect(ruleIdsFor(`${filler}${SAMPLES['github-pat']}\n`)).toEqual(['github-pat'])
  })
})

describe('getSecretLabel', () => {
  test('uses canonical capitalisation for known words', () => {
    expect(getSecretLabel('github-pat')).toBe('GitHub PAT')
    expect(getSecretLabel('aws-access-token')).toBe('AWS Access Token')
    expect(getSecretLabel('gcp-api-key')).toBe('GCP API Key')
    expect(getSecretLabel('azure-ad-client-secret')).toBe('Azure AD Client Secret')
    expect(getSecretLabel('openai-api-key')).toBe('OpenAI API Key')
    expect(getSecretLabel('pypi-upload-token')).toBe('PyPI Upload Token')
    expect(getSecretLabel('hashicorp-tf-api-token')).toBe('HashiCorp TF API Token')
    expect(getSecretLabel('private-key')).toBe('Private Key')
  })

  test('falls back to title case for unknown rule ids', () => {
    expect(getSecretLabel('some-new-vendor')).toBe('Some New Vendor')
  })
})

describe('redactSecrets', () => {
  test('returns content without secrets unchanged', () => {
    const content = '# Notes\n\nRun `bun run test` and read src/memdir/paths.ts.\n'
    expect(redactSecrets(content)).toBe(content)
    expect(redactSecrets('')).toBe('')
  })

  test('removes the value for every rule and leaves nothing for a rescan to find', () => {
    for (const [ruleId, sample] of Object.entries(SAMPLES)) {
      const redacted = redactSecrets(`before ${sample} after`)
      expect(redacted).not.toContain(sample)
      expect(redacted).toContain('[REDACTED]')
      expect(redacted).toStartWith('before ')
      expect(redacted).toEndWith(' after')
      expect(ruleIdsFor(redacted)).not.toContain(ruleId)
    }
  })

  test('keeps the delimiters around a redacted value', () => {
    const sample = SAMPLES['npm-access-token']
    expect(redactSecrets(`token = "${sample}";\nnext line`)).toBe(
      'token = "[REDACTED]";\nnext line',
    )
  })

  test('redacts every occurrence, not only the first', () => {
    const first = join('gh', 'p_', alnum(36))
    const second = join('gh', 'p_', letters(36))
    expect(redactSecrets(`a ${first} b ${second} c ${first} d`)).toBe(
      'a [REDACTED] b [REDACTED] c [REDACTED] d',
    )
  })

  test('replaces a whole multi-line private key block and keeps the lines around it', () => {
    const content = [
      '## Deploy key',
      privateKeyBlock(join('OPENSSH ', 'PRIVATE KEY'), 400),
      'Used by the release job.',
    ].join('\n')
    expect(redactSecrets(content)).toBe(
      '## Deploy key\n[REDACTED]\nUsed by the release job.',
    )
  })

  test('is idempotent', () => {
    const content = Object.values(SAMPLES)
      .map((sample, index) => `line ${index}: ${sample}`)
      .join('\n')
    const once = redactSecrets(content)
    expect(redactSecrets(once)).toBe(once)
    expect(scanForSecrets(once)).toEqual([])
  })
})
