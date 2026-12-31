import { describe, test, expect } from 'bun:test'
import {
  clearRegisteredHooks,
  registerHookCallbacks,
} from '../bootstrap/state.js'
import { analyzeContinuationIntent } from '../utils/continuation.js'
import { getMatchingHooks } from '../utils/hooks.js'
import type { PluginHookMatcher } from '../utils/settings/types.js'

describe('Agent loop continuation nudge', () => {
  test('detects transition intent, mixed intent, and structural truncation while suppressing completion', () => {
    expect(analyzeContinuationIntent('So now I will start task 2').shouldNudge).toBe(true)
    expect(analyzeContinuationIntent('I will now do the following').shouldNudge).toBe(true)
    expect(analyzeContinuationIntent('Task finished').shouldNudge).toBe(false)
    expect(analyzeContinuationIntent('The analysis is complete and no code changes are needed here').shouldNudge).toBe(false)
    expect(analyzeContinuationIntent('I changed package.json and src/query.ts and added tests').shouldNudge).toBe(false)
    expect(analyzeContinuationIntent('This should be ready after the latest test updates').shouldNudge).toBe(false)

    // Mixed intent: late continuation survives earlier completion
    expect(analyzeContinuationIntent('Task 1 is done. Let me update the status.').shouldNudge).toBe(true)
    expect(analyzeContinuationIntent('Task 1 finished. I will now run tests.').shouldNudge).toBe(true)
    expect(analyzeContinuationIntent('Analysis complete. Now I will edit src/query.ts').shouldNudge).toBe(true)

    // Structural truncation survives earlier completion
    expect(analyzeContinuationIntent('Setup is complete. Here is the code:\n```typescript\nfunction run() {').shouldNudge).toBe(true)
    expect(analyzeContinuationIntent('Task complete. Please inspect (src/query.ts').shouldNudge).toBe(true)
    expect(analyzeContinuationIntent('The analysis is done and now I am editing files and').shouldNudge).toBe(true)
    expect(analyzeContinuationIntent('The plan is as follows:').shouldNudge).toBe(true)
  })

  test('imperative and declarative patterns trigger continuation without matching user-directed advice', () => {
    expect(analyzeContinuationIntent('Need to update the config').shouldNudge).toBe(true)
    expect(analyzeContinuationIntent('Now run the tests.').shouldNudge).toBe(true)
    expect(analyzeContinuationIntent('Next I will fix the bug.').shouldNudge).toBe(true)
    expect(analyzeContinuationIntent('Next we need to add tests.').shouldNudge).toBe(true)
    expect(analyzeContinuationIntent('Now I will compile the source').shouldNudge).toBe(true)

    expect(analyzeContinuationIntent('Now you can run the app').shouldNudge).toBe(false)
    expect(analyzeContinuationIntent('You need to update the config.').shouldNudge).toBe(false)
    expect(analyzeContinuationIntent('We need to deploy the changes.').shouldNudge).toBe(false)
  })

  test('present-progressive action verbs trigger continuation but passive/non-action verbs do not', () => {
    expect(analyzeContinuationIntent('Task done. Now processing the next batch.').shouldNudge).toBe(true)
    expect(analyzeContinuationIntent('Finished step 1. Now compiling the assets.').shouldNudge).toBe(true)
    expect(analyzeContinuationIntent('Complete. Now deploying to staging.').shouldNudge).toBe(true)

    expect(analyzeContinuationIntent('Now being processed by the system').shouldNudge).toBe(false)
    expect(analyzeContinuationIntent('Now waiting for user input').shouldNudge).toBe(false)
    expect(analyzeContinuationIntent('Now having some issues').shouldNudge).toBe(false)
    expect(analyzeContinuationIntent('All tests pass. Task done.').shouldNudge).toBe(false)
  })
})

describe('Plugin hook deduplication', () => {
  test('deduplicates identical plugin hooks across key orderings while preserving distinct plugin roots', async () => {
    const hookA: PluginHookMatcher = {
      pluginId: 'claude-mem@thedotmack',
      pluginName: 'claude-mem',
      pluginRoot: '/plugins/claude-mem-a',
      matcher: 'startup',
      hooks: [
        {
          async: true,
          command: 'node hook.js',
          statusMessage: 'warming cache',
          type: 'command',
        },
      ],
    }
    const hookB: PluginHookMatcher = {
      pluginId: 'claude-mem@thedotmack',
      pluginName: 'claude-mem',
      pluginRoot: '/plugins/claude-mem-a',
      matcher: 'startup',
      hooks: [
        {
          command: 'node hook.js',
          type: 'command',
          statusMessage: 'warming cache',
          async: true,
        },
      ],
    }
    const hookDifferentRoot: PluginHookMatcher = {
      ...hookA,
      pluginRoot: '/plugins/claude-mem-b',
    }

    try {
      registerHookCallbacks({
        SessionStart: [hookA, hookB, hookDifferentRoot],
      })

      const matched = await getMatchingHooks(
        undefined,
        'test-session',
        'SessionStart',
        {
          hook_event_name: 'SessionStart',
          source: 'startup',
        } as never,
      )

      expect(matched).toHaveLength(2)
      expect(matched.map(hook => hook.pluginRoot)).toEqual([
        '/plugins/claude-mem-a',
        '/plugins/claude-mem-b',
      ])
    } finally {
      clearRegisteredHooks()
    }
  })
})
