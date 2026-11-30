// A device ↔ agent session on top of Noise IK: the two handshake messages with their payloads,
// then a channel that carries application messages of any size as a sequence of Noise frames.
//
// The gateway forwards the frames in order over one connection. Any frame that fails to decrypt,
// arrives twice or out of order breaks the channel; both sides then reconnect and handshake again.
import { fromBase64Url, fromUtf8, toBase64Url, utf8 } from './encoding.js'
import { IKInitiator, IKResponder, MAX_PLAINTEXT, NoiseError, type Established, type KeyPair } from './noise.js'

/** Binds every handshake to the agent it was meant for: a misrouted one fails. */
export function prologue(agentId: string): Uint8Array {
  return utf8(`circle-e2e/1 agent=${agentId}`)
}

/** Device → agent, inside handshake message 1. */
export interface DeviceHello {
  v: 1
  /** Present only when pairing: the one-time secret from the pairing code. */
  pair?: Uint8Array
  /** Shown in the agent's device list when pairing. */
  name?: string
  platform?: string
}

/** Agent → device, inside handshake message 2. */
export interface AgentWelcome {
  v: 1
  deviceId: string
}

const MAX_NAME = 100

function encodeHello(hello: DeviceHello): Uint8Array {
  return utf8(JSON.stringify({ v: 1, pair: hello.pair && toBase64Url(hello.pair), name: hello.name, platform: hello.platform }))
}

function decodeHello(bytes: Uint8Array): DeviceHello {
  const value = parseObject(bytes)
  if (value.v !== 1) throw new NoiseError('unsupported hello')
  const hello: DeviceHello = { v: 1 }
  if (value.pair !== undefined) {
    if (typeof value.pair !== 'string') throw new NoiseError('bad hello')
    hello.pair = fromBase64Url(value.pair)
  }
  for (const key of ['name', 'platform'] as const) {
    const field = value[key]
    if (field === undefined) continue
    if (typeof field !== 'string' || field.length > MAX_NAME) throw new NoiseError('bad hello')
    hello[key] = field
  }
  return hello
}

function decodeWelcome(bytes: Uint8Array): AgentWelcome {
  const value = parseObject(bytes)
  if (value.v !== 1 || typeof value.deviceId !== 'string' || value.deviceId === '') throw new NoiseError('bad welcome')
  return { v: 1, deviceId: value.deviceId }
}

function parseObject(bytes: Uint8Array): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(fromUtf8(bytes))
  } catch {
    throw new NoiseError('bad handshake payload')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new NoiseError('bad handshake payload')
  return value as Record<string, unknown>
}

/** Device side, step 1: the first handshake message to send through the gateway. */
export function startDeviceHandshake(options: {
  device: KeyPair
  agentId: string
  /** From the pairing code, then pinned: never from the gateway. */
  agentKey: Uint8Array
  hello: DeviceHello
}): { message: Uint8Array; finish(reply: Uint8Array): { welcome: AgentWelcome; channel: SecureChannel } } {
  const initiator = new IKInitiator(options.device, options.agentKey, { prologue: prologue(options.agentId) })
  const message = initiator.writeMessage1(encodeHello(options.hello))
  return {
    message,
    finish(reply) {
      const { payload, session } = initiator.readMessage2(reply)
      return { welcome: decodeWelcome(payload), channel: new SecureChannel(session) }
    },
  }
}

/**
 * Agent side: read a device's first message. The caller must check `deviceKey` against its device
 * list (or `hello.pair` against a pending pairing) before calling `accept`; not answering is the
 * rejection.
 */
export function acceptDeviceHandshake(options: {
  agent: KeyPair
  agentId: string
  message: Uint8Array
}): { deviceKey: Uint8Array; hello: DeviceHello; accept(welcome: AgentWelcome): { message: Uint8Array; channel: SecureChannel } } {
  const responder = new IKResponder(options.agent, { prologue: prologue(options.agentId) })
  const { remoteStatic, payload } = responder.readMessage1(options.message)
  return {
    deviceKey: remoteStatic,
    hello: decodeHello(payload),
    accept(welcome) {
      const { message, session } = responder.writeMessage2(utf8(JSON.stringify(welcome)))
      return { message, channel: new SecureChannel(session) }
    },
  }
}

const FINAL = 0x01
/** Default cap on one reassembled message: attachments go up to 20 MB. */
export const DEFAULT_MAX_MESSAGE = 32 * 1024 * 1024

/**
 * An established session. `seal` turns one application message into frames for the gateway;
 * `open` takes frames back in order and returns a message when its last frame arrives.
 */
export class SecureChannel {
  readonly handshakeHash: Uint8Array
  readonly remoteStatic: Uint8Array
  private readonly session: Established
  private readonly maxMessage: number
  private pending: Uint8Array[] = []
  private pendingSize = 0
  private broken = false

  constructor(session: Established, options: { maxMessage?: number } = {}) {
    this.session = session
    this.handshakeHash = session.handshakeHash
    this.remoteStatic = session.remoteStatic
    this.maxMessage = options.maxMessage ?? DEFAULT_MAX_MESSAGE
  }

  seal(message: Uint8Array): Uint8Array[] {
    if (message.length > this.maxMessage) throw new NoiseError('message too long')
    const chunk = MAX_PLAINTEXT - 1
    const frames: Uint8Array[] = []
    let offset = 0
    do {
      const end = Math.min(offset + chunk, message.length)
      const plain = new Uint8Array(1 + end - offset)
      plain[0] = end === message.length ? FINAL : 0
      plain.set(message.subarray(offset, end), 1)
      frames.push(this.session.send.encrypt(plain))
      offset = end
    } while (offset < message.length)
    return frames
  }

  sealText(text: string): Uint8Array[] {
    return this.seal(utf8(text))
  }

  /** Returns the whole message on its last frame, undefined before that. Throws (and stays broken) on a bad frame. */
  open(frame: Uint8Array): Uint8Array | undefined {
    if (this.broken) throw new NoiseError('channel is broken')
    let plain: Uint8Array
    try {
      plain = this.session.receive.decrypt(frame)
      if (plain.length < 1 || (plain[0]! & ~FINAL) !== 0) throw new NoiseError('bad frame')
      this.pendingSize += plain.length - 1
      if (this.pendingSize > this.maxMessage) throw new NoiseError('message too long')
    } catch (error) {
      this.broken = true
      this.pending = []
      throw error
    }
    this.pending.push(plain.subarray(1))
    if (!(plain[0]! & FINAL)) return undefined
    const out = new Uint8Array(this.pendingSize)
    let offset = 0
    for (const part of this.pending) {
      out.set(part, offset)
      offset += part.length
    }
    this.pending = []
    this.pendingSize = 0
    return out
  }

  openText(frame: Uint8Array): string | undefined {
    const message = this.open(frame)
    return message === undefined ? undefined : fromUtf8(message)
  }
}
