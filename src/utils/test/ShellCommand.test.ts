import { EventEmitter } from 'events'
import { execFileSync, spawn, type ChildProcess } from 'child_process'
import type { Readable } from 'stream'
import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { killProcessTree, wrapSpawn } from '.././ShellCommand.js'
import { TaskOutput } from '.././task/TaskOutput.js'

/**
 * process.kill(pid, 0) succeeds for zombies too — in a Linux container whose
 * init does not reap, a killed grandchild stays as an unreaped entry and a
 * bare signal-based check would report it alive. Treat zombies as dead via
 * the /proc/<pid>/stat state field on Linux (launchd reaps on darwin).
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  if (process.platform === 'linux') {
    try {
      // Layout: "<pid> (<comm>) <state> ..." — comm may contain spaces, so
      // parse from the last ')'.
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      return stat[stat.lastIndexOf(')') + 2] !== 'Z'
    } catch {
      return false
    }
  }
  return true
}

/** Best-effort read of a grandchild pid file for test cleanup when discovery timed out. */
function readPublishedGrandchildPid(pidFile: string): number {
  try {
    const pid = Number(readFileSync(pidFile, 'utf8'))
    return Number.isInteger(pid) && pid > 0 ? pid : 0
  } catch {
    return 0
  }
}

function createMockChildProcess(): EventEmitter & {
  pid?: number
  stdout: null
  stderr: null
  exitCode: number | null
  signalCode: NodeJS.Signals | null
} {
  const child = new EventEmitter() as EventEmitter & {
    pid?: number
    stdout: null
    stderr: null
    exitCode: number | null
    signalCode: NodeJS.Signals | null
  }
  child.stdout = null
  child.stderr = null
  child.pid = undefined
  child.exitCode = null
  child.signalCode = null
  return child
}

test('interrupt kills running shell commands', async () => {
  const child = createMockChildProcess()
  const controller = new AbortController()
  const command = wrapSpawn(
    child as never,
    controller.signal,
    30_000,
    new TaskOutput('shellcommand-test-running', null),
  )

  controller.abort('interrupt')

  const result = await command.result
  expect(command.status).toBe('killed')
  expect(result.interrupted).toBe(true)
  expect(result.code).toBe(137)
})

test('query-timeout abort is reported as an abort cancellation', async () => {
  const child = createMockChildProcess()
  const controller = new AbortController()
  const command = wrapSpawn(
    child as never,
    controller.signal,
    30_000,
    new TaskOutput('shellcommand-test-query-timeout', null),
  )

  controller.abort('query-timeout')

  const result = await command.result
  expect(command.status).toBe('killed')
  expect(result.interrupted).toBe(true)
  expect(result.code).toBe(137)
  expect(result.signalAborted).toBe(true)
  expect(result.isAbort).toBe(true)
  expect(result.abortReason).toBe('query-timeout')
})

test('shell command timeout is not reported as an abort cancellation', async () => {
  const child = createMockChildProcess()
  const controller = new AbortController()
  const command = wrapSpawn(
    child as never,
    controller.signal,
    10,
    new TaskOutput('shellcommand-test-tool-timeout', null),
  )

  const result = await command.result
  expect(command.status).toBe('killed')
  expect(result.code).toBe(143)
  expect(result.interrupted).toBe(false)
  expect(result.signalAborted).toBe(false)
  expect(result.isAbort).toBe(false)
  expect(result.abortReason).toBe('tool-timeout')
})

test('interrupt does not kill backgrounded shell commands', async () => {
  const child = createMockChildProcess()
  const controller = new AbortController()
  const command = wrapSpawn(
    child as never,
    controller.signal,
    30_000,
    new TaskOutput('shellcommand-test-backgrounded', null),
  )

  expect(command.background('bg-task')).toBe(true)
  controller.abort('interrupt')

  await Promise.resolve()
  expect(command.status).toBe('backgrounded')

  child.emit('exit', 0, null)
  const result = await command.result
  expect(result.code).toBe(0)
  expect(result.backgroundTaskId).toBe('bg-task')
  expect(result.isAbort).toBe(false)
})

test('interrupt does not kill keep-alive commands used by asyncRewake hooks', async () => {
  const child = createMockChildProcess()
  const controller = new AbortController()
  const command = wrapSpawn(
    child as never,
    controller.signal,
    30_000,
    new TaskOutput('shellcommand-test-keepalive', null),
    false,
    undefined,
    { keepAliveOnInterrupt: true },
  )

  controller.abort('interrupt')

  await Promise.resolve()
  expect(command.status).toBe('running')

  child.emit('exit', 2, null)
  const result = await command.result
  expect(result.code).toBe(2)
  expect(result.interrupted).toBe(false)
})

test('spawn error is captured in stderr instead of a silent exit code', async () => {
  const child = createMockChildProcess()
  const controller = new AbortController()
  const command = wrapSpawn(
    child as never,
    controller.signal,
    30_000,
    new TaskOutput('shellcommand-test-spawn-error', null),
  )

  const spawnError = Object.assign(new Error('spawn /bin/zsh EMFILE: too many open files'), {
    code: 'EMFILE',
  })
  // Real Node sets exitCode to the negative uv error code before 'error'
  // fires and never assigns pid — mirror that state to prove the capture
  // does not depend on exitCode.
  child.exitCode = -2
  child.emit('error', spawnError)

  const result = await command.result
  expect(result.code).toBe(1)
  expect(result.stderr).toContain('Command failed to start: spawn /bin/zsh EMFILE')
  expect(result.interrupted).toBe(false)
})

test('error after exit is not mislabeled as a spawn failure', async () => {
  const child = createMockChildProcess()
  const controller = new AbortController()
  const command = wrapSpawn(
    child as never,
    controller.signal,
    30_000,
    new TaskOutput('shellcommand-test-post-exit-error', null),
  )

  // A process that ran has a pid — only never-spawned children don't.
  child.pid = 4242
  child.exitCode = 0
  child.emit('exit', 0, null)
  child.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))

  const result = await command.result
  expect(result.code).toBe(0)
  expect(result.stderr).not.toContain('Command failed to start')
})

test.each([
  ['exit code', 0, null],
  ['signal', null, 'SIGTERM'],
] as const)('kill skips an exited child with a recorded %s', async (_, exitCode, signalCode) => {
  const child = createMockChildProcess()
  child.pid = 2147483647
  child.exitCode = exitCode
  child.signalCode = signalCode
  const command = wrapSpawn(
    child as never,
    new AbortController().signal,
    30_000,
    new TaskOutput('shellcommand-exited', null),
  )
  const signal = spyOn(process, 'kill').mockReturnValue(true)
  try {
    child.emit('exit', child.exitCode, child.signalCode)
    await command.kill()
    expect(signal).not.toHaveBeenCalled()
  } finally {
    signal.mockRestore()
    command.cleanup()
  }
})

// Exercise Windows dispatch on Unix. The stand-in outlasts the 2s deadline
// but exits after 6s even on regression, within the 10s test timeout.
test.skipIf(process.platform === 'win32')('kill bounds a stalled taskkill and stops the helper', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shellcommand-taskkill-'))
  const helper = join(dir, 'taskkill')
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const path = process.env.PATH
  const child = createMockChildProcess()
  child.pid = 2147483647
  const command = wrapSpawn(
    child as never,
    new AbortController().signal,
    30_000,
    new TaskOutput('shellcommand-taskkill', null),
  )
  try {
    writeFileSync(
      helper,
      '#!/bin/sh\necho "$$ $*" > "$0.args"\nexec /bin/sleep 6\n',
      { mode: 0o755 },
    )
    const started = performance.now()
    let settlement: Promise<void>
    try {
      process.env.PATH = dir
      Object.defineProperty(process, 'platform', { value: 'win32' })
      settlement = command.kill()
    } finally {
      Object.defineProperty(process, 'platform', platform)
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
    }
    await settlement
    expect(performance.now() - started).toBeLessThan(5000)
    const [pid, ...args] = readFileSync(helper + '.args', 'utf8').trim().split(' ')
    expect(args).toEqual(['/pid', String(child.pid), '/T', '/F'])
    const helperPid = Number(pid)
    expect(helperPid).toBeGreaterThan(0)
    const deadline = Date.now() + 1000
    while (isProcessAlive(helperPid) && Date.now() < deadline) await Bun.sleep(10)
    expect(isProcessAlive(helperPid)).toBe(false)
  } finally {
    command.cleanup()
    rmSync(dir, { recursive: true, force: true })
  }
}, 10_000)

// Timeout note: both real-process kill tests wait up to 10s for the
// grandchild to publish its pid and up to 5s for post-kill verification;
// the 30s test timeout leaves headroom for slow spawns and cleanup
// (CONTRIBUTING.md: per-test timeout must exceed child deadlines).
test.skipIf(process.platform === 'win32')('kill takes down the whole detached process group', async () => {
  // Real processes: a detached session leader that spawns a long-lived
  // grandchild in its own group. kill() must take down both via the
  // process-group signal — the group syscall works even when spawning the
  // `pgrep` enumerator fails under system load (orphaned `npm run dev` /
  // `tail -f` shells from exited sessions).
  const dir = mkdtempSync(join(tmpdir(), 'shellcommand-group-kill'))
  const grandchildPidFile = join(dir, 'grandchild.pid')
  const grandchildScript =
    `require('fs').writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid));` +
    'setInterval(() => {}, 1000)'
  const leaderScript =
    `const { spawn } = require('child_process');` +
    `spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], { stdio: 'ignore' });` +
    'setInterval(() => {}, 1000)'

  const child = spawn(process.execPath, ['-e', leaderScript], {
    detached: true,
    stdio: 'ignore',
  })
  const leaderPid = child.pid!

  try {
    // Wait for the grandchild to spawn and publish its pid.
    let grandchildPid = 0
    const spawnDeadline = Date.now() + 10_000
    while (Date.now() < spawnDeadline) {
      try {
        const pid = Number(readFileSync(grandchildPidFile, 'utf8'))
        // The pid file can exist before its content is visible — an empty
        // read yields 0. Only a positive integer counts; keep polling.
        if (Number.isInteger(pid) && pid > 0) {
          grandchildPid = pid
          break
        }
        await new Promise(r => setTimeout(r, 50))
      } catch {
        await new Promise(r => setTimeout(r, 50))
      }
    }
    expect(grandchildPid).toBeGreaterThan(0)
    expect(isProcessAlive(leaderPid)).toBe(true)
    expect(isProcessAlive(grandchildPid)).toBe(true)

    const command = wrapSpawn(
      child,
      new AbortController().signal,
      30_000,
      new TaskOutput('shellcommand-test-group-kill', null),
    )
    command.kill()
    await command.result

    // Both wrapper and descendant must die.
    const killDeadline = Date.now() + 5_000
    while (
      Date.now() < killDeadline &&
      (isProcessAlive(leaderPid) || isProcessAlive(grandchildPid))
    ) {
      await new Promise(r => setTimeout(r, 50))
    }
    expect(isProcessAlive(leaderPid)).toBe(false)
    expect(isProcessAlive(grandchildPid)).toBe(false)
  } finally {
    try {
      process.kill(-leaderPid, 'SIGKILL')
    } catch {}
    try {
      child.kill('SIGKILL')
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

test.skipIf(process.platform === 'win32')('kill also takes down descendants that left the process group', async () => {
  // GNU `timeout` &c. move their children into a separate process group, so
  // a group signal alone cannot reach them. Real processes: a detached
  // leader whose grandchild is spawned detached as well (its own session
  // and group). kill() must enumerate the tree while the leader is alive
  // and signal the escaped descendant too — after the leader dies the
  // grandchild reparents to launchd and pgrep -P can no longer find it.
  const dir = mkdtempSync(join(tmpdir(), 'shellcommand-cross-group-kill'))
  const grandchildPidFile = join(dir, 'grandchild.pid')
  const grandchildScript =
    `require('fs').writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid));` +
    'setInterval(() => {}, 1000)'
  const leaderScript =
    `const { spawn } = require('child_process');` +
    `spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}],` +
    ` { stdio: 'ignore', detached: true });` +
    'setInterval(() => {}, 1000)'

  const child = spawn(process.execPath, ['-e', leaderScript], {
    detached: true,
    stdio: 'ignore',
  })
  const leaderPid = child.pid!
  let grandchildPid = 0

  try {
    const spawnDeadline = Date.now() + 10_000
    while (Date.now() < spawnDeadline) {
      try {
        const pid = Number(readFileSync(grandchildPidFile, 'utf8'))
        // The pid file can exist before its content is visible — an empty
        // read yields 0. Only a positive integer counts; keep polling.
        if (Number.isInteger(pid) && pid > 0) {
          grandchildPid = pid
          break
        }
        await new Promise(r => setTimeout(r, 50))
      } catch {
        await new Promise(r => setTimeout(r, 50))
      }
    }
    expect(grandchildPid).toBeGreaterThan(0)
    expect(isProcessAlive(leaderPid)).toBe(true)
    expect(isProcessAlive(grandchildPid)).toBe(true)

    const command = wrapSpawn(
      child,
      new AbortController().signal,
      30_000,
      new TaskOutput('shellcommand-test-cross-group-kill', null),
    )
    command.kill()
    await command.result

    const killDeadline = Date.now() + 5_000
    while (
      Date.now() < killDeadline &&
      (isProcessAlive(leaderPid) || isProcessAlive(grandchildPid))
    ) {
      await new Promise(r => setTimeout(r, 50))
    }
    // The escaped grandchild must be dead: only the pgrep enumeration can
    // find it (its group differs from the leader's).
    expect(isProcessAlive(leaderPid)).toBe(false)
    expect(isProcessAlive(grandchildPid)).toBe(false)
  } finally {
    // The grandchild can start after the discovery deadline leaves
    // grandchildPid 0 — sweep the leader's children by PPID before the
    // group signal, or a foreign-group grandchild survives the cleanup.
    try {
      execFileSync('pkill', ['-KILL', '-P', String(leaderPid)], { timeout: 5_000 })
    } catch {}
    try {
      process.kill(-leaderPid, 'SIGKILL')
    } catch {}
    const cleanupGrandchildPid =
      grandchildPid > 0 ? grandchildPid : readPublishedGrandchildPid(grandchildPidFile)
    if (cleanupGrandchildPid > 0) {
      try {
        process.kill(cleanupGrandchildPid, 'SIGKILL')
      } catch {}
    }
    try {
      child.kill('SIGKILL')
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

// Timeout note: the stalled-snapshot test waits out the full 2s deadline
// before the 5s kill-verification poll; the 30s test timeout leaves
// headroom (CONTRIBUTING.md: per-test timeout must exceed child deadlines).
test.skipIf(process.platform === 'win32')('stalled snapshot is retired and the group still dies', async () => {
  // A ps that never closes must not strand its helper (the open pipe can
  // keep an otherwise-idle CLI alive) and must not leave the workload
  // running: the deadline both kills the helper and signals the group.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  })
  const leaderPid = child.pid!

  // Snapshot helper that never delivers a table and never closes.
  const fakeChild = new EventEmitter() as unknown as ChildProcess
  fakeChild.stdout = new EventEmitter() as unknown as Readable
  let helperKilled = false
  fakeChild.kill = () => {
    helperKilled = true
    return true
  }

  try {
    expect(isProcessAlive(leaderPid)).toBe(true)

    killProcessTree(leaderPid, () => fakeChild)

    const killDeadline = Date.now() + 2_000 + 5_000
    while (Date.now() < killDeadline && isProcessAlive(leaderPid)) {
      await new Promise(r => setTimeout(r, 50))
    }
    expect(isProcessAlive(leaderPid)).toBe(false)
    expect(helperKilled).toBe(true)
  } finally {
    try {
      process.kill(-leaderPid, 'SIGKILL')
    } catch {}
    try {
      child.kill('SIGKILL')
    } catch {}
  }
}, 30_000)

// Exit-time invariant: shutdown awaits the returned promise, so it must be
// pending while discovery is under way and resolve only once the group
// signal has actually been sent (the ps close path here).
test.skipIf(process.platform === 'win32')('killProcessTree resolves only after the group is signaled', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  })
  const leaderPid = child.pid!

  // Snapshot helper that stays open until the test closes it manually.
  const fakeChild = new EventEmitter() as unknown as ChildProcess
  fakeChild.stdout = new EventEmitter() as unknown as Readable

  try {
    expect(isProcessAlive(leaderPid)).toBe(true)

    const completion = killProcessTree(leaderPid, () => fakeChild)
    let resolved = false
    void completion.then(() => {
      resolved = true
    })

    // While the snapshot is still open the kill is under way, not landed:
    // an exit path awaiting the promise must not be released yet.
    await new Promise(r => setTimeout(r, 150))
    expect(resolved).toBe(false)
    expect(isProcessAlive(leaderPid)).toBe(true)

    // Closing the helper runs killGroup: the signal goes out (empty table —
    // no descendants) and the promise resolves with it.
    fakeChild.stdout?.emit('data', Buffer.from(''))
    fakeChild.emit('close', 0)
    await completion
    expect(resolved).toBe(true)

    const killDeadline = Date.now() + 5_000
    while (Date.now() < killDeadline && isProcessAlive(leaderPid)) {
      await new Promise(r => setTimeout(r, 50))
    }
    expect(isProcessAlive(leaderPid)).toBe(false)
  } finally {
    try {
      process.kill(-leaderPid, 'SIGKILL')
    } catch {}
    try {
      child.kill('SIGKILL')
    } catch {}
  }
}, 30_000)

// A synchronous spawn failure must not escape killProcessTree: the helper
// promises it never throws, and killTask's await would settle with no
// signal sent. The tree must still get SIGKILL via the fallback group path.
test.skipIf(process.platform === 'win32')('killProcessTree signals the group when the snapshot spawn throws synchronously', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  })
  const leaderPid = child.pid!

  try {
    expect(isProcessAlive(leaderPid)).toBe(true)
    const throwingSnapshot = (): ChildProcess => {
      throw new Error('spawn failed synchronously')
    }

    // Must not throw, and the wrapper group must be signalled.
    const completion = killProcessTree(leaderPid, throwingSnapshot)
    await completion
    const killDeadline = Date.now() + 5_000
    while (Date.now() < killDeadline && isProcessAlive(leaderPid)) {
      await new Promise(r => setTimeout(r, 50))
    }
    expect(isProcessAlive(leaderPid)).toBe(false)
  } finally {
    try {
      process.kill(-leaderPid, 'SIGKILL')
    } catch {}
    try {
      child.kill('SIGKILL')
    } catch {}
  }
}, 30_000)

// Timeout note: the snapshot delay (400ms) plus the 5s kill-verification
// poll stay well under the 30s test timeout (CONTRIBUTING.md: per-test
// timeout must exceed child deadlines).
test.skipIf(process.platform === 'win32')('slow snapshot does not orphan foreign-group descendants', async () => {
  // Regression for the code-review race: a backstop firing while discovery
  // is still pending kills the wrapper first, the foreign-group grandchild
  // reparents to launchd, and the (now rootless) enumeration can never find
  // it. The snapshot-based discovery must not signal anything before the
  // table arrives, no matter how long that takes.
  const dir = mkdtempSync(join(tmpdir(), 'shellcommand-slow-snapshot'))
  const grandchildPidFile = join(dir, 'grandchild.pid')
  const grandchildScript =
    `require('fs').writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid));` +
    'setInterval(() => {}, 1000)'
  const leaderScript =
    `const { spawn } = require('child_process');` +
    `spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}],` +
    ` { stdio: 'ignore', detached: true });` +
    'setInterval(() => {}, 1000)'

  const child = spawn(process.execPath, ['-e', leaderScript], {
    detached: true,
    stdio: 'ignore',
  })
  const leaderPid = child.pid!
  let grandchildPid = 0

  try {
    const spawnDeadline = Date.now() + 10_000
    while (Date.now() < spawnDeadline) {
      try {
        const pid = Number(readFileSync(grandchildPidFile, 'utf8'))
        // The pid file can exist before its content is visible — an empty
        // read yields 0. Only a positive integer counts; keep polling.
        if (Number.isInteger(pid) && pid > 0) {
          grandchildPid = pid
          break
        }
        await new Promise(r => setTimeout(r, 50))
      } catch {
        await new Promise(r => setTimeout(r, 50))
      }
    }
    expect(grandchildPid).toBeGreaterThan(0)
    expect(isProcessAlive(leaderPid)).toBe(true)
    expect(isProcessAlive(grandchildPid)).toBe(true)

    // Fake ps snapshot delivering the full table 400ms late — beyond the
    // 250ms backstop of the race-prone design. The table carries the
    // ancestry as of sampling: grandchild → leader while the leader lives;
    // a real ps taken after the wrapper died sees the grandchild already
    // reparented to launchd, never the stale pre-kill edge. Sampling a
    // dead leader means a regression signaled before the table arrived.
    const fakeChild = new EventEmitter() as unknown as ChildProcess
    fakeChild.stdout = new EventEmitter() as unknown as Readable
    let leaderAliveAtSnapshot = false
    const delayedSnapshot = (): ChildProcess => {
      setTimeout(() => {
        leaderAliveAtSnapshot = isProcessAlive(leaderPid)
        fakeChild.stdout?.emit(
          'data',
          Buffer.from(
            leaderAliveAtSnapshot
              ? `${grandchildPid} ${leaderPid}\n${leaderPid} 1\n`
              : `${grandchildPid} 1\n`,
          ),
        )
        fakeChild.emit('close', 0)
      }, 400)
      return fakeChild
    }

    killProcessTree(leaderPid, delayedSnapshot)

    const killDeadline = Date.now() + 5_000
    while (
      Date.now() < killDeadline &&
      (isProcessAlive(leaderPid) || isProcessAlive(grandchildPid))
    ) {
      await new Promise(r => setTimeout(r, 50))
    }
    // The snapshot must have sampled a live leader: discovery waited for
    // the table before signaling, so the ancestry row was still genuine.
    expect(leaderAliveAtSnapshot).toBe(true)
    // The foreign-group grandchild is only reachable through the delayed
    // table — if discovery were cut short by the deadline, it would live.
    expect(isProcessAlive(leaderPid)).toBe(false)
    expect(isProcessAlive(grandchildPid)).toBe(false)
  } finally {
    // The grandchild can start after the discovery deadline leaves
    // grandchildPid 0 — sweep the leader's children by PPID before the
    // group signal, or a foreign-group grandchild survives the cleanup.
    try {
      execFileSync('pkill', ['-KILL', '-P', String(leaderPid)], { timeout: 5_000 })
    } catch {}
    try {
      process.kill(-leaderPid, 'SIGKILL')
    } catch {}
    const cleanupGrandchildPid =
      grandchildPid > 0 ? grandchildPid : readPublishedGrandchildPid(grandchildPidFile)
    if (cleanupGrandchildPid > 0) {
      try {
        process.kill(cleanupGrandchildPid, 'SIGKILL')
      } catch {}
    }
    try {
      child.kill('SIGKILL')
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

test('already-aborted user-cancel kills a real child promptly', async () => {
  const controller = new AbortController()
  controller.abort('user-cancel')

  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  })
  const childClosed = new Promise<void>(resolve => {
    child.once('close', () => resolve())
  })
  const command = wrapSpawn(
    child,
    controller.signal,
    1_000,
    new TaskOutput('shellcommand-test-already-aborted', null),
  )

  try {
    expect(child.pid).toBeDefined()

    const result = await command.result
    await childClosed

    expect(result.isAbort).toBe(true)
    expect(result.abortReason).toBe('user-abort')
    expect(result.interrupted).toBe(true)
    expect(result.signalAborted).toBe(true)
    expect(command.status).toBe('killed')
  } finally {
    child.kill('SIGKILL')
    await command.result
    await childClosed
    command.cleanup()
  }
}, 10_000) // Allow child kill + exit propagation headroom.

test('kill() resolves after the whole process tree was signalled', async () => {
  if (process.platform === 'win32') return
  const { mkdtempSync, readFileSync, existsSync, rmSync } = await import('fs')
  const { tmpdir } = await import('os')
  const { join } = await import('path')
  const dir = mkdtempSync(join(tmpdir(), 'shellcmd kill-'))
  const pidFile = join(dir, 'grandchild.pid')
  const child = spawn('sh', ['-c', 'sleep 30 & echo $! > "$1"; wait', 'sh', pidFile], {
    stdio: 'ignore',
  })
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  const command = wrapSpawn(
    child,
    new AbortController().signal,
    30_000,
    new TaskOutput('shellcommand-test-kill-settled', null),
  )
  let settlement: Promise<void> = Promise.resolve()
  try {
    const deadline = Date.now() + 5000
    while (!existsSync(pidFile) || readFileSync(pidFile, 'utf8').trim() === '') {
      if (Date.now() > deadline) throw new Error('grandchild did not start')
      await new Promise(r => setTimeout(r, 10))
    }
    const grandchild = Number(readFileSync(pidFile, 'utf8').trim())

    // Match killTask: cleanup runs before the exit microtask reads the signal.
    settlement = command.kill()
    command.cleanup()
    // killProcessTree must receive the snapshot's close event before it can
    // signal the tree. Check before yielding so later polling cannot mask
    // early success.
    expect(Bun.peek.status(settlement)).toBe('pending')
    await settlement
    expect((await command.result).interrupted).toBe(true)
    const alive = () => {
      try {
        process.kill(grandchild, 0)
        return true
      } catch {
        return false
      }
    }
    const until = Date.now() + 2000
    while (alive() && Date.now() < until) await new Promise(r => setTimeout(r, 20))
    expect(alive()).toBe(false)
  } finally {
    try {
      if (command.status === 'running') settlement = command.kill()
      await Promise.all([settlement, command.result, closed])
    } finally {
      command.cleanup()
      rmSync(dir, { recursive: true, force: true })
    }
  }
  // Allow time for assertions and cleanup beyond the 30-second child deadline.
}, 35_000)
