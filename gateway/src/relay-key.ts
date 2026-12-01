// How an agent proves who it is to a relay without an account: an Ed25519 key it made itself.
//
// Its id is the hash of the public key, so there is nothing to register and nothing to take over:
// knowing an id (it is in every pairing code) does not let anyone connect as it. Each connection
// answers a fresh challenge. The signature covers the host the agent dialed, so one relay cannot
// pass the challenge of another on to the agent and log in there with the answer.
//
// Separate from the X25519 identity devices pin: that one never signs anything, and the relay
// never learns more about it than the pairing code tells.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'

export const KEY_AGENT_PREFIX = 'ak_'
/** Sent by an agent instead of a bearer credential when it wants to prove a key. */
export const KEY_AUTH_HEADER = 'x-circle-agent-auth'

// An Ed25519 public key in DER is this prefix and the 32 raw bytes.
const SPKI = Buffer.from('302a300506032b6570032100', 'hex')

export const agentIdForKey = (publicKey: Buffer): string => `${KEY_AGENT_PREFIX}${createHash('sha256').update(publicKey).digest().subarray(0, 20).toString('base64url')}`

const transcript = (host: string, nonce: string, publicKey: Buffer): Buffer =>
  Buffer.from(JSON.stringify(['circle-relay-agent/1', host.toLowerCase(), nonce, publicKey.toString('base64url')]))

export interface KeyProof {
  key: string
  signature: string
}

export class RelayKey {
  readonly publicKey: Buffer
  readonly agentId: string

  private constructor(private readonly secret: KeyObject) {
    this.publicKey = createPublicKey(secret).export({ format: 'der', type: 'spki' }).subarray(SPKI.length)
    this.agentId = agentIdForKey(this.publicKey)
  }

  static generate(): RelayKey {
    return new RelayKey(generateKeyPairSync('ed25519').privateKey)
  }

  /** The key in `file` (mode 600), made on first use. */
  static load(file: string): RelayKey {
    if (existsSync(file)) return new RelayKey(createPrivateKey(readFileSync(file, 'utf8')))
    const made = RelayKey.generate()
    writeFileSync(`${file}.part`, made.secret.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 })
    renameSync(`${file}.part`, file)
    return made
  }

  prove(host: string, nonce: string): KeyProof {
    return { key: this.publicKey.toString('base64url'), signature: sign(null, transcript(host, nonce, this.publicKey), this.secret).toString('base64url') }
  }
}

/** The agent id a proof is for, or undefined when it does not hold. */
export function verifyKeyProof(proof: unknown, host: string, nonce: string): string | undefined {
  const { key, signature } = (proof ?? {}) as Partial<KeyProof>
  if (typeof key !== 'string' || typeof signature !== 'string' || key.length > 64 || signature.length > 128) return undefined
  const raw = Buffer.from(key, 'base64url')
  if (raw.length !== 32 || raw.toString('base64url') !== key) return undefined
  try {
    const publicKey = createPublicKey({ key: Buffer.concat([SPKI, raw]), format: 'der', type: 'spki' })
    return verify(null, transcript(host, nonce, raw), publicKey, Buffer.from(signature, 'base64url')) ? agentIdForKey(raw) : undefined
  } catch {
    return undefined
  }
}
