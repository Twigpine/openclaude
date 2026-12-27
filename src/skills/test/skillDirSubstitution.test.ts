import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'bun:test'

import { clearCommandsCache } from '../../commands.js'
import {
  enableUserAndProjectSettingSources,
  restoreSettingState,
} from '../../test/settingSourceState.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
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
      const resolvedSkillDir = realpathSync(skillDir)
      const expectedDir =
        process.platform === 'win32'
          ? resolvedSkillDir.replace(/\\/g, '/')
          : resolvedSkillDir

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
})
