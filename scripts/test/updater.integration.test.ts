import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Run with an isolated home and no installers on PATH. Allow five seconds
// beyond the child deadline for process startup, assertions and cleanup.
function runUpdater(root: string, script: string) {
  const result = Bun.spawnSync([process.execPath, '--eval', `
    globalThis.MACRO = { VERSION: '1.0.0', PACKAGE_URL: 'openclaude' }
    const { installGlobalPackage } = await import('./src/utils/autoUpdater.ts')
    ${script}
  `], {
    cwd: join(import.meta.dir, '../..'),
    env: { HOME: root, USERPROFILE: root, PATH: root, OPENCLAUDE_CONFIG_DIR: root },
    timeout: 10_000,
  })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  return result.stdout.toString().trim()
}

test('an old update lock still protects its owner from a competing install', () => {
  const root = mkdtempSync(join(tmpdir(), 'update-lock-'))
  try {
    const lock = join(root, '.update.lock')
    writeFileSync(lock, String(process.pid))
    utimesSync(lock, new Date(0), new Date(0))
    expect(runUpdater(root, "console.log(await installGlobalPackage('1.0.1'))")).toBe('in_progress')
    expect(readFileSync(lock, 'utf8')).toBe(String(process.pid))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 15_000)

test('an installer timeout keeps the update lock until termination is certain', () => {
  const root = mkdtempSync(join(tmpdir(), 'update-timeout-'))
  try {
    const output = runUpdater(root, `
      import { spyOn } from 'bun:test'
      const manager = await import('./src/utils/globalPackageManager.ts')
      const executor = await import('./src/utils/execFileNoThrow.ts')
      spyOn(manager, 'detectGlobalPackageManager').mockResolvedValue('pnpm')
      const run = spyOn(executor, 'execFileNoThrowWithCwd').mockResolvedValue({
        code: 1, stdout: '', stderr: '', error: 'Command timed out after 30000ms',
      })
      const first = await installGlobalPackage('1.0.1')
      const second = await installGlobalPackage('1.0.1')
      console.log(JSON.stringify([first, second, run.mock.calls.length]))
    `)
    expect(JSON.parse(output)).toEqual(['termination_uncertain', 'in_progress', 1])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 15_000)
