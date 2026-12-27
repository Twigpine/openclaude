import { expect, test } from 'bun:test'

import { STATUSLINE_SETUP_AGENT } from '../statuslineSetup.js'

test('the setup prompt says that response.state follows the model request, not tools', () => {
  const prompt = STATUSLINE_SETUP_AGENT.getSystemPrompt({} as never)
  const stateLine = prompt
    .split('\n')
    .find(line => line.includes('"idle" | "waiting" | "streaming"'))

  expect(stateLine).toContain('State of the model request, not of tools')
  expect(stateLine).toContain('idle: no request is running')
})
