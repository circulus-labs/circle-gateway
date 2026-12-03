// Plan B end to end: a device pairs through the relay with an agent's endpoint, which plays its
// tunnelled requests against the home server (this gateway, with the fake agent behind it).
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { E2EClient, RelayClose, decodePairingCode, encodePairingCode, generateIdentity, newPairingSecret } from '@circle/e2e'
import { Endpoint } from '../dist/endpoint.js'
import { RELAY_JWT_PREFIX, Relay, agentIdFor } from '../dist/relay.js'
import { newSecret } from '../dist/store.js'
import { fakeAgent, startGateway, until } from './helpers.js'

const RELAY_TOKEN = 'test-relay-credential'
const MARKER = 'plaintext-marker-7Q2'

let relay, relayUrl, gw, agent, endpoint, e2eDir
const forwarded = []

before(async () => {
  relay = new Relay({ database: ':memory:', host: '127.0.0.1', port: 0, agentTokens: [RELAY_TOKEN], version: 'test', keepaliveMs: 0, tap: p => forwarded.push(Buffer.from(p)) })
  relayUrl = await relay.start()
  gw = await startGateway()
  agent = await fakeAgent(gw)
  e2eDir = mkdtempSync(join(tmpdir(), 'circle-e2e-'))
  endpoint = new Endpoint({
    relayUrl: relayUrl.replace('http', 'ws') + '/v2/agent',
    relayToken: RELAY_TOKEN,
    publicUrl: relayUrl,
    dir: e2eDir,
    home: { url: gw.http, createSetupCode: () => gw.store.createSetupCode(60_000), deviceActive: t => gw.store.authenticateDevice(t) !== undefined },
  })
  endpoint.start()
  await until(() => endpoint.agentId !== undefined)
})

after(async () => {
  await endpoint.stop()
  agent.ws.close()
  await gw.stop()
  await relay.stop()
  rmSync(e2eDir, { recursive: true, force: true })
})

/** A Circle client-protocol connection over the tunnel, with an inbox like the helpers'. */
async function clientSocket(client) {
  const socket = client.socket('/v1/client')
  const inbox = []
  const waiters = []
  socket.onmessage = ({ data }) => {
    const frame = JSON.parse(data)
    inbox.push(frame)
    for (const w of [...waiters]) if (w.match(frame)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(frame) }
  }
  const next = (match, timeoutMs = 5000) => {
    const found = inbox.find(match)
    if (found) return Promise.resolve(found)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout; inbox ${JSON.stringify(inbox).slice(0, 1500)}`)), timeoutMs)
      waiters.push({ match, resolve: f => { clearTimeout(timer); resolve(f) } })
    })
  }
  await new Promise((resolve, reject) => {
    socket.onopen = resolve
    socket.onclose = e => reject(new Error(`socket closed ${e.code} ${e.reason}`))
  })
  socket.send(JSON.stringify({ type: 'hello', since: null }))
  const ready = await next(f => f.type === 'ready')
  return { socket, next, ready, send: f => socket.send(JSON.stringify(f)) }
}

let state

test('a device pairs with a code from the agent and talks to the home server over the relay', async () => {
  assert.equal(endpoint.agentId, agentIdFor(RELAY_TOKEN))
  const { code, fingerprint } = endpoint.createPairing()
  const paired = await E2EClient.pair(code, { name: 'test phone', platform: 'cli' })
  state = paired.state
  const client = paired.client
  assert.equal(client.agentFingerprint, fingerprint)
  assert.match(state.deviceId, /^dev_/)
  assert.ok(state.relayToken.length > 20)

  // HTTP over the tunnel: the home server knows this device by the name it paired with.
  const devices = (await client.request('GET', '/v1/devices')).json()
  assert.ok(devices.devices.some(d => d.id === state.deviceId && d.name === 'test phone'))
  const info = (await client.request('GET', '/e2e/info')).json()
  assert.equal(info.deviceId, state.deviceId)
  assert.equal(info.agentFingerprint, fingerprint)

  // The client protocol over the tunnel: a message, the agent's answer, an approval card.
  const conn = await clientSocket(client)
  assert.equal(conn.ready.deviceId, state.deviceId)
  conn.send({ type: 'user_message', id: 'u1', text: `hello ${MARKER}` })
  await conn.next(f => f.type === 'event' && f.event.kind === 'assistant_message' && f.event.text === `echo: hello ${MARKER}`)
  conn.send({ type: 'user_message', id: 'u2', text: 'approve' })
  const card = (await conn.next(f => f.type === 'event' && f.event.kind === 'card')).event.card
  conn.send({ type: 'card_response', cardId: card.id, response: { action: 'allow' } })
  await conn.next(f => f.type === 'event' && f.event.kind === 'assistant_message' && f.event.text.startsWith('approval '))
  assert.deepEqual(agent.state.queries.slice(-2), [`hello ${MARKER}`, 'approve'])
  client.close()

  // Nothing the relay forwarded contained the plaintext.
  assert.ok(forwarded.length > 10)
  assert.ok(forwarded.every(f => !f.includes(Buffer.from(MARKER)) && !f.includes(Buffer.from('echo:'))))
})

test('a paired device reconnects with its saved state', async () => {
  const client = await E2EClient.connect(state)
  const conn = await clientSocket(client)
  conn.send({ type: 'user_message', id: 'u3', text: 'again' })
  await conn.next(f => f.type === 'event' && f.event.kind === 'assistant_message' && f.event.text === 'echo: again')
  client.close()
})

test('the agent keeps its identity key and devices on disk, owner-only', () => {
  for (const name of ['identity.key', 'devices.json']) assert.equal(statSync(join(e2eDir, name)).mode & 0o777, 0o600)
})

test('a wrong or reused pairing code is refused', async () => {
  const { code } = endpoint.createPairing()
  const parsed = decodePairingCode(code)
  const wrong = encodePairingCode({ ...parsed, secret: newPairingSecret() })
  await assert.rejects(E2EClient.pair(wrong, { timeoutMs: 3000 }), e => e.code === 'rejected')
  const first = await E2EClient.pair(code)
  first.client.close()
  await assert.rejects(E2EClient.pair(code, { timeoutMs: 3000 }), e => e.code === 'rejected')
})

test('a pairing code with another agent key (a relay swapping keys) never reaches the agent', async () => {
  const { code } = endpoint.createPairing()
  const swapped = encodePairingCode({ ...decodePairingCode(code), agentKey: generateIdentity().publicKey })
  await assert.rejects(E2EClient.pair(swapped, { timeoutMs: 3000 }), e => e.code === 'rejected')
})

test('an unknown device key is refused even with a valid relay credential', async () => {
  const stolen = { ...state, deviceSecret: Buffer.from(generateIdentity().secretKey).toString('base64url') }
  await assert.rejects(E2EClient.connect(stolen, { timeoutMs: 3000 }), e => e.code === 'rejected')
})

test('removing a device on the home server revokes it at the agent and at the relay', async () => {
  const extra = await E2EClient.pair(endpoint.createPairing().code, { name: 'to remove' })
  extra.client.close()
  const before = endpoint.deviceCount
  const admin = await E2EClient.connect(state)
  const res = await admin.request('DELETE', `/v1/devices/${extra.state.deviceId}`)
  assert.ok(res.status === 200 || res.status === 204, `status ${res.status}`)
  admin.close()
  await until(() => endpoint.deviceCount === before - 1)
  await assert.rejects(E2EClient.connect(extra.state, { timeoutMs: 3000 }))
})

test('devices see the agent go offline and can reconnect when it is back', async () => {
  const client = await E2EClient.connect(state)
  const closed = new Promise(resolve => (client.onclose = resolve))
  await endpoint.stop()
  assert.equal((await closed).code, 4004)
  await assert.rejects(E2EClient.connect(state, { timeoutMs: 500 }), e => e.code === 'offline')
  endpoint.start()
  const back = await E2EClient.connect(state, { timeoutMs: 5000 })
  assert.equal((await back.request('GET', '/e2e/info')).json().deviceId, state.deviceId)
  back.close()
})

test('a stopping relay tells its clients, and takes no new connections meanwhile', async () => {
  const other = new Relay({ database: ':memory:', host: '127.0.0.1', port: 0, agentTokens: ['another-credential'], version: 'test', keepaliveMs: 0 })
  const url = (await other.start()).replace('http', 'ws') + '/v2/agent'
  const { WebSocket: Ws } = await import('ws')
  const connect = () => new Ws(url, { headers: { authorization: 'Bearer another-credential' } })
  const polite = connect()
  await new Promise(resolve => polite.once('open', resolve))
  const closed = new Promise(resolve => polite.once('close', code => resolve(code)))
  let late
  polite.once('close', () => {
    late = new Promise(resolve => {
      const ws = connect()
      ws.once('open', () => resolve('connected'))
      ws.once('error', () => resolve('refused'))
    })
  })
  const before = Date.now()
  await other.stop()
  assert.equal(await closed, 1012)
  assert.equal(await late, 'refused')
  assert.ok(Date.now() - before < 3000)

  // A client that never answers the goodbye does not hold it up for long.
  const third = new Relay({ database: ':memory:', host: '127.0.0.1', port: 0, agentTokens: ['another-credential'], version: 'test', keepaliveMs: 0 })
  const stuckUrl = (await third.start()).replace('http', 'ws') + '/v2/agent'
  const stuck = new Ws(stuckUrl, { headers: { authorization: 'Bearer another-credential' } })
  stuck.on('error', () => {})
  await new Promise(resolve => stuck.once('open', resolve))
  stuck._socket.pause()
  const start = Date.now()
  await third.stop()
  assert.ok(Date.now() - start < 3000)
  stuck.terminate()
})

test('multi-tenant relay provisions, isolates, and revokes multiple agents dynamically', async () => {
  const adminCredential = newSecret()
  const logs = []
  const mtRelay = new Relay({
    database: ':memory:',
    host: '127.0.0.1',
    port: 0,
    adminToken: adminCredential,
    version: 'test',
    keepaliveMs: 0,
    log: line => logs.push(line),
  })
  const mtUrl = await mtRelay.start()
  const dirA = mkdtempSync(join(tmpdir(), 'circle-mt-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'circle-mt-b-'))
  const gwA = await startGateway()
  const gwB = await startGateway()
  const agentA = await fakeAgent(gwA)
  const agentB = await fakeAgent(gwB)
  let epA, epB

  try {
    // Unauthenticated admin calls are refused.
    assert.equal((await fetch(`${mtUrl}/internal/agents`)).status, 401)
    const authHeaders = { authorization: `Bearer ${adminCredential}`, 'content-type': 'application/json' }

    const resA = await fetch(`${mtUrl}/internal/agents`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ label: 'tenant-a' }) })
    const resB = await fetch(`${mtUrl}/internal/agents`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ label: 'tenant-b' }) })
    assert.equal(resA.status, 201)
    assert.equal(resB.status, 201)
    const tenantA = await resA.json()
    const tenantB = await resB.json()
    assert.notEqual(tenantA.agentId, tenantB.agentId)

    epA = new Endpoint({
      relayUrl: mtUrl.replace('http', 'ws') + '/v2/agent',
      relayToken: tenantA.agentToken,
      publicUrl: mtUrl,
      dir: dirA,
      home: { url: gwA.http, createSetupCode: () => gwA.store.createSetupCode(60_000), deviceActive: t => gwA.store.authenticateDevice(t) !== undefined },
    })
    epB = new Endpoint({
      relayUrl: mtUrl.replace('http', 'ws') + '/v2/agent',
      relayToken: tenantB.agentToken,
      publicUrl: mtUrl,
      dir: dirB,
      home: { url: gwB.http, createSetupCode: () => gwB.store.createSetupCode(60_000), deviceActive: t => gwB.store.authenticateDevice(t) !== undefined },
    })
    epA.start()
    epB.start()
    await until(() => epA.agentId === tenantA.agentId && epB.agentId === tenantB.agentId)

    const pairA = await E2EClient.pair(epA.createPairing().code, { name: 'device-a' })
    const pairB = await E2EClient.pair(epB.createPairing().code, { name: 'device-b' })
    const connA = await clientSocket(pairA.client)
    const connB = await clientSocket(pairB.client)

    connA.send({ type: 'user_message', id: 'ma1', text: 'from tenant A' })
    connB.send({ type: 'user_message', id: 'mb1', text: 'from tenant B' })
    await connA.next(f => f.type === 'event' && f.event.kind === 'assistant_message' && f.event.text === 'echo: from tenant A')
    await connB.next(f => f.type === 'event' && f.event.kind === 'assistant_message' && f.event.text === 'echo: from tenant B')
    assert.deepEqual(agentA.state.queries, ['from tenant A'])
    assert.deepEqual(agentB.state.queries, ['from tenant B'])

    // Cross-tenant device credential misuse is rejected.
    await assert.rejects(E2EClient.connect({ ...pairA.state, agentId: tenantB.agentId }, { timeoutMs: 2000 }))

    // Listing agents shows online state and device counts, never tokens.
    const listed = await (await fetch(`${mtUrl}/internal/agents`, { headers: authHeaders })).json()
    assert.equal(listed.agents.length, 2)
    assert.ok(listed.agents.every(a => a.online && a.activeDevices === 1 && !('agentToken' in a)))
    const single = await (await fetch(`${mtUrl}/internal/agents/${tenantA.agentId}`, { headers: authHeaders })).json()
    assert.equal(single.agentId, tenantA.agentId)
    assert.equal(single.online, true)
    assert.ok(logs.every(l => !l.includes(tenantA.agentToken) && !l.includes(tenantB.agentToken) && !l.includes(adminCredential)))

    // Revoking tenant B cuts off B immediately while tenant A keeps working.
    const closedB = new Promise(resolve => (pairB.client.onclose = resolve))
    const delB = await fetch(`${mtUrl}/internal/agents/${tenantB.agentId}`, { method: 'DELETE', headers: authHeaders })
    assert.equal(delB.status, 200)
    assert.equal((await closedB).code, RelayClose.revoked)
    await assert.rejects(E2EClient.connect(pairB.state, { timeoutMs: 2000 }))

    connA.send({ type: 'user_message', id: 'ma2', text: 'still alive on A' })
    await connA.next(f => f.type === 'event' && f.event.kind === 'assistant_message' && f.event.text === 'echo: still alive on A')

    pairA.client.close()
  } finally {
    await epA?.stop()
    await epB?.stop()
    agentA.ws.close()
    agentB.ws.close()
    await gwA.stop()
    await gwB.stop()
    await mtRelay.stop()
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

test('circle-server integration: pre-hashed agent registration and Ed25519 account JWT gate on /v2/pair', async () => {
  const adminCredential = newSecret()
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const jwks = JSON.stringify({ keys: [publicKey.export({ format: 'jwk' })] })
  const jwtRelay = new Relay({
    database: ':memory:',
    host: '127.0.0.1',
    port: 0,
    adminToken: adminCredential,
    jwtPublicKey: jwks,
    version: 'test',
    keepaliveMs: 0,
  })
  const jwtUrl = await jwtRelay.start()
  const { WebSocket: Ws } = await import('ws')

  const makeJwt = (agents, expSec = Math.floor(Date.now() / 1000) + 300) => {
    const h = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' })).toString('base64url')
    const p = Buffer.from(JSON.stringify({ sub: 'usr_1', agents, exp: expSec })).toString('base64url')
    const s = sign(null, Buffer.from(`${h}.${p}`), privateKey).toString('base64url')
    return `${h}.${p}.${s}`
  }

  try {
    const serverIssuedToken = `crt_${newSecret()}`
    const tokenHash = createHash('sha256').update(serverIssuedToken).digest('hex')
    const customAgentId = 'ag_user1_main'
    const reg = await fetch(`${jwtUrl}/internal/agents`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminCredential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agentId: customAgentId, tokenHash, label: 'user-1' }),
    })
    assert.equal(reg.status, 201)
    assert.equal((await reg.json()).agentId, customAgentId)

    // Agent authenticates with the server-issued token whose SHA-256 hash was registered.
    const agentWs = new Ws(`${jwtUrl.replace('http', 'ws')}/v2/agent`, {
      headers: { authorization: `Bearer ${serverIssuedToken}` },
    })
    const hello = await new Promise(resolve => agentWs.once('message', d => resolve(JSON.parse(d.toString()))))
    assert.equal(hello.agentId, customAgentId)

    // Pairing without an account JWT is closed with 4001.
    const noJwtCode = await new Promise(resolve => {
      const ws = new Ws(`${jwtUrl.replace('http', 'ws')}/v2/pair?agent=${customAgentId}`, ['circle.relay.1'])
      ws.once('close', code => resolve(code))
    })
    assert.equal(noJwtCode, RelayClose.unauthorized)

    // Pairing with a JWT for a different agent is also refused with 4001.
    const wrongAgentCode = await new Promise(resolve => {
      const ws = new Ws(`${jwtUrl.replace('http', 'ws')}/v2/pair?agent=${customAgentId}`, [
        'circle.relay.1',
        `${RELAY_JWT_PREFIX}${makeJwt(['ag_other'])}`,
      ])
      ws.once('close', code => resolve(code))
    })
    assert.equal(wrongAgentCode, RelayClose.unauthorized)

    // Pairing with a valid account JWT owning customAgentId succeeds and sees the online agent.
    const validJwtState = await new Promise(resolve => {
      const ws = new Ws(`${jwtUrl.replace('http', 'ws')}/v2/pair?agent=${customAgentId}`, [
        'circle.relay.1',
        `${RELAY_JWT_PREFIX}${makeJwt([customAgentId])}`,
      ])
      ws.once('message', d => resolve(JSON.parse(d.toString())))
    })
    assert.equal(validJwtState.type, 'agent')
    assert.equal(validJwtState.state, 'online')

    agentWs.close()
  } finally {
    await jwtRelay.stop()
  }
})
