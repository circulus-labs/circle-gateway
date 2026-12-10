// circle-gateway (single-user mode) against a fake agent: pairing and auth, the chat round
// trip with an offline queue, cards across devices, replay after reconnects, aborts,
// revocation, and persistence across a gateway restart.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_TOKEN, connectClient, fakeAgent, pair, startGateway, until } from './helpers.js'

test('info, pairing with one-time setup codes, and device auth', async () => {
  const gw = await startGateway()
  try {
    const info = await (await fetch(`${gw.http}/v1/info`)).json()
    assert.equal(info.service, 'circle-gateway')
    assert.equal(info.mode, 'single-user')
    assert.match(info.serverId, /^srv_/)

    const code = gw.store.createSetupCode(60_000)
    const wrong = await fetch(`${gw.http}/v1/pair`, { method: 'POST', body: JSON.stringify({ setupCode: 'AAAA-BBBB-CCCC', deviceName: 'x' }) })
    assert.equal(wrong.status, 403)
    const ok = await fetch(`${gw.http}/v1/pair`, { method: 'POST', body: JSON.stringify({ setupCode: code.toLowerCase().replaceAll('-', ''), deviceName: 'laptop', platform: 'macos' }) })
    assert.equal(ok.status, 200)
    const { deviceId, token } = await ok.json()
    const reused = await fetch(`${gw.http}/v1/pair`, { method: 'POST', body: JSON.stringify({ setupCode: code, deviceName: 'again' }) })
    assert.equal(reused.status, 403)

    assert.equal((await fetch(`${gw.http}/v1/history`)).status, 401)
    const devices = await (await fetch(`${gw.http}/v1/devices`, { headers: { authorization: `Bearer ${token}` } })).json()
    assert.deepEqual(devices.devices.map(d => [d.id, d.name, d.platform, d.current]), [[deviceId, 'laptop', 'macos', true]])

    // Browser-style auth through the subprotocol.
    const c = await connectClient(gw, token, { subprotocol: true })
    assert.equal(c.ready.deviceId, deviceId)
    assert.equal(c.ws.protocol, 'circle.v1')
    c.close()

    // The agent entry wants the agent credential, not a device token.
    const intruder = await fakeAgent(gw, { token })
    assert.equal(intruder.ws.readyState, intruder.ws.CLOSED)
  } finally {
    await gw.stop()
  }
})

test('messages sent while the agent is away are queued, then delivered and answered', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    const c = await connectClient(gw, token)
    assert.equal(c.ready.agent.state, 'offline')

    c.send({ type: 'user_message', id: 'u1', text: 'hello' })
    const accepted = await c.next(f => f.type === 'user_message_accepted')
    assert.equal(accepted.queued, true)
    const mine = await c.event('user_message')
    assert.equal(mine.text, 'hello')

    const agent = await fakeAgent(gw)
    await c.next(f => f.type === 'agent' && f.agent.state === 'idle')
    const tool = await c.event('tool_start')
    assert.deepEqual([tool.name, tool.args], ['read', '{"path":"a"}'])
    const toolEnd = await c.event('tool_end')
    assert.deepEqual([toolEnd.name, toolEnd.isError, toolEnd.output], ['read', false, 'file a'])
    const reply = await c.event('assistant_message')
    assert.equal(reply.text, 'echo: hello')
    const ended = await c.event('turn_end', e => e.outcome === 'completed')
    // One model call in the fake turn: 1000 prompt tokens, 900 from cache.
    assert.deepEqual(ended.usage, { calls: 1, input: 1000, cached: 900, output: 20, context: 1000 })
    assert.deepEqual(agent.state.queries, ['hello'])
    assert.equal(agent.state.initialized, 1)
    assert.equal(gw.store.outbox().length, 0)

    // Sending the same client id again does not duplicate it.
    c.send({ type: 'user_message', id: 'u1', text: 'hello' })
    const again = await c.next(f => f.type === 'user_message_accepted')
    assert.equal(again.seq, accepted.seq)
    await new Promise(r => setTimeout(r, 50))
    assert.deepEqual(agent.state.queries, ['hello'])

    const history = await (await fetch(`${gw.http}/v1/history?since=0`, { headers: { authorization: `Bearer ${token}` } })).json()
    assert.deepEqual(history.events.map(e => e.kind), ['user_message', 'tool_start', 'tool_end', 'assistant_message', 'turn_end'])
    assert.equal(history.more, false)
    c.close()
    agent.close()
  } finally {
    await gw.stop()
  }
})

test('a card shows on every device; the first answer wins and closes it everywhere', async () => {
  const gw = await startGateway()
  try {
    const a = await connectClient(gw, (await pair(gw, 'phone')).token)
    const b = await connectClient(gw, (await pair(gw, 'laptop')).token)
    const agent = await fakeAgent(gw)
    await a.next(f => f.type === 'agent' && f.agent.state === 'idle')

    a.send({ type: 'user_message', id: 'm1', text: 'ask' })
    const cardA = (await a.event('card')).card
    const cardB = (await b.event('card')).card
    assert.equal(cardA.id, cardB.id)
    assert.equal(cardA.kind, 'question')
    assert.deepEqual(cardA.questions[0].options.map(o => o.label), ['15:30', '16:00'])

    // Invalid answers are refused without closing the card.
    b.send({ type: 'card_response', cardId: cardB.id, response: { action: 'answer', answers: [{ id: 'nope', selected: [] }] } })
    assert.equal((await b.next(f => f.type === 'error')).code, 'bad_response')

    b.send({ type: 'card_response', cardId: cardB.id, response: { action: 'answer', answers: [{ id: 'q', selected: ['16:00'] }] } })
    const closedA = await a.event('card_closed')
    await b.event('card_closed')
    assert.equal(closedA.reason, 'answered')
    const reply = await a.event('assistant_message')
    assert.match(reply.text, /16:00/)
    assert.deepEqual(agent.state.answers, [{ answers: [{ id: 'q', selected: ['16:00'] }] }])

    a.send({ type: 'card_response', cardId: cardA.id, response: { action: 'cancel' } })
    assert.equal((await a.next(f => f.type === 'error')).code, 'unknown_card')

    // Approvals map to dsh's outcomes.
    a.send({ type: 'user_message', id: 'm2', text: 'approve' })
    const approval = (await a.event('card')).card
    assert.deepEqual([approval.kind, approval.toolName, approval.reason], ['approval', 'bash', 'needs network'])
    assert.deepEqual([approval.toolCallId, JSON.parse(approval.args).command], ['c2', 'curl example.com'])
    a.send({ type: 'card_response', cardId: approval.id, response: { action: 'allow' } })
    assert.equal((await a.event('assistant_message')).text, 'approval allowed-once')

    // A device connecting later sees no open cards.
    const c = await connectClient(gw, (await pair(gw, 'tablet')).token)
    assert.deepEqual(c.ready.pendingCards, [])
    for (const x of [a, b, c, agent]) x.close()
  } finally {
    await gw.stop()
  }
})

test('a reconnecting client gets only what it missed', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    const agent = await fakeAgent(gw)
    const a = await connectClient(gw, token)
    a.send({ type: 'user_message', id: 'x1', text: 'one' })
    const first = await a.event('turn_end')
    a.close()
    await a.closed

    const b0 = await connectClient(gw, token) // someone else talks meanwhile
    b0.send({ type: 'user_message', id: 'x2', text: 'two' })
    await b0.event('turn_end')
    b0.close()

    const again = await connectClient(gw, token, { since: first.seq })
    assert.equal(again.ready.replay.from, first.seq)
    const kinds = []
    for (let i = 0; i < again.ready.replay.count; i++) kinds.push((await again.next(f => f.type === 'event')).event)
    assert.ok(kinds.every(e => e.seq > first.seq))
    assert.equal(kinds[0].kind, 'user_message')
    assert.equal(kinds[0].text, 'two')

    // No `since`: the recent window.
    const fresh = await connectClient(gw, token)
    assert.equal(fresh.ready.replay.from, 0)
    assert.equal(fresh.ready.replay.count, fresh.ready.latestSeq)
    for (const x of [again, fresh, agent]) x.close()
  } finally {
    await gw.stop()
  }
})

test('an answer given while the agent is disconnected is delivered when it asks again', async () => {
  const gw = await startGateway()
  try {
    const c = await connectClient(gw, (await pair(gw)).token)
    const agent = await fakeAgent(gw)
    await c.next(f => f.type === 'agent' && f.agent.state === 'idle')
    agent.send({ id: 'q-7', method: 'user-question/ask', params: { requestId: 'r7', sessionId: 'main', questions: [{ id: 'a', question: 'Name?' }] } })
    const card = (await c.event('card')).card
    agent.ws.terminate()
    await c.next(f => f.type === 'agent' && f.agent.state === 'offline')

    c.send({ type: 'card_response', cardId: card.id, response: { action: 'answer', answers: [{ id: 'a', selected: [], custom: 'Ada' }] } })
    await c.event('card_closed')

    // The same runtime is still up (it was initialized), so agent-host replays the
    // still-open request with the same id on the new connection.
    const back = await fakeAgent(gw, { hello: { initialized: true } })
    const answer = await back.ask('user-question/ask', { requestId: 'r7', sessionId: 'main', questions: [{ id: 'a', question: 'Name?' }] }, 'q-7')
    assert.deepEqual(answer, { answers: [{ id: 'a', selected: [], custom: 'Ada' }] })
    assert.equal(gw.store.undeliveredCards().length, 0)
    // ...and no second card was shown.
    await new Promise(r => setTimeout(r, 50))
    assert.equal(c.inbox.filter(f => f.type === 'event' && f.event.kind === 'card').length, 0)
    c.close()
    back.close()
  } finally {
    await gw.stop()
  }
})

test('a fresh runtime after a reconnect ends the old turn and closes its cards', async () => {
  const gw = await startGateway()
  try {
    const c = await connectClient(gw, (await pair(gw)).token)
    const agent = await fakeAgent(gw, { hello: { initialized: false } })
    await c.next(f => f.type === 'agent' && f.agent.state === 'idle')
    c.send({ type: 'user_message', id: 'h', text: 'hang' })
    await c.next(f => f.type === 'agent' && f.agent.state === 'running')
    agent.send({ id: 'q-9', method: 'user-question/ask', params: { requestId: 'r9', sessionId: 'main', questions: [{ id: 'a', question: '?' }] } })
    const card = (await c.event('card')).card
    agent.ws.terminate()
    await c.next(f => f.type === 'agent' && f.agent.state === 'offline')

    // The container restarted meanwhile: a new agent-host whose runtime nobody initialized.
    const fresh = await fakeAgent(gw, { hello: { initialized: false } })
    await c.event('turn_end', e => e.outcome === 'aborted')
    const closed = await c.event('card_closed')
    assert.deepEqual([closed.cardId, closed.reason], [card.id, 'aborted'])
    assert.equal(gw.store.openCards().length, 0)
    // An answer to it now is refused instead of being kept for a runtime that will never ask.
    c.send({ type: 'card_response', cardId: card.id, response: { action: 'answer', answers: [{ id: 'a', selected: [], custom: 'x' }] } })
    assert.equal((await c.next(f => f.type === 'error')).code, 'unknown_card')
    c.close()
    fresh.close()
  } finally {
    await gw.stop()
  }
})

test('abort restarts the runtime: open cards close as aborted and the session is resumed', async () => {
  const gw = await startGateway()
  try {
    const c = await connectClient(gw, (await pair(gw)).token)
    const agent = await fakeAgent(gw)
    await c.next(f => f.type === 'agent' && f.agent.state === 'idle')
    agent.send({ id: 'q-1', method: 'user-question/ask', params: { requestId: 'r1', sessionId: 'main', questions: [{ id: 'a', question: '?' }] } })
    const card = (await c.event('card')).card
    c.send({ type: 'user_message', id: 'h', text: 'hang' })
    await c.next(f => f.type === 'agent' && f.agent.state === 'running')

    c.send({ type: 'abort' })
    await c.event('turn_end', e => e.outcome === 'aborted')
    const closed = await c.event('card_closed')
    assert.deepEqual([closed.cardId, closed.reason], [card.id, 'aborted'])
    await c.next(f => f.type === 'agent' && f.agent.state === 'restarting')
    await c.next(f => f.type === 'agent' && f.agent.state === 'idle')
    assert.equal(agent.state.initialized, 2)
    assert.equal(agent.state.resumed, 2)
    c.close()
    agent.close()
  } finally {
    await gw.stop()
  }
})

test('a newer agent connection replaces the older one (4000)', async () => {
  const gw = await startGateway()
  try {
    const first = await fakeAgent(gw)
    await until(() => first.state.initialized === 1)
    const second = await fakeAgent(gw)
    assert.equal(await first.closed, 4000)
    await until(() => second.state.initialized === 1)
    second.close()
  } finally {
    await gw.stop()
  }
})

test('revoking a device closes its connections and its token stops working', async () => {
  const gw = await startGateway()
  try {
    const phone = await pair(gw, 'phone')
    const laptop = await pair(gw, 'laptop')
    const p = await connectClient(gw, phone.token)
    const res = await fetch(`${gw.http}/v1/devices/${phone.deviceId}`, { method: 'DELETE', headers: { authorization: `Bearer ${laptop.token}` } })
    assert.equal(res.status, 200)
    assert.equal(await p.closed, 4001)
    assert.equal((await fetch(`${gw.http}/v1/devices`, { headers: { authorization: `Bearer ${phone.token}` } })).status, 401)
  } finally {
    await gw.stop()
  }
})

test('history, devices and the server id survive a gateway restart', async () => {
  const gw = await startGateway()
  const { token } = await pair(gw)
  const serverId = gw.store.serverId()
  const c = await connectClient(gw, token)
  c.send({ type: 'user_message', id: 'p1', text: 'remember me' })
  await c.next(f => f.type === 'user_message_accepted')
  c.close()
  await gw.stop({ keep: true })

  const again = await startGateway({ dir: gw.dataDir })
  try {
    const c2 = await connectClient(again, token)
    assert.equal(c2.ready.serverId, serverId)
    const replayed = await c2.event('user_message')
    assert.equal(replayed.text, 'remember me')
    // Still queued for the agent, which has not connected yet.
    const agent = await fakeAgent(again)
    await until(() => agent.state.queries.includes('remember me'))
    c2.close()
    agent.close()
  } finally {
    await again.stop()
  }
})

test('the agent credential is required on the agent entry', async () => {
  const gw = await startGateway()
  try {
    const bad = await fakeAgent(gw, { token: 'nope' })
    assert.equal(bad.ws.readyState, bad.ws.CLOSED)
    const good = await fakeAgent(gw, { token: AGENT_TOKEN })
    await until(() => good.state.initialized === 1)
    good.close()
  } finally {
    await gw.stop()
  }
})
