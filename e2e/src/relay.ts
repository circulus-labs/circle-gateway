// The relay's wire format: what the gateway sees and forwards. Shared by the relay, the agent's
// endpoint and devices. Payloads are Noise messages the relay cannot read.
//
//   device ── WS /v2/pair?agent=<id>    (pairing; subprotocol RELAY_SUBPROTOCOL)
//   device ── WS /v2/device?agent=<id>  (subprotocols RELAY_SUBPROTOCOL + RELAY_AUTH_PREFIX<relay token>)
//      binary frames: one Noise message each (first the two handshake messages, then transport)
//      text frames from the relay: RelayToDevice
//   agent  ── WS /v2/agent              (Authorization: Bearer <agent credential>, or the header
//                                       x-circle-agent-auth: key and an answer to the challenge)
//      binary frames: [16-byte connection id][Noise message]
//      text frames: RelayToAgent / AgentToRelay
import { fromBase64Url } from './encoding.js'

export const RELAY_SUBPROTOCOL = 'circle.relay.1'
export const RELAY_AUTH_PREFIX = 'circle.auth.'
export const CONN_BYTES = 16
/** One Noise message plus the agent frame header, with headroom. */
export const RELAY_MAX_FRAME = 65535 + CONN_BYTES + 64

export const RelayClose = {
  /** A newer connection of the same agent took over. */
  replaced: 4000,
  unauthorized: 4001,
  /** The agent refused this device (unknown key, wrong pairing secret). */
  rejected: 4002,
  protocol: 4003,
  /** The agent went away; its sessions are gone, reconnect and handshake again. */
  agentOffline: 4004,
  revoked: 4005,
} as const

export type AgentState = 'online' | 'offline'

export type RelayToDevice =
  | { type: 'agent'; state: AgentState }
  /** Pairing accepted by the agent: the device's relay credential from now on. */
  | { type: 'paired'; relayToken: string; device: string }
  | { type: 'error'; code: string; message: string }

export type RelayToAgent =
  | { type: 'hello'; agentId: string }
  /** To an agent that authenticates with its own key: sign this, then `hello` follows. */
  | { type: 'challenge'; nonce: string }
  /** A device connection; `device` is its relay id (a pending one when `pairing`). */
  | { type: 'open'; conn: string; device: string; pairing: boolean }
  | { type: 'close'; conn: string }

export type AgentToRelay =
  /** The agent accepted a pairing on this connection: activate its relay credential. */
  | { type: 'activate'; conn: string }
  | { type: 'close'; conn: string }
  /** Stop letting this relay device in. */
  | { type: 'revoke'; device: string }

const HEX = /^[0-9a-f]{32}$/

export function packAgentFrame(conn: string, payload: Uint8Array): Uint8Array {
  if (!HEX.test(conn)) throw new TypeError('bad connection id')
  const out = new Uint8Array(CONN_BYTES + payload.length)
  for (let i = 0; i < CONN_BYTES; i++) out[i] = parseInt(conn.slice(i * 2, i * 2 + 2), 16)
  out.set(payload, CONN_BYTES)
  return out
}

export function unpackAgentFrame(frame: Uint8Array): { conn: string; payload: Uint8Array } {
  if (frame.length < CONN_BYTES) throw new TypeError('short frame')
  let conn = ''
  for (let i = 0; i < CONN_BYTES; i++) conn += frame[i]!.toString(16).padStart(2, '0')
  return { conn, payload: frame.subarray(CONN_BYTES) }
}

/** Relay tokens are base64url secrets; reject anything else before it reaches a header. */
export function isRelayToken(value: string): boolean {
  try {
    return fromBase64Url(value).length >= 24
  } catch {
    return false
  }
}
