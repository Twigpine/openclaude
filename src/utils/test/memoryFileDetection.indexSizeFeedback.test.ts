import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'fs'
import { mkdtempSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { getIsInteractive, setIsInteractive } from '../../bootstrap/state.js'
import {
  getEntrypointSizeFeedback,
  MAX_ENTRYPOINT_BYTES,
  MAX_ENTRYPOINT_LINES,
} from '../../memdir/memdir.js'
import {
  getAutoMemEntrypoint,
  getAutoMemPath,
  isAutoMemoryEnabled,
} from '../../memdir/paths.js'
import { getAgentMemoryEntrypoint } from '../../tools/AgentTool/agentMemory.js'
import { FileEditTool } from '../../tools/FileEditTool/FileEditTool.js'
import { FileWriteTool } from '../../tools/FileWriteTool/FileWriteTool.js'
import { processMemoryFile } from '.././claudemd.js'
import {
  getClaudeConfigHomeDirOverrideForTesting,
  setClaudeConfigHomeDirForTesting,
} from '.././envUtils.js'
import {
  getMemoryIndexSizeFeedback,
  isMemoryEntrypointFile,
} from '.././memoryFileDetection.js'
import { resetSettingsCache } from '.././settings/settingsCache.js'

const OVER_CAP = Array.from(
  { length: MAX_ENTRYPOINT_LINES + 5 },
  () => '- [Topic](topic.md) — hook',
).join('\n')

const ENV_KEYS = [
  'OPENCLAUDE_CONFIG_DIR',
  'CLAUDE_CONFIG_DIR',
  'OPENCLAUDE_COWORK_MEMORY_PATH_OVERRIDE',
  'OPENCLAUDE_DISABLE_AUTO_MEMORY',
  'OPENCLAUDE_SIMPLE',
  'OPENCLAUDE_REMOTE',
  'OPENCLAUDE_REMOTE_MEMORY_DIR',
] as const

let originalEnv: Record<string, string | undefined> = {}
let originalInteractive = false
let configHome = ''
let previousConfigHomeOverride: string | undefined

// Auto memory must be on for these tests no matter what the machine's own
// settings say: a user/project settings file with `memory.autoWrite: false`
// or `autoMemoryEnabled: false` would otherwise turn it off. Point the config
// home at an empty temp dir, drop cached settings and memory paths, and use
// the explicit OPENCLAUDE_DISABLE_AUTO_MEMORY=0 provisioning path, which is
// evaluated before any settings source.
function isolateMemorySettings(): void {
  configHome = realpathSync(mkdtempSync(join(tmpdir(), 'memory-index-cfg-')))
  previousConfigHomeOverride = getClaudeConfigHomeDirOverrideForTesting()
  setClaudeConfigHomeDirForTesting(configHome)
  process.env.OPENCLAUDE_CONFIG_DIR = configHome
  process.env.CLAUDE_CONFIG_DIR = configHome
  process.env.OPENCLAUDE_DISABLE_AUTO_MEMORY = '0'
  resetSettingsCache()
  getAutoMemPath.cache.clear?.()
}

function restoreMemorySettings(): void {
  setClaudeConfigHomeDirForTesting(previousConfigHomeOverride)
  resetSettingsCache()
  getAutoMemPath.cache.clear?.()
  rmSync(configHome, { recursive: true, force: true })
}

beforeEach(() => {
  originalEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
  for (const key of ENV_KEYS) {
    delete process.env[key]
  }
  originalInteractive = getIsInteractive()
  setIsInteractive(true)
  isolateMemorySettings()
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
  restoreMemorySettings()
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
    // Resolve the (memoized) memory dir before spying: beforeEach cleared it,
    // and the first resolution legitimately reads settings.
    const index = getAutoMemEntrypoint()
    const readSync = spyOn(fs, 'readFileSync')
    const statSync = spyOn(fs, 'statSync')
    try {
      getMemoryIndexSizeFeedback(join(process.cwd(), 'src', 'a.ts'), OVER_CAP)
      getMemoryIndexSizeFeedback(index, OVER_CAP)
      expect(readSync).not.toHaveBeenCalled()
      expect(statSync).not.toHaveBeenCalled()
    } finally {
      readSync.mockRestore()
      statSync.mockRestore()
    }
  })
})

describe('getMemoryIndexSizeFeedback line endings', () => {
  // 200 lines of 124 ASCII chars: 24,999 bytes with LF (under the byte cap),
  // 25,198 bytes once persisted with CRLF (over it).
  const content = Array.from({ length: MAX_ENTRYPOINT_LINES }, () =>
    'a'.repeat(124),
  ).join('\n')

  test('LF content just under the byte cap is only a reminder', () => {
    expect(Buffer.byteLength(content)).toBe(MAX_ENTRYPOINT_BYTES - 1)
    for (const feedback of [
      getMemoryIndexSizeFeedback(getAutoMemEntrypoint(), content),
      getMemoryIndexSizeFeedback(getAutoMemEntrypoint(), content, 'LF'),
    ]) {
      expect(feedback).toStartWith('Reminder: MEMORY.md is now')
    }
  })

  test('the same content persisted with CRLF is measured as written and warns', () => {
    const feedback = getMemoryIndexSizeFeedback(
      getAutoMemEntrypoint(),
      content,
      'CRLF',
    )
    expect(feedback).toStartWith('WARNING: MEMORY.md is now')
    expect(feedback).toContain('24.6KB (cap: 24.4KB, over by 198 bytes)')
  })
})

describe('getMemoryIndexSizeFeedback measures what the loader caps', () => {
  // 190 entries under a 20-line block comment: 211 lines as written, but the
  // auto/team loader strips the comment and loads every entry.
  const entries = Array.from({ length: 190 }, (_, i) => `- [Topic ${i}](topic-${i}.md) — hook`)
  const comment = ['<!--', ...Array.from({ length: 18 }, (_, i) => `note ${i}`), '-->']
  const commented = [...comment, '', ...entries].join('\n')

  test('an auto index is not warned about lines the loader strips', async () => {
    const feedback = getMemoryIndexSizeFeedback(getAutoMemEntrypoint(), commented)
    expect(feedback).toStartWith('Reminder: MEMORY.md is now')

    // The loader really does keep every entry of this file.
    const index = getAutoMemEntrypoint()
    fs.mkdirSync(dirname(index), { recursive: true })
    fs.writeFileSync(index, commented)
    const [loaded] = await processMemoryFile(index, 'AutoMem', new Set(), false)
    expect(loaded?.content).not.toContain('note 0')
    expect(loaded?.content).toContain(entries.at(-1)!)
  })

  test('frontmatter on an auto index is not counted either', () => {
    const withFrontmatter = ['---', 'description: index', '---', ...entries.slice(0, 159)].join('\n')
    expect(getMemoryIndexSizeFeedback(getAutoMemEntrypoint(), withFrontmatter)).toBeNull()
  })

  test('an agent index is measured as written, comments included', () => {
    const entrypoint = getAgentMemoryEntrypoint('reviewer', 'project')
    expect(getMemoryIndexSizeFeedback(entrypoint, commented)).toStartWith(
      'WARNING: MEMORY.md is now',
    )
  })
})

describe('isMemoryEntrypointFile path spelling', () => {
  // Same index, spelled with a lower-case file name and an upper-cased
  // directory — the same file on a case-insensitive Windows filesystem.
  function respell(entrypoint: string): string {
    return join(dirname(entrypoint).toUpperCase(), 'memory.md')
  }

  test('stays case-sensitive off Windows', () => {
    if (process.platform === 'win32') return
    for (const entrypoint of [
      getAutoMemEntrypoint(),
      getAgentMemoryEntrypoint('reviewer', 'project'),
    ]) {
      expect(isMemoryEntrypointFile(entrypoint)).toBe(true)
      expect(isMemoryEntrypointFile(respell(entrypoint))).toBe(false)
      expect(
        isMemoryEntrypointFile(join(dirname(entrypoint), 'memory.md')),
      ).toBe(false)
    }
  })

  test('accepts case-only differences on Windows', async () => {
    // IS_WINDOWS is captured at module load, so load a fresh copy of the
    // module while the platform reads as win32.
    const originalPlatform = Object.getOwnPropertyDescriptor(
      process,
      'platform',
    )!
    let onWindows: typeof import('.././memoryFileDetection.js')
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      onWindows = (await import(
        `.././memoryFileDetection.js?win32=${Date.now()}-${Math.random()}`
      )) as typeof import('.././memoryFileDetection.js')
    } finally {
      Object.defineProperty(process, 'platform', originalPlatform)
    }

    const entrypoints = [
      getAutoMemEntrypoint(),
      getAgentMemoryEntrypoint('reviewer', 'user'),
      getAgentMemoryEntrypoint('reviewer', 'project'),
      getAgentMemoryEntrypoint('reviewer', 'local'),
    ]
    for (const entrypoint of entrypoints) {
      expect(onWindows.isMemoryEntrypointFile(entrypoint)).toBe(true)
      expect(onWindows.isMemoryEntrypointFile(respell(entrypoint))).toBe(true)
      expect(
        onWindows.getMemoryIndexSizeFeedback(respell(entrypoint), OVER_CAP),
      ).toStartWith('WARNING: MEMORY.md is now')
    }
    // Still an exact-location match: other files and nested copies are not
    // indexes on Windows either.
    const autoMemDir = dirname(getAutoMemEntrypoint())
    expect(
      onWindows.isMemoryEntrypointFile(join(autoMemDir, 'topic.md')),
    ).toBe(false)
    expect(
      onWindows.isMemoryEntrypointFile(join(autoMemDir, 'nested', 'memory.md')),
    ).toBe(false)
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
