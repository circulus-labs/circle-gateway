// circle-relay: the gateway of plan B (circle-docs/e2e-relay.md). It pairs devices with agents
// and forwards Noise messages between them; it cannot read any of them.
//
// What it keeps: which relay devices may reach which agent (credential hashes), in SQLite.
// What it logs: connection events and ids. Never payloads, never credentials.
import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify, type JsonWebKey, type KeyObject } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import {
  AGENT_ID,
  RELAY_AUTH_PREFIX,
  RELAY_MAX_FRAME,
  RELAY_SUBPROTOCOL,
  RelayClose,
  isRelayToken,
  packAgentFrame,
  unpackAgentFrame,
  type AgentToRelay,
  type RelayToAgent,
  type RelayToDevice,
} from '@circle/e2e'

/** How long stopping waits for clients to finish the closing handshake. */
const GOODBYE_MS = 1_000

export const RELAY_JWT_PREFIX = 'circle.jwt.'

export interface RelayOptions {
  /** SQLite file, or ':memory:'. */
  database: string
  host: string
  port: number
  /** Pre-provisioned credentials agents may connect with; optional in multi-tenant mode. */
  agentTokens?: string[]
  /** Admin bearer credential enabling /internal/agents tenant management. */
  adminToken?: string
  /** Optional Ed25519 public key (PEM, JWK JSON, or KeyObject) from circle-server to verify account JWTs. */
  jwtPublicKey?: KeyObject | string
  /** Require a valid account JWT on /v2/device in addition to /v2/pair when jwtPublicKey is set. */
  requireDeviceJwt?: boolean
  version: string
  log?: (line: string) => void
  /** Pairing connections that are not accepted in this time are dropped (default 10 min). */
  pairingTtlMs?: number
  /** WebSocket ping interval; 0 turns it off (tests). Default 30 s. */
  keepaliveMs?: number
  /** Pairing attempts per client address per 10 minutes (default 30). */
  pairingRateLimit?: number
  /** Tests only: sees every payload the relay forwards, to check it never carries plaintext. */
  tap?: (payload: Uint8Array) => void
}

export interface RelayAgentInfo {
  agentId: string
  label: string | null
  status: 'active' | 'revoked'
  createdAt: number
  lastSeenAt: number | null
  online: boolean
  activeDevices: number
  connectedDevices: number
}

/** An agent's id at this relay: derived from its credential, so it cannot claim another's. */
export function agentIdFor(token: string): string {
  return `a${createHash('sha256').update(token).digest('hex').slice(0, 24)}`
}

const hash = (secret: string) => createHash('sha256').update(secret).digest('hex')
const TOKEN_HASH_HEX = /^[0-9a-f]{64}$/
const MAX_DEVICE_CONNECTIONS_PER_AGENT = 32
const MAX_ADMIN_BODY_BYTES = 4096

interface StoredAgentRow {
  id: string
  label: string | null
  status: 'active' | 'revoked'
  created_at: number
  last_seen_at: number | null
  active_devices: number
}

class RelayStore {
  private readonly db: DatabaseSync

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS relay_agents (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        label TEXT,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS relay_devices (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        activated_at INTEGER,
        last_seen_at INTEGER
      );`)
  }

  ensureAgentToken(token: string, label: string | null = null, now = Date.now()): string {
    return this.upsertAgentHash(agentIdFor(token), hash(token), label, now)
  }

  upsertAgentHash(id: string, tokenHash: string, label: string | null = null, now = Date.now()): string {
    this.db
      .prepare(
        `INSERT INTO relay_agents (id, token_hash, label, status, created_at)
         VALUES (?, ?, ?, 'active', ?)
         ON CONFLICT(id) DO UPDATE SET token_hash = excluded.token_hash, label = COALESCE(excluded.label, relay_agents.label), status = 'active'`,
      )
      .run(id, tokenHash, label, now)
    return id
  }

  createAgent(label: string | null = null, now = Date.now()): { agentId: string; agentToken: string } {
    const agentToken = `crt_${randomBytes(32).toString('base64url')}`
    const agentId = agentIdFor(agentToken)
    this.db
      .prepare("INSERT INTO relay_agents (id, token_hash, label, status, created_at) VALUES (?, ?, ?, 'active', ?)")
      .run(agentId, hash(agentToken), label, now)
    return { agentId, agentToken }
  }

  authenticateAgent(token: string, now = Date.now()): string | undefined {
    const row = this.db
      .prepare("SELECT id FROM relay_agents WHERE token_hash = ? AND status = 'active'")
      .get(hash(token)) as { id: string } | undefined
    if (row) this.db.prepare('UPDATE relay_agents SET last_seen_at = ? WHERE id = ?').run(now, row.id)
    return row?.id
  }

  isActiveAgent(agentId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS ok FROM relay_agents WHERE id = ? AND status = 'active'")
      .get(agentId) as { ok: number } | undefined
    return row !== undefined
  }

  revokeAgent(agentId: string): boolean {
    const res = this.db
      .prepare("UPDATE relay_agents SET status = 'revoked' WHERE id = ? AND status = 'active'")
      .run(agentId)
    if (res.changes !== 1) return false
    this.db
      .prepare("UPDATE relay_devices SET status = 'revoked' WHERE agent_id = ? AND status != 'revoked'")
      .run(agentId)
    return true
  }

  listAgents(): StoredAgentRow[] {
    return this.db
      .prepare(
        `SELECT a.id, a.label, a.status, a.created_at, a.last_seen_at,
                (SELECT COUNT(*) FROM relay_devices d WHERE d.agent_id = a.id AND d.status = 'active') AS active_devices
         FROM relay_agents a
         ORDER BY a.created_at ASC`,
      )
      .all() as unknown as StoredAgentRow[]
  }

  createPending(agentId: string, now = Date.now()): { id: string; token: string } {
    const id = `rd_${randomUUID().replaceAll('-', '').slice(0, 16)}`
    const token = randomBytes(32).toString('base64url')
    this.db.prepare("INSERT INTO relay_devices (id, agent_id, token_hash, status, created_at) VALUES (?, ?, ?, 'pending', ?)").run(id, agentId, hash(token), now)
    return { id, token }
  }

  activate(agentId: string, id: string, now = Date.now()): boolean {
    return this.db.prepare("UPDATE relay_devices SET status = 'active', activated_at = ? WHERE id = ? AND agent_id = ? AND status = 'pending'").run(now, id, agentId).changes === 1
  }

  discardPending(id: string): void {
    this.db.prepare("DELETE FROM relay_devices WHERE id = ? AND status = 'pending'").run(id)
  }

  authenticate(agentId: string, token: string, now = Date.now()): string | undefined {
    const row = this.db.prepare("SELECT id FROM relay_devices WHERE token_hash = ? AND agent_id = ? AND status = 'active'").get(hash(token), agentId) as { id: string } | undefined
    if (row) this.db.prepare('UPDATE relay_devices SET last_seen_at = ? WHERE id = ?').run(now, row.id)
    return row?.id
  }

  revoke(agentId: string, id: string): void {
    this.db.prepare("UPDATE relay_devices SET status = 'revoked' WHERE id = ? AND agent_id = ?").run(id, agentId)
  }

  prunePending(olderThan: number): void {
    this.db.prepare("DELETE FROM relay_devices WHERE status = 'pending' AND created_at < ?").run(olderThan)
  }

  close(): void {
    this.db.close()
  }
}

interface DeviceConn {
  id: string
  ws: WebSocket
  agentId: string
  /** Relay device id (a pending one while pairing). */
  device: string
  pairing: boolean
  /** While pairing: handed to the device once the agent accepts. */
  pendingToken?: string
  /** The agent was told about this connection. */
  announced: boolean
}

export class Relay {
  private readonly store: RelayStore
  private readonly log: (line: string) => void
  private readonly adminTokenHash: Buffer | undefined
  private readonly jwtKey: KeyObject | undefined
  private readonly agents = new Map<string, WebSocket>()
  private readonly conns = new Map<string, DeviceConn>()
  private readonly byAgent = new Map<string, Set<DeviceConn>>()
  private readonly pairingHits = new Map<string, number[]>()
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: RELAY_MAX_FRAME, handleProtocols: protocols => (protocols.has(RELAY_SUBPROTOCOL) ? RELAY_SUBPROTOCOL : false) })
  private readonly agentWss = new WebSocketServer({ noServer: true, maxPayload: RELAY_MAX_FRAME })
  private server: Server | undefined
  private timers: NodeJS.Timeout[] = []
  private readonly alive = new WeakMap<WebSocket, boolean>()

  constructor(private readonly options: RelayOptions) {
    this.store = new RelayStore(options.database)
    this.log = options.log ?? (() => {})
    this.adminTokenHash = options.adminToken ? Buffer.from(hash(options.adminToken), 'hex') : undefined
    this.jwtKey = options.jwtPublicKey ? parseJwtPublicKey(options.jwtPublicKey) : undefined
    for (const token of options.agentTokens ?? []) this.store.ensureAgentToken(token)
  }

  /** Active agent ids this relay currently accepts, for logs and tests. */
  get agentIdList(): string[] {
    return this.store.listAgents().filter(a => a.status === 'active').map(a => a.id)
  }

  /** Provisions a new tenant agent and returns its one-time bearer credential. */
  createAgent(label?: string): { agentId: string; agentToken: string; label: string | null } {
    const cleanLabel = label?.trim() ? label.trim().slice(0, 120) : null
    const created = this.store.createAgent(cleanLabel)
    this.log(`created agent ${created.agentId}${cleanLabel ? ` (${cleanLabel})` : ''}`)
    return { ...created, label: cleanLabel }
  }

  /** Registers an externally issued agent credential (plaintext token or SHA-256 hex hash) from circle-server. */
  registerAgent(input: { agentId?: string; agentToken?: string; tokenHash?: string; label?: string }): { agentId: string; label: string | null } {
    const cleanLabel = input.label?.trim() ? input.label.trim().slice(0, 120) : null
    let tokenHash: string
    let agentId: string
    if (input.tokenHash) {
      const normalized = input.tokenHash.trim().toLowerCase()
      if (!TOKEN_HASH_HEX.test(normalized)) throw new Error('tokenHash must be 64 hex chars')
      if (!input.agentId || !AGENT_ID.test(input.agentId)) throw new Error('agentId is required with tokenHash')
      tokenHash = normalized
      agentId = input.agentId
    } else if (input.agentToken?.trim()) {
      const token = input.agentToken.trim()
      tokenHash = hash(token)
      agentId = input.agentId ?? agentIdFor(token)
      if (!AGENT_ID.test(agentId)) throw new Error('invalid agentId')
    } else {
      throw new Error('agentToken or tokenHash required')
    }
    this.store.upsertAgentHash(agentId, tokenHash, cleanLabel)
    this.log(`registered agent ${agentId}${cleanLabel ? ` (${cleanLabel})` : ''}`)
    return { agentId, label: cleanLabel }
  }

  /** Gets live status for a single provisioned agent. */
  getAgent(agentId: string): RelayAgentInfo | undefined {
    return this.listAgents().find(a => a.agentId === agentId)
  }

  /** Lists provisioned agents with live online/connection counts (never credentials). */
  listAgents(): RelayAgentInfo[] {
    return this.store.listAgents().map(row => ({
      agentId: row.id,
      label: row.label,
      status: row.status,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      online: this.agents.has(row.id),
      activeDevices: row.active_devices,
      connectedDevices: this.byAgent.get(row.id)?.size ?? 0,
    }))
  }

  /** Revokes an agent and immediately disconnects its agent and device sockets. */
  revokeAgent(agentId: string): boolean {
    if (!AGENT_ID.test(agentId) || !this.store.revokeAgent(agentId)) return false
    const agentWs = this.agents.get(agentId)
    if (agentWs) {
      this.agents.delete(agentId)
      agentWs.close(RelayClose.unauthorized, 'agent revoked')
    }
    for (const conn of [...(this.byAgent.get(agentId) ?? [])]) {
      conn.ws.close(RelayClose.revoked, 'agent revoked')
    }
    this.log(`revoked agent ${agentId}`)
    return true
  }

  async start(): Promise<string> {
    const server = createServer((req, res) => {
      void this.onHttp(req, res)
    })
    server.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket, head))
    this.server = server
    await new Promise<void>(resolve => server.listen(this.options.port, this.options.host, resolve))
    const ttl = this.options.pairingTtlMs ?? 10 * 60_000
    this.timers.push(setInterval(() => this.store.prunePending(Date.now() - ttl), Math.min(ttl, 60_000)).unref())
    const keepalive = this.options.keepaliveMs ?? 30_000
    if (keepalive > 0) this.timers.push(setInterval(() => this.ping(), keepalive).unref())
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : this.options.port
    return `http://${this.options.host}:${port}`
  }

  private async onHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '/').split('?')[0]
    if (req.method === 'GET' && path === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok')
      return
    }
    if (req.method === 'GET' && path === '/v2/info') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ service: 'circle-relay', version: this.options.version, protocol: RELAY_SUBPROTOCOL }))
      return
    }
    if (this.adminTokenHash && (path === '/internal/agents' || path.startsWith('/internal/agents/'))) {
      if (!this.isAdminAuthorized(req)) {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      if (req.method === 'GET' && path === '/internal/agents') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ agents: this.listAgents() }))
        return
      }
      if (req.method === 'GET' && path.startsWith('/internal/agents/')) {
        const id = decodeURIComponent(path.slice('/internal/agents/'.length))
        const info = this.getAgent(id)
        if (!info) {
          res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unknown agent' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(info))
        return
      }
      if (req.method === 'POST' && path === '/internal/agents') {
        let body: { agentId?: unknown; agentToken?: unknown; tokenHash?: unknown; label?: unknown } = {}
        try {
          body = await readJsonBody(req)
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid json' }))
          return
        }
        const label = typeof body.label === 'string' ? body.label : undefined
        if (body.tokenHash !== undefined || body.agentToken !== undefined) {
          try {
            const registered = this.registerAgent({
              ...(typeof body.agentId === 'string' ? { agentId: body.agentId } : {}),
              ...(typeof body.agentToken === 'string' ? { agentToken: body.agentToken } : {}),
              ...(typeof body.tokenHash === 'string' ? { tokenHash: body.tokenHash } : {}),
              ...(label !== undefined ? { label } : {}),
            })
            res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify(registered))
          } catch (err) {
            const msg = (err as Error).message
            const status = msg.includes('UNIQUE') ? 409 : 400
            res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: status === 409 ? 'credential conflict' : msg }))
          }
          return
        }
        const created = this.createAgent(label)
        res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify(created))
        return
      }
      if (req.method === 'DELETE' && path.startsWith('/internal/agents/')) {
        const id = decodeURIComponent(path.slice('/internal/agents/'.length))
        if (!this.revokeAgent(id)) {
          res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unknown agent' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ agentId: id, revoked: true }))
        return
      }
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not found' }))
  }

  private isAdminAuthorized(req: IncomingMessage): boolean {
    if (!this.adminTokenHash) return false
    const header = req.headers.authorization ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (!token) return false
    const presented = Buffer.from(hash(token), 'hex')
    return timingSafeEqual(this.adminTokenHash, presented)
  }

  async stop(): Promise<void> {
    for (const timer of this.timers) clearInterval(timer)
    // No new connections from here on, or a device reconnecting right away would keep the server open.
    const stopped = new Promise<void>(resolve => (this.server ? this.server.close(() => resolve()) : resolve()))
    // Then say goodbye: some clients only notice a closing handshake, not a connection cut off.
    const open = [...this.agents.values(), ...[...this.conns.values()].map(c => c.ws)]
    await Promise.race([
      Promise.all(open.map(ws => new Promise<void>(resolve => (ws.once('close', () => resolve()), ws.close(1012, 'relay restarting'))))),
      new Promise<void>(resolve => setTimeout(resolve, GOODBYE_MS)),
    ])
    for (const ws of open) ws.terminate()
    await stopped
    this.store.close()
  }

  // ------------------------------------------------------------------ upgrades

  private onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? '/', 'http://relay')
    if (url.pathname === '/v2/agent') return this.upgradeAgent(req, socket, head)
    if (url.pathname === '/v2/device' || url.pathname === '/v2/pair') return this.upgradeDevice(req, socket, head, url)
    reject(socket, 404, 'Not Found')
  }

  private upgradeAgent(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const header = req.headers.authorization ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    const agentId = token ? this.store.authenticateAgent(token) : undefined
    if (!agentId) return reject(socket, 401, 'Unauthorized')
    this.agentWss.handleUpgrade(req, socket, head, ws => this.onAgent(ws, agentId))
  }

  private upgradeDevice(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): void {
    const agentId = url.searchParams.get('agent') ?? ''
    if (!AGENT_ID.test(agentId) || !this.store.isActiveAgent(agentId)) return reject(socket, 404, 'Unknown agent')
    const protocols = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map(p => p.trim())
    if (!protocols.includes(RELAY_SUBPROTOCOL)) return reject(socket, 400, 'Bad Request')
    if ((this.byAgent.get(agentId)?.size ?? 0) >= MAX_DEVICE_CONNECTIONS_PER_AGENT) return reject(socket, 429, 'Too Many Connections')

    let device: string
    let pendingToken: string | undefined
    const pairing = url.pathname === '/v2/pair'
    const header = req.headers.authorization ?? ''
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    const jwtProto = protocols.find(p => p.startsWith(RELAY_JWT_PREFIX))?.slice(RELAY_JWT_PREFIX.length)

    if (pairing) {
      if (this.jwtKey) {
        const jwt = jwtProto || bearer
        if (!jwt || !verifyAccountJwt(jwt, this.jwtKey, agentId)) {
          this.wss.handleUpgrade(req, socket, head, ws => ws.close(RelayClose.unauthorized, 'account token required'))
          return
        }
      }
      if (!this.allowPairing(req.socket.remoteAddress ?? '?')) return reject(socket, 429, 'Too Many Requests')
      const created = this.store.createPending(agentId)
      device = created.id
      pendingToken = created.token
    } else {
      if (this.jwtKey && (this.options.requireDeviceJwt || jwtProto)) {
        const jwt = jwtProto || (!isRelayToken(bearer) ? bearer : '')
        if (!jwt || !verifyAccountJwt(jwt, this.jwtKey, agentId)) {
          this.wss.handleUpgrade(req, socket, head, ws => ws.close(RelayClose.unauthorized, 'invalid account token'))
          return
        }
      }
      const auth = protocols.find(p => p.startsWith(RELAY_AUTH_PREFIX))?.slice(RELAY_AUTH_PREFIX.length) ?? bearer
      const found = isRelayToken(auth) ? this.store.authenticate(agentId, auth) : undefined
      if (!found) {
        // Accept, then close with a code: browsers cannot see the HTTP status of a refused upgrade,
        // and a device must be able to tell "removed" from "network down".
        this.wss.handleUpgrade(req, socket, head, ws => ws.close(RelayClose.unauthorized, 'unknown or revoked device'))
        return
      }
      device = found
    }
    this.wss.handleUpgrade(req, socket, head, ws => {
      const conn: DeviceConn = { id: randomBytes(16).toString('hex'), ws, agentId, device, pairing, announced: false, ...(pendingToken ? { pendingToken } : {}) }
      this.onDevice(conn)
    })
  }

  private allowPairing(address: string): boolean {
    const now = Date.now()
    const recent = (this.pairingHits.get(address) ?? []).filter(t => t > now - 10 * 60_000)
    if (recent.length >= (this.options.pairingRateLimit ?? 30)) return false
    recent.push(now)
    this.pairingHits.set(address, recent)
    return true
  }

  // ------------------------------------------------------------------ agents

  private onAgent(ws: WebSocket, agentId: string): void {
    const previous = this.agents.get(agentId)
    if (previous) {
      previous.close(RelayClose.replaced, 'replaced by a newer connection')
      this.agentGone(agentId, previous)
    }
    this.agents.set(agentId, ws)
    this.watch(ws)
    this.log(`agent ${agentId} connected`)
    sendJson(ws, { type: 'hello', agentId } satisfies RelayToAgent)
    for (const conn of this.byAgent.get(agentId) ?? []) this.announce(conn)

    ws.on('message', (data, isBinary) => {
      if (this.agents.get(agentId) !== ws) return
      if (isBinary) return this.fromAgent(agentId, toBuffer(data))
      let message: AgentToRelay
      try {
        message = JSON.parse(data.toString())
      } catch {
        return ws.close(RelayClose.protocol, 'bad control frame')
      }
      this.agentControl(agentId, message)
    })
    ws.on('close', () => {
      if (this.agents.get(agentId) === ws) this.agentGone(agentId, ws)
    })
    ws.on('error', () => {})
  }

  private agentGone(agentId: string, ws: WebSocket): void {
    if (this.agents.get(agentId) === ws) this.agents.delete(agentId)
    this.log(`agent ${agentId} disconnected`)
    // Its sessions are gone with it: devices reconnect and handshake again.
    for (const conn of [...(this.byAgent.get(agentId) ?? [])]) conn.ws.close(RelayClose.agentOffline, 'agent offline')
  }

  private fromAgent(agentId: string, frame: Buffer): void {
    let unpacked
    try {
      unpacked = unpackAgentFrame(frame)
    } catch {
      return
    }
    const conn = this.conns.get(unpacked.conn)
    if (!conn || conn.agentId !== agentId || conn.ws.readyState !== WebSocket.OPEN) return
    this.options.tap?.(unpacked.payload)
    conn.ws.send(unpacked.payload, { binary: true })
  }

  private agentControl(agentId: string, message: AgentToRelay): void {
    if (message.type === 'activate') {
      const conn = this.conns.get(message.conn)
      if (!conn || conn.agentId !== agentId || !conn.pairing || !conn.pendingToken) return
      if (!this.store.activate(agentId, conn.device)) return
      sendJson(conn.ws, { type: 'paired', relayToken: conn.pendingToken, device: conn.device } satisfies RelayToDevice)
      delete conn.pendingToken
      conn.pairing = false
      this.log(`agent ${agentId} paired relay device ${conn.device}`)
    } else if (message.type === 'close') {
      const conn = this.conns.get(message.conn)
      if (conn && conn.agentId === agentId) conn.ws.close(RelayClose.rejected, 'refused by the agent')
    } else if (message.type === 'revoke') {
      this.store.revoke(agentId, message.device)
      for (const conn of [...(this.byAgent.get(agentId) ?? [])]) {
        if (conn.device === message.device) conn.ws.close(RelayClose.revoked, 'revoked')
      }
      this.log(`agent ${agentId} revoked relay device ${message.device}`)
    }
  }

  // ------------------------------------------------------------------ devices

  private onDevice(conn: DeviceConn): void {
    this.conns.set(conn.id, conn)
    let set = this.byAgent.get(conn.agentId)
    if (!set) this.byAgent.set(conn.agentId, (set = new Set()))
    set.add(conn)
    this.watch(conn.ws)
    this.log(`device ${conn.device} connected to ${conn.agentId}${conn.pairing ? ' (pairing)' : ''}`)

    // announce() tells the device the agent is online; until then it waits.
    if (this.agents.has(conn.agentId)) this.announce(conn)
    else sendJson(conn.ws, { type: 'agent', state: 'offline' } satisfies RelayToDevice)

    conn.ws.on('message', (data, isBinary) => {
      const agent = this.agents.get(conn.agentId)
      if (!isBinary || !agent || !conn.announced) return conn.ws.close(RelayClose.protocol, 'agent not ready')
      const payload = toBuffer(data)
      this.options.tap?.(payload)
      agent.send(packAgentFrame(conn.id, payload), { binary: true })
    })
    conn.ws.on('close', () => {
      this.conns.delete(conn.id)
      this.byAgent.get(conn.agentId)?.delete(conn)
      if (conn.pendingToken) this.store.discardPending(conn.device)
      const agent = this.agents.get(conn.agentId)
      if (agent && conn.announced) sendJson(agent, { type: 'close', conn: conn.id } satisfies RelayToAgent)
      this.log(`device ${conn.device} disconnected`)
    })
    conn.ws.on('error', () => {})
  }

  private announce(conn: DeviceConn): void {
    const agent = this.agents.get(conn.agentId)
    if (!agent || conn.announced) return
    conn.announced = true
    sendJson(agent, { type: 'open', conn: conn.id, device: conn.device, pairing: conn.pairing } satisfies RelayToAgent)
    sendJson(conn.ws, { type: 'agent', state: 'online' } satisfies RelayToDevice)
  }

  private watch(ws: WebSocket): void {
    this.alive.set(ws, true)
    ws.on('pong', () => this.alive.set(ws, true))
  }

  private ping(): void {
    for (const ws of [...this.agents.values(), ...[...this.conns.values()].map(c => c.ws)]) {
      if (!this.alive.get(ws)) {
        ws.terminate()
        continue
      }
      this.alive.set(ws, false)
      ws.ping()
    }
  }
}

function sendJson(ws: WebSocket, message: unknown): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message))
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (Array.isArray(data)) return Buffer.concat(data)
  return Buffer.from(data)
}

function reject(socket: Duplex, status: number, text: string): void {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
}

function parseJwtPublicKey(input: KeyObject | string): KeyObject {
  if (typeof input !== 'string') return input
  const trimmed = input.trim()
  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed) as { keys?: JsonWebKey[] } & JsonWebKey
    const jwk = Array.isArray(parsed.keys) ? parsed.keys.find(k => k.crv === 'Ed25519' || k.alg === 'EdDSA') ?? parsed.keys[0] : parsed
    if (!jwk) throw new Error('empty JWKS')
    return createPublicKey({ key: jwk, format: 'jwk' })
  }
  return createPublicKey(trimmed)
}

function verifyAccountJwt(token: string, key: KeyObject, agentId: string, nowMs = Date.now()): boolean {
  const parts = token.split('.')
  if (parts.length !== 3) return false
  const [headerB64, payloadB64, sigB64] = parts
  if (!headerB64 || !payloadB64 || !sigB64) return false
  try {
    const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as { alg?: unknown }
    if (header.alg !== 'EdDSA') return false
    const ok = verify(null, Buffer.from(`${headerB64}.${payloadB64}`), key, Buffer.from(sigB64, 'base64url'))
    if (!ok) return false
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as { exp?: unknown; nbf?: unknown; agents?: unknown }
    if (typeof payload.exp !== 'number' || payload.exp * 1000 <= nowMs) return false
    if (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || payload.nbf * 1000 > nowMs)) return false
    if (!Array.isArray(payload.agents) || !payload.agents.includes(agentId)) return false
    return true
  } catch {
    return false
  }
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, rejectPromise) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_ADMIN_BODY_BYTES) {
        req.destroy()
        rejectPromise(new Error('body too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (total === 0) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) resolve(parsed as Record<string, unknown>)
        else rejectPromise(new Error('expected json object'))
      } catch (err) {
        rejectPromise(err)
      }
    })
    req.on('error', rejectPromise)
  })
}
