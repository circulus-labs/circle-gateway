// Noise_IK_25519_ChaChaPoly_BLAKE2b (Noise Protocol Framework, revision 34), and nothing else.
//
// Only the one pattern Circle uses is implemented, on audited primitives (@noble/*) so the same
// code runs in Node (agent-host) and in browsers / webviews (client-core). It is checked against
// the cacophony test vectors and for interop against holepunch's noise-handshake (see test/).
//
//   IK:
//     <- s
//     ...
//     -> e, es, s, ss
//     <- e, ee, se
//
// The device is the initiator (it learned the agent's static key from the pairing code); the
// agent is the responder (it learns the device's static key from the first message).
import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { x25519 } from '@noble/curves/ed25519.js'
import { blake2b } from '@noble/hashes/blake2.js'
import { hmac } from '@noble/hashes/hmac.js'
import { concatBytes } from '@noble/hashes/utils.js'

export const PROTOCOL_NAME = 'Noise_IK_25519_ChaChaPoly_BLAKE2b'
export const DHLEN = 32
const HASHLEN = 64
const TAGLEN = 16
/** Largest Noise message (handshake or transport), ciphertext included. */
export const MAX_MESSAGE = 65535
/** Largest plaintext that fits in one transport message. */
export const MAX_PLAINTEXT = MAX_MESSAGE - TAGLEN

export class NoiseError extends Error {
  override name = 'NoiseError'
}

export interface KeyPair {
  publicKey: Uint8Array
  secretKey: Uint8Array
}

export function generateKeyPair(): KeyPair {
  const { secretKey, publicKey } = x25519.keygen()
  return { secretKey, publicKey }
}

export function keyPairFromSecret(secretKey: Uint8Array): KeyPair {
  if (secretKey.length !== DHLEN) throw new NoiseError('a secret key is 32 bytes')
  return { secretKey: secretKey.slice(), publicKey: x25519.getPublicKey(secretKey) }
}

function dh(secretKey: Uint8Array, publicKey: Uint8Array): Uint8Array {
  // noble rejects low-order points (all-zero shared secret), which the spec allows us to do.
  try {
    return x25519.getSharedSecret(secretKey, publicKey)
  } catch {
    throw new NoiseError('invalid public key')
  }
}

const hash = (data: Uint8Array): Uint8Array => blake2b(data)

function hkdf(chainingKey: Uint8Array, ikm: Uint8Array): [Uint8Array, Uint8Array] {
  const tempKey = hmac(blake2b, chainingKey, ikm)
  const out1 = hmac(blake2b, tempKey, Uint8Array.of(1))
  const out2 = hmac(blake2b, tempKey, concatBytes(out1, Uint8Array.of(2)))
  return [out1, out2]
}

function nonceBytes(n: number): Uint8Array {
  // 32 bits of zeros, then the counter as 64-bit little-endian.
  const nonce = new Uint8Array(12)
  new DataView(nonce.buffer).setBigUint64(4, BigInt(n), true)
  return nonce
}

/** One direction of an established session (or the handshake's current key). */
export class CipherState {
  private key: Uint8Array | undefined
  private n = 0

  constructor(key?: Uint8Array) {
    this.key = key
  }

  get hasKey(): boolean {
    return this.key !== undefined
  }

  encrypt(plaintext: Uint8Array, ad: Uint8Array = new Uint8Array(0)): Uint8Array {
    if (!this.key) return plaintext
    if (plaintext.length > MAX_PLAINTEXT) throw new NoiseError('message too long')
    const out = chacha20poly1305(this.key, this.nextNonce(), ad).encrypt(plaintext)
    return out
  }

  decrypt(ciphertext: Uint8Array, ad: Uint8Array = new Uint8Array(0)): Uint8Array {
    if (!this.key) return ciphertext
    if (ciphertext.length > MAX_MESSAGE) throw new NoiseError('message too long')
    let plaintext: Uint8Array
    try {
      // The nonce only advances on success, so a forged frame cannot desynchronise the session.
      plaintext = chacha20poly1305(this.key, nonceBytes(this.n), ad).decrypt(ciphertext)
    } catch {
      throw new NoiseError('decryption failed')
    }
    this.n++
    return plaintext
  }

  private nextNonce(): Uint8Array {
    // 2^64-1 is reserved; a JS session never gets near 2^53 messages, so stop there instead.
    if (this.n >= Number.MAX_SAFE_INTEGER) throw new NoiseError('nonce exhausted')
    return nonceBytes(this.n++)
  }
}

class SymmetricState {
  private ck: Uint8Array
  private h: Uint8Array
  private cipher = new CipherState()

  constructor(protocolName: string) {
    const name = new TextEncoder().encode(protocolName)
    if (name.length <= HASHLEN) {
      this.h = new Uint8Array(HASHLEN)
      this.h.set(name)
    } else {
      this.h = hash(name)
    }
    this.ck = this.h.slice()
  }

  get handshakeHash(): Uint8Array {
    return this.h.slice()
  }

  mixKey(ikm: Uint8Array): void {
    const [ck, tempK] = hkdf(this.ck, ikm)
    this.ck = ck
    this.cipher = new CipherState(tempK.subarray(0, 32))
  }

  mixHash(data: Uint8Array): void {
    this.h = hash(concatBytes(this.h, data))
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const ciphertext = this.cipher.encrypt(plaintext, this.h)
    this.mixHash(ciphertext)
    return ciphertext
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    const plaintext = this.cipher.decrypt(ciphertext, this.h)
    this.mixHash(ciphertext)
    return plaintext
  }

  split(): [CipherState, CipherState] {
    const [k1, k2] = hkdf(this.ck, new Uint8Array(0))
    return [new CipherState(k1.subarray(0, 32)), new CipherState(k2.subarray(0, 32))]
  }
}

export interface Established {
  /** Encrypts what this side sends. */
  send: CipherState
  /** Decrypts what this side receives. */
  receive: CipherState
  /** Unique per session; both sides hold the same value (channel binding). */
  handshakeHash: Uint8Array
  /** The peer's static public key. */
  remoteStatic: Uint8Array
}

interface HandshakeOptions {
  prologue?: Uint8Array
  /** Tests only: a fixed ephemeral key (the test vectors fix it). */
  ephemeral?: KeyPair
}

/** The device side: knows the agent's static key in advance. */
export class IKInitiator {
  private readonly ss = new SymmetricState(PROTOCOL_NAME)
  private readonly e: KeyPair
  private step = 0

  constructor(
    private readonly s: KeyPair,
    private readonly rs: Uint8Array,
    options: HandshakeOptions = {},
  ) {
    if (rs.length !== DHLEN) throw new NoiseError('the remote static key is 32 bytes')
    this.e = options.ephemeral ?? generateKeyPair()
    this.ss.mixHash(options.prologue ?? new Uint8Array(0))
    this.ss.mixHash(rs) // pre-message: <- s
  }

  /** -> e, es, s, ss (+ payload, encrypted but without forward secrecy, and replayable). */
  writeMessage1(payload: Uint8Array = new Uint8Array(0)): Uint8Array {
    if (this.step !== 0) throw new NoiseError('handshake out of order')
    this.step = 1
    const ss = this.ss
    ss.mixHash(this.e.publicKey)
    ss.mixKey(dh(this.e.secretKey, this.rs))
    const s = ss.encryptAndHash(this.s.publicKey)
    ss.mixKey(dh(this.s.secretKey, this.rs))
    const body = ss.encryptAndHash(payload)
    const message = concatBytes(this.e.publicKey, s, body)
    if (message.length > MAX_MESSAGE) throw new NoiseError('message too long')
    return message
  }

  /** <- e, ee, se (+ payload). Completes the handshake. */
  readMessage2(message: Uint8Array): { payload: Uint8Array; session: Established } {
    if (this.step !== 1) throw new NoiseError('handshake out of order')
    if (message.length < DHLEN + TAGLEN || message.length > MAX_MESSAGE) throw new NoiseError('bad handshake message')
    this.step = 2
    const ss = this.ss
    const re = message.subarray(0, DHLEN)
    ss.mixHash(re)
    ss.mixKey(dh(this.e.secretKey, re))
    ss.mixKey(dh(this.s.secretKey, re))
    const payload = ss.decryptAndHash(message.subarray(DHLEN))
    const [c1, c2] = ss.split()
    return { payload, session: { send: c1, receive: c2, handshakeHash: ss.handshakeHash, remoteStatic: this.rs.slice() } }
  }
}

/** The agent side: learns the device's static key from message 1 and decides whether to answer. */
export class IKResponder {
  private readonly ss = new SymmetricState(PROTOCOL_NAME)
  private readonly e: KeyPair
  private re: Uint8Array | undefined
  private rs: Uint8Array | undefined
  private step = 0

  constructor(
    private readonly s: KeyPair,
    options: HandshakeOptions = {},
  ) {
    this.e = options.ephemeral ?? generateKeyPair()
    this.ss.mixHash(options.prologue ?? new Uint8Array(0))
    this.ss.mixHash(s.publicKey) // pre-message: <- s
  }

  /** Returns the device's static key and the payload; the caller checks both before answering. */
  readMessage1(message: Uint8Array): { remoteStatic: Uint8Array; payload: Uint8Array } {
    if (this.step !== 0) throw new NoiseError('handshake out of order')
    if (message.length < DHLEN + DHLEN + TAGLEN + TAGLEN || message.length > MAX_MESSAGE) throw new NoiseError('bad handshake message')
    this.step = 1
    const ss = this.ss
    const re = message.slice(0, DHLEN)
    ss.mixHash(re)
    ss.mixKey(dh(this.s.secretKey, re))
    const rs = ss.decryptAndHash(message.subarray(DHLEN, DHLEN + DHLEN + TAGLEN))
    ss.mixKey(dh(this.s.secretKey, rs))
    const payload = ss.decryptAndHash(message.subarray(DHLEN + DHLEN + TAGLEN))
    this.re = re
    this.rs = rs.slice()
    return { remoteStatic: rs.slice(), payload }
  }

  /** <- e, ee, se (+ payload). Completes the handshake. */
  writeMessage2(payload: Uint8Array = new Uint8Array(0)): { message: Uint8Array; session: Established } {
    if (this.step !== 1 || !this.re || !this.rs) throw new NoiseError('handshake out of order')
    this.step = 2
    const ss = this.ss
    ss.mixHash(this.e.publicKey)
    ss.mixKey(dh(this.e.secretKey, this.re))
    ss.mixKey(dh(this.e.secretKey, this.rs))
    const body = ss.encryptAndHash(payload)
    const message = concatBytes(this.e.publicKey, body)
    if (message.length > MAX_MESSAGE) throw new NoiseError('message too long')
    const [c1, c2] = ss.split()
    return { message, session: { send: c2, receive: c1, handshakeHash: ss.handshakeHash, remoteStatic: this.rs.slice() } }
  }
}
