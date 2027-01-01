import { feature } from 'bun:bundle'
import { expect, spyOn, test } from 'bun:test'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import * as hooks from '../postSamplingHooks.js'
import { initSkillImprovement } from '../skillImprovement.js'

test('skill improvement registration requires both the build flag and user opt-in', () => {
  const restore = snapshotEnv(['OPENCLAUDE_SKILL_IMPROVEMENT'], { clear: true })
  const register = spyOn(hooks, 'registerPostSamplingHook').mockImplementation(() => {})
  try {
    initSkillImprovement()
    expect(register).not.toHaveBeenCalled()
    process.env.OPENCLAUDE_SKILL_IMPROVEMENT = '1'
    initSkillImprovement()
    expect(register).toHaveBeenCalledTimes(feature('SKILL_IMPROVEMENT') ? 1 : 0)
  } finally {
    register.mockRestore()
    restore()
  }
})
