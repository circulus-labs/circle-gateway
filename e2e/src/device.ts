// The device side: pair with an agent through a relay, then reach the agent's home server over
// the encrypted channel with request() (in place of fetch) and socket() (in place of WebSocket).
//
// Uses the platform's WebSocket (browsers, webviews, Node 22+), or one passed in.
import { SecureChannel, startDeviceHandshake, type AgentWelcome, type DeviceHello } from './channel.js'
import { fromBase64Url, fromUtf8, toBase64Url, utf8 } from './encoding.js'
import { fingerprint, generateIdentity, identityFromSecret, type KeyPair } from './identity.js'
import { decodePairingCode } from './pairing.js'
import { RELAY_AUTH_PREFIX, RELAY_SUBPROTOCOL, RelayClose, type RelayToDevice } from './relay.js'
import { decodeTunnel, encodeTunnel, type AgentTunnelHeader, type DeviceTunnelHeader } from './tunnel.js'

/** What a device keeps after pairing. `deviceSecret` belongs in the OS keychain. */
export interface DeviceState {
  v: 1
  /** The relay's base URL, from the pairing code. */
  gateway: string
  agentId: string
  /** The agent's static public key (base64url), pinned at pairing. */
  agentKey: string
  /** This device's static secret key (base64url). */
  deviceSecret: string
  relayToken: string
  /** The device id the agent's home server gave this device. */
  deviceId: string
}

export interface WebSocketLike {
  binaryType: string
  readonly readyState: number
  send(data: Uint8Array | string): void
  close(code?: number, reason?: string): void
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: ((event: { code: number; reason: string }) => void) | null
  onerror: ((event: unknown) => void) | null
}
export type WebSocketConstructor = new (url: string, protocols?: string[]) => WebSocketLike

export interface ConnectOptions {
  WebSocket?: WebSocketConstructor
  /** How long to wait for the agent to come online and answer the handshake (default 20 s). */
  timeoutMs?: number
}

export class E2EError extends Error {
  override name = 'E2EError'
  constructor(
    message: string,
    readonly code: 'offline' | 'rejected' | 'unauthorized' | 'closed' | 'timeout' | 'protocol',
  ) {
    super(message)
  }
}

export interface TunnelResponse {
  status: number
  headers: Record<string, string>
  body: Uint8Array
  text(): string
  json<T = unknown>(): T
}

const REQUEST_TIMEOUT_MS = 120_000

export class E2EClient {
  /** Called once when the connection to the agent ends; reconnect with E2EClient.connect. */
  onclose: ((info: { code: number; reason: string }) => void) | null = null
  readonly agentFingerprint: string
  readonly deviceFingerprint: string

  private nextId = 0
  private readonly pending = new Map<string, { resolve(r: TunnelResponse): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>()
  private readonly sockets = new Map<string, TunnelSocket>()
  private closed = false

  private constructor(
    private readonly ws: WebSocketLike,
    private readonly channel: SecureChannel,
    agentKey: Uint8Array,
    device: KeyPair,
  ) {
    this.agentFingerprint = fingerprint(agentKey)
    this.deviceFingerprint = fingerprint(device.publicKey)
    ws.onmessage = event => this.onFrame(event.data)
    ws.onclose = event => this.shutdown(event.code, event.reason)
    ws.onerror = () => {}
  }

  /** Pairs with the agent named in a pairing code; save `state` (the secret part in the keychain). */
  static async pair(code: string, options: ConnectOptions & { name?: string; platform?: string; accountToken?: string } = {}): Promise<{ state: DeviceState; client: E2EClient }> {
    const parsed = decodePairingCode(code)
    const device = generateIdentity()
    const hello: DeviceHello = { v: 1, pair: parsed.secret }
    if (options.name) hello.name = options.name.slice(0, 100)
    if (options.platform) hello.platform = options.platform.slice(0, 100)
    const url = relayUrl(parsed.gateway, '/v2/pair', parsed.agentId)
    const protocols = options.accountToken ? [RELAY_SUBPROTOCOL, `circle.jwt.${options.accountToken}`] : [RELAY_SUBPROTOCOL]
    const { ws, channel, welcome, paired } = await handshake(url, protocols, device, parsed.agentId, parsed.agentKey, hello, options)
    if (!paired) {
      ws.close(1000)
      throw new E2EError('the relay did not issue a credential', 'protocol')
    }
    const state: DeviceState = {
      v: 1,
      gateway: parsed.gateway,
      agentId: parsed.agentId,
      agentKey: toBase64Url(parsed.agentKey),
      deviceSecret: toBase64Url(device.secretKey),
      relayToken: paired.relayToken,
      deviceId: welcome.deviceId,
    }
    return { state, client: new E2EClient(ws, channel, parsed.agentKey, device) }
  }

  static async connect(state: DeviceState, options: ConnectOptions = {}): Promise<E2EClient> {
    const device = identityFromSecret(fromBase64Url(state.deviceSecret))
    const agentKey = fromBase64Url(state.agentKey)
    const url = relayUrl(state.gateway, '/v2/device', state.agentId)
    const { ws, channel } = await handshake(url, [RELAY_SUBPROTOCOL, RELAY_AUTH_PREFIX + state.relayToken], device, state.agentId, agentKey, { v: 1 }, options)
    return new E2EClient(ws, channel, agentKey, device)
  }

  /** An HTTP request to the agent's home server, e.g. request('GET', '/v1/reminders'). */
  request(method: string, path: string, init: { headers?: Record<string, string>; body?: Uint8Array | string } = {}): Promise<TunnelResponse> {
    if (this.closed) return Promise.reject(new E2EError('connection closed', 'closed'))
    const id = this.newId()
    const header: DeviceTunnelHeader = { t: 'req', id, method, path }
    if (init.headers) header.headers = init.headers
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new E2EError(`${method} ${path} timed out`, 'timeout'))
      }, REQUEST_TIMEOUT_MS)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.send(encodeTunnel(header, init.body))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error as Error)
      }
    })
  }

  /** A WebSocket to the agent's home server, e.g. socket('/v1/client'). Text frames only. */
  socket(path: string): TunnelSocket {
    const id = this.newId()
    const socket = new TunnelSocket(id, (header, body) => this.send(encodeTunnel(header, body)))
    if (this.closed) {
      queueMicrotask(() => socket.handleClosed(1006, 'connection closed'))
      return socket
    }
    this.sockets.set(id, socket)
    this.send(encodeTunnel({ t: 'ws', id, path }))
    return socket
  }

  close(): void {
    if (this.closed) return
    this.ws.close(1000)
    this.shutdown(1000, 'closed')
  }

  private newId(): string {
    return (++this.nextId).toString(36)
  }

  private send(message: Uint8Array): void {
    for (const frame of this.channel.seal(message)) this.ws.send(frame)
  }

  private onFrame(data: unknown): void {
    if (typeof data === 'string') {
      // The relay's own messages after the handshake: nothing to act on but errors.
      return
    }
    const bytes = toBytes(data)
    if (!bytes) return
    let message: Uint8Array | undefined
    try {
      message = this.channel.open(bytes)
    } catch {
      // Tampered, replayed or reordered: this session is over.
      this.ws.close(RelayClose.protocol, 'bad frame')
      this.shutdown(RelayClose.protocol, 'bad frame')
      return
    }
    if (!message) return
    let decoded
    try {
      decoded = decodeTunnel(message)
    } catch {
      return
    }
    const header = decoded.header as AgentTunnelHeader
    switch (header.t) {
      case 'res': {
        const waiter = this.pending.get(header.id)
        if (!waiter) return
        this.pending.delete(header.id)
        clearTimeout(waiter.timer)
        const body = decoded.body.slice()
        waiter.resolve({
          status: header.status,
          headers: header.headers ?? {},
          body,
          text: () => fromUtf8(body),
          json: () => JSON.parse(fromUtf8(body)),
        })
        return
      }
      case 'ws_open':
        this.sockets.get(header.id)?.handleOpen()
        return
      case 'ws_message':
        this.sockets.get(header.id)?.handleMessage(fromUtf8(decoded.body))
        return
      case 'ws_closed': {
        const socket = this.sockets.get(header.id)
        this.sockets.delete(header.id)
        socket?.handleClosed(header.code, header.reason)
        return
      }
    }
  }

  private shutdown(code: number, reason: string): void {
    if (this.closed) return
    this.closed = true
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer)
      waiter.reject(new E2EError('connection closed', 'closed'))
      this.pending.delete(id)
    }
    for (const socket of this.sockets.values()) socket.handleClosed(1006, 'connection closed')
    this.sockets.clear()
    this.onclose?.({ code, reason })
  }
}

/** Looks like a browser WebSocket to the code that uses it (readyState, onopen, onmessage, onclose). */
export class TunnelSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  readyState = 0
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: { code: number; reason: string }) => void) | null = null

  constructor(
    readonly id: string,
    private readonly sendHeader: (header: DeviceTunnelHeader, body?: Uint8Array) => void,
  ) {}

  send(text: string): void {
    if (this.readyState !== 1) throw new E2EError('socket is not open', 'closed')
    this.sendHeader({ t: 'ws_send', id: this.id }, utf8(text))
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState >= 2) return
    this.readyState = 2
    try {
      this.sendHeader({ t: 'ws_close', id: this.id, code, reason })
    } catch {
      this.handleClosed(code, reason)
    }
  }

  /** @internal */
  handleOpen(): void {
    if (this.readyState !== 0) return
    this.readyState = 1
    this.onopen?.()
  }

  /** @internal */
  handleMessage(data: string): void {
    if (this.readyState === 1) this.onmessage?.({ data })
  }

  /** @internal */
  handleClosed(code: number, reason: string): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.({ code, reason })
  }
}

function relayUrl(gateway: string, path: string, agentId: string): string {
  const base = gateway.replace(/\/+$/, '').replace(/^http/, 'ws')
  return `${base}${path}?agent=${encodeURIComponent(agentId)}`
}

function toBytes(data: unknown): Uint8Array | undefined {
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  return undefined
}

/** Opens the relay connection and runs the handshake once the relay says the agent is online. */
function handshake(
  url: string,
  protocols: string[],
  device: KeyPair,
  agentId: string,
  agentKey: Uint8Array,
  hello: DeviceHello,
  options: ConnectOptions,
): Promise<{ ws: WebSocketLike; channel: SecureChannel; welcome: AgentWelcome; paired?: { relayToken: string; device: string } }> {
  const Ctor = options.WebSocket ?? ((globalThis as { WebSocket?: WebSocketConstructor }).WebSocket as WebSocketConstructor | undefined)
  if (!Ctor) return Promise.reject(new E2EError('no WebSocket implementation', 'protocol'))
  return new Promise((resolve, reject) => {
    const ws = new Ctor(url, protocols)
    ws.binaryType = 'arraybuffer'
    let start: ReturnType<typeof startDeviceHandshake> | undefined
    let paired: { relayToken: string; device: string } | undefined
    let lastState = 'offline'
    let done = false
    const fail = (error: E2EError) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        ws.close(1000)
      } catch {
        // already closed
      }
      reject(error)
    }
    const timer = setTimeout(
      () => fail(new E2EError(lastState === 'online' ? 'the agent did not answer' : 'the agent is offline', lastState === 'online' ? 'timeout' : 'offline')),
      options.timeoutMs ?? 20_000,
    )
    ws.onerror = () => {}
    ws.onclose = event => {
      if (event.code === RelayClose.rejected) fail(new E2EError('the agent refused this device', 'rejected'))
      else if (event.code === RelayClose.unauthorized || event.code === RelayClose.revoked) fail(new E2EError('the relay refused this device', 'unauthorized'))
      else if (event.code === RelayClose.agentOffline) fail(new E2EError('the agent went offline', 'offline'))
      else fail(new E2EError(`connection closed (${event.code}${event.reason ? ` ${event.reason}` : ''})`, 'closed'))
    }
    ws.onmessage = event => {
      if (done) return
      if (typeof event.data === 'string') {
        let message: RelayToDevice
        try {
          message = JSON.parse(event.data)
        } catch {
          return
        }
        if (message.type === 'agent') {
          lastState = message.state
          if (message.state === 'online' && !start) {
            start = startDeviceHandshake({ device, agentId, agentKey, hello })
            ws.send(start.message)
          }
        } else if (message.type === 'paired') {
          paired = { relayToken: message.relayToken, device: message.device }
        } else if (message.type === 'error') {
          fail(new E2EError(message.message, 'protocol'))
        }
        return
      }
      const bytes = toBytes(event.data)
      if (!bytes || !start) return fail(new E2EError('unexpected frame before the handshake', 'protocol'))
      try {
        const { welcome, channel } = start.finish(bytes)
        done = true
        clearTimeout(timer)
        resolve({ ws, channel, welcome, ...(paired ? { paired } : {}) })
      } catch {
        // Not the agent we pinned (or a forged answer): never talk to it.
        fail(new E2EError('the handshake failed: this is not the agent from the pairing code', 'rejected'))
      }
    }
  })
}
