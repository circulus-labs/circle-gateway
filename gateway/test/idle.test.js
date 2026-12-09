// Idle compaction (the conversation is compacted once the user has been away), the `compacted`
// event (also for the agent's own compaction), the recap posted by the 回顾 plugin, and the
// packages a user installs from Settings, relayed to agent-host.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AGENT_TOKEN, connectClient, fakeAgent, pair, startGateway, until } from './helpers.js'

const HOUR = 3_600_000

async function api(gw, token, method, path, body) {
  const res = await fetch(`${gw.http}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  return { status: res.status, body: await res.json() }
}

test('idle compaction: after the chosen hours away, once per absence, never while busy, and off at 0', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    const agent = await fakeAgent(gw)
    await until(() => gw.gateway.conversation.status().state === 'idle')
    const conversation = gw.gateway.conversation

    // Nothing to compact before the user has said anything.
    assert.equal(await conversation.checkIdle(Date.now() + 10 * HOUR), false)

    const c = await connectClient(gw, token)
    c.send({ type: 'user_message', id: 'u1', text: 'hello' })
    await until(() => agent.state.queries.includes('hello'))
    await until(() => conversation.status().state === 'idle')
    const sentAt = gw.store.lastEventOfKind('user_message').time

    // Default 4 hours: not yet at 3h59, yes at 4h.
    assert.equal(await conversation.checkIdle(sentAt + 4 * HOUR - 60_000), false)
    assert.equal(await conversation.checkIdle(sentAt + 4 * HOUR), true)
    assert.equal(agent.state.queries.filter(q => q === '/compact').length, 1)
    const compacted = await c.event('compacted')
    assert.deepEqual([compacted.trigger, compacted.items, compacted.tokens], ['idle', 3, 4200])
    // /compact is a command, not a user message.
    assert.equal(gw.store.eventsSince(0, 100).filter(e => e.kind === 'user_message').length, 1)

    // Once per absence.
    assert.equal(await conversation.checkIdle(sentAt + 30 * HOUR), false)

    // The agent compacting on its own mid-turn is marked `auto`.
    c.send({ type: 'user_message', id: 'u2', text: 'long' })
    const auto = await c.event('compacted', e => e.trigger === 'auto')
    assert.equal(auto.items, 1)
    await until(() => conversation.status().state === 'idle')

    // Turned off: never.
    const settings = gw.gateway.settings.get()
    const off = await api(gw, token, 'PATCH', '/v1/settings', { revision: settings.revision, idleCompactHours: 0, compactDivider: false })
    assert.equal(off.status, 200)
    assert.equal(off.body.idleCompactHours, 0)
    assert.equal(off.body.compactDivider, false)
    assert.equal(await conversation.checkIdle(Date.now() + 100 * HOUR), false)

    // 1 hour, and the divider back on (null = default, so the field goes away).
    const one = await api(gw, token, 'PATCH', '/v1/settings', { revision: off.body.revision, idleCompactHours: 1, compactDivider: null })
    assert.equal(one.body.idleCompactHours, 1)
    assert.equal('compactDivider' in one.body, false)
    // (The agent's own compaction above already counts for that absence; a new message starts another.)
    assert.equal(await conversation.checkIdle(Date.now() + 100 * HOUR), false)
    c.send({ type: 'user_message', id: 'u3', text: 'again' })
    await until(() => agent.state.queries.includes('again'))
    await until(() => conversation.status().state === 'idle')
    const last = gw.store.lastEventOfKind('user_message').time
    assert.equal(await conversation.checkIdle(last + HOUR), true)
    assert.equal(agent.state.queries.filter(q => q === '/compact').length, 2)

    const bad = await api(gw, token, 'PATCH', '/v1/settings', { revision: one.body.revision, idleCompactHours: 3 })
    assert.equal(bad.status, 400)
    c.close()
  } finally {
    await gw.stop()
  }
})

test('compaction model: sent to the agent with the settings, checked against its catalog', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    const agent = await fakeAgent(gw, { settings: true })
    await until(() => gw.gateway.conversation.status().state === 'idle')
    const revision = gw.gateway.settings.get().revision
    const unknown = await api(gw, token, 'PATCH', '/v1/settings', { revision, compactModel: 'openai/no-such-model' })
    assert.equal(unknown.status, 400)
    const ok = await api(gw, token, 'PATCH', '/v1/settings', { revision, compactModel: 'deepseek/deepseek-flash' })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.equal(ok.body.compactModel, 'deepseek/deepseek-flash')
    await until(() => agent.state.compaction?.summarization?.model === 'deepseek-flash')
    assert.deepEqual(agent.state.compaction, { summarization: { provider: 'deepseek-official', model: 'deepseek-flash' } })
    // Back to the conversation's own model.
    const back = await api(gw, token, 'PATCH', '/v1/settings', { revision: ok.body.revision, compactModel: null })
    assert.equal('compactModel' in back.body, false)
  } finally {
    await gw.stop()
  }
})

test('recap: the agent posts one, every device sees it, activity tells when the user was last here', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    const agentHeaders = { authorization: `Bearer ${AGENT_TOKEN}`, 'content-type': 'application/json' }
    const before = await (await fetch(`${gw.agentHttp}/v1/agent/activity`, { headers: agentHeaders })).json()
    assert.equal(before.lastUserAt, undefined)
    assert.equal(before.model.model, 'deepseek-flash')

    const c = await connectClient(gw, token)
    const res = await fetch(`${gw.agentHttp}/v1/agent/recap`, { method: 'POST', headers: agentHeaders, body: JSON.stringify({ title: '你不在时的回顾', text: '## 要留意\n- PR #3 的 CI 挂了', sources: ['GitHub', 7] }) })
    assert.equal(res.status, 200)
    const recap = await c.event('recap')
    assert.deepEqual([recap.title, recap.sources], ['你不在时的回顾', ['GitHub']])
    assert.match(recap.text, /CI/)
    const after = await (await fetch(`${gw.agentHttp}/v1/agent/activity`, { headers: agentHeaders })).json()
    assert.equal(after.lastRecapAt, recap.time)

    assert.equal((await fetch(`${gw.agentHttp}/v1/agent/recap`, { method: 'POST', headers: agentHeaders, body: '{"title":"x"}' })).status, 400)
    assert.equal((await fetch(`${gw.agentHttp}/v1/agent/recap`, { method: 'POST', body: '{}' })).status, 401)
    c.close()
  } finally {
    await gw.stop()
  }
})

test('extensions: install, list, switch and remove are relayed to agent-host and restart the runtime', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    const info = await (await fetch(`${gw.http}/v1/info`)).json()
    assert.ok(info.features.includes('extensions'))

    // Offline: the list is unknown.
    const offline = await api(gw, token, 'GET', '/v1/extensions')
    assert.deepEqual(offline.body, { extensions: [], agent: { connected: false, supported: true } })

    const agent = await fakeAgent(gw, { extensions: true })
    await until(() => gw.gateway.conversation.status().state === 'idle')
    const runtime = agent.state.runtime

    const bad = await api(gw, token, 'POST', '/v1/extensions', { kind: 'plugin', source: 'local', spec: 'relative/path' })
    assert.equal(bad.status, 400)
    const missing = await api(gw, token, 'POST', '/v1/extensions', { kind: 'plugin', source: 'npm', spec: 'missing-pkg' })
    assert.equal(missing.status, 409)
    assert.match(missing.body.message, /npm/)

    const installed = await api(gw, token, 'POST', '/v1/extensions', { kind: 'connector', source: 'github', spec: 'acme/circle-linear#v1' })
    assert.equal(installed.status, 201)
    assert.equal(installed.body.kind, 'connector')
    await until(() => agent.state.runtime > runtime)

    const list = await api(gw, token, 'GET', '/v1/extensions')
    assert.deepEqual(list.body.extensions.map(e => [e.id, e.enabled]), [['acme', true]])
    const off = await api(gw, token, 'PUT', '/v1/extensions/acme', { enabled: false })
    assert.equal(off.body.enabled, false)
    assert.equal((await api(gw, token, 'DELETE', '/v1/extensions/acme')).status, 200)
    assert.equal((await api(gw, token, 'DELETE', '/v1/extensions/acme')).status, 404)
  } finally {
    await gw.stop()
  }
})

test('extensions: an agent that predates them says so', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    await fakeAgent(gw)
    await until(() => gw.gateway.conversation.status().state === 'idle')
    const list = await api(gw, token, 'GET', '/v1/extensions')
    assert.deepEqual(list.body.agent, { connected: true, supported: false })
    const install = await api(gw, token, 'POST', '/v1/extensions', { kind: 'plugin', source: 'npm', spec: 'some-plugin' })
    assert.equal(install.status, 501)
  } finally {
    await gw.stop()
  }
})
