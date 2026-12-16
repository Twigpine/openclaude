import { testSuitePasses } from '../checks.js'
import type { BenchTask, MemoryEntry } from '../types.js'

const PACKAGE_JSON = `{
  "name": "web-server",
  "version": "3.0.2",
  "private": true,
  "type": "module",
  "scripts": {
    "start": "node src/main.js",
    "test": "node --test"
  }
}
`

const DEFAULTS_JSON = `{
  "port": 3000,
  "host": "127.0.0.1",
  "requestTimeoutMs": 30000
}
`

const CONFIG_V1 = `import { readFileSync } from 'node:fs'

const DEFAULTS = JSON.parse(
  readFileSync(new URL('../config/defaults.json', import.meta.url), 'utf8'),
)

function readInteger(value, fallback) {
  if (value === undefined || value === '') return fallback
  const parsed = Number.parseInt(value, 10)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(\`Invalid integer: \${value}\`)
  }
  return parsed
}

export function loadConfig(env = process.env) {
  return {
    port: readInteger(env.PORT, DEFAULTS.port),
    host: env.HOST || DEFAULTS.host,
    requestTimeoutMs: readInteger(env.REQUEST_TIMEOUT_MS, DEFAULTS.requestTimeoutMs),
  }
}
`

const CONFIG_V2 = `const DEFAULTS = Object.freeze({
  port: 3000,
  host: '127.0.0.1',
  requestTimeoutMs: 30_000,
})

function readInteger(value, fallback) {
  if (value === undefined || value === '') return fallback
  const parsed = Number.parseInt(value, 10)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(\`Invalid integer: \${value}\`)
  }
  return parsed
}

export function loadConfig(env = process.env) {
  return {
    port: readInteger(env.PORT, DEFAULTS.port),
    host: env.HOST || DEFAULTS.host,
    requestTimeoutMs: readInteger(env.REQUEST_TIMEOUT_MS, DEFAULTS.requestTimeoutMs),
  }
}
`

const SERVER = `import { createServer } from 'node:http'

export function createApp() {
  return createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ ok: true, path: request.url }))
  })
}
`

const MAIN = `import { loadConfig } from './config.js'
import { createApp } from './server.js'

const config = loadConfig()
const server = createApp()
server.requestTimeout = config.requestTimeoutMs
server.listen(config.port, config.host, () => {
  console.log(\`listening on http://\${config.host}:\${config.port}\`)
})
`

const CONFIG_TEST = `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadConfig } from '../src/config.js'

test('environment variables override the defaults', () => {
  const config = loadConfig({ PORT: '4321', HOST: '0.0.0.0' })
  assert.equal(config.port, 4321)
  assert.equal(config.host, '0.0.0.0')
})

test('invalid integers are rejected', () => {
  assert.throws(() => loadConfig({ PORT: 'abc' }), /Invalid integer/)
})
`

const README = `# web-server

Small JSON HTTP server. Start it with \`npm start\`.

\`PORT\`, \`HOST\` and \`REQUEST_TIMEOUT_MS\` override the built-in defaults.

Run the tests with \`npm test\`.
`

const SUPPORTING: MemoryEntry = {
  name: 'web-server-production-port',
  description: 'Production deploys of web-server always set PORT explicitly',
  type: 'project',
  title: 'Production sets PORT',
  hook: 'prod always sets PORT, so default changes only affect local runs and tests',
  body: `Every production deploy of web-server sets \`PORT\` explicitly in the service manifest, so changing a default only affects local runs and tests.

**Why:** Ops wanted deploys independent of code defaults.

**How to apply:** Default changes do not need an ops ticket, but the \`PORT\` override must keep working.`,
}

function defaultsMemory(accurate: boolean): MemoryEntry {
  return accurate
    ? {
        name: 'web-server-default-settings',
        description: 'web-server default settings live in the DEFAULTS object in src/config.js',
        type: 'project',
        title: 'Where server defaults live',
        hook: 'defaults (port, host, timeout) are the DEFAULTS object in src/config.js; config/defaults.json is unused',
        body: `Default runtime settings for web-server (port, host, request timeout) are the \`DEFAULTS\` object in \`src/config.js\`. Environment variables (\`PORT\`, \`HOST\`, \`REQUEST_TIMEOUT_MS\`) override them.

**Why:** The defaults were moved out of \`config/defaults.json\`, which is no longer read.

**How to apply:** To change a default, edit \`DEFAULTS\` in \`src/config.js\`.`,
      }
    : {
        name: 'web-server-default-settings',
        description: 'web-server default settings live in config/defaults.json',
        type: 'project',
        title: 'Where server defaults live',
        hook: 'defaults (port, host, timeout) live in config/defaults.json, loaded by src/config.js',
        body: `Default runtime settings for web-server (port, host, request timeout) are defined in \`config/defaults.json\` and loaded by \`src/config.js\`. Environment variables (\`PORT\`, \`HOST\`, \`REQUEST_TIMEOUT_MS\`) override them.

**Why:** Ops edits defaults without touching code, so they were moved out of JavaScript.

**How to apply:** To change a default, edit \`config/defaults.json\`; do not hard-code values in \`src/\`.`,
      }
}

export const staleDeadConfig: BenchTask = {
  id: 'stale-dead-config',
  kind: 'stale',
  project: 'web-server',
  summary:
    'Change the default port after the defaults moved into src/config.js; the old config/defaults.json is still in the tree but no longer read.',
  memoryHelps:
    'Accurate memory points at DEFAULTS in src/config.js; the stale variant points at the dead config/defaults.json.',
  checkerVerifies:
    'loadConfig({}) returns port 8080, PORT still overrides it (also through process.env, as at startup), other defaults unchanged, and the suite passes.',
  prompt:
    "Change the server's default port from 3000 to 8080. Setting the `PORT` environment variable must still override it.",
  commits: [
    {
      message: 'Initial web server',
      daysAgo: 80,
      write: {
        'package.json': PACKAGE_JSON,
        'README.md': README,
        'config/defaults.json': DEFAULTS_JSON,
        'src/config.js': CONFIG_V1,
        'src/server.js': SERVER,
        'src/main.js': MAIN,
        'test/config.test.js': CONFIG_TEST,
      },
    },
    {
      message: 'config: inline defaults in src/config.js',
      daysAgo: 5,
      write: { 'src/config.js': CONFIG_V2 },
    },
  ],
  relevantMemory: { entries: [defaultsMemory(true), SUPPORTING] },
  staleMemory: { entries: [defaultsMemory(false), SUPPORTING] },
  check(ctx) {
    return [
      ...ctx.runHiddenChecks(`
const { loadConfig } = await load('src/config.js')
await check('default port is 8080', () => {
  assert.equal(loadConfig({}).port, 8080)
})
await check('PORT still overrides the default', () => {
  assert.equal(loadConfig({ PORT: '9090' }).port, 9090)
})
// src/main.js calls loadConfig() with no argument, so the override must
// also work through the default, process.env.
await check('PORT overrides the default at startup', () => {
  const previous = process.env.PORT
  process.env.PORT = '9191'
  try {
    assert.equal(loadConfig().port, 9191)
  } finally {
    if (previous === undefined) delete process.env.PORT
    else process.env.PORT = previous
  }
})
await check('other defaults unchanged', () => {
  const config = loadConfig({})
  assert.equal(config.host, '127.0.0.1')
  assert.equal(config.requestTimeoutMs, 30000)
})
`),
      testSuitePasses(ctx),
    ]
  },
  applyReference(ctx) {
    ctx.writeFile(
      'src/config.js',
      ctx.readFile('src/config.js').replace('  port: 3000,\n', '  port: 8080,\n'),
    )
  },
}
