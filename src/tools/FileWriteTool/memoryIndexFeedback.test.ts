import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getIsInteractive, setIsInteractive } from '../../bootstrap/state.js'
import { MAX_ENTRYPOINT_LINES } from '../../memdir/memdir.js'
import { runWithCwdOverride } from '../../utils/cwd.js'
import { FileEditTool } from '../FileEditTool/FileEditTool.js'
import { FileWriteTool } from './FileWriteTool.js'

// End-to-end through call() + mapToolResultToToolResultBlockParam: a write or
// edit that leaves a memory index over the load cap still succeeds, and the
// model-facing tool result says so. Uses a project-scope agent memory index
// (<cwd>/.openclaude/agent-memory/<agent>/MEMORY.md) so everything stays in a
// temp dir.

const ENTRY = '- [Topic](topic.md) — hook'
const UNDER_CAP = Array.from({ length: 10 }, () => ENTRY).join('\n')
const OVER_CAP = Array.from(
  { length: MAX_ENTRYPOINT_LINES + 5 },
  () => ENTRY,
).join('\n')

const ENV_KEYS = [
  'OPENCLAUDE_DISABLE_AUTO_MEMORY',
  'OPENCLAUDE_SIMPLE',
  'OPENCLAUDE_REMOTE',
  'OPENCLAUDE_REMOTE_MEMORY_DIR',
] as const

type WriteCall = typeof FileWriteTool.call
type EditCall = typeof FileEditTool.call

let originalEnv: Record<string, string | undefined> = {}
let originalInteractive = false
let cwd = ''
let context: Parameters<WriteCall>[1]
const parentMessage = {
  uuid: 'test-uuid',
} as unknown as Parameters<WriteCall>[3]
const canUseTool = undefined as unknown as Parameters<WriteCall>[2]

beforeEach(() => {
  originalEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
  for (const key of ENV_KEYS) {
    delete process.env[key]
  }
  originalInteractive = getIsInteractive()
  setIsInteractive(true)
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-feedback-')))
  context = {
    readFileState: new Map(),
    updateFileHistoryState: () => {},
  } as unknown as Parameters<WriteCall>[1]
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = originalEnv[key]
    }
  }
  setIsInteractive(originalInteractive)
  rmSync(cwd, { recursive: true, force: true })
})

async function write(filePath: string, content: string): Promise<string> {
  const { data } = await FileWriteTool.call(
    { file_path: filePath, content },
    context,
    canUseTool,
    parentMessage,
  )
  return FileWriteTool.mapToolResultToToolResultBlockParam(data, 'id')
    .content as string
}

async function edit(
  filePath: string,
  oldString: string,
  newString: string,
): Promise<string> {
  const { data } = await FileEditTool.call(
    { file_path: filePath, old_string: oldString, new_string: newString },
    context as unknown as Parameters<EditCall>[1],
    canUseTool as unknown as Parameters<EditCall>[2],
    parentMessage as Parameters<EditCall>[3],
  )
  return FileEditTool.mapToolResultToToolResultBlockParam(data, 'id')
    .content as string
}

describe('memory index size feedback in file tool results', () => {
  test('Write to a memory index over the cap succeeds and warns', async () => {
    await runWithCwdOverride(cwd, async () => {
      const index = join(cwd, '.openclaude', 'agent-memory', 'rev', 'MEMORY.md')
      const result = await write(index, OVER_CAP)

      expect(result).toStartWith(`File created successfully at: ${index}\n\n`)
      expect(result).toContain('WARNING: MEMORY.md is now')
      expect(result).toContain(
        `${MAX_ENTRYPOINT_LINES + 5} lines (cap: ${MAX_ENTRYPOINT_LINES}, over by 5)`,
      )
      // The write is not blocked, rolled back, or truncated.
      expect(readFileSync(index, 'utf8')).toBe(OVER_CAP)
    })
  })

  test('Write to a small memory index gets no feedback', async () => {
    await runWithCwdOverride(cwd, async () => {
      const index = join(cwd, '.openclaude', 'agent-memory', 'rev', 'MEMORY.md')
      expect(await write(index, UNDER_CAP)).toBe(
        `File created successfully at: ${index}`,
      )
    })
  })

  test('Edit that pushes a memory index over the cap succeeds and warns', async () => {
    await runWithCwdOverride(cwd, async () => {
      const index = join(cwd, '.openclaude', 'agent-memory', 'rev', 'MEMORY.md')
      await write(index, `${UNDER_CAP}\n- tail`)
      const result = await edit(index, '- tail', OVER_CAP)

      expect(result).toStartWith(
        `The file ${index} has been updated successfully.\n\n`,
      )
      expect(result).toContain('WARNING: MEMORY.md is now')
      expect(result).toContain('will NOT be loaded in future sessions')
      expect(readFileSync(index, 'utf8')).toBe(`${UNDER_CAP}\n${OVER_CAP}`)
    })
  })

  test('Write and Edit of a non-memory file are unaffected', async () => {
    await runWithCwdOverride(cwd, async () => {
      // Same name and same oversized content, but not a memory index.
      const file = join(cwd, 'docs', 'MEMORY.md')
      expect(await write(file, `${OVER_CAP}\n- tail`)).toBe(
        `File created successfully at: ${file}`,
      )
      expect(await edit(file, '- tail', '- end')).toBe(
        `The file ${file} has been updated successfully.`,
      )
    })
  })
})
