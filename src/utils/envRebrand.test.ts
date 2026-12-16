import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  __resetLegacyEnvAliasWarningForTesting,
  applyLegacyEnvAliases,
  canonicalizeEnvEntries,
  canonicalizeEnvEntryKey,
  canonicalizeEnvKeys,
  toCanonicalEnvName,
} from './envRebrand.js'

let writes: string[]
let write: ReturnType<typeof spyOn>

beforeEach(() => {
  __resetLegacyEnvAliasWarningForTesting()
  writes = []
  write = spyOn(process.stderr, 'write').mockImplementation(
    (chunk: string | Uint8Array) => {
      writes.push(String(chunk))
      return true
    },
  )
})

afterEach(() => {
  write.mockRestore()
  __resetLegacyEnvAliasWarningForTesting()
})

describe('first-party env namespace', () => {
  // Protocol variables, the deliberately ignored config-dir alias, and the
  // few explicit legacy fallbacks that predate this migration.
  const ALLOWED_LEGACY_READS = new Set([
    'CLAUDE_CONFIG_DIR',
    'CLAUDE_ENV_FILE',
    'CLAUDE_AGENT_SDK_CLIENT_APP',
    'CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS',
    'CLAUDE_AGENT_SDK_MCP_NO_PREFIX',
    'CLAUDE_AGENT_SDK_VERSION',
    'CLAUDE_CODE_MAX_TURNS',
    'CLAUDE_MAX_TURNS',
    'CLAUDE_CODE_MAX_RETRIES',
    'CLAUDE_MAX_RETRIES',
    'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB',
    'CLAUDE_FEATURE_FLAGS_FILE',
    'CLAUDE_RETRY_DELAY_MS',
    // compatibility mirror written for the pinned sandbox-runtime dependency
    'CLAUDE_CODE_TMPDIR',
  ])

  test('runtime code does not read first-party CLAUDE_* env names', () => {
    const srcRoot = join(import.meta.dir, '..')
    const testsRoot = join(srcRoot, '..', 'tests')
    const glob = new Bun.Glob('**/*.{ts,tsx}')
    const found = new Set<string>()
    const pattern =
      /(?:process\.env|processEnv|runtimeEnv|effectiveEnv|childEnv)\.(CLAUDE(?:_CODE)?_[A-Z][A-Z0-9_]*)/g

    for (const root of [srcRoot, testsRoot]) {
      for (const relPath of glob.scanSync({ cwd: root })) {
        if (/\.test\.[tj]sx?$/.test(relPath)) continue
        const content = readFileSync(join(root, relPath), 'utf8')
        for (const match of content.matchAll(pattern)) found.add(match[1]!)
      }
    }

    expect([...found].filter(name => !ALLOWED_LEGACY_READS.has(name))).toEqual([])
  }, 30000)

  test('entrypoints install the bridge before their first env read', () => {
    for (const relPath of [
      'entrypoints/cli.tsx',
      'entrypoints/mcp.ts',
      'main.tsx',
      'entrypoints/sdk/index.ts',
    ]) {
      const content = readFileSync(join(import.meta.dir, '..', relPath), 'utf8')
      const bootstrap = content.indexOf('envRebrandBootstrap')
      const firstEnvRead = content.search(/process\.env\.[A-Z]/)
      expect(bootstrap, relPath).toBeGreaterThanOrEqual(0)
      if (firstEnvRead >= 0) {
        expect(bootstrap, relPath).toBeLessThan(firstEnvRead)
      }
    }
  })
})

describe('toCanonicalEnvName', () => {
  test('strips CODE from CLAUDE_CODE_* names', () => {
    expect(toCanonicalEnvName('CLAUDE_CODE_DEBUG_LOGS_DIR')).toBe(
      'OPENCLAUDE_DEBUG_LOGS_DIR',
    )
    expect(toCanonicalEnvName('CLAUDE_CODE_USE_OPENAI')).toBe(
      'OPENCLAUDE_USE_OPENAI',
    )
  })

  test('rewrites plain CLAUDE_* names', () => {
    expect(toCanonicalEnvName('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE')).toBe(
      'OPENCLAUDE_AUTOCOMPACT_PCT_OVERRIDE',
    )
  })

  test('leaves canonical and unrelated names alone', () => {
    expect(toCanonicalEnvName('OPENCLAUDE_CONFIG_DIR')).toBeUndefined()
    expect(toCanonicalEnvName('TWIGPINE_API_KEY')).toBeUndefined()
    expect(toCanonicalEnvName('ANTHROPIC_UNRELATED')).toBeUndefined()
    expect(toCanonicalEnvName('PATH')).toBeUndefined()
  })
})

describe('canonicalizeEnvEntries', () => {
  test('canonical names win over legacy aliases regardless of order', () => {
    expect(
      canonicalizeEnvEntries([
        ['OPENCLAUDE_USE_OPENAI', '0'],
        ['CLAUDE_CODE_USE_OPENAI', '1'],
      ]),
    ).toEqual([['OPENCLAUDE_USE_OPENAI', '0']])
    expect(
      canonicalizeEnvEntries([
        ['CLAUDE_CODE_USE_OPENAI', '1'],
        ['OPENCLAUDE_USE_OPENAI', '0'],
      ]),
    ).toEqual([['OPENCLAUDE_USE_OPENAI', '0']])
  })

  test('keeps undefined values and unrelated keys', () => {
    expect(
      canonicalizeEnvEntries([
        ['CLAUDE_CODE_USE_OPENAI', undefined],
        ['OPENAI_API_KEY', 'key'],
      ]),
    ).toEqual([
      ['OPENAI_API_KEY', 'key'],
      ['OPENCLAUDE_USE_OPENAI', undefined],
    ])
  })

  test('prefers CLAUDE_CODE_* over CLAUDE_* on a collision', () => {
    expect(
      canonicalizeEnvEntries([
        ['CLAUDE_TMPDIR', '/tmp/generic'],
        ['CLAUDE_CODE_TMPDIR', '/tmp/code-specific'],
      ]),
    ).toEqual([['OPENCLAUDE_TMPDIR', '/tmp/code-specific']])
    expect(
      canonicalizeEnvEntries([
        ['CLAUDE_CODE_TMPDIR', '/tmp/code-specific'],
        ['CLAUDE_TMPDIR', '/tmp/generic'],
      ]),
    ).toEqual([['OPENCLAUDE_TMPDIR', '/tmp/code-specific']])
  })

  test('canonicalizeEnvEntryKey maps only known legacy names', () => {
    expect(canonicalizeEnvEntryKey('CLAUDE_CODE_SIMPLE')).toBe(
      'OPENCLAUDE_SIMPLE',
    )
    expect(canonicalizeEnvEntryKey('SOME_UNRELATED_VAR')).toBe(
      'SOME_UNRELATED_VAR',
    )
  })
})

describe('canonicalizeEnvKeys', () => {
  test('canonicalizes legacy keys and prefers the canonical value', () => {
    expect(
      canonicalizeEnvKeys({
        CLAUDE_CODE_USE_OPENAI: '1',
        OPENCLAUDE_USE_OPENAI: '0',
      }),
    ).toEqual({ OPENCLAUDE_USE_OPENAI: '0' })
  })

  test('prefers CLAUDE_CODE_* aliases over CLAUDE_* aliases in either order', () => {
    const expected = { OPENCLAUDE_TMPDIR: '/tmp/code-specific' }
    expect(
      canonicalizeEnvKeys({
        CLAUDE_TMPDIR: '/tmp/generic',
        CLAUDE_CODE_TMPDIR: '/tmp/code-specific',
      }),
    ).toEqual(expected)
    expect(
      canonicalizeEnvKeys({
        CLAUDE_CODE_TMPDIR: '/tmp/code-specific',
        CLAUDE_TMPDIR: '/tmp/generic',
      }),
    ).toEqual(expected)
  })

  test('matches legacy prefixes case-insensitively', () => {
    expect(canonicalizeEnvKeys({ claude_code_shell_prefix: 'zsh' })).toEqual({
      OPENCLAUDE_SHELL_PREFIX: 'zsh',
    })
  })

  test('keeps protocol and unrelated keys unchanged', () => {
    expect(
      canonicalizeEnvKeys({
        CLAUDE_CONFIG_DIR: '/tmp/claude-code',
        CLAUDE_ENV_FILE: '/tmp/hook-env.sh',
        OPENAI_API_KEY: 'key',
      }),
    ).toEqual({
      CLAUDE_CONFIG_DIR: '/tmp/claude-code',
      CLAUDE_ENV_FILE: '/tmp/hook-env.sh',
      OPENAI_API_KEY: 'key',
    })
  })
})

describe('applyLegacyEnvAliases', () => {
  test('keeps Claude Code credentials and endpoints separate from OpenClaude', () => {
    const env: NodeJS.ProcessEnv = {
      ANTHROPIC_API_KEY: 'other-key',
      ANTHROPIC_AUTH_TOKEN: 'other-token',
      ANTHROPIC_BASE_URL: 'https://other.example',
      TWIGPINE_API_KEY: 'openclaude-key',
      ANTHROPIC_MODEL: 'legacy-model',
    }
    applyLegacyEnvAliases(env)
    expect(env.TWIGPINE_API_KEY).toBe('openclaude-key')
    expect(env.TWIGPINE_BASE_URL).toBeUndefined()
    expect(env.TWIGPINE_AUTH_TOKEN).toBeUndefined()
    expect(env.TWIGPINE_MODEL).toBe('legacy-model')
    expect(env.ANTHROPIC_API_KEY).toBe('other-key')
    expect(writes).toHaveLength(1)
    expect(writes[0]).toContain('TWIGPINE_')
    expect(writes[0]).not.toContain('legacy-model')
  })

  test('migrates legacy provider settings and respects explicit SDK unsets', () => {
    expect(canonicalizeEnvKeys({
      ANTHROPIC_BASE_URL: 'https://proxy.example',
      ANTHROPIC_AUTH_TOKEN: 'token',
    })).toEqual({
      TWIGPINE_BASE_URL: 'https://proxy.example',
      TWIGPINE_AUTH_TOKEN: 'token',
    })
    expect(canonicalizeEnvEntries([
      ['TWIGPINE_API_KEY', undefined],
      ['ANTHROPIC_API_KEY', 'old'],
    ])).toEqual([['TWIGPINE_API_KEY', undefined]])
  })

  test('prefers the canonical name over a legacy value', () => {
    const env = {
      CLAUDE_CODE_SIMPLE: '1',
      OPENCLAUDE_SIMPLE: '0',
    }
    applyLegacyEnvAliases(env)
    expect(env.OPENCLAUDE_SIMPLE).toBe('0')
    expect(writes).toEqual([])
  })

  test('copies a legacy value when the canonical name is unset', () => {
    const env: NodeJS.ProcessEnv = { CLAUDE_TMPDIR: '/tmp/openclaude' }
    applyLegacyEnvAliases(env)
    expect(env.OPENCLAUDE_TMPDIR).toBe('/tmp/openclaude')
    expect(writes).toHaveLength(1)
  })

  test('leaves the deliberately ignored config-dir alias alone', () => {
    const env: NodeJS.ProcessEnv = { CLAUDE_CONFIG_DIR: '/tmp/claude-code' }
    applyLegacyEnvAliases(env)
    expect(env.OPENCLAUDE_CONFIG_DIR).toBeUndefined()
    expect(writes).toEqual([])
  })

  test('prefers CLAUDE_CODE_* over CLAUDE_* on a collision', () => {
    const env: NodeJS.ProcessEnv = {
      CLAUDE_TMPDIR: '/tmp/generic',
      CLAUDE_CODE_TMPDIR: '/tmp/code-specific',
    }
    applyLegacyEnvAliases(env)
    expect(env.OPENCLAUDE_TMPDIR).toBe('/tmp/code-specific')
  })

  test('emits a single deprecation notice for legacy names', () => {
    applyLegacyEnvAliases({ CLAUDE_DEBUG: '1' })
    applyLegacyEnvAliases({ CLAUDE_CODE_BRIEF: '1' })
    expect(writes).toHaveLength(1)
    expect(writes[0]).toContain('CLAUDE_DEBUG')
    expect(writes[0]).toContain('OPENCLAUDE_*')
  })

  test('does not warn when only canonical names are present', () => {
    applyLegacyEnvAliases({ OPENCLAUDE_MAX_TURNS: '100' })
    expect(writes).toEqual([])
  })
})
