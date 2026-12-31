import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('an old update lock still protects its owner from a competing install', () => {
  const root = mkdtempSync(join(tmpdir(), 'update-lock-'))
  try {
    const lock = join(root, '.update.lock')
    writeFileSync(lock, String(process.pid))
    utimesSync(lock, new Date(0), new Date(0))
    // Isolate the global config and keep installers off PATH even on regression.
    const result = Bun.spawnSync([process.execPath, '--eval', `
      globalThis.MACRO = { VERSION: '1.0.0' }
      const { installGlobalPackage } = await import('./src/utils/autoUpdater.ts')
      console.log(await installGlobalPackage('1.0.1'))
    `], {
      cwd: join(import.meta.dir, '../..'),
      env: { HOME: root, USERPROFILE: root, PATH: root, OPENCLAUDE_CONFIG_DIR: root },
      timeout: 10_000,
    })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(result.stdout.toString().trim()).toBe('in_progress')
    expect(readFileSync(lock, 'utf8')).toBe(String(process.pid))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 15_000)
