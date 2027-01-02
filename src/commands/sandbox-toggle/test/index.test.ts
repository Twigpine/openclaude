import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { SandboxManager } from '../../../utils/sandbox/sandbox-adapter.js'
import command from '../index.js'

// Regression for the "/<anything> freezes on /simplify" bug: building the
// command search index renders every command's description, and this command's
// `get description()` reads SandboxManager.checkDependencies().errors. When
// checkDependencies() returned null at runtime, `.errors` threw, which rejected
// the whole suggestion update and froze the slash-command dropdown.
describe('sandbox command description getter', () => {
  let spies: Array<ReturnType<typeof spyOn>> = []

  afterEach(() => {
    for (const spy of spies) {
      spy.mockRestore()
    }
    spies = []
  })

  function stubManager(): void {
    spies.push(
      spyOn(SandboxManager, 'isSandboxingEnabled').mockReturnValue(false),
      spyOn(SandboxManager, 'isAutoAllowBashIfSandboxedEnabled').mockReturnValue(
        false,
      ),
      spyOn(SandboxManager, 'areUnsandboxedCommandsAllowed').mockReturnValue(
        false,
      ),
      spyOn(SandboxManager, 'areSandboxSettingsLockedByPolicy').mockReturnValue(
        false,
      ),
    )
  }

  test('does not throw when checkDependencies() returns null', () => {
    stubManager()
    spies.push(
      spyOn(SandboxManager, 'checkDependencies').mockReturnValue(
        null as unknown as ReturnType<typeof SandboxManager.checkDependencies>,
      ),
    )

    let description: string | undefined
    expect(() => {
      description = command.description
    }).not.toThrow()
    expect(typeof description).toBe('string')
  })
})
