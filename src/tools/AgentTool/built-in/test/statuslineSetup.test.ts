import { expect, test } from 'bun:test'

import { STATUSLINE_SETUP_AGENT } from '../statuslineSetup.js'

test('the setup prompt says that response.state is idle while a tool runs', () => {
  const prompt = STATUSLINE_SETUP_AGENT.getSystemPrompt({} as never)
  const stateLine = prompt
    .split('\n')
    .find(line => line.includes('"idle" | "waiting" | "streaming"'))

  expect(stateLine).toContain('Running a tool counts as idle')
})
