// The Noise IK implementation against the cacophony test vectors and against holepunch's
// noise-handshake (an independent implementation of the same suite, used in production by
// Hypercore). Both must agree byte for byte.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { IKInitiator, IKResponder, NoiseError, PROTOCOL_NAME } from '../dist/index.js'
import { keyPairFromSecret } from '../dist/noise.js'

const require = createRequire(import.meta.url)
const hex = (s) => Uint8Array.from(Buffer.from(s, 'hex'))
const toHex = (b) => Buffer.from(b).toString('hex')

const { vectors } = JSON.parse(readFileSync(new URL('./fixtures/noise-ik-blake2b.json', import.meta.url), 'utf8'))

test('cacophony vectors: every handshake and transport message matches', () => {
  assert.ok(vectors.length > 0)
  for (const v of vectors) {
    assert.equal(v.protocol_name, PROTOCOL_NAME)
    const initStatic = keyPairFromSecret(hex(v.init_static))
    const respStatic = keyPairFromSecret(hex(v.resp_static))
    assert.equal(toHex(respStatic.publicKey), v.init_remote_static)

    const initiator = new IKInitiator(initStatic, hex(v.init_remote_static), {
      prologue: hex(v.init_prologue),
      ephemeral: keyPairFromSecret(hex(v.init_ephemeral)),
    })
    const responder = new IKResponder(respStatic, {
      prologue: hex(v.resp_prologue),
      ephemeral: keyPairFromSecret(hex(v.resp_ephemeral)),
    })

    const [m1, m2, ...transport] = v.messages
    const c1 = initiator.writeMessage1(hex(m1.payload))
    assert.equal(toHex(c1), m1.ciphertext, 'message 1')
    const read1 = responder.readMessage1(c1)
    assert.equal(toHex(read1.payload), m1.payload)
    assert.equal(toHex(read1.remoteStatic), toHex(initStatic.publicKey))

    const w2 = responder.writeMessage2(hex(m2.payload))
    assert.equal(toHex(w2.message), m2.ciphertext, 'message 2')
    const r2 = initiator.readMessage2(w2.message)
    assert.equal(toHex(r2.payload), m2.payload)
    assert.equal(toHex(r2.session.handshakeHash), v.handshake_hash)
    assert.equal(toHex(w2.session.handshakeHash), v.handshake_hash)

    transport.forEach((m, i) => {
      // After the handshake the initiator speaks first, then they alternate.
      const [from, to] = i % 2 === 0 ? [r2.session, w2.session] : [w2.session, r2.session]
      const c = from.send.encrypt(hex(m.payload))
      assert.equal(toHex(c), m.ciphertext, `transport message ${i}`)
      assert.equal(toHex(to.receive.decrypt(c)), m.payload)
    })
  }
})

test('interop with noise-handshake, both directions', () => {
  const Noise = require('noise-handshake')
  const Cipher = require('noise-handshake/cipher')
  const curve = require('noise-handshake/dh')
  const prologue = Buffer.from('circle interop')
  const payload1 = Buffer.from('hello from the device')
  const payload2 = Buffer.from('welcome from the agent')

  // Ours as initiator, theirs as responder.
  {
    const theirs = new Noise('IK', false, curve.generateKeyPair())
    theirs.initialise(prologue)
    const ours = keyPairFromSecret(new Uint8Array(32).fill(7))
    const initiator = new IKInitiator(ours, theirs.s.publicKey, { prologue })
    assert.deepEqual(Buffer.from(theirs.recv(Buffer.from(initiator.writeMessage1(payload1)))), payload1)
    const { payload, session } = initiator.readMessage2(theirs.send(payload2))
    assert.deepEqual(Buffer.from(payload), payload2)
    assert.equal(toHex(session.handshakeHash), toHex(theirs.hash))
    // noise-handshake: `tx` is its sending key, `rx` its receiving key (its README says the opposite).
    const theirSend = new Cipher(theirs.tx)
    const theirReceive = new Cipher(theirs.rx)
    assert.equal(Buffer.from(theirReceive.decrypt(Buffer.from(session.send.encrypt(Buffer.from('a'))))).toString(), 'a')
    assert.equal(Buffer.from(session.receive.decrypt(theirSend.encrypt(Buffer.from('b')))).toString(), 'b')
  }

  // Theirs as initiator, ours as responder.
  {
    const oursStatic = keyPairFromSecret(new Uint8Array(32).fill(9))
    const theirs = new Noise('IK', true, curve.generateKeyPair())
    theirs.initialise(prologue, Buffer.from(oursStatic.publicKey))
    const responder = new IKResponder(oursStatic, { prologue })
    const read = responder.readMessage1(theirs.send(payload1))
    assert.deepEqual(Buffer.from(read.payload), payload1)
    assert.equal(toHex(read.remoteStatic), toHex(theirs.s.publicKey))
    const { message, session } = responder.writeMessage2(payload2)
    assert.deepEqual(Buffer.from(theirs.recv(Buffer.from(message))), payload2)
    assert.equal(toHex(session.handshakeHash), toHex(theirs.hash))
    const theirSend = new Cipher(theirs.tx)
    const theirReceive = new Cipher(theirs.rx)
    assert.equal(Buffer.from(session.receive.decrypt(theirSend.encrypt(Buffer.from('c')))).toString(), 'c')
    assert.equal(Buffer.from(theirReceive.decrypt(Buffer.from(session.send.encrypt(Buffer.from('d'))))).toString(), 'd')
  }
})

test('a handshake aimed at another key, or with another prologue, fails', () => {
  const agent = keyPairFromSecret(new Uint8Array(32).fill(1))
  const impostor = keyPairFromSecret(new Uint8Array(32).fill(2))
  const device = keyPairFromSecret(new Uint8Array(32).fill(3))

  const toAgent = new IKInitiator(device, agent.publicKey, { prologue: Buffer.from('a') })
  assert.throws(() => new IKResponder(impostor, { prologue: Buffer.from('a') }).readMessage1(toAgent.writeMessage1()), NoiseError)

  const misrouted = new IKInitiator(device, agent.publicKey, { prologue: Buffer.from('a') })
  assert.throws(() => new IKResponder(agent, { prologue: Buffer.from('b') }).readMessage1(misrouted.writeMessage1()), NoiseError)
})
