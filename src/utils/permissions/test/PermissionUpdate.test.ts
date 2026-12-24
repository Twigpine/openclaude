import { describe, expect, test } from 'bun:test'

import { getEmptyToolPermissionContext } from '../../../Tool.js'
import { TASK_STOP_TOOL_NAME } from '../../../tools/TaskStopTool/prompt.js'
import { applyPermissionUpdate } from '../PermissionUpdate.js'

describe('applyPermissionUpdate', () => {
  test('removeRules normalizes stored rules before matching removals', () => {
    const updated = applyPermissionUpdate(
      {
        ...getEmptyToolPermissionContext(),
        alwaysAllowRules: {
          userSettings: ['Bash(*)', 'Bash(npm run:*)'],
        },
      },
      {
        type: 'removeRules',
        rules: [{ toolName: 'Bash' }],
        behavior: 'allow',
        destination: 'userSettings',
      },
    )

    expect(updated.alwaysAllowRules.userSettings).toEqual(['Bash(npm run:*)'])
  })

  test('removeRules matches legacy tool names against their canonical name', () => {
    const updated = applyPermissionUpdate(
      {
        ...getEmptyToolPermissionContext(),
        alwaysAllowRules: {
          userSettings: ['KillShell', TASK_STOP_TOOL_NAME, 'Bash'],
        },
      },
      {
        type: 'removeRules',
        rules: [{ toolName: TASK_STOP_TOOL_NAME }],
        behavior: 'allow',
        destination: 'userSettings',
      },
    )

    expect(updated.alwaysAllowRules.userSettings).toEqual(['Bash'])
  })
})
