/**
 * OAuth redirect port helpers — extracted from auth.ts to break the
 * auth.ts ↔ xaaIdpLogin.ts circular dependency.
 */
import { randomInt } from 'crypto'
import { createServer, type Server } from 'http'
import { getPlatform } from '../../utils/platform.js'

// Windows dynamic port range 49152-65535 is reserved
const REDIRECT_PORT_RANGE =
  getPlatform() === 'windows'
    ? { min: 39152, max: 49151 }
    : { min: 49152, max: 65535 }
const REDIRECT_PORT_FALLBACK = 3118

/**
 * Builds a redirect URI on localhost with the given port and a fixed `/callback` path.
 *
 * RFC 8252 Section 7.3 (OAuth for Native Apps): loopback redirect URIs match any
 * port as long as the path matches.
 */
export function buildRedirectUri(
  port: number = REDIRECT_PORT_FALLBACK,
): string {
  return `http://localhost:${port}/callback`
}

function getMcpOAuthCallbackPort(): number | undefined {
  const rawPort = process.env.MCP_OAUTH_CALLBACK_PORT
  if (!rawPort || /[^0-9]/.test(rawPort)) return undefined
  const port = Number(rawPort)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined
}

function listen(port: number, host?: string): Promise<Server> {
  return new Promise<Server>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(port, host, () => {
      server.removeListener('error', reject)
      resolve(server)
    })
  })
}

/**
 * Listens for the OAuth callback. The caller adds its own handlers later, once
 * it knows the state to expect. Until then a request gets a 503 instead of
 * hanging with its socket open, and a late error cannot crash the process.
 */
async function listenForCallback(port: number): Promise<Server> {
  const server = await listen(port, '127.0.0.1')
  server.on('error', () => {})
  server.on('request', (_req, res) => {
    if (server.listenerCount('request') > 1) return
    res.writeHead(503, { Connection: 'close' })
    res.end()
  })
  return server
}

async function probePort(port: number, host?: string): Promise<void> {
  const server = await listen(port, host)
  await new Promise<void>((resolve, reject) => {
    server.close(error => (error ? reject(error) : resolve()))
  })
}

/**
 * The browser is sent to `localhost`, which can mean ::1, so another process
 * must not hold the port there or on all addresses. macOS lets a wildcard
 * bind succeed while only ::1 is taken, hence the separate check.
 */
async function assertPortFreeForLocalhost(port: number): Promise<void> {
  await probePort(port)
  try {
    await probePort(port, '::1')
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    // No IPv6 on this machine.
    if (code !== 'EADDRNOTAVAIL' && code !== 'EAFNOSUPPORT') throw error
  }
}

/**
 * Starts the local server for an OAuth callback. It is already listening on
 * 127.0.0.1 when this returns, so no other process can take the port before
 * the browser comes back. The caller adds the request handler and closes it.
 *
 * `configuredPort` is used as given or fails: the provider may only accept
 * that redirect URI. An invalid or unavailable MCP_OAUTH_CALLBACK_PORT falls
 * back to a random port, so the redirect URI can change.
 */
export async function openCallbackServer(
  configuredPort?: number,
): Promise<{ server: Server; port: number }> {
  if (configuredPort !== undefined) {
    try {
      return { server: await listenForCallback(configuredPort), port: configuredPort }
    } catch (error) {
      const { code, message } = error as NodeJS.ErrnoException
      if (code !== 'EADDRINUSE') {
        throw new Error(`OAuth callback server failed: ${message}`)
      }
      const findCmd =
        getPlatform() === 'windows'
          ? `netstat -ano | findstr :${configuredPort}`
          : `lsof -ti:${configuredPort} -sTCP:LISTEN`
      throw new Error(
        `OAuth callback port ${configuredPort} is already in use — another process may be holding it. ` +
          `Run \`${findCmd}\` to find it.`,
      )
    }
  }

  const envPort = getMcpOAuthCallbackPort()
  if (envPort) {
    try {
      return { server: await listenForCallback(envPort), port: envPort }
    } catch {
      // The override is unavailable; use the usual random/fallback selection.
    }
  }

  const { min, max } = REDIRECT_PORT_RANGE
  const maxAttempts = Math.min(max - min + 1, 100) // Don't try forever

  for (let attempt = 0; attempt <= maxAttempts; attempt++) {
    // Random selection for better security, then the fallback port.
    const port =
      attempt < maxAttempts ? randomInt(min, max + 1) : REDIRECT_PORT_FALLBACK
    try {
      await assertPortFreeForLocalhost(port)
      return { server: await listenForCallback(port), port }
    } catch {
      // Port in use, try another one
    }
  }
  throw new Error(`No available ports for OAuth redirect`)
}
