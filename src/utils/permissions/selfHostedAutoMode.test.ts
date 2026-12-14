import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('auto mode trusts only the custom Messages endpoint selected at launch', () => {
  // The CLI builds with TRANSCRIPT_CLASSIFIER and snapshots env before settings.
  const dir = mkdtempSync(join(tmpdir(), 'self-hosted-auto-'))
  const endpoint = 'https://inference.example:8443/team'
  try {
    const child = Bun.spawnSync([process.execPath, '--feature=TRANSCRIPT_CLASSIFIER', '--eval', `
      import assert from 'node:assert/strict'
      import { writeFileSync } from 'node:fs'
      import { getEmptyToolPermissionContext } from '../../Tool.ts'
      import { resetGrowthBook } from '../../services/analytics/growthbook.ts'
      import { enableConfigs } from '../config.ts'
      import { usesAnthropicAccountFlow } from '../model/providers.ts'
      import { sideQuery } from '../sideQuery.ts'
      import { getActiveNotices } from '../statusNoticeDefinitions.tsx'
      import { renderToString } from '../staticRender.tsx'
      import { setAutoModeFlagCli } from './autoModeState.ts'
      import { initialPermissionModeFromCLI, isAutoModeGateEnabled, verifyAutoModeGateAccess } from './permissionSetup.ts'
      import { buildYoloSystemPrompt } from './yoloClassifier.ts'

      globalThis.MACRO = { VERSION: 'test' }
      enableConfigs()
      const endpoint = process.env.ANTHROPIC_BASE_URL
      const model = process.env.ANTHROPIC_MODEL
      const ctx = { ...getEmptyToolPermissionContext(), ...initialPermissionModeFromCLI({ permissionModeCli: 'auto' }) }
      setAutoModeFlagCli(true)
      const verify = async () => (await verifyAutoModeGateAccess(ctx)).updateContext(ctx)
      assert.equal(usesAnthropicAccountFlow(), false)
      assert.equal((await verify()).mode, 'auto')
      assert.equal(isAutoModeGateEnabled(), true)
      assert.ok((await buildYoloSystemPrompt(ctx)).trim())
      for (const permissionMode of ['auto', 'acceptEdits', 'bypassPermissions']) {
        const context = { config: {}, memoryFiles: [], permissionMode, mainLoopModel: model }
        const notice = getActiveNotices(context).find(n => n.id === 'third-party-permissive-mode')
        assert.ok(notice)
        if (permissionMode === 'auto') {
          const text = await renderToString(notice.render(context), 80)
          assert.match(text, /third-party provider/)
          assert.doesNotMatch(text, /without the AI safety classifier/)
        }
      }

      // Later settings cannot authorize another URL, even on the same host.
      process.env.ANTHROPIC_BASE_URL = process.env.OPENCLAUDE_AUTO_MODE_BASE_URL = endpoint + '/other'
      assert.equal(isAutoModeGateEnabled(), false)
      assert.equal((await verify()).mode, 'default')
      globalThis.fetch = () => { throw new Error('unexpected network request') }
      const classify = () => sideQuery({ model, querySource: 'auto_mode', messages: [], maxRetries: 0 })
      await assert.rejects(classify, /trusted URL/)
      process.env.ANTHROPIC_BASE_URL = endpoint
      process.env.OPENCLAUDE_USE_OPENAI = '1'
      assert.equal((await verify()).mode, 'default')
      delete process.env.OPENCLAUDE_USE_OPENAI

      writeFileSync(process.env.OPENCLAUDE_FEATURE_FLAGS_FILE, JSON.stringify({ tengu_auto_mode_config: { enabled: 'disabled' } }))
      resetGrowthBook()
      assert.equal((await verify()).mode, 'default')
      process.env.OPENAI_BASE_URL = 'https://api.minimax.io/v1'
      await assert.rejects(classify, /trusted URL/)
    `], {
      cwd: import.meta.dir,
      env: {
        PATH: process.env.PATH,
        TMPDIR: dir,
        TMP: dir,
        TEMP: dir,
        OPENCLAUDE_CONFIG_DIR: dir,
        OPENCLAUDE_FEATURE_FLAGS_FILE: join(dir, 'flags.json'),
        ANTHROPIC_BASE_URL: endpoint,
        OPENCLAUDE_AUTO_MODE_BASE_URL: endpoint,
        ANTHROPIC_MODEL: 'hosted-model',
        ANTHROPIC_API_KEY: 'test-only',
      },
      timeout: 15_000,
    })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000) // Leave time for cleanup after the child deadline.
