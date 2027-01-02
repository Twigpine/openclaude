import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const runner = join(import.meta.dir, "../run-tests.ts")

test.skipIf(process.platform !== 'linux')('output backpressure does not block the shard deadline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openclaude-runner-output-'))
  let child: ReturnType<typeof Bun.spawn> | undefined
  try {
    const fixture = join(dir, 'output.test.ts')
    await writeFile(fixture, `
      import { test } from 'bun:test'
      import { writeSync } from 'node:fs'
      test('blocked test', () => {
        writeSync(1, 'x'.repeat(1024 * 1024))
        Bun.sleepSync(3000)
      })
    `)
    // A real Node pipe is necessary: Bun.spawn eagerly buffers unread pipes.
    const observer = `
      const { spawn } = require('node:child_process')
      const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(runner)}, '--shard-timeout-ms=500', ${JSON.stringify(fixture)}])
      let diagnostics = '', output = '', resumed = false, deadlineBeforeResume = false
      child.stderr.on('data', chunk => {
        diagnostics += chunk.toString()
        if (!resumed && diagnostics.includes('timed out after 500ms')) deadlineBeforeResume = true
      })
      const timer = setTimeout(() => {
        resumed = true
        child.stdout.on('data', chunk => { output += chunk.toString() })
        child.stdout.resume()
      }, 1800)
      child.on('close', code => {
        clearTimeout(timer)
        console.log(JSON.stringify({ code, deadlineBeforeResume, complete: output.endsWith('x'.repeat(1024 * 1024)), diagnostics }))
      })
    `
    child = Bun.spawn(['node', '-e', observer], {
      stdout: 'pipe', stderr: 'pipe', timeout: 6000, killSignal: 'SIGKILL',
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ])
    expect(code, stderr).toBe(0)
    const result = JSON.parse(stdout)
    expect(result.deadlineBeforeResume, result.diagnostics).toBe(true)
    expect(result.code).toBe(124)
    expect(result.complete).toBe(true)
  } finally {
    child?.kill('SIGKILL')
    await rm(dir, { recursive: true, force: true })
  }
}, 8000)

for (const shards of [1, 2]) {
  for (const scenario of ['pass', 'assertion', 'exit'] as const) {
    test(`test runner detects ${scenario} and verifies completion (${shards} shards)`, async () => {
      const dir = await mkdtemp(join(tmpdir(), 'openclaude-runner-test-'))
      try {
        const first = join(dir, 'first.test.ts')
        const later = join(dir, 'later.test.ts')
        const marker = join(dir, 'completed')
        await writeFile(first, `
          import { test, expect } from 'bun:test'
          import { appendFileSync, fstatSync, writeSync } from 'node:fs'
          test('first', () => {
            writeSync(1, 'fixture stdout\\n')
            writeSync(2, 'fixture stderr\\n')
            if (process.platform === 'linux') {
              expect(fstatSync(1).isFile()).toBe(true)
              expect(fstatSync(2).isFile()).toBe(true)
            }
            appendFileSync(${JSON.stringify(marker)}, 'first\\n')
            ${scenario === 'exit' ? 'process.exit(0)' : `expect(1).toBe(${scenario === 'assertion' ? 2 : 1})`}
          })
        `)
        await writeFile(later, `
          import { test } from 'bun:test'
          import { appendFileSync } from 'node:fs'
          test('later', () => appendFileSync(${JSON.stringify(marker)}, 'later\\n'))
        `)
        const child = Bun.spawn([process.execPath, runner, `--shards=${shards}`, first, later], {
          stdout: 'pipe', stderr: 'pipe', timeout: 15_000, killSignal: 'SIGKILL',
        })
        let exitCode: number
        let stdout: string
        let stderr: string
        try {
          ;[exitCode, stdout, stderr] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ])
        } finally {
          if (child.exitCode === null) child.kill('SIGKILL')
        }
        expect(exitCode, stdout + stderr).toBe(scenario === 'pass' ? 0 : 1)
        expect(stdout.match(/fixture stdout/g)).toHaveLength(1)
        expect(stderr.match(/fixture stderr/g)).toHaveLength(1)
        if (scenario === 'exit') {
          expect(stderr).toContain('without a complete JUnit report')
        }
        const executed = (await readFile(marker, 'utf8')).trim().split('\n')
        expect(executed.filter(name => name === 'first')).toHaveLength(1)
        if (scenario !== 'exit' || shards === 2) {
          expect(executed.filter(name => name === 'later')).toHaveLength(1)
        }
        if (shards === 2) {
          expect(stderr).toContain(`Completed ${scenario === 'exit' ? 1 : 2}/2 test shards.`)
        } else if (scenario !== 'exit') {
          expect(stderr).toContain('Ran 2 tests across 2 files.')
        }
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }, 20_000) // Allow 15-second nested runner child plus cleanup.
  }
}

test('selected shards partition the same files as the serial run exactly once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openclaude-runner-selection-'))
  try {
    const marker = join(dir, 'completed')
    const fixtures = Array.from({ length: 8 }, (_, index) => join(dir, `fixture-${index + 1}.test.ts`))
    for (const [index, fixture] of fixtures.entries()) {
      await writeFile(fixture, `
        import { test } from 'bun:test'
        import { appendFileSync } from 'node:fs'
        test('fixture ${index + 1}', () => appendFileSync(process.env.OC_TEST_MARKER!, '${index + 1}\\n'))
      `)
    }
    const run = async (shardIndex?: number) => {
      await writeFile(marker, '')
      const child = Bun.spawn([
        process.execPath, runner, '--shards=8',
        ...(shardIndex === undefined ? [] : [`--shard-index=${shardIndex}`]),
        ...fixtures,
      ], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, OC_TEST_MARKER: marker }, timeout: 15_000, killSignal: 'SIGKILL' })
      let exitCode: number
      let stdout: string
      let stderr: string
      try {
        ;[exitCode, stdout, stderr] = await Promise.all([
          child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
        ])
      } finally {
        if (child.exitCode === null) child.kill('SIGKILL')
      }
      expect(exitCode, stdout + stderr).toBe(0)
      expect(stderr).toContain(`Completed ${shardIndex === undefined ? '8/8' : '1/1'} test shards.`)
      const executed = (await readFile(marker, 'utf8')).trim().split('\n').sort()
      return { executed, stderr }
    }
    const serial = await run()
    expect(serial.executed).toEqual(['1', '2', '3', '4', '5', '6', '7', '8'])
    const selected: string[] = []
    for (let shardIndex = 1; shardIndex <= 8; shardIndex++) {
      const result = await run(shardIndex)
      expect(result.stderr.match(/Starting test shard \d+\/8/g)).toEqual([`Starting test shard ${shardIndex}/8`])
      const serialShard = serial.stderr.split(`Starting test shard ${shardIndex}/8`)[1]!.split('Finished test shard')[0]!
      const assigned = [...serialShard.matchAll(/fixture-(\d+)\.test\.ts:/g)].map(match => match[1]!).sort()
      expect(result.executed).toEqual(assigned)
      selected.push(...result.executed)
    }
    expect(selected.sort()).toEqual(serial.executed)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 15_000)

for (const options of [
  ['--shard-index=0'],
  ['--shard-index=-1'],
  ['--shard-index=3'],
  ['--shard-index=1.5'],
  ['--shard-index=invalid'],
  ['--shard-index=9007199254740992'],
  ['--shard-index='],
  ['--shard-index'],
  ['--shard-index', '1'],
  ['--shard-index=1', '--shard-index=2'],
]) {
  test(`test runner rejects invalid selection ${options.join(' ')}`, async () => {
    const child = Bun.spawn([process.execPath, runner, '--shards=2', ...options], {
      stdout: 'pipe', stderr: 'pipe', timeout: 10_000, killSignal: 'SIGKILL',
    })
    let exitCode: number
    let stdout: string
    let stderr: string
    try {
      ;[exitCode, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ])
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
    }
    expect(exitCode, stdout + stderr).not.toBe(0)
    expect(stderr).toContain('Use one --shard-index=')
    expect(stderr).not.toContain('Starting test shard')
  }, 15_000) // Allow 10-second child deadline plus overhead.
}

for (const scenario of ['assertion', 'exit'] as const) {
  test(`selected shard detects ${scenario} failure`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openclaude-runner-selected-failure-'))
    try {
      const fixtures = [join(dir, 'first.test.ts'), join(dir, 'later.test.ts')]
      for (const fixture of fixtures) {
        await writeFile(fixture, `
          import { test, expect } from 'bun:test'
          test('failure', () => { ${scenario === 'exit' ? 'process.exit(0)' : 'expect(1).toBe(2)'} })
        `)
      }
      const child = Bun.spawn([process.execPath, runner, '--shards=2', '--shard-index=2', ...fixtures], {
        stdout: 'pipe', stderr: 'pipe', timeout: 15_000, killSignal: 'SIGKILL',
      })
      let exitCode: number
      let stdout: string
      let stderr: string
      try {
        ;[exitCode, stdout, stderr] = await Promise.all([
          child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
        ])
      } finally {
        if (child.exitCode === null) child.kill('SIGKILL')
      }
      expect(exitCode, stdout + stderr).toBe(1)
      expect(stderr.match(/Starting test shard \d+\/2/g)).toEqual(['Starting test shard 2/2'])
      expect(stderr).toContain(`Completed ${scenario === 'exit' ? 0 : 1}/1 test shards.`)
      if (scenario === 'exit') expect(stderr).toContain('without a complete JUnit report')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 20_000) // Allow 15-second nested runner child plus cleanup.
}

for (const signal of [undefined, 'SIGINT', 'SIGTERM'] as const) {
  test.skipIf(process.platform === 'win32')(`test runner kills a stuck shard and its child (${signal ?? 'deadline'})`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openclaude-runner-hang-'))
    let child: ReturnType<typeof Bun.spawn> | undefined
    let descendant: number | undefined
    try {
      const marker = join(dir, 'child-pid')
      const fixture = join(dir, 'stuck.test.ts')
      const subprocess = `
        process.on('SIGTERM', () => {})
        require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid))
        setInterval(() => {}, 1000)
      `
      await writeFile(fixture, `
        import { test } from 'bun:test'
        import { writeSync } from 'node:fs'
        test('stuck compiler cleanup', () => {
          writeSync(2, 'last diagnostic before hang\\n')
          Bun.spawnSync([process.execPath, '-e', ${JSON.stringify(subprocess)}], { env: process.env, timeout: 500, killSignal: 'SIGTERM', stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
        }, 200)
      `)
      const shardTimeout = signal ? 4000 : 1500
      child = Bun.spawn([process.execPath, runner, `--shard-timeout-ms=${shardTimeout}`,
        ...(signal ? [] : ['--shards=2', '--shard-index=1']), fixture], {
        stdout: 'pipe', stderr: 'pipe', timeout: 6000, killSignal: 'SIGKILL',
      })
      const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
      // The process deadline bounds readiness too; avoid a shorter startup race.
      while (true) {
        const pid = await readFile(marker, 'utf8').catch(() => '')
        if (pid) { descendant = Number(pid); break }
        if (child.exitCode !== null || child.signalCode !== null) break
        await Bun.sleep(10)
      }
      expect(descendant).toBeDefined()
      if (signal) child.kill(signal)
      const exitCode = await child.exited
      const [, stderr] = await output
      expect(stderr).toContain('last diagnostic before hang')
      expect(exitCode, stderr).toBe(signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 124)
      if (!signal) expect(stderr).toContain('Test shard 1/2 timed out after 1500ms.')
      // An orphaned compiler must not survive a timeout or cancellation.
      for (let attempt = 0; attempt < 100; attempt++) {
        try { process.kill(descendant!, 0) } catch { break }
        await Bun.sleep(10)
      }
      expect(() => process.kill(descendant!, 0)).toThrow()
    } finally {
      child?.kill('SIGKILL')
      if (descendant) {
        try { process.kill(descendant, 'SIGKILL') } catch {}
      }
      await rm(dir, { recursive: true, force: true })
    }
  }, 10_000)
}
