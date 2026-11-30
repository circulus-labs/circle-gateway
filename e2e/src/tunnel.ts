// What travels inside a SecureChannel: the Circle client protocol, tunnelled. A device sends the
// HTTP requests and WebSocket frames it would have sent to a gateway; the agent's endpoint plays
// them against its local home server and sends the answers back.
//
// Each message is [4-byte big-endian header length][header JSON][body bytes].
import { fromUtf8, utf8 } from './encoding.js'

/** device → agent */
export type DeviceTunnelHeader =
  | { t: 'req'; id: string; method: string; path: string; headers?: Record<string, string> }
  | { t: 'ws'; id: string; path: string }
  | { t: 'ws_send'; id: string }
  | { t: 'ws_close'; id: string; code?: number; reason?: string }

/** agent → device */
export type AgentTunnelHeader =
  | { t: 'res'; id: string; status: number; headers: Record<string, string> }
  | { t: 'ws_open'; id: string }
  | { t: 'ws_message'; id: string }
  | { t: 'ws_closed'; id: string; code: number; reason: string }

export type TunnelHeader = DeviceTunnelHeader | AgentTunnelHeader

export interface TunnelMessage<H extends TunnelHeader = TunnelHeader> {
  header: H
  body: Uint8Array
}

const MAX_HEADER = 64 * 1024

export class TunnelError extends Error {
  override name = 'TunnelError'
}

export function encodeTunnel(header: TunnelHeader, body: Uint8Array | string = new Uint8Array(0)): Uint8Array {
  const head = utf8(JSON.stringify(header))
  if (head.length > MAX_HEADER) throw new TunnelError('header too large')
  const payload = typeof body === 'string' ? utf8(body) : body
  const out = new Uint8Array(4 + head.length + payload.length)
  new DataView(out.buffer).setUint32(0, head.length)
  out.set(head, 4)
  out.set(payload, 4 + head.length)
  return out
}

export function decodeTunnel(message: Uint8Array): TunnelMessage {
  if (message.length < 4) throw new TunnelError('short tunnel message')
  const length = new DataView(message.buffer, message.byteOffset, message.byteLength).getUint32(0)
  if (length > MAX_HEADER || 4 + length > message.length) throw new TunnelError('bad tunnel header length')
  let header: unknown
  try {
    header = JSON.parse(fromUtf8(message.subarray(4, 4 + length)))
  } catch {
    throw new TunnelError('bad tunnel header')
  }
  if (typeof header !== 'object' || header === null || typeof (header as { t?: unknown }).t !== 'string' || typeof (header as { id?: unknown }).id !== 'string') {
    throw new TunnelError('bad tunnel header')
  }
  return { header: header as TunnelHeader, body: message.subarray(4 + length) }
}

export const bodyText = (body: Uint8Array): string => fromUtf8(body)
