// The agent side of plan B (circle-docs/e2e-relay.md): runs inside the agent container next to
// the home server (this gateway, bound to loopback). It dials the relay, accepts devices' Noise
// handshakes, pairs new devices, and plays each device's tunnelled requests and WebSocket frames
// against the home server with that device's home credential.
//
// Kept on the data volume (mode 600): the agent's identity key and the paired devices.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WebSocket, type RawData } from 'ws'
import { KEY_AUTH_HEADER, RelayKey } from './relay-key.js'
import { terminalQr } from './terminal-qr.js'
import {
  RELAY_MAX_FRAME,
  acceptDeviceHandshake,
  decodeTunnel,
  encodePairingCode,
  encodeTunnel,
  fingerprint,
  fromBase64Url,
  generateIdentity,
  identityFromSecret,
  newPairingSecret,
  packAgentFrame,
  pairingSecretMatches,
  toBase64Url,
  unpackAgentFrame,
  type AgentToRelay,
  type AgentTunnelHeader,
  type DeviceTunnelHeader,
  type KeyPair,
  type RelayToAgent,
  type SecureChannel,
} from '@circle/e2e'

export interface HomeAccess {
  /** The home server's client entry, e.g. http://127.0.0.1:8080. */
  url: string
  /** A one-time setup code for registering a newly paired device with the home server. */
  createSetupCode(): string
  /** Whether a device's home credential is still valid (not revoked on the home server). */
  deviceActive(token: string): boolean
}

export interface EndpointOptions {
  /** The relay's agent entry, e.g. wss://circle.example.com/v2/agent. */
  relayUrl: string
  /** This agent's credential at the relay; without one it proves its own key (relay-key.ts). */
  relayToken?: string
  /** The relay's base URL as devices reach it; goes into pairing codes. */
  publicUrl: string
  /** Where the identity key and the device list live. */
  dir: string
  home: HomeAccess
  log?: (line: string) => void
  /** Print a pairing code on every connection to the relay, not only while no device is paired. */
  alwaysAnnouncePairing?: boolean
  /** Print the announced pairing code as a QR code too (default true). */
  printQr?: boolean
  /** Lifetime of codes a device asks for (default 10 min); the first-run code lasts 24 h. */
  pairingTtlMs?: number
  /**
   * How often to check the relay connection is alive (default 20 s; 0 turns it off). A laptop that
   * sleeps or changes network keeps a socket that looks open but goes nowhere; without this the
   * agent would never reconnect and devices could not reach it.
   */
  keepaliveMs?: number
}

interface DeviceRecord {
  /** The home server's device id. */
  deviceId: string
  /** The device's static public key, base64url. */
  key: string
  name: string
  platform?: string
  homeToken: string
  /** The device's id at the relay, to revoke it there. */
  relayDevice: string
  createdAt: number
}

interface Session {
  conn: string
  relayDevice: string
  pairing: boolean
  channel?: SecureChannel
  record?: DeviceRecord
  sockets: Map<string, WebSocket>
  /** Frames of one session are handled one after another. */
  chain: Promise<void>
}

interface PendingPairing {
  secret: Uint8Array
  expiresAt: number
}

/** Paths a device may reach on the home server. The agent entry is a different port anyway. */
function allowedHomePath(path: string): boolean {
  return path.startsWith('/v1/') && !path.startsWith('/v1/agent') && !path.includes('..')
}

const FORWARDED_REQUEST_HEADERS = ['content-type', 'accept']
const FORWARDED_RESPONSE_HEADERS = ['content-type', 'content-disposition']

export class Endpoint {
  private readonly log: (line: string) => void
  private readonly identity: KeyPair
  private readonly relayKey: RelayKey | undefined
  private devices: DeviceRecord[]
  private readonly sessions = new Map<string, Session>()
  private pairings: PendingPairing[] = []
  private ws: WebSocket | undefined
  private agentIdValue: string | undefined
  private online = false
  private stopped = false
  private attempt = 0
  private retry: NodeJS.Timeout | undefined

  constructor(private readonly options: EndpointOptions) {
    this.log = options.log ?? (() => {})
    mkdirSync(options.dir, { recursive: true, mode: 0o700 })
    this.identity = this.loadIdentity()
    if (!options.relayToken) this.relayKey = RelayKey.load(join(options.dir, 'relay.key'))
    this.devices = this.loadDevices()
    this.matchRelayIdentity()
  }

  get agentId(): string | undefined {
    return this.agentIdValue
  }

  /** Where devices reach this agent, and whether the relay connection is up right now. */
  get relay(): { url: string; connected: boolean } {
    return { url: this.options.publicUrl, connected: this.online }
  }

  get fingerprint(): string {
    return fingerprint(this.identity.publicKey)
  }

  get deviceCount(): number {
    return this.devices.length
  }

  start(): void {
    this.stopped = false
    this.dial()
  }

  async stop(): Promise<void> {
    this.stopped = true
    clearTimeout(this.retry)
    this.endSessions()
    const ws = this.ws
    this.ws = undefined
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      await new Promise<void>(resolve => {
        ws.once('close', () => resolve())
        ws.close(1000)
        setTimeout(resolve, 1000).unref()
      })
    }
  }

  /** A new one-time pairing code for another device. */
  createPairing(ttlMs = this.options.pairingTtlMs ?? 10 * 60_000): { code: string; fingerprint: string; expiresAt: number } {
    if (!this.agentIdValue) throw new Error('not connected to the relay yet')
    const secret = newPairingSecret()
    const expiresAt = Date.now() + ttlMs
    this.pairings = this.pairings.filter(p => p.expiresAt > Date.now())
    this.pairings.push({ secret, expiresAt })
    const code = encodePairingCode({ gateway: this.options.publicUrl, agentId: this.agentIdValue, agentKey: this.identity.publicKey, secret })
    return { code, fingerprint: this.fingerprint, expiresAt }
  }

  // ------------------------------------------------------------------ relay connection

  private dial(): void {
    if (this.stopped) return
    const ws = new WebSocket(this.options.relayUrl, { headers: this.relayKey ? { [KEY_AUTH_HEADER]: 'key' } : { authorization: `Bearer ${this.options.relayToken}` }, maxPayload: RELAY_MAX_FRAME })
    this.ws = ws
    this.watch(ws)
    ws.on('unexpected-response', (_req, res) => {
      this.log(`relay answered HTTP ${res.statusCode}${res.statusCode === 401 ? ' (wrong agent credential)' : ''}`)
      ws.terminate()
    })
    ws.on('message', (data, isBinary) => {
      if (this.ws !== ws) return
      if (isBinary) return this.fromRelay(toBuffer(data))
      let message: RelayToAgent
      try {
        message = JSON.parse(data.toString())
      } catch {
        return
      }
      this.control(message)
    })
    ws.on('close', (code, reason) => {
      if (this.ws !== ws) return
      this.online = false
      if (code === 4001) this.log(`the relay refused this agent: ${reason.toString() || 'unauthorized'}`)
      this.ws = undefined
      this.endSessions()
      if (this.stopped) return
      const delay = Math.random() * Math.min(60_000, 1000 * 2 ** this.attempt++)
      this.retry = setTimeout(() => this.dial(), delay)
      this.retry.unref?.()
    })
    ws.on('error', error => {
      if (this.attempt <= 1) this.log(`could not reach the relay: ${error.message}`)
    })
  }

  /** Pings the relay; a whole interval without any answer means the socket is dead, so drop it and redial. */
  private watch(ws: WebSocket): void {
    const every = this.options.keepaliveMs ?? 20_000
    if (every <= 0) return
    let alive = true
    const heard = () => void (alive = true)
    ws.on('pong', heard)
    ws.on('message', heard)
    const timer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return
      if (!alive) {
        this.log('the relay stopped answering; reconnecting')
        return ws.terminate()
      }
      alive = false
      ws.ping()
    }, every)
    timer.unref?.()
    ws.once('close', () => clearInterval(timer))
  }

  private control(message: RelayToAgent): void {
    if (message.type === 'challenge') {
      if (this.relayKey && typeof message.nonce === 'string') this.ws?.send(JSON.stringify(this.relayKey.prove(new URL(this.options.relayUrl).host, message.nonce)))
    } else if (message.type === 'hello') {
      this.attempt = 0
      this.online = true
      const first = this.agentIdValue === undefined
      this.agentIdValue = message.agentId
      if (first) this.log(`connected to the relay as ${message.agentId}; agent fingerprint ${this.fingerprint}`)
      if (this.devices.length === 0 || (first && this.options.alwaysAnnouncePairing)) {
        const { code } = this.createPairing(this.devices.length === 0 ? 24 * 3600_000 : undefined)
        this.log(this.devices.length === 0 ? 'no device paired yet. Pair one with this code (one-time):' : 'pairing code (one-time):')
        this.log(code)
        // A server with no screen: scan this off the terminal with the phone.
        if (this.options.printQr !== false) console.log(terminalQr(code))
      }
    } else if (message.type === 'open') {
      this.sessions.set(message.conn, { conn: message.conn, relayDevice: message.device, pairing: message.pairing, sockets: new Map(), chain: Promise.resolve() })
    } else if (message.type === 'close') {
      this.endSession(message.conn)
    }
  }

  private send(message: AgentToRelay): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message))
  }

  private sendFrame(conn: string, payload: Uint8Array): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(packAgentFrame(conn, payload), { binary: true })
  }

  private fromRelay(frame: Buffer): void {
    let unpacked
    try {
      unpacked = unpackAgentFrame(frame)
    } catch {
      return
    }
    const session = this.sessions.get(unpacked.conn)
    if (!session) return
    const payload = new Uint8Array(unpacked.payload)
    session.chain = session.chain.then(() => (session.channel ? this.onTransport(session, payload) : this.onHandshake(session, payload))).catch(error => {
      this.log(`device session ${session.conn.slice(0, 8)} ended: ${(error as Error).message}`)
      this.reject(session)
    })
  }

  private reject(session: Session): void {
    this.endSession(session.conn)
    this.send({ type: 'close', conn: session.conn })
  }

  private endSession(conn: string): void {
    const session = this.sessions.get(conn)
    if (!session) return
    this.sessions.delete(conn)
    for (const socket of session.sockets.values()) socket.terminate()
  }

  private endSessions(): void {
    for (const conn of [...this.sessions.keys()]) this.endSession(conn)
  }

  // ------------------------------------------------------------------ handshake and pairing

  private async onHandshake(session: Session, message: Uint8Array): Promise<void> {
    const agentId = this.agentIdValue
    if (!agentId) throw new Error('no agent id')
    const incoming = acceptDeviceHandshake({ agent: this.identity, agentId, message })
    const key = toBase64Url(incoming.deviceKey)
    let record: DeviceRecord | undefined

    if (session.pairing) {
      const presented = incoming.hello.pair
      const now = Date.now()
      const match = presented && this.pairings.find(p => p.expiresAt > now && pairingSecretMatches(p.secret, presented))
      if (!match) throw new Error('pairing refused: wrong or expired pairing code')
      this.pairings = this.pairings.filter(p => p !== match)
      const name = incoming.hello.name?.trim() || 'device'
      const paired = await this.registerWithHome(name, incoming.hello.platform)
      record = { deviceId: paired.deviceId, key, name, ...(incoming.hello.platform ? { platform: incoming.hello.platform } : {}), homeToken: paired.token, relayDevice: session.relayDevice, createdAt: now }
      this.devices = [...this.devices.filter(d => d.key !== key), record]
      this.saveDevices()
      this.send({ type: 'activate', conn: session.conn })
      this.log(`paired device ${record.deviceId} "${name}" (fingerprint ${fingerprint(incoming.deviceKey)})`)
    } else {
      record = this.devices.find(d => d.key === key)
      if (!record) throw new Error('unknown device key')
      if (!this.options.home.deviceActive(record.homeToken)) {
        this.forget(record)
        throw new Error(`device ${record.deviceId} was revoked`)
      }
    }

    const { message: reply, channel } = incoming.accept({ v: 1, deviceId: record.deviceId })
    session.channel = channel
    session.record = record
    this.sendFrame(session.conn, reply)
  }

  private async registerWithHome(name: string, platform: string | undefined): Promise<{ deviceId: string; token: string }> {
    const res = await fetch(`${this.options.home.url}/v1/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ setupCode: this.options.home.createSetupCode(), deviceName: name.slice(0, 100), ...(platform ? { platform } : {}) }),
    })
    if (res.status !== 200) throw new Error(`the home server refused the device (HTTP ${res.status})`)
    return (await res.json()) as { deviceId: string; token: string }
  }

  /** A device revoked on the home server (by any device): drop its end-to-end record, if it has one. */
  forgetDevice(deviceId: string): void {
    const record = this.devices.find(d => d.deviceId === deviceId)
    if (record) this.forget(record)
  }

  /** Drops a device: from the list, from the relay, and every session it has. */
  private forget(record: DeviceRecord): void {
    this.devices = this.devices.filter(d => d.key !== record.key)
    this.saveDevices()
    this.send({ type: 'revoke', device: record.relayDevice })
    for (const session of [...this.sessions.values()]) {
      if (session.record?.key === record.key) this.reject(session)
    }
    this.log(`forgot device ${record.deviceId}`)
  }

  // ------------------------------------------------------------------ tunnel

  private reply(session: Session, header: AgentTunnelHeader, body?: Uint8Array | string): void {
    if (!session.channel || !this.sessions.has(session.conn)) return
    for (const frame of session.channel.seal(encodeTunnel(header, body))) this.sendFrame(session.conn, frame)
  }

  private async onTransport(session: Session, frame: Uint8Array): Promise<void> {
    const message = session.channel!.open(frame)
    if (!message) return
    const { header: raw, body } = decodeTunnel(message)
    const header = raw as DeviceTunnelHeader
    switch (header.t) {
      case 'req':
        // Not awaited: a slow request must not hold up the device's other traffic.
        void this.request(session, header, body.slice()).catch(error => {
          this.reply(session, { t: 'res', id: header.id, status: 502, headers: { 'content-type': 'application/json' } }, JSON.stringify({ error: `home server unavailable: ${(error as Error).message}` }))
        })
        return
      case 'ws':
        return this.openSocket(session, header.id, header.path)
      case 'ws_send': {
        const socket = session.sockets.get(header.id)
        if (socket?.readyState === WebSocket.OPEN) socket.send(Buffer.from(body).toString('utf8'))
        return
      }
      case 'ws_close':
        session.sockets.get(header.id)?.close(validCloseCode(header.code), header.reason?.slice(0, 120))
        return
    }
  }

  private async request(session: Session, header: Extract<DeviceTunnelHeader, { t: 'req' }>, body: Uint8Array): Promise<void> {
    const json = (status: number, value: unknown) => this.reply(session, { t: 'res', id: header.id, status, headers: { 'content-type': 'application/json' } }, JSON.stringify(value))
    const record = session.record!
    const method = header.method.toUpperCase()

    if (header.path === '/e2e/info' && method === 'GET') {
      return json(200, { agentId: this.agentIdValue, agentFingerprint: this.fingerprint, deviceId: record.deviceId, deviceFingerprint: fingerprint(fromBase64Url(record.key)) })
    }
    if (header.path === '/e2e/pairing' && method === 'POST') {
      return json(200, this.createPairing())
    }
    if (!allowedHomePath(header.path)) return json(404, { error: 'not found' })

    const headers: Record<string, string> = { authorization: `Bearer ${record.homeToken}` }
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = header.headers?.[name]
      if (typeof value === 'string') headers[name] = value
    }
    const res = await fetch(`${this.options.home.url}${header.path}`, {
      method,
      headers,
      ...(method === 'GET' || method === 'HEAD' ? {} : { body }),
    })
    const out = new Uint8Array(await res.arrayBuffer())
    const responseHeaders: Record<string, string> = {}
    for (const name of FORWARDED_RESPONSE_HEADERS) {
      const value = res.headers.get(name)
      if (value) responseHeaders[name] = value
    }
    this.reply(session, { t: 'res', id: header.id, status: res.status, headers: responseHeaders }, out)

    // A device removed on the home server is removed here and at the relay too.
    const removed = method === 'DELETE' && res.ok ? /^\/v1\/devices\/([^/?]+)$/.exec(header.path)?.[1] : undefined
    if (removed) {
      const target = this.devices.find(d => d.deviceId === decodeURIComponent(removed))
      if (target) setTimeout(() => this.forget(target), 0)
    }
  }

  private openSocket(session: Session, id: string, path: string): void {
    const closed = (code: number, reason: string) => this.reply(session, { t: 'ws_closed', id, code, reason })
    if (!['/v1/client', '/v1/browser', '/v1/browser/link'].includes(path.split('?')[0]!) || session.sockets.has(id)) return closed(4404, 'not found')
    const url = `${this.options.home.url.replace(/^http/, 'ws')}${path}`
    const socket = new WebSocket(url, { headers: { authorization: `Bearer ${session.record!.homeToken}` } })
    session.sockets.set(id, socket)
    socket.on('open', () => this.reply(session, { t: 'ws_open', id }))
    socket.on('message', data => this.reply(session, { t: 'ws_message', id }, toBuffer(data)))
    socket.on('unexpected-response', (_req, res) => {
      session.sockets.delete(id)
      closed(res.statusCode === 401 ? 4401 : 4500, `home server answered HTTP ${res.statusCode}`)
      socket.terminate()
    })
    socket.on('close', (code, reason) => {
      if (session.sockets.get(id) !== socket) return
      session.sockets.delete(id)
      closed(code, reason.toString())
    })
    socket.on('error', () => {})
  }

  // ------------------------------------------------------------------ storage

  private loadIdentity(): KeyPair {
    const file = join(this.options.dir, 'identity.key')
    if (existsSync(file)) return identityFromSecret(fromBase64Url(readFileSync(file, 'utf8').trim()))
    const identity = generateIdentity()
    writeAtomic(file, `${toBase64Url(identity.secretKey)}\n`)
    this.log(`generated the agent identity key in ${file}`)
    return identity
  }

  private loadDevices(): DeviceRecord[] {
    const file = join(this.options.dir, 'devices.json')
    if (!existsSync(file)) return []
    const value = JSON.parse(readFileSync(file, 'utf8')) as { devices?: DeviceRecord[] }
    return Array.isArray(value.devices) ? value.devices : []
  }

  /**
   * Devices reach the agent under its relay id. When that changes (an account's credential before,
   * its own key now) they cannot come back: drop them, so the list says who really is paired.
   */
  private matchRelayIdentity(): void {
    const file = join(this.options.dir, 'relay-id')
    const current = this.relayKey?.agentId ?? 'credential'
    const before = existsSync(file) ? readFileSync(file, 'utf8').trim() : this.devices.length > 0 ? 'credential' : current
    if (before !== current && this.devices.length > 0) {
      this.log(`this agent's id at the relay changed; ${this.devices.length} device(s) have to pair again`)
      this.devices = []
      this.saveDevices()
    }
    if (before !== current || !existsSync(file)) writeAtomic(file, `${current}\n`)
  }

  private saveDevices(): void {
    writeAtomic(join(this.options.dir, 'devices.json'), `${JSON.stringify({ version: 1, devices: this.devices }, null, 2)}\n`)
  }
}

function writeAtomic(file: string, content: string): void {
  const part = `${file}.part`
  writeFileSync(part, content, { mode: 0o600 })
  renameSync(part, file)
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (Array.isArray(data)) return Buffer.concat(data)
  return Buffer.from(data)
}

function validCloseCode(code: number | undefined): number {
  return code !== undefined && (code === 1000 || (code >= 3000 && code <= 4999)) ? code : 1000
}
