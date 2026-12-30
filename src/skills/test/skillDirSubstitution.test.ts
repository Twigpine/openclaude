import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'bun:test'

import { setInlinePlugins } from '../../bootstrap/state.js'
import { clearCommandsCache } from '../../commands.js'
import {
  enableUserAndProjectSettingSources,
  restoreSettingState,
} from '../../test/settingSourceState.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
import {
  clearPluginSkillsCache,
  getPluginSkills,
} from '../../utils/plugins/loadPluginCommands.js'
import { clearPluginCache } from '../../utils/plugins/pluginLoader.js'
import { getSkillDirCommands } from '../loadSkillsDir.js'

describe('${CLAUDE_SKILL_DIR} substitution with $ characters in path', () => {
  test('preserves $&, $$, $`, and $\' literally in substituted skill paths', async () => {
    await acquireSharedMutationLock('skillDirSubstitution.test.ts')
    const tempBase = mkdtempSync(join(tmpdir(), 'skill-dollar-test-'))
    const prevSettings = enableUserAndProjectSettingSources()
    try {
      const projectRoot = join(tempBase, "proj-$&-$$-$`-$'")
      const skillDir = join(projectRoot, '.openclaude', 'skills', 'dollar-skill')
      mkdirSync(skillDir, { recursive: true })
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        [
          '---',
          'description: test dollar substitution',
          '---',
          'Run ${CLAUDE_SKILL_DIR}/script.sh with ${CLAUDE_SKILL_DIR}/config.json',
          '',
        ].join('\n'),
        'utf8',
      )

      clearCommandsCache()
      const skills = await getSkillDirCommands(projectRoot)
      const skill = skills.find(
        s => s.type === 'prompt' && s.name === 'dollar-skill',
      )
      assert.ok(skill && skill.type === 'prompt', 'expected dollar-skill to be loaded')

      const prompt = await skill.getPromptForCommand('', {
        getAppState: () => ({
          toolPermissionContext: {
            alwaysAllowRules: {},
          },
        }),
      } as never)

      const text = prompt
        .map(block => ('text' in block ? block.text : ''))
        .join('\n')
      const expectedDir =
        process.platform === 'win32'
          ? skillDir.replace(/\\/g, '/')
          : skillDir

      assert.ok(
        text.includes(`Run ${expectedDir}/script.sh with ${expectedDir}/config.json`),
        `expected literal skill dir in prompt, got:\n${text}`,
      )
    } finally {
      restoreSettingState(prevSettings)
      clearCommandsCache()
      rmSync(tempBase, { recursive: true, force: true })
      releaseSharedMutationLock()
    }
  })

  test('preserves $&, $$, $`, and $\' literally in substituted plugin skill paths', async () => {
    await acquireSharedMutationLock('skillDirSubstitution.test.ts:plugin')
    const tempBase = mkdtempSync(join(tmpdir(), 'plugin-skill-dollar-test-'))
    try {
      const pluginRoot = join(tempBase, "plugin-$&-$$-$`-$'")
      const skillDir = join(pluginRoot, 'skills', 'dollar-plugin-skill')
      mkdirSync(skillDir, { recursive: true })
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        [
          '---',
          'description: test plugin dollar substitution',
          '---',
          'Run ${CLAUDE_SKILL_DIR}/script.sh with ${CLAUDE_SKILL_DIR}/config.json',
          '',
        ].join('\n'),
        'utf8',
      )

      setInlinePlugins([pluginRoot])
      clearPluginCache('plugin skill dollar substitution test')
      clearPluginSkillsCache()

      const skills = await getPluginSkills()
      const skill = skills.find(
        s => s.type === 'prompt' && s.name.endsWith(':dollar-plugin-skill'),
      )
      assert.ok(
        skill && skill.type === 'prompt',
        'expected dollar-plugin-skill to be loaded',
      )

      const prompt = await skill.getPromptForCommand('', {
        getAppState: () => ({
          toolPermissionContext: {
            alwaysAllowRules: {},
          },
        }),
      } as never)

      const text = prompt
        .map(block => ('text' in block ? block.text : ''))
        .join('\n')
      const expectedDir =
        process.platform === 'win32'
          ? skillDir.replace(/\\/g, '/')
          : skillDir

      assert.ok(
        text.includes(`Run ${expectedDir}/script.sh with ${expectedDir}/config.json`),
        `expected literal plugin skill dir in prompt, got:\n${text}`,
      )
    } finally {
      setInlinePlugins([])
      clearPluginCache('plugin skill dollar substitution test cleanup')
      clearPluginSkillsCache()
      rmSync(tempBase, { recursive: true, force: true })
      releaseSharedMutationLock()
    }
  })
})
