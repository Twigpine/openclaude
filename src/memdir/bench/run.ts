import { execFileSync } from 'child_process'
import { createRequire } from 'module'
import { sep } from 'path'
import type { BenchOptions, BenchReport, ReadObserver } from './measure.js'

// Both the CLI and shared test shards need fresh builtin bindings (Bun binds
// named imports on first load). Keep credentials and local .env files out of
// every measurement, including sanitization inside the real block renderer.
export function runMemoryBench(options: BenchOptions = {}): BenchReport {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['PATH', 'SystemRoot', 'TMPDIR', 'TMP', 'TEMP']) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  const json = execFileSync(process.execPath, ['--no-env-file', import.meta.path, JSON.stringify(options)], {
    env, encoding: 'utf8', timeout: 55_000,
  })
  return JSON.parse(json) as BenchReport
}

if (import.meta.main) {
  const require = createRequire(import.meta.url)
  const fs = require('fs') as typeof import('fs')
  const promises = require('fs/promises') as typeof import('fs/promises')
  const readSync = fs.readFileSync
  const readAsync = promises.readFile
  let root: string | undefined
  let paths: Set<string> | undefined
  let count = 0
  const observer: ReadObserver = {
    start(dir, files) {
      root = dir + sep
      paths = files
      count = 0
    },
    stop() {
      root = undefined
      paths = undefined
      return count
    },
  }
  function record(path: unknown) {
    if (root && typeof path === 'string' && path.startsWith(root)) {
      count++
      paths?.add(path)
    }
  }

  try {
    fs.readFileSync = function (this: unknown, ...args: unknown[]) {
      const data = Reflect.apply(readSync, this, args)
      record(args[0])
      return data
    } as typeof readSync
    promises.readFile = async function (this: unknown, ...args: unknown[]) {
      const data = await Reflect.apply(readAsync, this, args)
      record(args[0])
      return data
    } as typeof readAsync

    const { measureMemory } = await import('./measure.js')
    const report = await measureMemory(JSON.parse(process.argv[2]!), observer)
    process.stdout.write(JSON.stringify(report))
  } finally {
    fs.readFileSync = readSync
    promises.readFile = readAsync
  }
}
