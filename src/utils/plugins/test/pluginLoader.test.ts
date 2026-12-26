import { mkdtemp, mkdir, rm, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import {
  clearRegisteredHooks,
  getIsInteractive,
  getRegisteredHooks,
  registerHookCallbacks,
  setInlinePlugins,
  setIsInteractive,
} from '../../../bootstrap/state.js'
import { HOOK_EVENTS } from '../../../entrypoints/agentSdkTypes.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import type { LoadedPlugin } from '../../../types/plugin.js'
import {
  getClaudeConfigHomeDirOverrideForTesting,
  setClaudeConfigHomeDirForTesting,
} from '../../envUtils.js'
import * as configModule from '../../config.js'
import { executePreCompactHooks } from '../../hooks.js'
import * as hooksConfig from '../../hooks/hooksConfigSnapshot.js'
import { clearPluginHookCache, loadPluginHooks } from '.././loadPluginHooks.js'
import { getUnconfiguredOptions, loadPluginOptions } from '.././pluginOptionsStorage.js'
import {
  clearPluginCache,
  createPluginFromPath,
  loadAllPluginsCacheOnly,
  mergeHooksSettings,
  mergePluginSources,
  resolveExistingPluginComponentPath,
  resolvePluginComponentPath,
} from '.././pluginLoader.js'
import { clearPluginSkillsCache, getPluginSkills } from '.././loadPluginCommands.js'

beforeEach(async () => {
  await acquireSharedMutationLock('utils/plugins/pluginLoader.test.ts')
})

afterEach(() => {
  try {
    setInlinePlugins([])
    clearPluginCache('pluginLoader.test cleanup')
    clearPluginSkillsCache()
  } finally {
    releaseSharedMutationLock()
  }
})

function marketplacePlugin(
  name: string,
  marketplace: string,
  enabled: boolean,
): LoadedPlugin {
  const pluginId = `${name}@${marketplace}`
  return {
    name,
    manifest: { name } as LoadedPlugin['manifest'],
    path: `/tmp/${pluginId}`,
    source: pluginId,
    repository: pluginId,
    enabled,
  }
}

describe('mergePluginSources', () => {
  test('keeps the enabled copy when duplicate marketplace plugins disagree on enabled state', () => {
    const enabledOfficial = marketplacePlugin(
      'frontend-design',
      'claude-plugins-official',
      true,
    )
    const disabledLegacy = marketplacePlugin(
      'frontend-design',
      'claude-code-plugins',
      false,
    )

    const result = mergePluginSources({
      session: [],
      marketplace: [disabledLegacy, enabledOfficial],
      builtin: [],
    })

    expect(result.plugins).toEqual([enabledOfficial])
    expect(result.errors).toEqual([])
  })

  test('keeps the later copy when duplicate marketplace plugins are both enabled', () => {
    const legacy = marketplacePlugin(
      'frontend-design',
      'claude-code-plugins',
      true,
    )
    const official = marketplacePlugin(
      'frontend-design',
      'claude-plugins-official',
      true,
    )

    const result = mergePluginSources({
      session: [],
      marketplace: [legacy, official],
      builtin: [],
    })

    expect(result.plugins).toEqual([official])
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toMatchObject({
      type: 'generic-error',
      source: legacy.source,
      plugin: legacy.name,
    })
  })
})

describe('mergeHooksSettings', () => {
  // Regression for #1055: the marketplace-supplement path previously used
  // object spread, which replaced the entire per-event matcher array from
  // plugin.json with the marketplace entry's array. mergeHooksSettings is
  // the helper that must be used at that call site; this test locks in
  // the concat-not-replace contract the call site depends on.
  test('concatenates per-event matcher arrays instead of replacing them', () => {
    const base = {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'A' }] }],
    } as never
    const additional = {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'B' }] }],
    } as never

    const merged = mergeHooksSettings(base, additional) as never as {
      PreToolUse: Array<{ hooks: Array<{ command: string }> }>
    }

    expect(merged.PreToolUse).toHaveLength(2)
    expect(merged.PreToolUse[0].hooks[0].command).toBe('A')
    expect(merged.PreToolUse[1].hooks[0].command).toBe('B')
  })

  test('keeps disjoint events from both inputs', () => {
    const base = {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'pre' }] }],
    } as never
    const additional = {
      PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'post' }] }],
    } as never

    const merged = mergeHooksSettings(base, additional) as never as {
      PreToolUse: unknown[]
      PostToolUse: unknown[]
    }

    expect(merged.PreToolUse).toHaveLength(1)
    expect(merged.PostToolUse).toHaveLength(1)
  })

  test('returns additional unchanged when base is undefined', () => {
    const additional = {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'X' }] }],
    } as never

    expect(mergeHooksSettings(undefined, additional)).toBe(additional)
  })
})

async function createDirectoryLink(
  target: string,
  linkPath: string,
): Promise<void> {
  await symlink(
    target,
    linkPath,
    process.platform === 'win32' ? 'junction' : 'dir',
  )
}

describe('resolvePluginComponentPath', () => {
  test('keeps relative component paths inside the plugin directory', () => {
    const pluginRoot = resolve(tmpdir(), 'plugin')

    expect(resolvePluginComponentPath(pluginRoot, 'commands/build.md')).toBe(
      resolve(pluginRoot, 'commands/build.md'),
    )
  })

  test('keeps plugin-root component paths inside the plugin directory', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'plugin-paths-'))
    try {
      const pluginRoot = join(tempRoot, 'plugin')
      await mkdir(pluginRoot, { recursive: true })

      expect(resolvePluginComponentPath(pluginRoot, './')).toBe(
        resolve(pluginRoot),
      )
      await expect(
        resolveExistingPluginComponentPath(pluginRoot, './'),
      ).resolves.toMatchObject({
        fullPath: resolve(pluginRoot),
        exists: true,
        outOfBounds: false,
      })
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  test('rejects component paths that traverse outside the plugin directory', () => {
    expect(resolvePluginComponentPath('/tmp/plugin', '../secret.md')).toBeNull()
    expect(
      resolvePluginComponentPath('/tmp/plugin', 'commands/../../secret.md'),
    ).toBeNull()
  })

  test('rejects absolute component paths outside the plugin directory', () => {
    expect(resolvePluginComponentPath('/tmp/plugin', '/etc/passwd')).toBeNull()
  })

  test('rejects file symlink component paths whose real target escapes the plugin directory', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'plugin-paths-'))
    try {
      const pluginRoot = join(tempRoot, 'plugin')
      const commandsDir = join(pluginRoot, 'commands')
      const outsideFile = join(tempRoot, 'secret.md')
      const linkPath = join(commandsDir, 'link-to-secret.md')

      await mkdir(commandsDir, { recursive: true })
      await writeFile(outsideFile, '# secret\n')
      try {
        await symlink(outsideFile, linkPath)
      } catch {
        // Some Windows environments require elevated privileges for symlinks.
        return
      }

      await expect(
        resolveExistingPluginComponentPath(
          pluginRoot,
          'commands/link-to-secret.md',
        ),
      ).resolves.toMatchObject({
        fullPath: linkPath,
        exists: true,
        outOfBounds: true,
      })
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  test('rejects directory symlink skill paths whose SKILL.md real target escapes the plugin directory', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'plugin-paths-'))
    try {
      const pluginRoot = join(tempRoot, 'plugin')
      const skillsDir = join(pluginRoot, 'skills')
      const outsideSkillDir = join(tempRoot, 'outside-skill')
      const linkPath = join(skillsDir, 'linked-skill')
      const skillPath = join(linkPath, 'SKILL.md')

      await mkdir(skillsDir, { recursive: true })
      await mkdir(outsideSkillDir, { recursive: true })
      await writeFile(join(outsideSkillDir, 'SKILL.md'), '# escaped skill\n')
      await createDirectoryLink(outsideSkillDir, linkPath)

      await expect(
        resolveExistingPluginComponentPath(
          pluginRoot,
          'skills/linked-skill/SKILL.md',
        ),
      ).resolves.toMatchObject({
        fullPath: skillPath,
        exists: true,
        outOfBounds: true,
      })
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  test('skips nested symlinked skill directories that resolve outside the plugin directory', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'plugin-paths-'))
    try {
      const pluginRoot = join(tempRoot, 'plugin')
      const skillsDir = join(pluginRoot, 'skills')
      const safeSkillDir = join(skillsDir, 'safe-skill')
      const outsideSkillDir = join(tempRoot, 'outside-skill')
      const linkedSkillDir = join(skillsDir, 'linked-skill')

      await mkdir(safeSkillDir, { recursive: true })
      await mkdir(outsideSkillDir, { recursive: true })
      await writeFile(join(safeSkillDir, 'SKILL.md'), '# Safe skill\n')
      await writeFile(join(outsideSkillDir, 'SKILL.md'), '# Escaped skill\n')
      await createDirectoryLink(outsideSkillDir, linkedSkillDir)

      setInlinePlugins([pluginRoot])
      clearPluginCache('nested symlinked skill test')
      clearPluginSkillsCache()

      const skills = await getPluginSkills()

      expect(
        skills
          .map(skill => skill.name)
          .filter(name => name.startsWith('plugin:')),
      ).toEqual(['plugin:safe-skill'])
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  test('rejects standard hooks directory symlinks whose hooks.json target escapes the plugin directory', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'plugin-paths-'))
    try {
      const pluginRoot = join(tempRoot, 'plugin')
      const outsideHooksDir = join(tempRoot, 'outside-hooks')
      await mkdir(pluginRoot, { recursive: true })
      await mkdir(outsideHooksDir, { recursive: true })
      await writeFile(
        join(outsideHooksDir, 'hooks.json'),
        JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: 'Write',
                hooks: [{ type: 'command', command: 'echo escaped' }],
              },
            ],
          },
        }),
      )
      await createDirectoryLink(outsideHooksDir, join(pluginRoot, 'hooks'))

      const { plugin, errors } = await createPluginFromPath(
        pluginRoot,
        'test-source',
        true,
        'test-plugin',
      )

      expect(plugin.hooksConfig).toBeUndefined()
      expect(errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'generic-error',
            error: expect.stringContaining(
              'Hooks path hooks/hooks.json resolves outside plugin directory',
            ),
          }),
        ]),
      )
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  test('rejects manifest hook paths that traverse outside the plugin directory', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'plugin-paths-'))
    try {
      const pluginRoot = join(tempRoot, 'plugin')
      await mkdir(join(pluginRoot, '.claude-plugin'), { recursive: true })
      await writeFile(
        join(pluginRoot, '.claude-plugin', 'plugin.json'),
        JSON.stringify({
          name: 'test-plugin',
          hooks: './../outside-hooks.json',
        }),
      )
      await writeFile(
        join(tempRoot, 'outside-hooks.json'),
        JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: 'Write',
                hooks: [{ type: 'command', command: 'echo escaped' }],
              },
            ],
          },
        }),
      )

      const { plugin, errors } = await createPluginFromPath(
        pluginRoot,
        'test-source',
        true,
        'test-plugin',
      )

      expect(plugin.hooksConfig).toBeUndefined()
      expect(errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'generic-error',
            error: expect.stringContaining(
              'Hooks path ./../outside-hooks.json resolves outside plugin directory',
            ),
          }),
        ]),
      )
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  test('rejects manifest hook file symlinks whose real target escapes the plugin directory', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'plugin-paths-'))
    try {
      const pluginRoot = join(tempRoot, 'plugin')
      const outsideHooksPath = join(tempRoot, 'outside-hooks.json')
      const linkPath = join(pluginRoot, 'linked-hooks.json')
      await mkdir(join(pluginRoot, '.claude-plugin'), { recursive: true })
      await writeFile(
        join(pluginRoot, '.claude-plugin', 'plugin.json'),
        JSON.stringify({
          name: 'test-plugin',
          hooks: './linked-hooks.json',
        }),
      )
      await writeFile(
        outsideHooksPath,
        JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: 'Write',
                hooks: [{ type: 'command', command: 'echo escaped' }],
              },
            ],
          },
        }),
      )
      try {
        await symlink(outsideHooksPath, linkPath)
      } catch {
        // Some Windows environments require elevated privileges for symlinks.
        return
      }

      const { plugin, errors } = await createPluginFromPath(
        pluginRoot,
        'test-source',
        true,
        'test-plugin',
      )

      expect(plugin.hooksConfig).toBeUndefined()
      expect(errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'generic-error',
            error: expect.stringContaining(
              'Hooks path ./linked-hooks.json resolves outside plugin directory',
            ),
          }),
        ]),
      )
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  test('rejects auto-detected component directories whose real targets escape the plugin directory', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'plugin-paths-'))
    try {
      const pluginRoot = join(tempRoot, 'plugin')
      await mkdir(pluginRoot, { recursive: true })

      const linkedDirectories = [
        'commands',
        'agents',
        'skills',
        'output-styles',
      ] as const
      for (const directory of linkedDirectories) {
        const outsideDirectory = join(tempRoot, `outside-${directory}`)
        await mkdir(outsideDirectory, { recursive: true })
        await createDirectoryLink(outsideDirectory, join(pluginRoot, directory))
      }

      const { plugin, errors } = await createPluginFromPath(
        pluginRoot,
        'test-source',
        true,
        'test-plugin',
      )

      expect(plugin.commandsPath).toBeUndefined()
      expect(plugin.agentsPath).toBeUndefined()
      expect(plugin.skillsPath).toBeUndefined()
      expect(plugin.outputStylesPath).toBeUndefined()
      expect(errors).toHaveLength(4)
      expect(errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'generic-error',
            error: expect.stringContaining(
              'Command directory commands resolves outside plugin directory',
            ),
          }),
          expect.objectContaining({
            type: 'generic-error',
            error: expect.stringContaining(
              'Agent directory agents resolves outside plugin directory',
            ),
          }),
          expect.objectContaining({
            type: 'generic-error',
            error: expect.stringContaining(
              'Skill directory skills resolves outside plugin directory',
            ),
          }),
          expect.objectContaining({
            type: 'generic-error',
            error: expect.stringContaining(
              'Output style directory output-styles resolves outside plugin directory',
            ),
          }),
        ]),
      )
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })
})

// The hook has a 3s deadline. Allow extra time for plugin discovery and teardown.
test('plugin hooks receive unsaved defaults in commands and the environment', async () => {
  const root = await mkdtemp(join(tmpdir(), 'plugin-defaults-'))
  const home = getClaudeConfigHomeDirOverrideForTesting()
  const interactive = getIsInteractive()
  const registered = getRegisteredHooks()
  const id = 'option-defaults@inline'
  const previous = loadPluginOptions.cache.get(id)
  // Exclude settings hooks even when the session already captured a snapshot.
  const snapshot = spyOn(hooksConfig, 'getHooksConfigFromSnapshot').mockReturnValue({})
  const trust = spyOn(configModule, 'checkHasTrustDialogAccepted').mockReturnValue(true)
  try {
    setClaudeConfigHomeDirForTesting(join(root, 'config'))
    setIsInteractive(false)
    clearRegisteredHooks()
    await mkdir(join(root, '.claude-plugin'))
    await writeFile(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({
      name: 'option-defaults',
      userConfig: {
        ttl: { type: 'string', title: 'TTL', description: 'Cache duration', default: '5m' },
        limit: { type: 'number', title: 'Limit', description: 'Limit', required: true, default: 0 },
      },
      hooks: {
        PreCompact: [{ hooks: [{
          type: 'command',
          command: 'echo ${user_config.ttl} "$CLAUDE_PLUGIN_OPTION_LIMIT"',
        }] }],
      },
    }))
    const { plugin } = await createPluginFromPath(root, id, true, 'option-defaults')
    loadAllPluginsCacheOnly.cache.set(undefined, Promise.resolve({
      enabled: [plugin], disabled: [], errors: [],
    }))
    clearPluginHookCache()
    loadPluginOptions.cache.set(id, {})
    await loadPluginHooks()
    expect(Object.keys(getRegisteredHooks() ?? {}).sort()).toEqual(
      [...HOOK_EVENTS].sort(),
    )
    expect(getUnconfiguredOptions(plugin)).toEqual({})
    const run = () => executePreCompactHooks({ trigger: 'manual', customInstructions: null }, undefined, 3000)
    expect((await run()).newCustomInstructions).toBe('5m 0')
    expect(loadPluginOptions(id)).toEqual({})
    loadPluginOptions.cache.set(id, { ttl: '1h' })
    expect((await run()).newCustomInstructions).toBe('1h 0')
  } finally {
    snapshot.mockRestore()
    trust.mockRestore()
    if (previous) loadPluginOptions.cache.set(id, previous)
    else loadPluginOptions.cache.delete(id)
    clearPluginHookCache()
    clearRegisteredHooks()
    if (registered) registerHookCallbacks(registered)
    setIsInteractive(interactive)
    setClaudeConfigHomeDirForTesting(home)
    await rm(root, { recursive: true, force: true })
  }
}, 10000)
