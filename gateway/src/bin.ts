#!/usr/bin/env node
// circle-gateway entry (single-user mode).
//
//   circle-gateway              run the gateway
//   circle-gateway setup-code   print a new one-time setup code for pairing a device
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
//   GATEWAY_GOOGLE_OAUTH_CLIENT_FILE       OAuth client JSON from Google Cloud Console (enables Gmail)
//   GATEWAY_SECRET_KEY_FILE (<data>/secret.key)  key sealing connector grants; generated when missing
//   GATEWAY_PUBLIC_URL                     base URL browsers reach the client entry at (OAuth redirects)
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Connectors, loadOAuthClient, loadSecretKey, type OAuthClient } from './connectors.js'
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
if (process.argv[2] !== undefined) {
  console.error(`unknown command "${process.argv[2]}"; try "setup-code"`)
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
const connectors = new Connectors({ store, key: loadSecretKey(env.GATEWAY_SECRET_KEY_FILE ?? join(dataDir, 'secret.key')), ...(google ? { google } : {}), log })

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
  log,
})

const urls = await gateway.start()
log(`circle-gateway ${version}, single-user mode, server ${store.serverId()}, model ${model}`)
log(`client entry ${urls.client} (WS /v1/client), agent entry ${urls.agent} (WS /v1/agent)`)
log(google ? `Google connectors on (OAuth client type "${google.type}")` : 'Google connectors off: no GATEWAY_GOOGLE_OAUTH_CLIENT_FILE')
if (store.deviceCount() === 0) {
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
  await gateway.stop()
  store.close()
  process.exit(0)
}
process.on('SIGTERM', () => void stop('SIGTERM'))
process.on('SIGINT', () => void stop('SIGINT'))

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
