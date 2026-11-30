// Pairing codes: how a new device learns, without trusting the gateway, which agent to talk to.
//
// The agent makes the code (`circle pair` in the container, or on request of a device that is
// already paired) and the person carries it to the new device by QR code or copy and paste. It
// holds the agent's static public key, so the gateway cannot substitute its own, and a one-time
// secret the device proves it has inside the first, encrypted handshake message.
import { equalBytes, randomBytes } from '@noble/ciphers/utils.js'
import { fromBase64Url, toBase64Url } from './encoding.js'

export const PAIRING_SECRET_BYTES = 16
/** Routing id of an agent at its gateway. Not secret. */
export const AGENT_ID = /^[A-Za-z0-9_-]{1,64}$/

export interface PairingCode {
  /** The gateway's base URL, e.g. https://relay.example.com. */
  gateway: string
  agentId: string
  /** The agent's static X25519 public key. */
  agentKey: Uint8Array
  /** One-time secret; the agent forgets it after one use or when it expires. */
  secret: Uint8Array
}

export class PairingCodeError extends Error {
  override name = 'PairingCodeError'
}

export function newPairingSecret(): Uint8Array {
  return randomBytes(PAIRING_SECRET_BYTES)
}

/** `circle://pair?v=1&g=…&a=…&k=…&s=…`, usable as a QR code or deep link. */
export function encodePairingCode(code: PairingCode): string {
  checkGateway(code.gateway)
  if (!AGENT_ID.test(code.agentId)) throw new PairingCodeError('bad agent id')
  if (code.agentKey.length !== 32) throw new PairingCodeError('bad agent key')
  if (code.secret.length !== PAIRING_SECRET_BYTES) throw new PairingCodeError('bad secret')
  const params = new URLSearchParams({
    v: '1',
    g: code.gateway,
    a: code.agentId,
    k: toBase64Url(code.agentKey),
    s: toBase64Url(code.secret),
  })
  return `circle://pair?${params.toString()}`
}

export function decodePairingCode(text: string): PairingCode {
  let url: URL
  try {
    url = new URL(text.trim())
  } catch {
    throw new PairingCodeError('not a pairing code')
  }
  if (url.protocol !== 'circle:' || (url.host !== 'pair' && url.pathname.replace(/^\/+/, '') !== 'pair')) {
    throw new PairingCodeError('not a pairing code')
  }
  const p = url.searchParams
  if (p.get('v') !== '1') throw new PairingCodeError('unsupported pairing code version')
  const gateway = p.get('g') ?? ''
  const agentId = p.get('a') ?? ''
  checkGateway(gateway)
  if (!AGENT_ID.test(agentId)) throw new PairingCodeError('bad agent id')
  const agentKey = decodeFixed(p.get('k'), 32, 'agent key')
  const secret = decodeFixed(p.get('s'), PAIRING_SECRET_BYTES, 'secret')
  return { gateway, agentId, agentKey, secret }
}

/** Constant-time comparison for the agent checking a secret a device presented. */
export function pairingSecretMatches(expected: Uint8Array, presented: Uint8Array): boolean {
  return expected.length === presented.length && equalBytes(expected, presented)
}

function decodeFixed(value: string | null, length: number, what: string): Uint8Array {
  let bytes: Uint8Array
  try {
    bytes = fromBase64Url(value ?? '')
  } catch {
    throw new PairingCodeError(`bad ${what}`)
  }
  if (bytes.length !== length) throw new PairingCodeError(`bad ${what}`)
  return bytes
}

function checkGateway(gateway: string): void {
  let url: URL
  try {
    url = new URL(gateway)
  } catch {
    throw new PairingCodeError('bad gateway URL')
  }
  // Plain http is allowed (a LAN without TLS): content is end-to-end encrypted either way, and
  // the client warns. Anything else, credentials or a path beyond the base, is refused.
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.search || url.hash) {
    throw new PairingCodeError('bad gateway URL')
  }
}
