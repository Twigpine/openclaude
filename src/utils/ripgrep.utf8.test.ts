import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { testReportStatus } from '../test/testReport.js'

const fixture = fileURLToPath(new URL('./ripgrep.utf8.fixture.ts', import.meta.url))

test('ripgrep UTF-8 pipe regression cases run with isolated mocks', () => {
  const configDir = mkdtempSync(join(tmpdir(), 'openclaude-ripgrep-utf8-'))
  try {
    const report = join(configDir, 'results.xml')
    const env = Object.fromEntries(
      ['PATH', 'SystemRoot', 'WINDIR', 'TMPDIR', 'TMP', 'TEMP'].flatMap(key => {
        const value = process.env[key]
        return value === undefined ? [] : [[key, value]]
      }),
    )
    const child = Bun.spawnSync([
      process.execPath, 'test', fixture, '--reporter=junit', `--reporter-outfile=${report}`,
    ], {
      env: {
        ...env,
        OPENCLAUDE_CONFIG_DIR: configDir,
        OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
      timeout: 15_000,
    })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
    const result = readFileSync(report, 'utf8')
    expect(testReportStatus(result)).toBe('passed')
    expect(result.match(/<testcase\b/g)).toHaveLength(3)
  } finally {
    rmSync(configDir, { recursive: true, force: true })
  }
}, 20_000)
