import { afterEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { aggregateClaudeCodeStatsForRange } from '../stats.js'
import {
  getClaudeConfigHomeDirOverrideForTesting,
  setClaudeConfigHomeDirForTesting,
} from '../envUtils.js'

let configDir: string | undefined
const originalConfigDir = getClaudeConfigHomeDirOverrideForTesting()

afterEach(async () => {
  setClaudeConfigHomeDirForTesting(originalConfigDir)
  if (configDir) {
    await rm(configDir, { recursive: true, force: true })
    configDir = undefined
  }
})

test('date-range stats include only speculation accepts inside the range', async () => {
  configDir = await mkdtemp(join(tmpdir(), 'openclaude-stats-range-'))
  setClaudeConfigHomeDirForTesting(configDir)

  const projectDir = join(configDir, 'projects', 'range-test')
  await mkdir(projectDir, { recursive: true })

  const now = new Date()
  const today = now.toISOString()
  const outsideRange = new Date(now)
  outsideRange.setUTCDate(outsideRange.getUTCDate() - 60)

  const entries = [
    {
      type: 'user',
      timestamp: today,
      message: { content: 'current session' },
      uuid: 'range-test-user',
      parentUuid: null,
      isSidechain: false,
    },
    {
      type: 'speculation-accept',
      timestamp: outsideRange.toISOString(),
      timeSavedMs: 60_000,
    },
    {
      type: 'speculation-accept',
      timestamp: today,
      timeSavedMs: 2_500,
    },
  ]
  await writeFile(
    join(projectDir, 'session.jsonl'),
    `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`,
  )

  const stats = await aggregateClaudeCodeStatsForRange('30d')

  expect(stats.totalSpeculationTimeSavedMs).toBe(2_500)
})
