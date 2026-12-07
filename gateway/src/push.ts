// Web Push: system notifications for due reminders and mail alerts on devices that have no Circle
// page or app open (the web app in a browser, or added to a phone's home screen).
//
// A device subscribes with its browser's push service (PUT /v1/push/subscription); the gateway
// keeps one subscription per device and, when something comes due, sends each subscription a
// short encrypted message (a title and one line). The push service (Google, Mozilla, Apple)
// delivers it to the browser's service worker, which shows the notification.
//
// Implemented with node:crypto only:
//   - RFC 8291 message encryption (aes128gcm, RFC 8188), one record
//   - RFC 8292 VAPID: an ES256 JWT that tells the push service which server sends
// The VAPID key pair is generated once and kept in the gateway's database (meta table); only the
// public key ever leaves it. Subscription endpoints carry a capability, so logs name the push
// service's host only.
import { createECDH, createPrivateKey, createPublicKey, generateKeyPairSync, hkdfSync, randomBytes, sign, createCipheriv, type KeyObject } from 'node:crypto'
import type { PushPayload, PushSubscriptionInput } from '@circle/protocol'
import type { Store } from './store.js'

const VAPID_META = 'vapid_private_key'
/** Record size; one record carries the whole message. */
const RECORD_SIZE = 4096
/** Push services accept 4096 bytes of payload; stay well below it. */
const MAX_PLAINTEXT = 3000
const TITLE_LIMIT = 80
const BODY_LIMIT = 180
const SEND_TIMEOUT_MS = 15_000

export class PushError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_subscribed' | 'push_failed',
    message: string,
    readonly status = code === 'invalid' ? 400 : code === 'not_subscribed' ? 404 : 502,
  ) {
    super(message)
  }
}

export interface PushOptions {
  store: Store
  /**
   * VAPID `sub`: how a push service can reach whoever runs this server (`mailto:` or `https:`).
   * Defaults to Circle's site.
   */
  contact?: string
  /** Tests only: accept http:// endpoints (a fake push service on loopback). */
  allowHttp?: boolean
  fetch?: typeof fetch
  log?: (line: string) => void
  now?: () => number
}

export interface StoredSubscription {
  deviceId: string
  endpoint: string
  p256dh: string
  auth: string
  createdAt: number
}

export interface SendOptions {
  /** Seconds the push service keeps the message for an offline device. */
  ttl?: number
  /** RFC 8030 urgency: `high` wakes a phone in power saving. */
  urgency?: 'very-low' | 'low' | 'normal' | 'high'
}

export class Push {
  private readonly store: Store
  private readonly contact: string
  private readonly fetchImpl: typeof fetch
  private readonly log: (line: string) => void
  private readonly now: () => number
  private vapid: { privateKey: KeyObject; publicKey: string } | undefined

  constructor(private readonly options: PushOptions) {
    this.store = options.store
    this.contact = options.contact ?? 'https://circulus.top'
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
    this.log = options.log ?? (() => {})
    this.now = options.now ?? Date.now
  }

  /** The VAPID public key (uncompressed P-256 point, base64url): a browser subscribes with it. */
  publicKey(): string {
    return this.keys().publicKey
  }

  subscription(deviceId: string): StoredSubscription | undefined {
    return this.store.getPushSubscription(deviceId)
  }

  /** Keeps `input` as this device's subscription, replacing any earlier one. */
  subscribe(deviceId: string, input: unknown): StoredSubscription {
    const parsed = parseSubscription(input, this.options.allowHttp === true)
    if ('error' in parsed) throw new PushError('invalid', parsed.error)
    const stored: StoredSubscription = { deviceId, ...parsed, createdAt: this.now() }
    this.store.putPushSubscription(stored)
    this.log(`device ${deviceId} subscribed to push (${new URL(stored.endpoint).host})`)
    return stored
  }

  unsubscribe(deviceId: string): boolean {
    const removed = this.store.deletePushSubscription(deviceId)
    if (removed) this.log(`device ${deviceId} unsubscribed from push`)
    return removed
  }

  /**
   * Sends `payload` to every device's subscription. Never throws; subscriptions the push service
   * says are gone (404, 410) are dropped. Resolves with how many were delivered.
   */
  async notifyAll(payload: PushPayload, options: SendOptions = {}): Promise<number> {
    const subscriptions = this.store.listPushSubscriptions()
    if (subscriptions.length === 0) return 0
    const results = await Promise.all(subscriptions.map(s => this.deliver(s, payload, options)))
    return results.filter(Boolean).length
  }

  /** Sends `payload` to one device (the settings' 发送测试通知); rejects with PushError. */
  async notifyDevice(deviceId: string, payload: PushPayload, options: SendOptions = {}): Promise<void> {
    const subscription = this.store.getPushSubscription(deviceId)
    if (!subscription) throw new PushError('not_subscribed', 'this device has not turned on notifications')
    const status = await this.send(subscription, payload, options)
    if (status === 404 || status === 410) {
      this.drop(subscription, status)
      throw new PushError('not_subscribed', 'the push service no longer knows this subscription; turn notifications on again')
    }
    if (status < 200 || status >= 300) throw new PushError('push_failed', `the push service answered ${status}`)
  }

  private async deliver(subscription: StoredSubscription, payload: PushPayload, options: SendOptions): Promise<boolean> {
    let status: number
    try {
      status = await this.send(subscription, payload, options)
    } catch (error) {
      this.log(`push to device ${subscription.deviceId} (${hostOf(subscription.endpoint)}) failed: ${(error as Error).message}`)
      return false
    }
    if (status >= 200 && status < 300) return true
    if (status === 404 || status === 410) this.drop(subscription, status)
    else this.log(`push to device ${subscription.deviceId} (${hostOf(subscription.endpoint)}): the push service answered ${status}`)
    return false
  }

  private drop(subscription: StoredSubscription, status: number): void {
    // Only if it is still the same subscription: the device may have subscribed again meanwhile.
    if (this.store.getPushSubscription(subscription.deviceId)?.endpoint !== subscription.endpoint) return
    this.store.deletePushSubscription(subscription.deviceId)
    this.log(`push subscription of device ${subscription.deviceId} is gone (${status}); dropped it`)
  }

  /** One POST to the push service; resolves with its status. */
  private async send(subscription: StoredSubscription, payload: PushPayload, options: SendOptions): Promise<number> {
    const body = encryptPayload(Buffer.from(JSON.stringify(trimPayload(payload))), fromBase64Url(subscription.p256dh), fromBase64Url(subscription.auth))
    const { privateKey, publicKey } = this.keys()
    const jwt = vapidJwt(privateKey, new URL(subscription.endpoint).origin, this.contact, this.now())
    const res = await this.fetchImpl(subscription.endpoint, {
      method: 'POST',
      headers: {
        authorization: `vapid t=${jwt}, k=${publicKey}`,
        'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream',
        ttl: String(options.ttl ?? 12 * 60 * 60),
        urgency: options.urgency ?? 'normal',
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
    await res.arrayBuffer().catch(() => undefined)
    return res.status
  }

  /** The VAPID key pair: generated on first use and kept in the database. */
  private keys(): { privateKey: KeyObject; publicKey: string } {
    if (this.vapid) return this.vapid
    let pem = this.store.getMeta(VAPID_META)
    if (!pem) {
      const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      pem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
      this.store.setMeta(VAPID_META, pem)
    }
    const privateKey = createPrivateKey(pem)
    const jwk = createPublicKey(privateKey).export({ format: 'jwk' })
    const point = Buffer.concat([Buffer.from([4]), fromBase64Url(jwk.x!), fromBase64Url(jwk.y!)])
    this.vapid = { privateKey, publicKey: toBase64Url(point) }
    return this.vapid
  }
}

// ---------------------------------------------------------------------------- the wire format

/**
 * RFC 8291: encrypts `plaintext` for a subscription's `p256dh` key and `auth` secret as one
 * aes128gcm record. `salt` and `senderPrivateKey` are for tests (RFC 8291's example); normally
 * both are fresh for every message.
 */
export function encryptPayload(plaintext: Uint8Array, uaPublic: Uint8Array, authSecret: Uint8Array, salt: Uint8Array = randomBytes(16), senderPrivateKey?: Uint8Array): Buffer {
  if (plaintext.length + 1 + 16 > RECORD_SIZE) throw new PushError('invalid', 'the message is too long for one push')
  const ecdh = createECDH('prime256v1')
  if (senderPrivateKey) ecdh.setPrivateKey(senderPrivateKey)
  else ecdh.generateKeys()
  const asPublic = ecdh.getPublicKey()
  const ecdhSecret = ecdh.computeSecret(uaPublic)
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic])
  const ikm = Buffer.from(hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32))
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16))
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12))
  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  // The last (only) record ends with the delimiter 0x02 and no padding.
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()])
  const header = Buffer.alloc(16 + 4 + 1)
  Buffer.from(salt).copy(header, 0)
  header.writeUInt32BE(RECORD_SIZE, 16)
  header.writeUInt8(asPublic.length, 20)
  return Buffer.concat([header, asPublic, encrypted])
}

/** RFC 8292: the VAPID JWT for one push service (`audience` is its origin); valid for 12 hours. */
export function vapidJwt(privateKey: KeyObject, audience: string, subject: string, now: number): string {
  const header = toBase64Url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))
  const claims = toBase64Url(Buffer.from(JSON.stringify({ aud: audience, exp: Math.floor(now / 1000) + 12 * 60 * 60, sub: subject })))
  const signature = sign('sha256', Buffer.from(`${header}.${claims}`), { key: privateKey, dsaEncoding: 'ieee-p1363' })
  return `${header}.${claims}.${toBase64Url(signature)}`
}

function trimPayload(payload: PushPayload): PushPayload {
  const trimmed: PushPayload = { ...payload, title: clip(payload.title, TITLE_LIMIT), body: clip(payload.body, BODY_LIMIT) }
  if (Buffer.byteLength(JSON.stringify(trimmed)) > MAX_PLAINTEXT) throw new PushError('invalid', 'the message is too long for one push')
  return trimmed
}

function clip(text: string, limit: number): string {
  const line = text.replace(/\s+/g, ' ').trim()
  const chars = [...line]
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : line
}

/** Checks a browser's PushSubscription.toJSON(). */
export function parseSubscription(input: unknown, allowHttp = false): Omit<StoredSubscription, 'deviceId' | 'createdAt'> | { error: string } {
  const value = input as Partial<PushSubscriptionInput> | undefined
  if (!value || typeof value !== 'object') return { error: 'send the browser\'s PushSubscription as JSON' }
  const { endpoint, keys } = value
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return { error: 'endpoint must be a URL' }
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    return { error: 'endpoint must be a URL' }
  }
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) return { error: 'endpoint must be an https URL' }
  if (url.username || url.password) return { error: 'endpoint must not carry credentials' }
  if (!keys || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') return { error: 'keys.p256dh and keys.auth are required' }
  const p256dh = fromBase64Url(keys.p256dh)
  const auth = fromBase64Url(keys.auth)
  if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) return { error: 'keys.p256dh must be a P-256 public key and keys.auth 16 bytes' }
  try {
    // Throws for a point that is not on the curve.
    const probe = createECDH('prime256v1')
    probe.generateKeys()
    probe.computeSecret(p256dh)
  } catch {
    return { error: 'keys.p256dh is not a valid P-256 public key' }
  }
  return { endpoint: url.href, p256dh: toBase64Url(p256dh), auth: toBase64Url(auth) }
}

function hostOf(endpoint: string): string {
  try {
    return new URL(endpoint).host
  } catch {
    return '?'
  }
}

export function toBase64Url(data: Uint8Array): string {
  return Buffer.from(data).toString('base64url')
}

export function fromBase64Url(text: string): Buffer {
  return Buffer.from(text.replace(/=+$/, ''), 'base64url')
}
