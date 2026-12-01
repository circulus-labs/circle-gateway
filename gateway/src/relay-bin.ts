#!/usr/bin/env node
// circle-relay entry: the plan-B gateway, which only forwards end-to-end encrypted frames
// (circle-docs/e2e-relay.md). Supports both single-user self-hosted mode and multi-tenant SaaS mode.
//
// Commands:
//   circle-relay                        run the relay server
//   circle-relay agents                 list provisioned tenant agents (via local admin API)
//   circle-relay agent-add [label]      provision a new tenant agent and print its credential
//   circle-relay agent-revoke <agentId> revoke a tenant agent immediately
//
// Env (defaults in parentheses):
//   RELAY_HOST/PORT (127.0.0.1:8090)   the only entry: devices (/v2/device, /v2/pair) and agents (/v2/agent)
//   RELAY_DATA_DIR (./data)            SQLite with the provisioned agents and paired relay devices
//   RELAY_AGENT_TOKEN                  pre-provisioned agent credential(s) (comma-separated allowed), or
//   RELAY_AGENT_TOKEN_FILE             file holding an agent credential; generated on first start in single-user mode
//   RELAY_MULTI_TENANT                 set to "1" to run without requiring a pre-created agent token
//   RELAY_ADMIN_TOKEN                  admin credential enabling /internal/agents, or
//   RELAY_ADMIN_TOKEN_FILE             file holding it; generated on first start when set and missing
//   RELAY_JWT_PUBLIC_KEY               Ed25519 public key (PEM or JWK/JWKS JSON) from circle-server, or
//   RELAY_JWT_PUBLIC_KEY_FILE          file holding it; when set, /v2/pair requires a valid account JWT
//   RELAY_OPEN                         set to "1" to let in any agent that proves its own key: no account needed
//   RELAY_TRUST_PROXY                  set to "1" behind a reverse proxy: client addresses from X-Forwarded-For
//   RELAY_REQUIRE_DEVICE_JWT           set to "1" to also require an account JWT on /v2/device
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Relay } from './relay.js'
import { newSecret } from './store.js'

const env = process.env
const log = (line: string) => console.log(`[relay] ${line}`)
const port = Number(env.RELAY_PORT ?? 8090)

const subcommand = process.argv[2]
if (subcommand === 'agents' || subcommand === 'agent-add' || subcommand === 'agent-revoke') {
  await runAdminCli(subcommand, process.argv.slice(3))
  process.exit(0)
}
if (subcommand !== undefined) {
  console.error(`unknown command "${subcommand}"; try "agents", "agent-add [label]", or "agent-revoke <agentId>"`)
  process.exit(2)
}

let version = '0.0.0'
try {
  version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? version
} catch {
  // informational only
}

const admin = loadOrCreateToken(env.RELAY_ADMIN_TOKEN, env.RELAY_ADMIN_TOKEN_FILE, 'cadm_', 'admin')
const jwtPublicKey = env.RELAY_JWT_PUBLIC_KEY?.trim() || (env.RELAY_JWT_PUBLIC_KEY_FILE && existsSync(env.RELAY_JWT_PUBLIC_KEY_FILE) ? readFileSync(env.RELAY_JWT_PUBLIC_KEY_FILE, 'utf8').trim() : undefined)
const multiTenant = env.RELAY_MULTI_TENANT === '1' || env.RELAY_OPEN === '1' || admin !== undefined || jwtPublicKey !== undefined
const agentTokens = resolveInitialAgentTokens(multiTenant)

const relay = new Relay({
  database: join(env.RELAY_DATA_DIR ?? './data', 'relay.db'),
  host: env.RELAY_HOST ?? '127.0.0.1',
  port,
  agentTokens,
  ...(admin ? { adminToken: admin } : {}),
  ...(jwtPublicKey ? { jwtPublicKey } : {}),
  ...(env.RELAY_REQUIRE_DEVICE_JWT === '1' ? { requireDeviceJwt: true } : {}),
  ...(env.RELAY_OPEN === '1' ? { open: true } : {}),
  ...(env.RELAY_TRUST_PROXY === '1' ? { trustProxy: true } : {}),
  version,
  log,
})
const url = await relay.start()
log(`circle-relay ${version} on ${url}: devices /v2/device and /v2/pair, agents /v2/agent`)
const ids = relay.agentIdList
log(`${multiTenant ? 'multi-tenant' : 'single-user'} mode: ${ids.length} active agent(s)${ids.length ? ` (${ids.join(', ')})` : ''}; forwards end-to-end encrypted frames only`)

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

function resolveInitialAgentTokens(optional: boolean): string[] {
  if (env.RELAY_AGENT_TOKEN) {
    return env.RELAY_AGENT_TOKEN.split(',').map(s => s.trim()).filter(Boolean)
  }
  const file = env.RELAY_AGENT_TOKEN_FILE
  if (!file) {
    if (optional) return []
    console.error('[relay] Set RELAY_AGENT_TOKEN, RELAY_AGENT_TOKEN_FILE, or RELAY_MULTI_TENANT=1.')
    process.exit(1)
  }
  const token = loadOrCreateToken(undefined, file, 'crt_', 'agent')
  return token ? [token] : []
}

function loadOrCreateToken(direct: string | undefined, file: string | undefined, prefix: string, kind: string): string | undefined {
  if (direct?.trim()) return direct.trim()
  if (!file) return undefined
  if (existsSync(file)) {
    const existing = readFileSync(file, 'utf8').trim()
    if (existing) return existing
  }
  mkdirSync(dirname(file), { recursive: true })
  const token = `${prefix}${newSecret()}`
  writeFileSync(file, `${token}\n`, { mode: 0o600 })
  log(`generated a new ${kind} credential in ${file}`)
  return token
}

async function runAdminCli(cmd: string, args: string[]): Promise<void> {
  const token = env.RELAY_ADMIN_TOKEN?.trim() || (env.RELAY_ADMIN_TOKEN_FILE && existsSync(env.RELAY_ADMIN_TOKEN_FILE) ? readFileSync(env.RELAY_ADMIN_TOKEN_FILE, 'utf8').trim() : '')
  if (!token) {
    console.error('[relay] Admin CLI requires RELAY_ADMIN_TOKEN or RELAY_ADMIN_TOKEN_FILE.')
    process.exit(1)
  }
  const base = env.RELAY_ADMIN_URL ?? `http://127.0.0.1:${port}`
  const headers: Record<string, string> = { authorization: `Bearer ${token}` }

  if (cmd === 'agents') {
    const res = await fetch(`${base}/internal/agents`, { headers })
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`)
    const data = (await res.json()) as { agents: Array<Record<string, unknown>> }
    console.log(JSON.stringify(data.agents, null, 2))
    return
  }
  if (cmd === 'agent-add') {
    const label = args.join(' ').trim() || undefined
    const res = await fetch(`${base}/internal/agents`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(label ? { label } : {}),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`)
    const created = (await res.json()) as { agentId: string; agentToken: string; label: string | null }
    console.log(`agentId: ${created.agentId}`)
    if (created.label) console.log(`label:   ${created.label}`)
    console.log(`token:   ${created.agentToken}`)
    return
  }
  if (cmd === 'agent-revoke') {
    const id = args[0]?.trim()
    if (!id) {
      console.error('usage: circle-relay agent-revoke <agentId>')
      process.exit(2)
    }
    const res = await fetch(`${base}/internal/agents/${encodeURIComponent(id)}`, { method: 'DELETE', headers })
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`)
    console.log(`revoked ${id}`)
  }
}
