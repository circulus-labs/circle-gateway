// Device ↔ agent sessions through a gateway that only relays frames, including a gateway that
// tries to read, swap keys, tamper, replay or reorder.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  NoiseError,
  PairingCodeError,
  acceptDeviceHandshake,
  decodePairingCode,
  encodePairingCode,
  fingerprint,
  generateIdentity,
  newPairingSecret,
  pairingSecretMatches,
  startDeviceHandshake,
} from '../dist/index.js'

const AGENT_ID = 'agent-1'
const text = (b) => new TextDecoder().decode(b)

/** A paired device and agent with an established channel each way. */
function establish({ device = generateIdentity(), agent = generateIdentity(), hello = { v: 1 } } = {}) {
  const start = startDeviceHandshake({ device, agentId: AGENT_ID, agentKey: agent.publicKey, hello })
  const incoming = acceptDeviceHandshake({ agent, agentId: AGENT_ID, message: start.message })
  const answer = incoming.accept({ v: 1, deviceId: 'dev-1' })
  const done = start.finish(answer.message)
  return { device, agent, incoming, deviceChannel: done.channel, agentChannel: answer.channel, welcome: done.welcome }
}

/** Delivers every frame of one message and returns the reassembled message. */
function deliver(frames, channel) {
  let out
  for (const frame of frames) out = channel.open(frame)
  return out
}

test('a session carries messages both ways and both sides agree on who they talk to', () => {
  const { device, agent, incoming, deviceChannel, agentChannel, welcome } = establish({ hello: { v: 1, name: 'MacBook', platform: 'macos' } })
  assert.deepEqual(incoming.deviceKey, device.publicKey)
  assert.equal(incoming.hello.name, 'MacBook')
  assert.equal(welcome.deviceId, 'dev-1')
  assert.deepEqual(deviceChannel.remoteStatic, agent.publicKey)
  assert.deepEqual(deviceChannel.handshakeHash, agentChannel.handshakeHash)

  for (let i = 0; i < 5; i++) {
    assert.equal(text(deliver(deviceChannel.sealText(`ping ${i}`), agentChannel)), `ping ${i}`)
    assert.equal(text(deliver(agentChannel.sealText(`pong ${i}`), deviceChannel)), `pong ${i}`)
  }
  assert.equal(text(deliver(deviceChannel.sealText(''), agentChannel)), '')
})

test('large messages are split into Noise-sized frames and reassembled', () => {
  const { deviceChannel, agentChannel } = establish()
  const big = new Uint8Array(3 * 1024 * 1024 + 17).map((_, i) => i * 31)
  const frames = deviceChannel.seal(big)
  assert.ok(frames.length > 40)
  assert.ok(frames.every((f) => f.length <= 65535))
  frames.slice(0, -1).forEach((f) => assert.equal(agentChannel.open(f), undefined))
  assert.deepEqual(agentChannel.open(frames.at(-1)), big)
})

test('the relay sees no plaintext', () => {
  const { deviceChannel } = establish()
  const secret = 'the user password is hunter2-hunter2'
  const frames = deviceChannel.sealText(secret)
  for (const frame of frames) assert.ok(!Buffer.from(frame).includes(Buffer.from('hunter2')))
})

test('a gateway that substitutes its own agent key cannot read the hello or complete the handshake', () => {
  const agent = generateIdentity()
  const gateway = generateIdentity()
  const device = generateIdentity()
  const secret = newPairingSecret()
  // The device pinned the real agent key from the pairing code.
  const start = startDeviceHandshake({ device, agentId: AGENT_ID, agentKey: agent.publicKey, hello: { v: 1, pair: secret } })
  // The gateway tries to answer as the agent with its own key.
  assert.throws(() => acceptDeviceHandshake({ agent: gateway, agentId: AGENT_ID, message: start.message }), NoiseError)
  // It also cannot forge the agent's reply: a reply from another responder fails at the device.
  const other = startDeviceHandshake({ device: gateway, agentId: AGENT_ID, agentKey: gateway.publicKey, hello: { v: 1 } })
  const forged = acceptDeviceHandshake({ agent: gateway, agentId: AGENT_ID, message: other.message }).accept({ v: 1, deviceId: 'x' })
  assert.throws(() => start.finish(forged.message), NoiseError)
})

test('a tampered frame is rejected and breaks the channel', () => {
  const { deviceChannel, agentChannel } = establish()
  const [frame] = deviceChannel.sealText('approve: no')
  const tampered = frame.slice()
  tampered[tampered.length - 20] ^= 1
  assert.throws(() => agentChannel.open(tampered), NoiseError)
  assert.throws(() => agentChannel.open(frame), /broken/)
})

test('a replayed or reordered frame is rejected', () => {
  {
    const { deviceChannel, agentChannel } = establish()
    const [first] = deviceChannel.sealText('card_response: approve')
    assert.equal(text(agentChannel.open(first)), 'card_response: approve')
    assert.throws(() => agentChannel.open(first), NoiseError)
  }
  {
    const { deviceChannel, agentChannel } = establish()
    const [a] = deviceChannel.sealText('a')
    const [b] = deviceChannel.sealText('b')
    assert.throws(() => agentChannel.open(b), NoiseError)
    void a
  }
})

test('frames from one session do not open in another', () => {
  const device = generateIdentity()
  const agent = generateIdentity()
  const one = establish({ device, agent })
  const two = establish({ device, agent })
  assert.throws(() => two.agentChannel.open(one.deviceChannel.sealText('x')[0]), NoiseError)
})

test('pairing: the one-time secret travels inside the encrypted hello', () => {
  const agent = generateIdentity()
  const secret = newPairingSecret()
  const code = encodePairingCode({ gateway: 'https://relay.example.com', agentId: AGENT_ID, agentKey: agent.publicKey, secret })
  const parsed = decodePairingCode(code)
  assert.equal(parsed.gateway, 'https://relay.example.com')
  assert.deepEqual(parsed.agentKey, agent.publicKey)

  const device = generateIdentity()
  const start = startDeviceHandshake({ device, agentId: parsed.agentId, agentKey: parsed.agentKey, hello: { v: 1, pair: parsed.secret, name: 'Phone' } })
  assert.ok(!Buffer.from(start.message).includes(Buffer.from(secret)))
  const incoming = acceptDeviceHandshake({ agent, agentId: AGENT_ID, message: start.message })
  assert.ok(pairingSecretMatches(secret, incoming.hello.pair))
  assert.ok(!pairingSecretMatches(secret, newPairingSecret()))
})

test('pairing codes are validated', () => {
  const agentKey = generateIdentity().publicKey
  const secret = newPairingSecret()
  const good = { gateway: 'http://192.168.1.20:8080', agentId: AGENT_ID, agentKey, secret }
  assert.deepEqual(decodePairingCode(encodePairingCode(good)).secret, secret)
  for (const gateway of ['ftp://x', 'https://user:pw@x', 'https://x/?a=1', 'not a url']) {
    assert.throws(() => encodePairingCode({ ...good, gateway }), PairingCodeError)
  }
  assert.throws(() => encodePairingCode({ ...good, agentId: 'a/b' }), PairingCodeError)
  assert.throws(() => decodePairingCode('https://example.com'), PairingCodeError)
  const code = encodePairingCode(good)
  assert.throws(() => decodePairingCode(code.replace('v=1', 'v=2')), PairingCodeError)
  assert.throws(() => decodePairingCode(code.replace(/k=[^&]+/, 'k=AAAA')), PairingCodeError)
})

test('fingerprints are stable, readable and differ per key', () => {
  const key = new Uint8Array(32).fill(5)
  const fp = fingerprint(key)
  assert.match(fp, /^([A-Z2-7]{4}-){7}[A-Z2-7]{4}$/)
  assert.equal(fingerprint(key), fp)
  assert.notEqual(fingerprint(new Uint8Array(32).fill(6)), fp)
})
