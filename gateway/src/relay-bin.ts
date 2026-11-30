#!/usr/bin/env node
// circle-relay entry: the plan-B gateway, which only forwards end-to-end encrypted frames
// (circle-docs/e2e-relay.md). Self-hosted for now: one agent, whose credential is generated on
// first start and shared with the agent container through a volume.
//
// Env (defaults in parentheses):
//   RELAY_HOST/PORT (127.0.0.1:8090)   the only entry: devices (/v2/device, /v2/pair) and agents (/v2/agent)
//   RELAY_DATA_DIR (./data)            SQLite with the paired relay devices
//   RELAY_AGENT_TOKEN                  agent credential, or
//   RELAY_AGENT_TOKEN_FILE             file holding it; generated on first start when missing
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Relay } from './relay.js'
import { newSecret } from './store.js'

const env = process.env
const log = (line: string) => console.log(`[relay] ${line}`)

let version = '0.0.0'
try {
  version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? version
} catch {
  // informational only
}

const relay = new Relay({
  database: join(env.RELAY_DATA_DIR ?? './data', 'relay.db'),
  host: env.RELAY_HOST ?? '127.0.0.1',
  port: Number(env.RELAY_PORT ?? 8090),
  agentTokens: [agentToken()],
  version,
  log,
})
const url = await relay.start()
log(`circle-relay ${version} on ${url}: devices /v2/device and /v2/pair, agents /v2/agent`)
log(`agent ${relay.agentIdList.join(', ')}; this relay forwards end-to-end encrypted frames only`)

let stopping = false
const stop = async (signal: string) => {
  if (stopping) return
  stopping = true
  log(`${signal}: stopping`)
  await relay.stop()
  process.exit(0)
}
process.on('SIGTERM', () => void stop('SIGTERM'))
process.on('SIGINT', () => void stop('SIGINT'))

function agentToken(): string {
  if (env.RELAY_AGENT_TOKEN) return env.RELAY_AGENT_TOKEN
  const file = env.RELAY_AGENT_TOKEN_FILE
  if (!file) {
    console.error('[relay] Set RELAY_AGENT_TOKEN, or RELAY_AGENT_TOKEN_FILE to have one generated.')
    process.exit(1)
  }
  if (existsSync(file)) {
    const existing = readFileSync(file, 'utf8').trim()
    if (existing) return existing
  }
  mkdirSync(dirname(file), { recursive: true })
  const token = `crt_${newSecret()}`
  writeFileSync(file, `${token}\n`, { mode: 0o600 })
  log(`generated a new agent credential in ${file}`)
  return token
}
