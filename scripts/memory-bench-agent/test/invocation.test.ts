import { describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  benchSettings,
  buildAgentArgs,
  buildAgentEnv,
  type InvocationOptions,
  isRemovedInheritedVar,
  resolveAgentCommand,
  runPaths,
  shellQuote,
  splitCommand,
} from '../invocation.js'
import { collectSecretValues, createSanitizer, isSecretName, REDACTED, secretValuesFromEnvFile } from '../sanitize.js'
import { getTask } from '../tasks/index.js'
import type { Condition, RunSpec } from '../types.js'

const OPTIONS: InvocationOptions = {
  agentCommand: ['node', '/repo/bin/openclaude'],
  maxTurns: 20,
  perRunUsd: 0.75,
  permissionMode: 'bypassPermissions',
}

const task = getTask('stale-dead-config')

function spec(condition: Condition): RunSpec {
  return { key: `${task.id}|${condition}|1`, taskId: task.id, condition, seed: 1, opaqueId: 'rabc123def456' }
}

const RUN_DIR = join('/runs', 'rabc123def456')

const PARENT_ENV = {
  PATH: '/usr/bin',
  HOME: '/home/real',
  OPENAI_API_KEY: 'sk-test-0123456789abcdef',
  OPENAI_BASE_URL: 'https://example.invalid/v1',
  CLAUDE_CODE_USE_OPENAI: '1',
  OPENCLAUDE_MODEL: 'some-model',
  OPENCLAUDE_CONFIG_DIR: '/home/real/.openclaude',
  CLAUDE_CONFIG_DIR: '/home/real/.claude',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0',
  OPENCLAUDE_COWORK_MEMORY_PATH_OVERRIDE: '/home/real/memory',
  OPENCLAUDE_REMOTE_MEMORY_DIR: '/home/real/remote',
  CLAUDECODE: '1',
  CLAUDE_CODE_SESSION_ID: 'parent-session',
  CLAUDE_CODE_EXECPATH: '/somewhere/claude',
  AI_AGENT: 'parent',
  GIT_DIR: '/home/real/repo/.git',
  // Runtime git config could set core.worktree to a repository outside the sandbox.
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'core.worktree',
  GIT_CONFIG_VALUE_0: '/home/real/repo',
  GIT_CONFIG_PARAMETERS: "'core.worktree'='/home/real/repo'",
  XDG_CONFIG_HOME: '/home/real/.config',
  UNDEFINED_VALUE: undefined,
}

describe('runPaths', () => {
  test('uses a neutral run directory and a memory dir only when memory is on', () => {
    const off = runPaths('/runs', spec('off'), task)
    expect(off.runDir).toBe(RUN_DIR)
    expect(off.workDir).toBe(join(RUN_DIR, 'web-server'))
    expect(off.memoryDir).toBeUndefined()
    expect(runPaths('/runs', spec('stale'), task).memoryDir).toBe(join(RUN_DIR, 'memory'))
    for (const path of Object.values(runPaths('/runs', spec('relevant'), task))) {
      expect(path).not.toMatch(/relevant|stale|distractor|off\b|dead-config/)
    }
  })
})

describe('buildAgentArgs', () => {
  test('passes the same flags for every condition', () => {
    const paths = runPaths('/runs', spec('off'), task)
    expect(buildAgentArgs(task, OPTIONS, paths)).toEqual([
      '/repo/bin/openclaude',
      '-p',
      task.prompt,
      '--output-format',
      'json',
      '--max-turns',
      '20',
      '--max-budget-usd',
      '0.75',
      '--permission-mode',
      'bypassPermissions',
      '--settings',
      join(RUN_DIR, 'settings.json'),
    ])
    const memoryArgs = buildAgentArgs(task, OPTIONS, runPaths('/runs', spec('relevant'), task))
    expect(memoryArgs).toEqual(buildAgentArgs(task, OPTIONS, paths))
    expect(memoryArgs).not.toContain('--bare')
  })

  test('adds model and provider env file only when given', () => {
    const args = buildAgentArgs(
      task,
      { ...OPTIONS, model: 'gpt-x', providerEnvFile: '/secure/provider.env' },
      runPaths('/runs', spec('off'), task),
    )
    expect(args.slice(-4)).toEqual(['--model', 'gpt-x', '--provider-env-file', '/secure/provider.env'])
  })

  test('settings pin approval-gated memory writes and disable foreign skills', () => {
    expect(benchSettings(OPTIONS)).toEqual({
      memory: { requireApprovalBeforeWrite: true },
      agentsSkillsEnabled: false,
      claudeCodeSkillsEnabled: false,
    })
    const pricing = { 'gpt-x': { inputTokens: 1, outputTokens: 2, promptCacheReadTokens: 0.1, promptCacheWriteTokens: 1 } }
    expect(benchSettings({ ...OPTIONS, modelPricing: pricing }).modelPricing).toEqual(pricing)
  })
})

describe('buildAgentEnv', () => {
  test('off disables memory and isolates config, home, temp and git', () => {
    const paths = runPaths('/runs', spec('off'), task)
    const { env, removed, inherited } = buildAgentEnv(PARENT_ENV, 'off', OPTIONS, paths)
    expect(env.OPENCLAUDE_DISABLE_AUTO_MEMORY).toBe('1')
    expect(env.OPENCLAUDE_COWORK_MEMORY_PATH_OVERRIDE).toBeUndefined()
    expect(env.OPENCLAUDE_CONFIG_DIR).toBe(join(RUN_DIR, 'config'))
    expect(env.OPENCLAUDE_FEATURE_FLAGS_FILE).toBe(join(RUN_DIR, 'feature-flags.json'))
    expect(env.HOME).toBe(join(RUN_DIR, 'home'))
    expect(env.TMPDIR).toBe(join(RUN_DIR, 'tmp'))
    expect(env.GIT_CONFIG_GLOBAL).toBe(join(RUN_DIR, 'home', '.gitconfig'))
    expect(env.GIT_CEILING_DIRECTORIES).toBe(RUN_DIR)
    expect(removed).toEqual([
      'AI_AGENT',
      'CLAUDECODE',
      'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
      'CLAUDE_CODE_EXECPATH',
      'CLAUDE_CODE_SESSION_ID',
      'CLAUDE_CONFIG_DIR',
      'GIT_CONFIG_COUNT',
      'GIT_CONFIG_KEY_0',
      'GIT_CONFIG_PARAMETERS',
      'GIT_CONFIG_VALUE_0',
      'GIT_DIR',
      'OPENCLAUDE_CONFIG_DIR',
      'OPENCLAUDE_COWORK_MEMORY_PATH_OVERRIDE',
      'OPENCLAUDE_REMOTE_MEMORY_DIR',
      'XDG_CONFIG_HOME',
    ])
    for (const name of removed) {
      if (name !== 'OPENCLAUDE_CONFIG_DIR') expect(env[name]).toBeUndefined()
    }
    // Provider configuration and ordinary variables pass through.
    expect(inherited).toEqual([
      'CLAUDE_CODE_USE_OPENAI',
      'OPENAI_API_KEY',
      'OPENAI_BASE_URL',
      'OPENCLAUDE_MODEL',
      'PATH',
    ])
    expect(env.OPENAI_API_KEY).toBe(PARENT_ENV.OPENAI_API_KEY)
    expect(Object.values(env).some(value => value.includes('/home/real'))).toBe(false)
  })

  test('memory conditions opt in explicitly and point at the sandbox memory dir', () => {
    for (const condition of ['relevant', 'stale', 'distractor'] as const) {
      const paths = runPaths('/runs', spec(condition), task)
      const { env, set } = buildAgentEnv(PARENT_ENV, condition, OPTIONS, paths)
      expect(env.OPENCLAUDE_DISABLE_AUTO_MEMORY).toBe('0')
      expect(env.OPENCLAUDE_COWORK_MEMORY_PATH_OVERRIDE).toBe(join(RUN_DIR, 'memory'))
      expect(set.OPENCLAUDE_COWORK_MEMORY_PATH_OVERRIDE).toBe(join(RUN_DIR, 'memory'))
    }
  })

  test('only OpenClaude legacy aliases survive among CLAUDE_* names', () => {
    expect(isRemovedInheritedVar('CLAUDE_CODE_USE_OPENAI')).toBe(false)
    expect(isRemovedInheritedVar('CLAUDE_CODE_SESSION_ID')).toBe(true)
    expect(isRemovedInheritedVar('CLAUDE_CODE_DISABLE_AUTO_MEMORY')).toBe(true)
    expect(isRemovedInheritedVar('CLAUDE_SOMETHING_UNKNOWN')).toBe(true)
    expect(isRemovedInheritedVar('OPENCLAUDE_SIMPLE')).toBe(true)
    expect(isRemovedInheritedVar('OPENCLAUDE_MODEL')).toBe(false)
    expect(isRemovedInheritedVar('ANTHROPIC_API_KEY')).toBe(false)
  })

  test('names match in any letter case', () => {
    expect(isRemovedInheritedVar('Git_Dir')).toBe(true)
    expect(isRemovedInheritedVar('git_config_parameters')).toBe(true)
    expect(isRemovedInheritedVar('Ai_Agent')).toBe(true)
    expect(isRemovedInheritedVar('Xdg_Config_Home')).toBe(true)
    expect(isRemovedInheritedVar('Claude_Code_Session_Id')).toBe(true)
    expect(isRemovedInheritedVar('Openclaude_Config_Dir')).toBe(true)
    const paths = runPaths('/runs', spec('off'), task)
    const { env, removed } = buildAgentEnv({ PATH: '/usr/bin', Git_Dir: '/home/real/repo/.git' }, 'off', OPTIONS, paths)
    expect(removed).toEqual(['Git_Dir'])
    expect(env.Git_Dir).toBeUndefined()
  })
})

describe('command helpers', () => {
  test('shellQuote leaves safe words alone and quotes the rest', () => {
    expect(shellQuote('--max-turns')).toBe('--max-turns')
    expect(shellQuote('~/repo/bin/openclaude')).toBe('~/repo/bin/openclaude')
    expect(shellQuote("it's here")).toBe(`'it'\\''s here'`)
  })

  test('splitCommand honours quotes', () => {
    expect(splitCommand('bun scripts/fake.ts')).toEqual(['bun', 'scripts/fake.ts'])
    expect(splitCommand(`node "/path with space/cli" --flag 'a b'`)).toEqual([
      'node',
      '/path with space/cli',
      '--flag',
      'a b',
    ])
    expect(() => splitCommand('   ')).toThrow('empty')
    expect(() => splitCommand('node "unterminated')).toThrow('Unterminated')
  })

  // POSIX paths on purpose: v1 refuses to run on Windows.
  test.skipIf(process.platform === 'win32')('resolveAgentCommand resolves only the executable and script positions', () => {
    const files = new Set(['/repo/scripts/fake.ts', '/repo/agent.js', '/repo/bin/agent', '/repo/prod'])
    const exists = (path: string) => files.has(path)
    expect(resolveAgentCommand(['bun', 'scripts/fake.ts'], '/repo', exists)).toEqual(['bun', '/repo/scripts/fake.ts'])
    expect(resolveAgentCommand(['bun', './scripts/fake.ts'], '/repo', exists)).toEqual(['bun', '/repo/scripts/fake.ts'])
    // A bare script name is a file in the launch directory, not a PATH lookup.
    expect(resolveAgentCommand(['node', 'agent.js'], '/repo', exists)).toEqual(['node', '/repo/agent.js'])
    expect(resolveAgentCommand(['bin/agent', '--flag'], '/repo', exists)).toEqual(['/repo/bin/agent', '--flag'])
    // Arguments after the script are opaque, even when a file of that name exists.
    expect(resolveAgentCommand(['node', 'agent.js', '--profile', 'prod', 'scripts/fake.ts'], '/repo', exists)).toEqual([
      'node',
      '/repo/agent.js',
      '--profile',
      'prod',
      'scripts/fake.ts',
    ])
    // A bare executable stays on PATH; flags, missing files and absolute paths are left alone.
    expect(resolveAgentCommand(['agent.js', '-x'], '/repo', () => true)).toEqual(['agent.js', '-x'])
    expect(resolveAgentCommand(['node', '/abs/cli.js'], '/repo', () => true)).toEqual(['node', '/abs/cli.js'])
    expect(resolveAgentCommand(['node', 'missing.js'], '/repo', () => false)).toEqual(['node', 'missing.js'])
  })
})

describe('sanitizer', () => {
  test('redacts a bare PEM private key block, also one with no END line', () => {
    const label = ['PRIVATE', 'KEY'].join(' ')
    const body = `${'QUJD'.repeat(16)}\n${'REVG'.repeat(16)}`
    const sanitizer = createSanitizer([])
    expect(sanitizer.text(`before\n-----BEGIN RSA ${label}-----\n${body}\n-----END RSA ${label}-----\nafter`)).toBe(
      `before\n${REDACTED}\nafter`,
    )
    expect(sanitizer.text(`killed mid-print:\n-----BEGIN ${label}-----\n${body}`)).toBe(`killed mid-print:\n${REDACTED}`)
    // Public material is not a secret.
    expect(sanitizer.text('-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----')).toContain('abc')
  })

  const secret = 'provider-secret-value-1234'
  const sanitizer = createSanitizer(
    collectSecretValues({ MY_PROVIDER_API_KEY: secret, PATH: '/usr/bin/long-enough', SHORT_TOKEN: 'abc' }, ['from-env-file-9876']),
  )

  test('passphrases are secret names, in the environment and in an env file', () => {
    const passphrase = 'correct-horse-battery'
    expect(isSecretName('SSH_PASSPHRASE')).toBe(true)
    expect(collectSecretValues({ SSH_PASSPHRASE: passphrase })).toEqual([passphrase])
    // Plain text with no credential shape: only exact-value redaction catches it.
    const sanitizer = createSanitizer(collectSecretValues({ SSH_PASSPHRASE: passphrase }))
    expect(sanitizer.text(`ssh rejected ${passphrase} twice`)).toBe(`ssh rejected ${REDACTED} twice`)
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'oc-agent-bench-env-'))
    try {
      const file = join(dir, 'provider.env')
      writeFileSync(file, `SSH_PASSPHRASE=${passphrase}\nOPENAI_BASE_URL=https://example.invalid/v1\n`)
      expect(secretValuesFromEnvFile(file)).toEqual([passphrase])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('collects only secret-named values of useful length', () => {
    expect(collectSecretValues({ MY_PROVIDER_API_KEY: secret, PATH: '/usr/bin/long-enough', SHORT_TOKEN: 'abc' })).toEqual([
      secret,
    ])
  })

  test('redacts exact values and credential shapes in text', () => {
    const out = sanitizer.text(`key=${secret} file=from-env-file-9876 auth: Bearer abcdefghijklmnopqrstuvwxyz012345`)
    expect(out).not.toContain(secret)
    expect(out).not.toContain('from-env-file-9876')
    expect(out).not.toContain('abcdefghijklmnopqrstuvwxyz012345')
    expect(out).toContain(REDACTED)
  })

  test('redacts credential fields in JSON but keeps token counts', () => {
    const out = sanitizer.json({
      result: `failed with ${secret}`,
      usage: { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 4 },
      apiKey: 'whatever',
      nested: [{ authorization: 'Bearer x' }],
    }) as Record<string, unknown>
    expect(JSON.stringify(out)).not.toContain(secret)
    expect(out.usage).toEqual({ input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 4 })
    expect(out.apiKey).toBe(REDACTED)
    expect(out.nested).toEqual([{ authorization: REDACTED }])
  })

  test('numbers under credential names are redacted; only known usage counters keep theirs', () => {
    const out = sanitizer.json({
      password: 731492,
      pin_code_token: 1234,
      outputAccessToken: 'opaque-value',
      inputSessionToken: 987654,
      usage: {
        input_tokens: 10,
        output_tokens: 3,
        cache_creation: { ephemeral_5m_input_tokens: 2 },
        output_tokens_details: { reasoning_tokens: 1 },
      },
      modelUsage: { 'some-model': { inputTokens: 10, outputTokens: 3, maxOutputTokens: 4096, costUSD: 0.01 } },
      // A counter name holding a string is not a counter.
      output_tokens: 'opaque-value',
      hasApiKey: true,
    }) as Record<string, unknown>
    expect(out.password).toBe(REDACTED)
    expect(out.pin_code_token).toBe(REDACTED)
    expect(out.outputAccessToken).toBe(REDACTED)
    expect(out.inputSessionToken).toBe(REDACTED)
    expect(out.output_tokens).toBe(REDACTED)
    expect(out.usage).toEqual({
      input_tokens: 10,
      output_tokens: 3,
      cache_creation: { ephemeral_5m_input_tokens: 2 },
      output_tokens_details: { reasoning_tokens: 1 },
    })
    expect(out.modelUsage).toEqual({
      'some-model': { inputTokens: 10, outputTokens: 3, maxOutputTokens: 4096, costUSD: 0.01 },
    })
    expect(out.hasApiKey).toBe(true)
  })

  test('credential aliases such as passwd and passphrase are redacted', () => {
    const out = sanitizer.json({
      passwd: 'hunter2-value',
      db_passwd: 'x',
      sshPassphrase: 'y',
      awsAccessKeyId: 'z',
      user: 'kept',
    }) as Record<string, unknown>
    expect(out).toEqual({ passwd: REDACTED, db_passwd: REDACTED, sshPassphrase: REDACTED, awsAccessKeyId: REDACTED, user: 'kept' })
  })

  test('keys such as __proto__ are written as own properties', () => {
    const input = JSON.parse('{"__proto__":{"note":"value"},"constructor":"text"}') as unknown
    const out = sanitizer.json(input) as Record<string, unknown>
    expect(Object.keys(out)).toEqual(['__proto__', 'constructor'])
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
    expect(JSON.stringify(out)).toBe('{"__proto__":{"note":"value"},"constructor":"text"}')
  })
})
