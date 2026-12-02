// The relay without accounts: agents prove a key of their own.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { WebSocket } from 'ws'
import { E2EClient } from '@circle/e2e'
import { generateKeyPairSync } from 'node:crypto'
import { Endpoint } from '../dist/endpoint.js'
import { Bandwidth, WindowLimit, clientKey } from '../dist/limits.js'
import { KEY_AUTH_HEADER, RelayKey, agentIdForKey, verifyKeyProof } from '../dist/relay-key.js'
import { Relay } from '../dist/relay.js'
import { fakeAgent, pair, startGateway, until } from './helpers.js'

const cleanup = []
after(async () => { for (const f of cleanup.reverse()) await f() })
const startRelay = async (options = {}) => {
  const relay = new Relay({ database: ':memory:', host: '127.0.0.1', port: 0, version: 'test', keepaliveMs: 0, open: true, ...options })
  const url = await relay.start()
  cleanup.push(() => relay.stop())
  return { relay, url, ws: url.replace('http', 'ws') }
}
/** One agent connection; `answer(nonce)` makes the proof. Resolves to { ws, hello } or { code, reason, status }. */
const connect = (ws, answer, headers = {}) =>
  new Promise(resolve => {
    const s = new WebSocket(`${ws}/v2/agent`, { headers: { [KEY_AUTH_HEADER]: 'key', ...headers } })
    cleanup.push(() => s.terminate())
    s.on('message', (d, binary) => {
      if (binary) return
      const m = JSON.parse(d.toString())
      if (m.type === 'challenge') { const a = answer(m.nonce); if (a !== undefined) s.send(typeof a === 'string' || Buffer.isBuffer(a) ? a : JSON.stringify(a)) }
      else if (m.type === 'hello') resolve({ ws: s, hello: m })
    })
    s.on('unexpected-response', (_q, r) => { resolve({ status: r.statusCode }); s.terminate() })
    s.on('close', (code, reason) => resolve({ code, reason: reason.toString() }))
    s.on('error', () => {})
  })
const hostOf = url => new URL(url).host

let shared
before(async () => { shared = await startRelay({ limits: { newAgents: 50 } }) })

test('end to end without any account, on a relay that asks accounts of others', async () => {
  const { url, ws } = await startRelay({ jwtPublicKey: generateKeyPairSync('ed25519').publicKey })
  const gw = await startGateway()
  const agent = await fakeAgent(gw)
  const dir = mkdtempSync(join(tmpdir(), 'circle-open-'))
  const make = () => new Endpoint({ relayUrl: `${ws}/v2/agent`, publicUrl: url, dir, home: { url: gw.http, createSetupCode: () => gw.store.createSetupCode(60_000), deviceActive: t => gw.store.authenticateDevice(t) !== undefined } })
  let endpoint = make()
  cleanup.push(async () => { await endpoint.stop(); agent.ws.close(); await gw.stop(); rmSync(dir, { recursive: true, force: true }) })
  endpoint.start()
  await until(() => endpoint.agentId !== undefined)
  const id = endpoint.agentId
  assert.match(id, /^ak_/)
  assert.equal(statSync(join(dir, 'relay.key')).mode & 0o777, 0o600)

  const { code } = endpoint.createPairing()
  const first = await E2EClient.pair(code, { name: 'phone' })
  assert.equal((await first.client.request('GET', '/v1/devices')).status, 200)
  await assert.rejects(E2EClient.pair(code, { name: 'someone who saw the QR later' }), e => e.code === 'rejected')
  first.client.close()

  // The agent restarts: same id, and the phone comes back with what it kept.
  await endpoint.stop()
  endpoint = make()
  endpoint.start()
  await until(() => endpoint.agentId !== undefined)
  assert.equal(endpoint.agentId, id)
  const again = await E2EClient.connect(first.state)
  assert.equal((await again.request('GET', '/e2e/info')).json().deviceId, first.state.deviceId)

  // Removed on the agent: the relay turns the phone away too.
  await again.request('DELETE', `/v1/devices/${first.state.deviceId}`)
  await new Promise(r => setTimeout(r, 200))
  await assert.rejects(E2EClient.connect(first.state, { timeoutMs: 2000 }), e => ['unauthorized', 'rejected'].includes(e.code))
})

test('the Mac next to its agent pairs on loopback, adds a phone, and removes it', async () => {
  const { url, ws } = shared
  let endpoint
  const gw = await startGateway({ e2e: { createPairing: () => endpoint.createPairing(), forgetDevice: id => endpoint.forgetDevice(id), relay: () => endpoint?.relay } })
  const agent = await fakeAgent(gw)
  const dir = mkdtempSync(join(tmpdir(), 'circle-local-'))
  endpoint = new Endpoint({ relayUrl: `${ws}/v2/agent`, publicUrl: url, dir, home: { url: gw.http, createSetupCode: () => gw.store.createSetupCode(60_000), deviceActive: t => gw.store.authenticateDevice(t) !== undefined } })
  cleanup.push(async () => { await endpoint.stop(); agent.ws.close(); await gw.stop(); rmSync(dir, { recursive: true, force: true }) })
  endpoint.start()
  await until(() => endpoint.agentId !== undefined)

  // The Mac: a setup code on loopback, no relay involved.
  const mac = await pair(gw, 'Mac')
  const info = await (await fetch(`${gw.http}/v1/info`)).json()
  assert.ok(info.features.includes('e2e-pairing'))
  assert.deepEqual(info.relay, { url, connected: true })
  assert.equal((await fetch(`${gw.http}/v1/e2e/pairing`, { method: 'POST' })).status, 401)
  const res = await fetch(`${gw.http}/v1/e2e/pairing`, { method: 'POST', headers: { authorization: `Bearer ${mac.token}` } })
  assert.equal(res.status, 200)
  const { code, fingerprint } = await res.json()
  assert.match(code, /^circle:\/\/pair\?/)
  assert.equal(fingerprint, endpoint.fingerprint)

  // The phone pairs with it through the relay; the Mac sees it and removes it.
  const phone = await E2EClient.pair(code, { name: 'phone' })
  const devices = (await (await fetch(`${gw.http}/v1/devices`, { headers: { authorization: `Bearer ${mac.token}` } })).json()).devices
  assert.deepEqual(devices.map(d => d.name).sort(), ['Mac', 'phone'])
  phone.client.close()
  const removed = await fetch(`${gw.http}/v1/devices/${phone.state.deviceId}`, { method: 'DELETE', headers: { authorization: `Bearer ${mac.token}` } })
  assert.equal(removed.status, 200)
  await new Promise(r => setTimeout(r, 200))
  await assert.rejects(E2EClient.connect(phone.state, { timeoutMs: 2000 }), e => ['unauthorized', 'rejected'].includes(e.code))
})

test('without an end-to-end endpoint there is no pairing route', async () => {
  const gw = await startGateway()
  cleanup.push(() => gw.stop())
  const mac = await pair(gw, 'Mac')
  assert.ok(!(await (await fetch(`${gw.http}/v1/info`)).json()).features.includes('e2e-pairing'))
  assert.equal((await fetch(`${gw.http}/v1/e2e/pairing`, { method: 'POST', headers: { authorization: `Bearer ${mac.token}` } })).status, 404)
})

test("knowing an agent's id does not let anyone in as it", async () => {
  const { url, ws } = shared
  const victim = RelayKey.generate()
  const other = RelayKey.generate()
  const real = await connect(ws, n => victim.prove(hostOf(url), n))
  assert.equal(real.hello.agentId, victim.agentId)
  const claims = n => ({ ...other.prove(hostOf(url), n), key: victim.publicKey.toString('base64url') })
  for (const answer of [claims, () => ({}), () => 'nonsense', () => Buffer.from('binary'), n => victim.prove(hostOf(url), n + 'x'), () => 'null'])
    assert.equal((await connect(ws, answer)).code, 4001)
  assert.equal(real.ws.readyState, WebSocket.OPEN, 'the real agent was not displaced')
})

test('a proof is good for one connection to one relay', () => {
  const key = RelayKey.generate()
  const proof = key.prove('circulus.top', 'n1')
  assert.equal(verifyKeyProof(proof, 'circulus.top', 'n1'), agentIdForKey(key.publicKey))
  assert.equal(verifyKeyProof(proof, 'circulus.top', 'n2'), undefined)
  assert.equal(verifyKeyProof(proof, 'evil.example', 'n1'), undefined)
  for (const junk of [null, undefined, 1, 'x', {}, { key: 1, signature: 2 }, { ...proof, key: proof.key + 'A' }, { ...proof, signature: '' }]) assert.equal(verifyKeyProof(junk, 'circulus.top', 'n1'), undefined)
})

test('a closed relay ignores keys, and an admin cannot take a key agent over', async () => {
  const closed = await startRelay({ open: false })
  assert.equal((await connect(closed.ws, n => RelayKey.generate().prove(hostOf(closed.url), n))).status, 401)
  assert.throws(() => shared.relay.registerAgent({ agentId: RelayKey.generate().agentId, tokenHash: 'a'.repeat(64) }), /belongs to a key/)
})

test('a revoked agent stays out', async () => {
  const key = RelayKey.generate()
  await connect(shared.ws, n => key.prove(hostOf(shared.url), n))
  assert.equal(shared.relay.revokeAgent(key.agentId), true)
  assert.equal((await connect(shared.ws, n => key.prove(hostOf(shared.url), n))).reason, 'revoked')
})

test('limits: silence, new agents, agents per address, pairings waiting', async () => {
  const r = await startRelay({ limits: { proofMs: 100, newAgents: 2, agentsOnline: 2, pendingPairings: 1 } })
  assert.equal((await connect(r.ws, () => undefined)).reason, 'no proof')
  const a = RelayKey.generate()
  const b = RelayKey.generate()
  const first = await connect(r.ws, n => a.prove(hostOf(r.url), n))
  const second = await connect(r.ws, n => b.prove(hostOf(r.url), n))
  assert.ok(first.hello && second.hello)
  assert.equal((await connect(r.ws, n => RelayKey.generate().prove(hostOf(r.url), n))).status, 429, 'two already online')
  second.ws.close()
  await new Promise(x => setTimeout(x, 100))
  assert.equal((await connect(r.ws, n => RelayKey.generate().prove(hostOf(r.url), n))).reason, 'too many new agents')
  assert.ok((await connect(r.ws, n => b.prove(hostOf(r.url), n))).hello, 'one seen before is not new')

  const pair = () => new Promise(resolve => {
    const s = new WebSocket(`${r.ws}/v2/pair?agent=${a.agentId}`, ['circle.relay.1'])
    cleanup.push(() => s.terminate())
    s.on('open', () => resolve('open'))
    s.on('unexpected-response', (_q, res) => { resolve(res.statusCode); s.terminate() })
    s.on('error', () => {})
  })
  assert.equal(await pair(), 'open')
  assert.equal(await pair(), 429)
})

test('behind a proxy, each client has its own limits and cannot pick its address', async () => {
  const r = await startRelay({ trustProxy: true, limits: { newAgents: 1 } })
  const from = xff => { const k = RelayKey.generate(); return connect(r.ws, n => k.prove(hostOf(r.url), n), { 'x-forwarded-for': xff }) }
  assert.ok((await from('198.51.100.1')).hello)
  assert.equal((await from('198.51.100.1')).reason, 'too many new agents')
  assert.equal((await from('203.0.113.9, 198.51.100.1')).reason, 'too many new agents')
  assert.ok((await from('198.51.100.2')).hello)
})

test('a flood is slowed to the agent\'s bandwidth, not dropped', async () => {
  const r = await startRelay({ limits: { bytesPerSecond: 100_000, burstBytes: 50_000 } })
  const key = RelayKey.generate()
  const agent = await connect(r.ws, n => key.prove(hostOf(r.url), n))
  let got = 0
  agent.ws.on('message', (d, bin) => { if (bin) got += d.length - 16 })
  const dev = new WebSocket(`${r.ws}/v2/pair?agent=${key.agentId}`, ['circle.relay.1'])
  cleanup.push(() => dev.terminate())
  await new Promise(x => dev.once('message', x))
  const t = Date.now()
  for (let i = 0; i < 15; i++) dev.send(Buffer.alloc(10_000))
  await new Promise(x => setTimeout(x, 50))
  for (let i = 0; i < 5; i++) dev.send(Buffer.alloc(10_000))
  await until(() => got === 200_000, 8000)
  assert.ok(Date.now() - t > 500, `took ${Date.now() - t} ms`)
})

test('the counting itself', () => {
  const w = new WindowLimit(2, 1000)
  assert.deepEqual([w.allow('a', 0), w.allow('a', 1), w.allow('a', 2), w.allow('b', 2), w.allow('a', 1500)], [true, true, false, true, true])
  const b = new Bandwidth(1000, 500)
  const now = Date.now()
  assert.equal(b.take(400, now), 0)
  assert.ok(b.take(400, now) > 200)
  assert.equal(clientKey('::ffff:1.2.3.4'), '1.2.3.4')
  assert.equal(clientKey('2001:db8:1:2:aaaa::1'), clientKey('2001:db8:1:2::ffff'))
  assert.notEqual(clientKey('2001:db8:1:2::1'), clientKey('2001:db8:1:3::1'))
})
