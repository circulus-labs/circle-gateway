// Plugins: the user's switch and tool policies for the agent's Circle plugins (文献, 定时任务), kept by
// the gateway and read by the plugins over the agent entry.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AGENT_TOKEN, fakeAgent, pair, startGateway, until } from './helpers.js'

const auth = token => ({ authorization: `Bearer ${token}` })

test('plugins: listed with defaults that keep the old behaviour', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    const info = await (await fetch(`${gw.http}/v1/info`)).json()
    assert.ok(info.features.includes('plugins'))

    const { plugins } = await (await fetch(`${gw.http}/v1/plugins`, { headers: auth(token) })).json()
    assert.deepEqual(
      plugins.map(p => [p.id, p.enabled]),
      [
        ['papers', true],
        ['reminders', true],
        ['feeds', true],
        ['recap', true],
      ],
    )
    for (const plugin of plugins) {
      assert.ok(plugin.name && plugin.description)
      assert.ok(plugin.tools.every(t => t.title && t.description && t.policy === t.defaultPolicy))
    }
    // Everything runs as before, except deleting a reminder, which cannot be undone.
    const asks = plugins.flatMap(p => p.tools.filter(t => t.defaultPolicy !== 'allow').map(t => t.name))
    assert.deepEqual(asks, ['reminders_delete'])
    assert.equal(plugins[0].tools.find(t => t.name === 'papers_search').access, 'read')
    assert.equal(plugins[0].tools.find(t => t.name === 'papers_save_note').access, 'write')
    assert.equal(plugins[1].tools.find(t => t.name === 'reminders_delete').access, 'delete')

    assert.equal((await fetch(`${gw.http}/v1/plugins`)).status, 401)
  } finally {
    await gw.stop()
  }
})

test('plugins: tool policies and the switch change, validate, persist, and reach the agent', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    const put = (path, body) =>
      fetch(`${gw.http}/v1/plugins/${path}`, { method: 'PUT', headers: { ...auth(token), 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const agentView = async () => (await (await fetch(`${gw.agentHttp}/v1/agent/plugins`, { headers: auth(AGENT_TOKEN) })).json()).plugins

    // A tool policy: the answer is the updated plugin; bad input is refused.
    const changed = await put('papers/tools/papers_save_note', { policy: 'ask' })
    assert.equal(changed.status, 200)
    assert.equal((await changed.json()).tools.find(t => t.name === 'papers_save_note').policy, 'ask')
    assert.equal((await put('reminders/tools/reminders_delete', { policy: 'deny' })).status, 200)
    const invalid = await put('papers/tools/papers_search', { policy: 'sometimes' })
    assert.equal(invalid.status, 400)
    assert.equal((await invalid.json()).error, 'invalid')
    assert.equal((await put('papers/tools/papers_delete_all', { policy: 'allow' })).status, 404)
    assert.equal((await put('calendar/tools/x', { policy: 'allow' })).status, 404)
    assert.equal((await put('papers/tools/papers_search', 'not an object')).status, 400)

    // The switch.
    const off = await put('papers', { enabled: false })
    assert.equal(off.status, 200)
    assert.equal((await off.json()).enabled, false)
    assert.equal((await put('papers', { enabled: 'no' })).status, 400)
    assert.equal((await put('nothing', { enabled: false })).status, 404)
    assert.equal(
      (await fetch(`${gw.http}/v1/plugins/papers`, { method: 'PUT', body: '{"enabled":true}' })).status,
      401,
    )

    // Back to the default drops the stored row.
    assert.equal((await put('reminders/tools/reminders_delete', { policy: 'ask' })).status, 200)
    assert.deepEqual([...gw.store.pluginToolPolicies('reminders')], [])

    // The agent sees the switch and every tool's policy; a device token is not enough there.
    const agent = await agentView()
    const papers = agent.find(p => p.id === 'papers')
    assert.equal(papers.enabled, false)
    assert.equal(papers.tools.papers_save_note, 'ask')
    assert.equal(papers.tools.papers_search, 'allow')
    assert.equal(agent.find(p => p.id === 'reminders').tools.reminders_delete, 'ask')
    assert.equal((await fetch(`${gw.agentHttp}/v1/agent/plugins`, { headers: auth(token) })).status, 401)

    // Turning a plugin off keeps its tool policies, and everything survives a restart.
    await gw.stop({ keep: true })
    const again = await startGateway({ dir: gw.dataDir })
    try {
      const { plugins } = await (await fetch(`${again.http}/v1/plugins`, { headers: auth(token) })).json()
      assert.equal(plugins[0].enabled, false)
      assert.equal(plugins[0].tools.find(t => t.name === 'papers_save_note').policy, 'ask')
    } finally {
      await again.stop()
    }
  } catch (error) {
    await gw.stop().catch(() => {})
    throw error
  }
})

test("plugins: keys go to the agent's credential store, write-only, only names the plugin declares", async () => {
  const FAKE_KEY = 'test-placeholder-not-a-real-key-1234'
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    const call = (method, path, body) =>
      fetch(`${gw.http}/v1/plugins/${path}`, {
        method,
        headers: { ...auth(token), 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    const papers = async () => (await (await fetch(`${gw.http}/v1/plugins`, { headers: auth(token) })).json()).plugins.find(p => p.id === 'papers')

    // Declared keys are listed; with the agent offline there is no status, and setting one fails.
    const offline = await papers()
    assert.deepEqual(offline.keys.map(k => k.name), ['OPENALEX_API_KEY', 'SEMANTIC_SCHOLAR_API_KEY'])
    assert.ok(offline.keys.every(k => k.title && k.description && k.url?.startsWith('https://') && k.status === undefined))
    const reminders = (await (await fetch(`${gw.http}/v1/plugins`, { headers: auth(token) })).json()).plugins.find(p => p.id === 'reminders')
    assert.deepEqual(reminders.keys, [])
    assert.equal((await call('PUT', 'papers/keys/OPENALEX_API_KEY', { value: FAKE_KEY })).status, 503)

    const agent = await fakeAgent(gw, { settings: true })
    await until(() => gw.gateway.conversation.status().state === 'idle')

    // Set: relayed to the agent, answered with the plugin's info, the value never echoed or logged.
    const set = await call('PUT', 'papers/keys/OPENALEX_API_KEY', { value: `  ${FAKE_KEY}  ` })
    assert.equal(set.status, 200)
    const text = await set.text()
    assert.ok(!text.includes(FAKE_KEY), 'the value is not sent back')
    const key = JSON.parse(text).keys.find(k => k.name === 'OPENALEX_API_KEY')
    assert.deepEqual(key.status, { configured: true, source: 'store', hint: '…1234' })
    assert.equal(agent.state.credentials.OPENALEX_API_KEY, FAKE_KEY, 'trimmed, then relayed')
    assert.ok(!gw.lines.join('\n').includes(FAKE_KEY), 'the key never reaches the log')
    assert.ok(!JSON.stringify([...gw.store.pluginToolPolicies('papers')]).includes(FAKE_KEY))
    assert.equal((await papers()).keys.find(k => k.name === 'SEMANTIC_SCHOLAR_API_KEY').status.configured, false)

    // Switching the plugin or changing a tool answers the whole plugin, key states included,
    // since the client replaces its copy with the answer.
    const switched = await (await call('PUT', 'papers', { enabled: false })).json()
    assert.equal(switched.keys.find(k => k.name === 'OPENALEX_API_KEY').status?.configured, true)
    const changed = await (await call('PUT', 'papers/tools/papers_search', { policy: 'ask' })).json()
    assert.equal(changed.keys.find(k => k.name === 'OPENALEX_API_KEY').status?.hint, '…1234')
    await call('PUT', 'papers', { enabled: true })
    await call('PUT', 'papers/tools/papers_search', { policy: 'allow' })

    // Only names the plugin declares; a value is required.
    assert.equal((await call('PUT', 'papers/keys/OPENAI_API_KEY', { value: FAKE_KEY })).status, 404)
    assert.equal((await call('PUT', 'reminders/keys/OPENALEX_API_KEY', { value: FAKE_KEY })).status, 404)
    assert.equal((await call('PUT', 'papers/keys/OPENALEX_API_KEY', { value: '   ' })).status, 400)
    assert.equal(agent.state.credentials.OPENAI_API_KEY, undefined)
    assert.equal((await fetch(`${gw.http}/v1/plugins/papers/keys/OPENALEX_API_KEY`, { method: 'DELETE' })).status, 401)

    // Remove.
    const removed = await call('DELETE', 'papers/keys/OPENALEX_API_KEY')
    assert.equal(removed.status, 200)
    assert.equal((await removed.json()).keys.find(k => k.name === 'OPENALEX_API_KEY').status.configured, false)
    assert.equal(agent.state.credentials.OPENALEX_API_KEY, undefined)
    agent.close()
  } finally {
    await gw.stop()
  }
})
