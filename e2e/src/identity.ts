// Long-term identity keys of agents and devices, and the fingerprint people compare.
import { blake2b } from '@noble/hashes/blake2.js'
import { concatBytes } from '@noble/hashes/utils.js'
import { toBase32, utf8 } from './encoding.js'
import { generateKeyPair, keyPairFromSecret, type KeyPair } from './noise.js'

export type { KeyPair }

/** A new X25519 identity. The agent keeps its secret key on its data volume; a device in the OS keychain. */
export function generateIdentity(): KeyPair {
  return generateKeyPair()
}

export function identityFromSecret(secretKey: Uint8Array): KeyPair {
  return keyPairFromSecret(secretKey)
}

const FINGERPRINT_DOMAIN = utf8('circle-e2e/1 fingerprint\n')

/**
 * What a person compares between the agent's log and a device ("security code"): 160 bits of
 * BLAKE2b over the public key, as eight groups of four base32 characters.
 */
export function fingerprint(publicKey: Uint8Array): string {
  if (publicKey.length !== 32) throw new TypeError('a public key is 32 bytes')
  const digest = blake2b(concatBytes(FINGERPRINT_DOMAIN, publicKey), { dkLen: 20 })
  return toBase32(digest).match(/.{4}/g)!.join('-')
}
