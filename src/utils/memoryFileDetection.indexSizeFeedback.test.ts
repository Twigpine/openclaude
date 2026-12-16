import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'fs'
import { dirname, join } from 'path'
import { getIsInteractive, setIsInteractive } from '../bootstrap/state.js'
import {
  getEntrypointSizeFeedback,
  MAX_ENTRYPOINT_LINES,
} from '../memdir/memdir.js'
import { getAutoMemEntrypoint, isAutoMemoryEnabled } from '../memdir/paths.js'
import { getAgentMemoryEntrypoint } from '../tools/AgentTool/agentMemory.js'
import { FileEditTool } from '../tools/FileEditTool/FileEditTool.js'
import { FileWriteTool } from '../tools/FileWriteTool/FileWriteTool.js'
import {
  getMemoryIndexSizeFeedback,
  isMemoryEntrypointFile,
} from './memoryFileDetection.js'

const OVER_CAP = Array.from(
  { length: MAX_ENTRYPOINT_LINES + 5 },
  () => '- [Topic](topic.md) — hook',
).join('\n')

const ENV_KEYS = [
  'OPENCLAUDE_DISABLE_AUTO_MEMORY',
  'OPENCLAUDE_SIMPLE',
  'OPENCLAUDE_REMOTE',
  'OPENCLAUDE_REMOTE_MEMORY_DIR',
] as const

let originalEnv: Record<string, string | undefined> = {}
let originalInteractive = false

beforeEach(() => {
  originalEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
  for (const key of ENV_KEYS) {
    delete process.env[key]
  }
  originalInteractive = getIsInteractive()
  setIsInteractive(true)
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
})

describe('getMemoryIndexSizeFeedback', () => {
  test('gives feedback for an over-cap write to the auto-memory index', () => {
    expect(isAutoMemoryEnabled()).toBe(true)
    const feedback = getMemoryIndexSizeFeedback(getAutoMemEntrypoint(), OVER_CAP)
    expect(feedback).toStartWith('WARNING: MEMORY.md is now')
    expect(feedback).toContain('over by 5')
  })

  test('gives feedback for an over-cap write to an agent memory index', () => {
    for (const scope of ['user', 'project', 'local'] as const) {
      const entrypoint = getAgentMemoryEntrypoint('reviewer', scope)
      expect(getMemoryIndexSizeFeedback(entrypoint, OVER_CAP)).toStartWith(
        'WARNING: MEMORY.md is now',
      )
    }
  })

  test('stays silent for a small memory index', () => {
    expect(
      getMemoryIndexSizeFeedback(getAutoMemEntrypoint(), '- [A](a.md) — a'),
    ).toBeNull()
  })

  test('ignores files that are not a loaded memory index', () => {
    const autoMemDir = dirname(getAutoMemEntrypoint())
    const agentDir = dirname(getAgentMemoryEntrypoint('reviewer', 'project'))
    const notIndexes = [
      // Topic file next to the index.
      join(autoMemDir, 'topic.md'),
      // MEMORY.md that is not at an index location.
      join(autoMemDir, 'nested', 'MEMORY.md'),
      join(agentDir, 'nested', 'MEMORY.md'),
      join(dirname(agentDir), 'MEMORY.md'),
      join(process.cwd(), 'MEMORY.md'),
      join(process.cwd(), 'src', 'index.ts'),
    ]
    for (const filePath of notIndexes) {
      expect(isMemoryEntrypointFile(filePath)).toBe(false)
      expect(getMemoryIndexSizeFeedback(filePath, OVER_CAP)).toBeNull()
    }
  })

  test('ignores the index when auto memory is disabled', () => {
    process.env.OPENCLAUDE_DISABLE_AUTO_MEMORY = '1'
    expect(
      getMemoryIndexSizeFeedback(getAutoMemEntrypoint(), OVER_CAP),
    ).toBeNull()
  })

  test('never reads the filesystem', () => {
    const readSync = spyOn(fs, 'readFileSync')
    const statSync = spyOn(fs, 'statSync')
    try {
      getMemoryIndexSizeFeedback(join(process.cwd(), 'src', 'a.ts'), OVER_CAP)
      getMemoryIndexSizeFeedback(getAutoMemEntrypoint(), OVER_CAP)
      expect(readSync).not.toHaveBeenCalled()
      expect(statSync).not.toHaveBeenCalled()
    } finally {
      readSync.mockRestore()
      statSync.mockRestore()
    }
  })
})

describe('file tool results carry memory index feedback', () => {
  const feedback = getEntrypointSizeFeedback(OVER_CAP)!

  test('FileWriteTool appends it for create and update', () => {
    const base = {
      filePath: '/mem/MEMORY.md',
      content: OVER_CAP,
      structuredPatch: [],
      originalFile: null,
    }
    const created = FileWriteTool.mapToolResultToToolResultBlockParam(
      { ...base, type: 'create', memoryIndexFeedback: feedback },
      'id',
    )
    expect(created.content).toBe(
      `File created successfully at: /mem/MEMORY.md\n\n${feedback}`,
    )
    const updated = FileWriteTool.mapToolResultToToolResultBlockParam(
      { ...base, type: 'update', memoryIndexFeedback: feedback },
      'id',
    )
    expect(updated.content).toBe(
      `The file /mem/MEMORY.md has been updated successfully.\n\n${feedback}`,
    )
  })

  test('FileWriteTool result is unchanged without feedback', () => {
    const result = FileWriteTool.mapToolResultToToolResultBlockParam(
      {
        type: 'create',
        filePath: '/repo/a.ts',
        content: 'x',
        structuredPatch: [],
        originalFile: null,
      },
      'id',
    )
    expect(result.content).toBe('File created successfully at: /repo/a.ts')
  })

  test('FileEditTool appends it, and is unchanged without feedback', () => {
    const base = {
      filePath: '/mem/MEMORY.md',
      oldString: 'a',
      newString: 'b',
      originalFile: 'a',
      structuredPatch: [],
      userModified: false,
      replaceAll: false,
    }
    expect(
      FileEditTool.mapToolResultToToolResultBlockParam(
        { ...base, memoryIndexFeedback: feedback },
        'id',
      ).content,
    ).toBe(
      `The file /mem/MEMORY.md has been updated successfully.\n\n${feedback}`,
    )
    expect(
      FileEditTool.mapToolResultToToolResultBlockParam(
        { ...base, replaceAll: true, memoryIndexFeedback: feedback },
        'id',
      ).content,
    ).toBe(
      `The file /mem/MEMORY.md has been updated. All occurrences were successfully replaced.\n\n${feedback}`,
    )
    expect(
      FileEditTool.mapToolResultToToolResultBlockParam(base, 'id').content,
    ).toBe('The file /mem/MEMORY.md has been updated successfully.')
  })
})
