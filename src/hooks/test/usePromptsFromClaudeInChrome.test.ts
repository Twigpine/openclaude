import { expect, test } from 'bun:test'

import { getClaudeInChromePermissionMode } from '../usePromptsFromClaudeInChrome.tsx'

test('only full access turns off browser permission checks', () => {
  // Bypass still keeps the CLI's hard safety prompts, so the browser must ask.
  for (const mode of ['default', 'acceptEdits', 'plan', 'dontAsk', 'auto', 'bypassPermissions'] as const) {
    expect(getClaudeInChromePermissionMode(mode)).toBe('ask')
  }
  expect(getClaudeInChromePermissionMode('fullAccess')).toBe('skip_all_permission_checks')
})
