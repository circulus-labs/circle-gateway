// Settings → 上下文: the context modules reach the agent with the settings, the agent's report and
// USER.md go through the gateway.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { connectClient, fakeAgent, pair, startGateway, until } from './helpers.js'

async function api(gw, token, method, path, body) {
  const res = await fetch(`${gw.http}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  return { status: res.status, body: await res.json() }
}

test('context settings: validated, sent to the agent (which restarts), cleared with null', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    const agent = await fakeAgent(gw, { settings: true })
    await until(() => gw.gateway.conversation.status().state === 'idle')
    const revision = gw.gateway.settings.get().revision
    const bad = await api(gw, token, 'PATCH', '/v1/settings', { revision, context: { toolResults: { turnBudgetTokens: -1 } } })
    assert.equal(bad.status, 400)
    const context = { persona: '你是我的助手小圆。', sections: { 'circle-gmail:guide': false }, tools: { disabled: ['workflow'] }, toolResults: { turnBudgetTokens: 20000 } }
    const ok = await api(gw, token, 'PATCH', '/v1/settings', { revision, context })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.deepEqual(ok.body.context, context)
    await until(() => agent.state.context?.persona === '你是我的助手小圆。')
    assert.deepEqual(agent.state.context, context)
    const applies = agent.state.applies
    const cleared = await api(gw, token, 'PATCH', '/v1/settings', { revision: ok.body.revision, context: null })
    assert.equal('context' in cleared.body, false)
    await until(() => agent.state.applies === applies + 1)
    assert.equal(agent.state.context, undefined)
  } finally {
    await gw.stop()
  }
})

test('context report and memory over the gateway', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    const agent = await fakeAgent(gw, { settings: true })
    await until(() => gw.gateway.conversation.status().state === 'idle')
    const empty = await api(gw, token, 'GET', '/v1/context')
    assert.equal(empty.status, 200)
    assert.equal(empty.body.measured, false)
    agent.state.contextReport = {
      at: '2026-12-10T00:00:00Z',
      sections: [{ name: 'deployment:persona-prefix', tokens: 300, enabled: true }, { name: 'circle-gmail:guide', tokens: 600, enabled: false }],
      tools: [{ name: 'workflow', tokens: 819 }],
      hiddenTools: [],
      lastRequest: { promptTokens: 20000, cachedTokens: 15000, outputTokens: 100 },
      toolResults: { onSurface: 4200 },
    }
    const report = await api(gw, token, 'GET', '/v1/context')
    assert.equal(report.body.measured, true)
    assert.equal(report.body.sections[1].enabled, false)
    assert.equal(report.body.lastRequest.promptTokens, 20000)
    assert.equal(report.body.toolOutputChars, 4200)

    assert.deepEqual((await api(gw, token, 'GET', '/v1/context/memory')).body, { text: '' })
    const saved = await api(gw, token, 'PUT', '/v1/context/memory', { text: '## 关于我\n- NTU 学生\n' })
    assert.equal(saved.status, 200)
    assert.equal(agent.state.memory, '## 关于我\n- NTU 学生\n')
    assert.equal((await api(gw, token, 'PUT', '/v1/context/memory', { text: 5 })).status, 400)
  } finally {
    await gw.stop()
  }
})

test('/compact: sends dsh\'s command, not a user message; refused while offline', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    assert.equal((await api(gw, token, 'POST', '/v1/conversation/compact')).status, 503)
    const agent = await fakeAgent(gw, { settings: true })
    await until(() => gw.gateway.conversation.status().state === 'idle')
    const c = await connectClient(gw, token)
    const res = await api(gw, token, 'POST', '/v1/conversation/compact')
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.deepEqual(agent.state.queries, ['/compact'])
    // While dsh compacts, clients see it in the agent status; it goes away when it ends.
    const during = await c.next(f => f.type === 'agent' && f.agent.compacting)
    assert.equal(during.agent.compacting.trigger, 'manual')
    await c.next(f => f.type === 'agent' && !f.agent.compacting)
    await until(() => gw.gateway.store.lastEventOfKind('compacted') !== undefined)
    // The event comes after dsh answered the query; it is still marked as the user's.
    assert.equal(gw.gateway.store.lastEventOfKind('compacted').trigger, 'manual')
    assert.equal(gw.gateway.store.lastEventOfKind('user_message'), undefined)
  } finally {
    await gw.stop()
  }
})
