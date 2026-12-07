#!/usr/bin/env node
// circle-gateway entry (single-user mode).
//
//   circle-gateway              run the gateway
//   circle-gateway setup-code   print a new one-time setup code for pairing a device
//   circle-gateway pairing-code ask the running home server (home mode) for a one-time pairing code
//                               for a phone, printed as text and as a QR code
//
// Env (defaults in parentheses):
//   GATEWAY_DATA_DIR (./data)              SQLite database and other state
//   GATEWAY_CLIENT_HOST/PORT (127.0.0.1:8080)  client entry
//   GATEWAY_AGENT_HOST/PORT (127.0.0.1:8081)   agent entry
//   GATEWAY_AGENT_TOKEN                    agent credential, or
//   GATEWAY_AGENT_TOKEN_FILE               file holding it; generated on first start when missing
//   CIRCLE_MODEL (openai/gpt-6-luna)      the model until settings (config.json or a device) say otherwise
//   GATEWAY_CONFIG_FILE                    config.json: settings and provider keys for install (see settings.ts)
//   CIRCLE_WORKSPACE (/workspace)  CIRCLE_SESSION (main)
//   GATEWAY_SETUP_CODE_TTL_HOURS (24)
//   GATEWAY_GOOGLE_OAUTH_CLIENT_FILE       OAuth client JSON from Google Cloud Console (enables Gmail for
//                                          every user; without it each user imports their own from Settings)
//   GATEWAY_SECRET_KEY_FILE (<data>/secret.key)  key sealing connector grants; generated when missing
//   GATEWAY_PUBLIC_URL                     base URL browsers reach the client entry at (OAuth redirects)
//   GATEWAY_PUSH_CONTACT (https://circulus.top)  Web Push (VAPID) contact: a mailto: or https: URL push services may use
//
// Home mode (plan B, circle-docs/e2e-relay.md): with CIRCLE_RELAY_URL set, this gateway runs inside
// the agent container as the agent's home server, bound to loopback, and devices reach it only
// through the relay, end-to-end encrypted:
//   CIRCLE_RELAY_URL                       the relay's agent entry, e.g. ws://relay:8090/v2/agent
//   CIRCLE_RELAY_TOKEN / CIRCLE_RELAY_TOKEN_FILE   this agent's credential at the relay; without one the agent proves a key of its own (open relays)
//   CIRCLE_RELAY_PUBLIC_URL                the relay as devices reach it (default: from CIRCLE_RELAY_URL)
//   CIRCLE_E2E_DIR (<data>/e2e)            the agent's identity key and paired devices
//   CIRCLE_PAIRING=always                  print a pairing code on every start, not only before the first device
//   CIRCLE_BROWSER_ADMIN_SOCKET            browserd's admin socket: site credentials (/v1/secrets) and the live browser view (WS /v1/browser)
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Connectors, loadOAuthClient, loadSecretKey, type OAuthClient } from './connectors.js'
import { Endpoint } from './endpoint.js'
import { Gateway } from './gateway.js'
import { DEFAULT_MODEL_REF, parseModelRef } from './model-ref.js'
import { newSecret, Store } from './store.js'

const env = process.env
const log = (line: string) => console.log(`[gateway] ${line}`)
const dataDir = env.GATEWAY_DATA_DIR ?? './data'
const store = new Store(join(dataDir, 'gateway.db'))
const setupCodeTtlMs = Number(env.GATEWAY_SETUP_CODE_TTL_HOURS ?? 24) * 3600_000

if (process.argv[2] === 'setup-code') {
  const code = store.createSetupCode(setupCodeTtlMs)
  console.log(`Setup code (one-time, valid ${setupCodeTtlMs / 3600_000} h): ${code}`)
  store.close()
  process.exit(0)
}
if (process.argv[2] === 'pairing-code') {
  // The end-to-end identity lives in the running home server, so ask it, on its loopback client
  // entry, as a device that exists for this one call: pair with a fresh setup code, ask for the
  // pairing code, then remove that device again.
  const base = `http://${env.GATEWAY_CLIENT_HOST || '127.0.0.1'}:${env.GATEWAY_CLIENT_PORT || '8080'}`
  const setupCode = store.createSetupCode(5 * 60_000)
  store.close()
  const call = async (method: string, path: string, body?: unknown, token?: string) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status}${res.status === 404 && path === '/v1/e2e/pairing' ? ' (not in home mode: CIRCLE_RELAY_URL is not set)' : ''}`)
    return res.status === 204 ? undefined : res.json()
  }
  try {
    const paired = (await call('POST', '/v1/pair', { setupCode, deviceName: '命令行', platform: 'cli' })) as { deviceId: string; token: string }
    try {
      const { code, fingerprint, expiresAt } = (await call('POST', '/v1/e2e/pairing', {}, paired.token)) as { code: string; fingerprint: string; expiresAt: number }
      const { terminalQr } = await import('./terminal-qr.js')
      console.log(terminalQr(code))
      console.log(`\nScan it in Circle on the phone, or paste this code (one-time, until ${new Date(expiresAt).toLocaleString()}):\n${code}`)
      console.log(`The phone shows the agent fingerprint ${fingerprint}: it should match.`)
    } finally {
      await call('DELETE', `/v1/devices/${encodeURIComponent(paired.deviceId)}`, undefined, paired.token).catch(() => {})
    }
  } catch (error) {
    const reason = (error as { cause?: { code?: string } }).cause?.code === 'ECONNREFUSED' ? `the home server is not running at ${base}` : (error as Error).message
    console.error(`[gateway] no pairing code: ${reason}`)
    process.exit(1)
  }
  process.exit(0)
}
if (process.argv[2] !== undefined) {
  console.error(`unknown command "${process.argv[2]}"; try "setup-code" or "pairing-code"`)
  process.exit(2)
}

const model = env.CIRCLE_MODEL || DEFAULT_MODEL_REF
try {
  parseModelRef(model)
} catch (error) {
  console.error(`[gateway] CIRCLE_MODEL: ${(error as Error).message}`)
  process.exit(1)
}

let version = '0.0.0'
try {
  version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? version
} catch {
  // informational only
}

let google: OAuthClient | undefined
const googleFile = env.GATEWAY_GOOGLE_OAUTH_CLIENT_FILE
if (googleFile && existsSync(googleFile)) {
  try {
    google = loadOAuthClient(googleFile)
  } catch (error) {
    console.error(`[gateway] GATEWAY_GOOGLE_OAUTH_CLIENT_FILE: ${(error as Error).message}`)
    process.exit(1)
  }
}
const connectors = new Connectors({ store, key: loadSecretKey(env.GATEWAY_SECRET_KEY_FILE ?? join(dataDir, 'secret.key')), ...(google ? { google } : {}), googleClientFile: join(dataDir, 'google-oauth-client.json'), log })

// Home mode's end-to-end endpoint, started once the gateway is up.
let endpoint: Endpoint | undefined
const gateway = new Gateway({
  store,
  agentToken: agentToken(),
  model,
  ...(env.GATEWAY_CONFIG_FILE ? { configFile: env.GATEWAY_CONFIG_FILE } : {}),
  cwd: env.CIRCLE_WORKSPACE ?? '/workspace',
  sessionId: env.CIRCLE_SESSION ?? 'main',
  client: { host: env.GATEWAY_CLIENT_HOST ?? '127.0.0.1', port: Number(env.GATEWAY_CLIENT_PORT ?? 8080) },
  agent: { host: env.GATEWAY_AGENT_HOST ?? '127.0.0.1', port: Number(env.GATEWAY_AGENT_PORT ?? 8081) },
  version,
  connectors,
  ...(env.GATEWAY_PUBLIC_URL ? { publicUrl: env.GATEWAY_PUBLIC_URL } : {}),
  ...(env.GATEWAY_PUSH_CONTACT?.trim() ? { push: { contact: env.GATEWAY_PUSH_CONTACT.trim() } } : {}),
  ...(env.CIRCLE_BROWSER_ADMIN_SOCKET ? { browserAdminSocket: env.CIRCLE_BROWSER_ADMIN_SOCKET } : {}),
  ...(env.CIRCLE_RELAY_URL?.trim()
    ? {
        e2e: {
          createPairing: () => {
            if (!endpoint) throw new Error('the end-to-end endpoint is not running')
            return endpoint.createPairing()
          },
          forgetDevice: (deviceId: string) => endpoint?.forgetDevice(deviceId),
          relay: () => endpoint?.relay,
        },
      }
    : {}),
  log,
})

const urls = await gateway.start()
const relayUrl = env.CIRCLE_RELAY_URL?.trim() || undefined
log(`circle-gateway ${version}, ${relayUrl ? 'home mode (devices through the relay, end-to-end encrypted)' : 'single-user mode'}, server ${store.serverId()}, model ${model}`)
log(`client entry ${urls.client} (WS /v1/client), agent entry ${urls.agent} (WS /v1/agent)`)
log(google ? `Google connectors on (OAuth client type "${google.type}")` : 'Google connectors: no server OAuth client; users import their own')
if (relayUrl) {
  if (!/^wss?:\/\//.test(relayUrl)) {
    console.error('[gateway] CIRCLE_RELAY_URL must start with ws:// or wss://')
    process.exit(1)
  }
  if (!['127.0.0.1', 'localhost', '::1'].includes(env.GATEWAY_CLIENT_HOST ?? '127.0.0.1')) {
    log('warning: home mode with a client entry that is not loopback; devices should only come in through the relay')
  }
  const relayToken = env.CIRCLE_RELAY_TOKEN || (env.CIRCLE_RELAY_TOKEN_FILE ? await waitForFile(env.CIRCLE_RELAY_TOKEN_FILE) : '')
  if (!relayToken && (env.CIRCLE_RELAY_TOKEN || env.CIRCLE_RELAY_TOKEN_FILE)) {
    console.error('[gateway] CIRCLE_RELAY_TOKEN_FILE stayed empty; unset it to use a relay without an account')
    process.exit(1)
  }
  const publicUrl = env.CIRCLE_RELAY_PUBLIC_URL?.trim() || new URL(relayUrl.replace(/^ws/, 'http')).origin
  endpoint = new Endpoint({
    relayUrl,
    ...(relayToken ? { relayToken } : {}),
    publicUrl,
    dir: env.CIRCLE_E2E_DIR ?? join(dataDir, 'e2e'),
    home: {
      url: urls.client,
      createSetupCode: () => store.createSetupCode(60_000),
      deviceActive: token => store.authenticateDevice(token) !== undefined,
    },
    alwaysAnnouncePairing: env.CIRCLE_PAIRING === 'always',
    log: line => console.log(`[e2e] ${line}`),
  })
  endpoint.start()
  log(`relay ${relayUrl}; devices pair with ${publicUrl} (${endpoint.deviceCount} paired)`)
} else if (store.deviceCount() === 0) {
  // First run (or every device revoked): print a fresh code so the first device can pair.
  const code = store.createSetupCode(setupCodeTtlMs)
  log(`no device paired yet. Setup code (one-time, valid ${setupCodeTtlMs / 3600_000} h): ${code}`)
} else {
  log(`${store.deviceCount()} device(s) paired; new setup code: circle-gateway setup-code`)
}

let stopping = false
const stop = async (signal: string) => {
  if (stopping) return
  stopping = true
  log(`${signal}: stopping`)
  await endpoint?.stop()
  await gateway.stop()
  store.close()
  process.exit(0)
}
process.on('SIGTERM', () => void stop('SIGTERM'))
process.on('SIGINT', () => void stop('SIGINT'))

/** A credential file another container writes on its first start: wait for it (up to 2 minutes). */
async function waitForFile(file: string): Promise<string> {
  for (let i = 0; i < 240; i++) {
    if (existsSync(file)) {
      const text = readFileSync(file, 'utf8').trim()
      if (text) return text
    }
    if (i === 0) log(`waiting for ${file}`)
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  return ''
}

/** The agent credential: from the environment, or a file (created with a new secret when missing). */
function agentToken(): string {
  if (env.GATEWAY_AGENT_TOKEN) return env.GATEWAY_AGENT_TOKEN
  const file = env.GATEWAY_AGENT_TOKEN_FILE
  if (!file) {
    console.error('[gateway] Set GATEWAY_AGENT_TOKEN, or GATEWAY_AGENT_TOKEN_FILE to have one generated.')
    process.exit(1)
  }
  if (existsSync(file)) {
    const existing = readFileSync(file, 'utf8').trim()
    if (existing) return existing
  }
  mkdirSync(dirname(file), { recursive: true })
  const token = `cat_${newSecret()}`
  writeFileSync(file, `${token}\n`, { mode: 0o600 })
  log(`generated a new agent credential in ${file}`)
  return token
}
