// /v1/secrets and WS /v1/browser against a fake browserd admin socket.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import WebSocket from 'ws'
import { AGENT_TOKEN, connectClient, pair, startGateway } from './helpers.js'

const MADE_UP = 'made-up-pw-0000'

async function fakeBrowserd() {
  const dir = mkdtempSync(join(tmpdir(), 'circle-bd-'))
  const path = join(dir, 'admin.sock')
  const store = new Map()
  const viewers = new Set()
  const created = []
  const inputs = []
  const links = new Set()
  const hellos = []
  const linkFrames = []
  const provider = { value: 'own' }
  const server = createServer(socket => {
    socket.setEncoding('utf8')
    let buffer = ''
    socket.on('close', () => {
      viewers.delete(socket)
      links.delete(socket)
    })
    socket.on('data', chunk => {
      buffer += chunk
      let i
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i)
        buffer = buffer.slice(i + 1)
        const { id, method, params } = JSON.parse(line)
        const reply = body => socket.write(`${JSON.stringify({ id, ...body })}\n`)
        if (links.has(socket)) {
          // A link frame: echo CDP back as if Chrome answered.
          const frame = JSON.parse(line)
          linkFrames.push(frame)
          socket.write(`${JSON.stringify({ type: 'cdp', message: { id: frame.message?.id, result: { echoed: true } } })}\n`)
          continue
        }
        if (method === 'link.attach') {
          links.add(socket)
          hellos.push(params.hello)
          reply({ result: { attached: true } })
        } else if (method === 'provider.get' || method === 'provider.set') {
          if (method === 'provider.set') provider.value = params.provider
          reply({ result: { provider: provider.value, chrome: { connected: links.size > 0 } } })
        } else if (method === 'view.subscribe') {
          viewers.add(socket)
          reply({ result: { subscribed: true } })
          socket.write(`${JSON.stringify({ event: 'frame', mime: 'image/jpeg', data: 'AAAA', url: 'https://example.com/' })}\n`)
        } else if (method === 'view.input' || method === 'view.control') {
          inputs.push({ method, params, viewer: viewers.has(socket) })
          reply({ result: { ok: true } })
          if (method === 'view.control') socket.write(`${JSON.stringify({ event: 'control', by: params.take ? 'user' : 'agent' })}\n`)
        } else if (method === 'secrets.list') reply({ result: { secrets: [...store.values()] } })
        else if (method === 'secrets.set') {
          if (!params.input.origins?.length) return reply({ error: { code: 'secret_invalid', message: 'list 1 to 20 sites' } })
          const info = { id: params.id, name: params.input.name, origins: params.input.origins, username: params.input.username ?? '', hasPassword: true, hasTotp: false, createdAt: 1, updatedAt: 1 }
          store.set(params.id, info)
          reply({ result: { secret: info } })
        } else if (method === 'secrets.create') {
          created.push(params)
          const id = `made-${created.length}`
          const info = { id, name: params.input.name, origins: params.input.origins, username: params.input.username ?? '', hasPassword: true, hasTotp: false, policy: params.input.policy ?? 'auto', createdAt: 1, updatedAt: 1, ...(params.temporary ? { temporary: true } : {}) }
          if (!params.temporary) store.set(id, info)
          reply({ result: { secret: info } })
        } else if (method === 'secrets.delete') reply({ result: { deleted: store.delete(params.id) } })
      }
    })
  })
  await new Promise(r => server.listen(path, r))
  return { path, created, inputs, links, hellos, linkFrames, close: () => { server.close(); rmSync(dir, { recursive: true, force: true }) } }
}

test('without browserd there are no credential or browser features', async () => {
  const gw = await startGateway()
  try {
    const info = await (await fetch(`${gw.http}/v1/info`)).json()
    assert.ok(!info.features.includes('secrets'))
    const { token } = await pair(gw)
    assert.equal((await fetch(`${gw.http}/v1/secrets`, { headers: { authorization: `Bearer ${token}` } })).status, 404)
  } finally {
    await gw.stop()
  }
})

test('credentials are relayed to browserd and never logged; the live view streams', async () => {
  const bd = await fakeBrowserd()
  const gw = await startGateway({ browserAdminSocket: bd.path })
  try {
    assert.ok((await (await fetch(`${gw.http}/v1/info`)).json()).features.includes('secrets'))
    const { token } = await pair(gw)
    const auth = { authorization: `Bearer ${token}` }
    assert.equal((await fetch(`${gw.http}/v1/secrets`)).status, 401)
    const put = await fetch(`${gw.http}/v1/secrets/ntu-portal`, { method: 'PUT', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'NTU', origins: ['https://*.ntu.edu.sg'], username: 'u1', password: MADE_UP }) })
    assert.equal(put.status, 200)
    const saved = await put.json()
    assert.equal(saved.id, 'ntu-portal')
    assert.ok(!JSON.stringify(saved).includes(MADE_UP))
    const bad = await fetch(`${gw.http}/v1/secrets/x`, { method: 'PUT', headers: auth, body: JSON.stringify({ origins: [] }) })
    assert.equal(bad.status, 400)
    assert.equal((await fetch(`${gw.http}/v1/secrets/Bad_Id`, { method: 'PUT', headers: auth, body: '{}' })).status, 404)
    assert.deepEqual((await (await fetch(`${gw.http}/v1/secrets`, { headers: auth })).json()).secrets.map(s => s.id), ['ntu-portal'])
    assert.equal((await fetch(`${gw.http}/v1/secrets/ntu-portal`, { method: 'DELETE', headers: auth })).status, 200)
    assert.equal((await fetch(`${gw.http}/v1/secrets/ntu-portal`, { method: 'DELETE', headers: auth })).status, 404)
    assert.ok(gw.lines.some(l => l.includes('credential ntu-portal saved')))
    assert.ok(gw.lines.every(l => !l.includes(MADE_UP)))

    const ws = new WebSocket(gw.clientWs.replace('/v1/client', '/v1/browser'), { headers: auth })
    const first = await new Promise((resolve, reject) => {
      ws.once('message', data => resolve(JSON.parse(data.toString())))
      ws.once('error', reject)
    })
    assert.deepEqual(first, { event: 'frame', mime: 'image/jpeg', data: 'AAAA', url: 'https://example.com/' })
    ws.close()
  } finally {
    await gw.stop()
    bd.close()
  }
})

test('a credential card: the agent waits, the device answers with the login, the agent gets only the handle', async () => {
  const bd = await fakeBrowserd()
  const gw = await startGateway({ browserAdminSocket: bd.path })
  try {
    const { token } = await pair(gw)
    const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    const client = await connectClient(gw, token)
    const ask = (body, signal) =>
      fetch(`${gw.agentHttp}/v1/agent/credential-requests`, { method: 'POST', headers: { authorization: `Bearer ${AGENT_TOKEN}` }, body: JSON.stringify(body), signal }).then(r => r.json())
    const answer = (cardId, body) => fetch(`${gw.http}/v1/cards/${cardId}/credential`, { method: 'POST', headers: auth, body: JSON.stringify(body) })

    // Provided, for this task only.
    const waiting = ask({ origin: 'https://login.microsoftonline.com/common/oauth2?x=1', name: 'NTU 账号', reason: '登录 NTULearn', toolCallId: 'call-1' })
    const card = (await client.event('card')).card
    assert.deepEqual({ ...card, id: undefined, createdAt: undefined }, { id: undefined, createdAt: undefined, kind: 'credential', origin: 'https://login.microsoftonline.com', name: 'NTU 账号', reason: '登录 NTULearn', toolCallId: 'call-1' })
    const answered = await answer(card.id, { username: 'u1', password: MADE_UP, save: false })
    assert.equal(answered.status, 200)
    assert.deepEqual(await answered.json(), { secretId: 'made-1', saved: false })
    assert.deepEqual(await waiting, { cardId: card.id, status: 'provided', secretId: 'made-1', saved: false })
    assert.deepEqual(bd.created[0], { input: { name: 'NTU 账号', origins: ['https://login.microsoftonline.com'], username: 'u1', password: MADE_UP }, temporary: true })
    const closed = await client.event('card_closed')
    assert.deepEqual(closed.response, { action: 'provided', secretId: 'made-1', saved: false })
    assert.equal((await answer(card.id, { username: 'u1', password: MADE_UP, save: true })).status, 404)

    // Dismissed on the device; answering it like a question is refused.
    const dismissed = ask({ origin: 'https://example.com' })
    const second = (await client.event('card')).card
    client.send({ type: 'card_response', cardId: second.id, response: { action: 'answer', answers: [] } })
    assert.equal((await client.next(f => f.type === 'error')).code, 'bad_response')
    client.send({ type: 'card_response', cardId: second.id, response: { action: 'cancel' } })
    assert.deepEqual(await dismissed, { cardId: second.id, status: 'cancelled' })

    // The agent stops waiting: the card closes as withdrawn.
    const stop = new AbortController()
    const withdrawn = ask({ origin: 'https://example.com' }, stop.signal).catch(() => 'aborted')
    const third = (await client.event('card')).card
    stop.abort()
    assert.equal(await withdrawn, 'aborted')
    assert.equal((await client.event('card_closed', e => e.cardId === third.id)).reason, 'canceled')
    assert.equal((await answer(third.id, { username: 'u1', password: MADE_UP, save: true })).status, 404)

    // Bad requests.
    assert.equal((await fetch(`${gw.agentHttp}/v1/agent/credential-requests`, { method: 'POST', headers: { authorization: `Bearer ${AGENT_TOKEN}` }, body: JSON.stringify({ origin: 'http://example.com' }) })).status, 400)
    assert.equal((await fetch(`${gw.agentHttp}/v1/agent/credential-requests`, { method: 'POST', body: '{}' })).status, 401)

    // A new credential from the settings: browserd picks the handle.
    const added = await fetch(`${gw.http}/v1/secrets`, { method: 'POST', headers: auth, body: JSON.stringify({ name: 'Example', origins: ['https://example.com'], password: MADE_UP, policy: 'ask' }) })
    assert.equal(added.status, 200)
    assert.equal((await added.json()).policy, 'ask')
    assert.equal(bd.created.at(-1).temporary, undefined)
    assert.equal((await fetch(`${gw.http}/v1/secrets`, { method: 'POST', headers: auth, body: JSON.stringify({ origins: ['https://example.com'], password: 'x', policy: 'never' }) })).status, 400)

    const log = JSON.stringify(gw.store.recentEvents(100)) + gw.lines.join('\n')
    assert.ok(!log.includes(MADE_UP))
    client.close()
  } finally {
    await gw.stop()
    bd.close()
  }
})

test('credential cards end when the runtime restarts', async () => {
  const bd = await fakeBrowserd()
  const gw = await startGateway({ browserAdminSocket: bd.path })
  try {
    const { token } = await pair(gw)
    const client = await connectClient(gw, token)
    const waiting = fetch(`${gw.agentHttp}/v1/agent/credential-requests`, { method: 'POST', headers: { authorization: `Bearer ${AGENT_TOKEN}` }, body: JSON.stringify({ origin: 'https://example.com' }) }).then(r => r.json())
    const card = (await client.event('card')).card
    gw.gateway.conversation['forgetRuntime']()
    assert.deepEqual(await waiting, { cardId: card.id, status: 'aborted' })
    assert.equal((await client.event('card_closed')).reason, 'aborted')
    client.close()
  } finally {
    await gw.stop()
    bd.close()
  }
})

test('the device drives the browser: input goes to browserd on the view connection; handing it back answers browser cards', async () => {
  const bd = await fakeBrowserd()
  const gw = await startGateway({ browserAdminSocket: bd.path })
  try {
    assert.ok((await (await fetch(`${gw.http}/v1/info`)).json()).features.includes('browser-input'))
    const { token } = await pair(gw)
    const client = await connectClient(gw, token)
    const ask = (body, signal) =>
      fetch(`${gw.agentHttp}/v1/agent/browser-handoffs`, { method: 'POST', headers: { authorization: `Bearer ${AGENT_TOKEN}` }, body: JSON.stringify(body), signal }).then(r => r.json())

    // The agent asks; the card says what and where.
    const waiting = ask({ reason: '请登录 X，出现了验证码', url: 'https://x.com/i/flow/login', toolCallId: 'call-9' })
    const card = (await client.event('card')).card
    assert.deepEqual({ ...card, id: undefined, createdAt: undefined }, { id: undefined, createdAt: undefined, kind: 'browser', reason: '请登录 X，出现了验证码', url: 'https://x.com/i/flow/login', toolCallId: 'call-9' })

    // The user's input reaches browserd on the viewing connection, in order; junk is dropped.
    const ws = new WebSocket(gw.clientWs.replace('/v1/client', '/v1/browser'), { headers: { authorization: `Bearer ${token}` } })
    const events = []
    ws.on('message', data => events.push(JSON.parse(data.toString())))
    await new Promise((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })
    ws.send(JSON.stringify({ type: 'input', input: { type: 'mouse', action: 'down', x: 0.5, y: 0.5 } }))
    ws.send('not json')
    ws.send(JSON.stringify({ type: 'eval', code: 'x' }))
    ws.send(JSON.stringify({ type: 'input', input: { type: 'text', text: '你好' } }))
    ws.send(JSON.stringify({ type: 'control', take: false }))
    assert.deepEqual(await waiting, { cardId: card.id, status: 'done' })
    assert.deepEqual((await client.event('card_closed', e => e.cardId === card.id)).response, { action: 'done' })
    const until = Date.now() + 2000
    while (bd.inputs.length < 3 && Date.now() < until) await new Promise(r => setTimeout(r, 20))
    assert.deepEqual(bd.inputs, [
      { method: 'view.input', params: { type: 'mouse', action: 'down', x: 0.5, y: 0.5 }, viewer: true },
      { method: 'view.input', params: { type: 'text', text: '你好' }, viewer: true },
      { method: 'view.control', params: { take: false }, viewer: true },
    ])
    while (!events.some(e => e.event === 'control') && Date.now() < until) await new Promise(r => setTimeout(r, 20))
    assert.deepEqual(events.find(e => e.event === 'control'), { event: 'control', by: 'agent' })
    ws.close()

    // Answered on the card instead, with a note; or skipped; "done" fits no other card.
    const second = ask({ reason: '选一下座位' })
    const card2 = (await client.event('card')).card
    client.send({ type: 'card_response', cardId: card2.id, response: { action: 'allow' } })
    assert.equal((await client.next(f => f.type === 'error')).code, 'bad_response')
    client.send({ type: 'card_response', cardId: card2.id, response: { action: 'done', note: '选了靠窗的' } })
    assert.deepEqual(await second, { cardId: card2.id, status: 'done', note: '选了靠窗的' })
    const third = ask({ reason: '再登录一次' })
    const card3 = (await client.event('card')).card
    client.send({ type: 'card_response', cardId: card3.id, response: { action: 'cancel' } })
    assert.deepEqual(await third, { cardId: card3.id, status: 'cancelled' })

    // The runtime restarts: the waiting tool hears so.
    const fourth = ask({ reason: 'x' })
    const card4 = (await client.event('card')).card
    gw.gateway.conversation['forgetRuntime']()
    assert.deepEqual(await fourth, { cardId: card4.id, status: 'aborted' })

    assert.equal((await fetch(`${gw.agentHttp}/v1/agent/browser-handoffs`, { method: 'POST', headers: { authorization: `Bearer ${AGENT_TOKEN}` }, body: JSON.stringify({}) })).status, 400)
    assert.equal((await fetch(`${gw.agentHttp}/v1/agent/browser-handoffs`, { method: 'POST', body: '{"reason":"x"}' })).status, 401)
    client.close()
  } finally {
    await gw.stop()
    bd.close()
  }
})

test("the user's Chrome: the app's link reaches browserd after hello, frames pass both ways; the provider is browserd's", async () => {
  const bd = await fakeBrowserd()
  const gw = await startGateway({ browserAdminSocket: bd.path })
  try {
    assert.ok((await (await fetch(`${gw.http}/v1/info`)).json()).features.includes('browser-link'))
    const { token } = await pair(gw)
    const auth = { authorization: `Bearer ${token}` }
    const url = `${gw.http.replace('http', 'ws')}/v1/browser/link`
    // No device credential, no link.
    const refused = new WebSocket(url)
    assert.equal(await new Promise(r => refused.on('unexpected-response', (_req, res) => r(res.statusCode))), 401)

    const ws = new WebSocket(url, { headers: auth })
    const frames = []
    ws.on('message', data => frames.push(JSON.parse(String(data))))
    await new Promise(r => ws.on('open', r))
    ws.send(JSON.stringify({ type: 'hello', version: '0.1.0', product: 'Chrome/158', extra: { not: 'kept' } }))
    await until(() => frames.some(f => f.type === 'ready'))
    assert.deepEqual(bd.hellos, [{ version: '0.1.0', product: 'Chrome/158' }])
    ws.send(JSON.stringify({ type: 'cdp', message: { id: 7, result: {} } }))
    await until(() => frames.some(f => f.type === 'cdp'))
    assert.deepEqual(bd.linkFrames, [{ type: 'cdp', message: { id: 7, result: {} } }])
    assert.deepEqual(frames.find(f => f.type === 'cdp'), { type: 'cdp', message: { id: 7, result: { echoed: true } } })

    const get = await (await fetch(`${gw.http}/v1/browser/provider`, { headers: auth })).json()
    assert.deepEqual(get, { provider: 'own', chrome: { connected: true } })
    const put = await fetch(`${gw.http}/v1/browser/provider`, { method: 'PUT', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'chrome' }) })
    assert.equal((await put.json()).provider, 'chrome')
    const bad = await fetch(`${gw.http}/v1/browser/provider`, { method: 'PUT', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'safari' }) })
    assert.equal(bad.status, 400)

    // Closing the app's socket unlinks the Chrome in browserd.
    ws.close()
    await until(() => bd.links.size === 0)
  } finally {
    await gw.stop()
    bd.close()
  }
})

async function until(check, ms = 5000) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise(r => setTimeout(r, 20))
  }
}
