import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  LEGACY_PROVIDER_SELECTION_FLAGS,
  PROVIDER_SELECTION_FLAGS,
  clearProviderSelectionFlags,
  hasAnyTruthyProviderSelectionFlag,
  legacyProviderSelectionFlag,
} from '.././providerSelectionFlags.js'

/**
 * Feature toggles that share the OPENCLAUDE_USE_ prefix but do not select
 * an API provider. Add here only if the flag genuinely is not a provider.
 */
const NON_PROVIDER_USE_FLAGS = new Set([
  'OPENCLAUDE_USE_CCR_V', // versioned CCR flag prefix (OPENCLAUDE_USE_CCR_V2…)
  'OPENCLAUDE_USE_COWORK_PLUGINS',
  'OPENCLAUDE_USE_NATIVE_FILE_SEARCH',
  'OPENCLAUDE_USE_POWERSHELL_TOOL',
  'OPENCLAUDE_USE_DATA_STDIN',
  'OPENCLAUDE_USE_READABLE_STDIN',
])

describe('PROVIDER_SELECTION_FLAGS parity', () => {
  // These two tests synchronously walk the whole src/ tree, which is I/O-bound
  // and can exceed Bun's 5000 ms default under parallel test load (~8.5 s cold,
  // ~0.2 s isolated). A generous explicit timeout keeps them from flaking in CI.
  test('every OPENCLAUDE_USE_* provider flag in src is registered', () => {
    const srcRoot = join(import.meta.dir, '..')
    const glob = new Bun.Glob('**/*.{ts,tsx}')
    const found = new Set<string>()

    for (const relPath of glob.scanSync({ cwd: srcRoot })) {
      // Only the runtime code must recognise selection flags. Test fixtures
      // may set arbitrary flags (e.g. a placeholder the code never reads), so
      // they are excluded from the parity scan.
      if (/\.test\.[tj]sx?$/.test(relPath)) continue
      const content = readFileSync(join(srcRoot, relPath), 'utf8')
      for (const match of content.matchAll(/OPENCLAUDE_USE_[A-Z_]+/g)) {
        found.add(match[0])
      }
    }

    const registered = new Set<string>(PROVIDER_SELECTION_FLAGS)
    const unregistered = [...found].filter(
      flag =>
        !registered.has(flag) &&
        ![...NON_PROVIDER_USE_FLAGS].some(allowed => flag.startsWith(allowed)),
    )

    // A new provider flag must be added to PROVIDER_SELECTION_FLAGS so the
    // startup-selection, env-propagation and cleanup paths all recognise it
    // (this is how gemini-vertex drifted out of the reference lists).
    expect(unregistered).toEqual([])
  }, 30000)

  test('registered flags are actually consumed outside the registry definition', () => {
    const srcRoot = join(import.meta.dir, '..')
    const glob = new Bun.Glob('**/*.{ts,tsx}')
    let allContent = ''
    for (const relPath of glob.scanSync({ cwd: srcRoot })) {
      // Exclude the registry itself and every test file so the assertion proves
      // the flag is referenced by real runtime code, not just by its own
      // definition or by a fixture — otherwise the check is tautological.
      if (
        relPath.endsWith('providerSelectionFlags.ts') ||
        /\.test\.[tj]sx?$/.test(relPath)
      ) {
        continue
      }
      allContent += readFileSync(join(srcRoot, relPath), 'utf8')
    }
    for (const flag of PROVIDER_SELECTION_FLAGS) {
      expect(allContent).toContain(flag)
    }
  }, 30000)
})

describe('legacy provider-selection aliases', () => {
  test('cover exactly the canonical flags', () => {
    const legacy = new Set<string>(LEGACY_PROVIDER_SELECTION_FLAGS)
    expect(legacy.size).toBe(PROVIDER_SELECTION_FLAGS.length)
    for (const flag of PROVIDER_SELECTION_FLAGS) {
      expect(legacy.has(`CLAUDE_CODE_${flag.slice('OPENCLAUDE_'.length)}`)).toBe(
        true,
      )
    }
    expect(legacyProviderSelectionFlag('OPENCLAUDE_USE_GEMINI_VERTEX')).toBe(
      'CLAUDE_CODE_USE_GEMINI_VERTEX',
    )
  })
})

describe('clearProviderSelectionFlags', () => {
  test('deletes canonical and legacy flags together', () => {
    const env: NodeJS.ProcessEnv = {
      OPENCLAUDE_USE_OPENAI: '1',
      CLAUDE_CODE_USE_OPENAI: '1',
      OPENCLAUDE_USE_GEMINI_VERTEX: '1',
      CLAUDE_CODE_USE_GEMINI_VERTEX: '1',
      KEEP_ME: '1',
    }

    clearProviderSelectionFlags(env)

    for (const flag of PROVIDER_SELECTION_FLAGS) {
      expect(env[flag]).toBeUndefined()
    }
    for (const flag of LEGACY_PROVIDER_SELECTION_FLAGS) {
      expect(env[flag]).toBeUndefined()
    }
    expect(env.KEEP_ME).toBe('1')
  })

  test('preserves the excepted route in both spellings', () => {
    const env: NodeJS.ProcessEnv = {
      OPENCLAUDE_USE_GITHUB: '1',
      CLAUDE_CODE_USE_GITHUB: '1',
      OPENCLAUDE_USE_OPENAI: '1',
      CLAUDE_CODE_USE_OPENAI: '1',
    }

    clearProviderSelectionFlags(env, 'OPENCLAUDE_USE_GITHUB')

    expect(env.OPENCLAUDE_USE_GITHUB).toBe('1')
    expect(env.CLAUDE_CODE_USE_GITHUB).toBe('1')
    expect(env.OPENCLAUDE_USE_OPENAI).toBeUndefined()
    expect(env.CLAUDE_CODE_USE_OPENAI).toBeUndefined()
  })

  test('clears a legacy-only selection so it cannot outlive a switch', () => {
    const env: NodeJS.ProcessEnv = { CLAUDE_CODE_USE_OPENAI: '1' }

    clearProviderSelectionFlags(env)

    expect(env.CLAUDE_CODE_USE_OPENAI).toBeUndefined()
  })
})

describe('hasAnyTruthyProviderSelectionFlag', () => {
  test('returns false for an empty env', () => {
    expect(hasAnyTruthyProviderSelectionFlag({})).toBe(false)
  })

  // Every registered flag must be recognised by the shared helper — this is the
  // guard that prevents a flag-agnostic call site (e.g. isUsing3PServices) from
  // silently omitting a provider, as Gemini Vertex was before the registry.
  test.each([...PROVIDER_SELECTION_FLAGS])(
    'recognises %s when truthy',
    flag => {
      expect(hasAnyTruthyProviderSelectionFlag({ [flag]: '1' })).toBe(true)
    },
  )

  test('ignores falsy values', () => {
    expect(
      hasAnyTruthyProviderSelectionFlag({ OPENCLAUDE_USE_OPENAI: '0' }),
    ).toBe(false)
  })
})
