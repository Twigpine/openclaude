import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { ToolUseContext } from '../../../Tool.js'
import { getEmptyToolPermissionContext } from '../../../Tool.js'
import { FileEditTool } from '../FileEditTool.js'

describe('FileEditTool.validateInput settings.json simulation', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  function createSettingsFixture(content: string): {
    settingsPath: string
    context: ToolUseContext
  } {
    const dir = mkdtempSync(join(tmpdir(), 'openclaude-file-edit-'))
    tempDirs.push(dir)
    const claudeDir = join(dir, '.claude')
    mkdirSync(claudeDir, { recursive: true })
    const settingsPath = join(claudeDir, 'settings.json')
    writeFileSync(settingsPath, content, 'utf8')

    const readFileState = new Map([
      [
        settingsPath,
        {
          content,
          timestamp: Date.now() + 60_000,
          offset: undefined,
          limit: undefined,
        },
      ],
    ])

    const context = {
      getAppState: () => ({
        toolPermissionContext: getEmptyToolPermissionContext(),
      }),
      readFileState,
    } as unknown as ToolUseContext

    return { settingsPath, context }
  }

  test('does not expand $-replacement patterns when validating single edit to .claude/settings.json', async () => {
    const original = '{\n  "env": {\n    "FOO": "bar"\n  }\n}\n'
    const { settingsPath, context } = createSettingsFixture(original)

    const result = await FileEditTool.validateInput!(
      {
        file_path: settingsPath,
        old_string: '"FOO": "bar"',
        new_string: '"FOO": "echo $\'hello\'"',
      },
      context,
    )

    expect(result.result).toBe(true)
  })

  test('does not expand $-replacement patterns when validating replace_all edit to .claude/settings.json', async () => {
    const original =
      '{\n  "env": {\n    "FOO": "bar",\n    "BAZ": "bar"\n  }\n}\n'
    const { settingsPath, context } = createSettingsFixture(original)

    const result = await FileEditTool.validateInput!(
      {
        file_path: settingsPath,
        old_string: '"bar"',
        new_string: '"$\'value"',
        replace_all: true,
      },
      context,
    )

    expect(result.result).toBe(true)
  })

  test('still rejects edits that produce invalid .claude/settings.json', async () => {
    const original = '{\n  "env": {\n    "FOO": "bar"\n  }\n}\n'
    const { settingsPath, context } = createSettingsFixture(original)

    const result = await FileEditTool.validateInput!(
      {
        file_path: settingsPath,
        old_string: '"FOO": "bar"',
        new_string: '"FOO": invalid',
      },
      context,
    )

    expect(result.result).toBe(false)
    if (!result.result) {
      expect(result.errorCode).toBe(10)
    }
  })

  test('applies preserveQuoteStyle when simulating curly-quote normalized edits to .claude/settings.json', async () => {
    const original = '{\n  "env": {\n    "FOO": "say \u201chi\u201d"\n  }\n}\n'
    const { settingsPath, context } = createSettingsFixture(original)

    const result = await FileEditTool.validateInput!(
      {
        file_path: settingsPath,
        old_string: '"FOO": "say "hi""',
        new_string: '"FOO": "say $\'bye\'"',
      },
      context,
    )

    expect(result.result).toBe(false)
    if (!result.result) {
      expect(result.errorCode).toBe(10)
    }
  })
})
