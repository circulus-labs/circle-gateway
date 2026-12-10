// Model settings: config.json import (keys handed to the agent, then removed from the file),
// changes from devices (checked against the agent's catalog, revision-guarded, applied by
// restarting the runtime once idle), custom endpoints, provider keys relayed but never kept,
// rollback when the agent refuses a model, and agents that predate settings.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectClient, fakeAgent, pair, startGateway, until } from './helpers.js'

const SECRET = 'sk-test-secret-0123456789abcd'

async function api(gw, token, method, path, body) {
  const res = await fetch(`${gw.http}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  return { status: res.status, body: await res.json() }
}

const lastInit = agent => agent.state.inits.at(-1)

test('config.json seeds the settings, hands its keys to the agent, then loses them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'circle-gw-'))
  const configFile = join(dir, 'config.json')
  writeFileSync(configFile, JSON.stringify({
    model: 'openai/gpt-6-luna',
    reasoning: 'low',
    providers: { ollama: { name: 'Ollama', baseURL: 'http://host.docker.internal:11434/v1/', models: ['qwen3:8b'], requiresKey: false } },
    credentials: { OPENAI_API_KEY: SECRET },
  }))
  let gw = await startGateway({ dir, configFile })
  try {
    assert.equal(gw.gateway.settings.get().model, 'openai/gpt-6-luna')
    const agent = await fakeAgent(gw, { settings: true })
    await until(() => gw.gateway.conversation.status().state === 'idle')
    assert.equal(agent.state.credentials.OPENAI_API_KEY, SECRET)
    assert.deepEqual(agent.state.settings, { ollama: { displayName: 'Ollama', api: 'openai-completions', baseURL: 'http://host.docker.internal:11434/v1', models: [{ id: 'qwen3:8b' }] } })
    assert.deepEqual(lastInit(agent), { cwd: '/workspace', provider: 'openai', model: 'gpt-6-luna', reasoningEffort: 'low', approvalRequests: true, capabilities: { userQuestions: true } })
    await until(() => !('credentials' in JSON.parse(readFileSync(configFile, 'utf8'))))
    assert.equal(JSON.parse(readFileSync(configFile, 'utf8')).model, 'openai/gpt-6-luna')
    assert.ok(!gw.lines.join('\n').includes(SECRET), 'the key never reaches the log')

    // A device changes the model; a restart with the same file keeps the device's choice.
    const { token } = await pair(gw)
    const changed = await api(gw, token, 'PATCH', '/v1/settings', { revision: gw.gateway.settings.get().revision, model: 'openai/gpt-6.1-terra', reasoning: 'high' })
    assert.equal(changed.status, 200)
    agent.close()
    await gw.stop({ keep: true })
    gw = await startGateway({ dir, configFile })
    assert.equal(gw.gateway.settings.get().model, 'openai/gpt-6.1-terra')

    // Editing the file imports it again.
    writeFileSync(configFile, JSON.stringify({ model: 'deepseek/deepseek-flash' }))
    await gw.stop({ keep: true })
    gw = await startGateway({ dir, configFile })
    assert.equal(gw.gateway.settings.get().model, 'deepseek/deepseek-flash')
    assert.equal(gw.gateway.settings.get().reasoning, 'high', 'fields the file leaves out stay')
    assert.ok(!readFileSync(join(dir, 'gateway.db')).includes(Buffer.from(SECRET)), 'the database never holds the key')
  } finally {
    await gw.stop()
  }
})

test('keys from config.json are handed over once, even when the agent connects while they are queued', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'circle-gw-'))
  const configFile = join(dir, 'config.json')
  writeFileSync(configFile, JSON.stringify({ credentials: { OPENAI_API_KEY: SECRET, DEEPSEEK_API_KEY: SECRET } }))
  const gw = await startGateway({ dir, configFile })
  try {
    const agent = await fakeAgent(gw, { settings: true })
    const sets = []
    agent.ws.on('message', data => {
      const frame = JSON.parse(data.toString())
      if (frame.method === 'circle/credentials.set') sets.push(frame.params.name)
    })
    // Queue them again right as the agent connects, as a second start path would.
    gw.gateway.conversation.queueCredentials({ OPENAI_API_KEY: SECRET, DEEPSEEK_API_KEY: SECRET }, () => {})
    await until(() => gw.gateway.conversation.status().state === 'idle')
    await until(() => !('credentials' in JSON.parse(readFileSync(configFile, 'utf8'))))
    assert.deepEqual(sets.sort(), ['DEEPSEEK_API_KEY', 'OPENAI_API_KEY'])
  } finally {
    await gw.stop()
  }
})

test('a broken config.json is reported and changes nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'circle-gw-'))
  const configFile = join(dir, 'config.json')
  writeFileSync(configFile, JSON.stringify({ model: 'openai/gpt-6-luna', providers: { openai: { baseURL: 'http://x', models: ['a'] } } }))
  const gw = await startGateway({ dir, configFile })
  try {
    assert.equal(gw.gateway.settings.get().model, 'deepseek/deepseek-flash')
    assert.ok(gw.lines.some(l => /built-in provider/.test(l)))
  } finally {
    await gw.stop()
  }
})

test('a device changes the model: checked against the catalog, revision-guarded, applied by a runtime restart', async () => {
  const gw = await startGateway()
  try {
    const agent = await fakeAgent(gw, { settings: true })
    const { token } = await pair(gw)
    const c = await connectClient(gw, token)
    await until(() => gw.gateway.conversation.status().state === 'idle')
    const before = await api(gw, token, 'GET', '/v1/settings')
    assert.equal(before.status, 200)
    assert.equal(before.body.model, 'deepseek/deepseek-flash')
    assert.deepEqual(before.body.agent, { connected: true, supported: true })
    assert.deepEqual(before.body.credentials, { OPENAI_API_KEY: { configured: false }, DEEPSEEK_API_KEY: { configured: false } })

    const unknown = await api(gw, token, 'PATCH', '/v1/settings', { revision: before.body.revision, model: 'openai/gpt-9' })
    assert.equal(unknown.status, 400)
    assert.match(unknown.body.message, /no model "gpt-9"/)
    const effort = await api(gw, token, 'PATCH', '/v1/settings', { revision: before.body.revision, model: 'openai/gpt-6.1-terra', reasoning: 'off' })
    assert.equal(effort.status, 400)
    assert.match(effort.body.message, /takes reasoning low, high/)

    const restarts = agent.state.runtime
    const ok = await api(gw, token, 'PATCH', '/v1/settings', { revision: before.body.revision, model: 'openai/gpt-6-luna', reasoning: 'low' })
    assert.equal(ok.status, 200)
    assert.equal(ok.body.revision, before.body.revision + 1)
    const pushed = await c.next(f => f.type === 'settings')
    assert.equal(pushed.settings.model, 'openai/gpt-6-luna')
    await until(() => agent.state.runtime === restarts + 1 && lastInit(agent)?.model === 'gpt-6-luna' && gw.gateway.conversation.status().state === 'idle')
    assert.equal(lastInit(agent).reasoningEffort, 'low')
    assert.equal(gw.gateway.conversation.status().model, 'openai/gpt-6-luna')

    // A second device still holding the old revision cannot overwrite it.
    const stale = await api(gw, token, 'PATCH', '/v1/settings', { revision: before.body.revision, model: 'deepseek/deepseek-flash' })
    assert.equal(stale.status, 409)
    assert.equal(stale.body.settings.model, 'openai/gpt-6-luna')

    // Back to the model's default effort.
    const cleared = await api(gw, token, 'PATCH', '/v1/settings', { revision: ok.body.revision, reasoning: null })
    assert.equal(cleared.body.reasoning, undefined)
    await until(() => lastInit(agent)?.reasoningEffort === undefined && gw.gateway.conversation.status().state === 'idle')
    c.close()
  } finally {
    await gw.stop()
  }
})

test('a change during a turn waits until the agent is idle', async () => {
  const gw = await startGateway()
  try {
    const agent = await fakeAgent(gw, { settings: true })
    const { token } = await pair(gw)
    const c = await connectClient(gw, token)
    await until(() => gw.gateway.conversation.status().state === 'idle')
    c.send({ type: 'user_message', id: 'u1', text: 'hang' })
    await until(() => gw.gateway.conversation.status().state === 'running')
    const restarts = agent.state.runtime
    const { body } = await api(gw, token, 'GET', '/v1/settings')
    assert.equal((await api(gw, token, 'PATCH', '/v1/settings', { revision: body.revision, model: 'openai/gpt-6-luna' })).status, 200)
    await new Promise(r => setTimeout(r, 100))
    assert.equal(agent.state.runtime, restarts, 'no restart in the middle of a turn')
    agent.notify('session.status', { sessionId: 'main', status: 'idle' })
    await until(() => lastInit(agent)?.model === 'gpt-6-luna')
    c.close()
  } finally {
    await gw.stop()
  }
})

test('custom endpoints go to the agent and become models; their keys and others are relayed, never kept', async () => {
  const gw = await startGateway()
  try {
    const agent = await fakeAgent(gw, { settings: true })
    const { token } = await pair(gw)
    await until(() => gw.gateway.conversation.status().state === 'idle')
    let { body } = await api(gw, token, 'GET', '/v1/settings')

    const reserved = await api(gw, token, 'PATCH', '/v1/settings', { revision: body.revision, providers: { openai: { baseURL: 'http://x/v1', models: ['m'] } } })
    assert.equal(reserved.status, 400)
    const badUrl = await api(gw, token, 'PATCH', '/v1/settings', { revision: body.revision, providers: { proxy: { baseURL: 'https://user:pw@x/v1', models: ['m'] } } })
    assert.equal(badUrl.status, 400)

    const added = await api(gw, token, 'PATCH', '/v1/settings', {
      revision: body.revision,
      providers: { 'my-proxy': { name: 'My proxy', api: 'openai-responses', baseURL: 'https://proxy.example/v1', models: ['gpt-6-luna', 'qwen3'] } },
      model: 'my-proxy/qwen3',
    })
    assert.equal(added.status, 200)
    await until(() => agent.state.settings?.['my-proxy'] && lastInit(agent)?.provider === 'my-proxy' && gw.gateway.conversation.status().state === 'idle')
    assert.equal(agent.state.settings['my-proxy'].key, 'CUSTOM_MY_PROXY_API_KEY')
    assert.equal(lastInit(agent).model, 'qwen3')
    assert.equal(agent.state.applies, 1)

    const models = await api(gw, token, 'GET', '/v1/models')
    assert.equal(models.body.complete, true)
    assert.deepEqual(models.body.providers.map(p => [p.id, p.custom, p.keyName]), [['openai', false, 'OPENAI_API_KEY'], ['deepseek', false, 'DEEPSEEK_API_KEY'], ['my-proxy', true, 'CUSTOM_MY_PROXY_API_KEY']])

    // Keys: relayed to the agent, answered as status only.
    const put = await api(gw, token, 'PUT', '/v1/settings/credentials/CUSTOM_MY_PROXY_API_KEY', { value: SECRET })
    assert.equal(put.status, 200)
    assert.deepEqual(put.body, { configured: true, source: 'store', hint: '…abcd' })
    assert.equal(agent.state.credentials.CUSTOM_MY_PROXY_API_KEY, SECRET)
    assert.equal((await api(gw, token, 'PUT', '/v1/settings/credentials/OPENAI_API_KEY', { value: SECRET })).status, 200)
    ;({ body } = await api(gw, token, 'GET', '/v1/settings'))
    assert.equal(body.credentials.OPENAI_API_KEY.configured, true)
    assert.ok(!JSON.stringify(body).includes(SECRET))
    assert.equal((await api(gw, token, 'PUT', '/v1/settings/credentials/SOME_OTHER_KEY', { value: SECRET })).status, 404)
    assert.equal((await api(gw, token, 'PUT', '/v1/settings/credentials/OPENAI_API_KEY', { value: ' ' })).status, 400)
    assert.deepEqual((await api(gw, token, 'DELETE', '/v1/settings/credentials/OPENAI_API_KEY')).body, { configured: false })
    assert.ok(!gw.lines.join('\n').includes(SECRET))
    assert.ok(!readFileSync(join(gw.dataDir, 'gateway.db')).includes(Buffer.from(SECRET)))

    // Removing the endpoint while it is the model is refused; switching away first works.
    const removing = await api(gw, token, 'PATCH', '/v1/settings', { revision: body.revision, providers: { 'my-proxy': null } })
    assert.equal(removing.status, 400)
    const removed = await api(gw, token, 'PATCH', '/v1/settings', { revision: body.revision, model: 'openai/gpt-6-luna', providers: { 'my-proxy': null } })
    assert.equal(removed.status, 200)
    await until(() => agent.state.settings && !agent.state.settings['my-proxy'] && lastInit(agent)?.model === 'gpt-6-luna')

    agent.close()
    await until(() => gw.gateway.conversation.status().state === 'offline')
    assert.equal((await api(gw, token, 'PUT', '/v1/settings/credentials/OPENAI_API_KEY', { value: SECRET })).status, 503)
  } finally {
    await gw.stop()
  }
})

test('built-in providers take the user\'s endpoint, retry policy and model list; 获取可用模型 asks the agent', async () => {
  const gw = await startGateway()
  try {
    const agent = await fakeAgent(gw, { settings: true })
    const { token } = await pair(gw)
    await until(() => gw.gateway.conversation.status().state === 'idle')
    let { body } = await api(gw, token, 'GET', '/v1/settings')

    // Only built-in providers take overrides; custom endpoints change through providers.
    assert.equal((await api(gw, token, 'PATCH', '/v1/settings', { revision: body.revision, overrides: { ollama: { retry: 'always' } } })).status, 400)
    assert.equal((await api(gw, token, 'PATCH', '/v1/settings', { revision: body.revision, overrides: { openai: { retry: 'sometimes' } } })).status, 400)

    const changed = await api(gw, token, 'PATCH', '/v1/settings', {
      revision: body.revision,
      overrides: {
        openai: { baseURL: 'https://proxy.example/v1/', retry: 'always', models: [{ id: 'gpt-6-luna', name: 'Luna' }, { id: 'gpt-7-preview', contextWindow: 200000 }] },
        deepseek: { retry: 'normal' },
      },
    })
    assert.equal(changed.status, 200)
    assert.deepEqual(changed.body.overrides.openai.baseURL, 'https://proxy.example/v1')
    await until(() => agent.state.overrides?.openai && gw.gateway.conversation.status().state === 'idle')
    assert.deepEqual(Object.keys(agent.state.overrides).sort(), ['deepseek-official', 'openai'], 'keyed by dsh route')

    // The model list replaces the catalog's, keeping its metadata for models it knows.
    const models = await api(gw, token, 'GET', '/v1/models')
    const openai = models.body.providers.find(p => p.id === 'openai')
    assert.equal(openai.overridden, true)
    assert.equal(openai.baseURL, 'https://api.openai.com/v1', 'the built-in endpoint, for the placeholder')
    assert.deepEqual(openai.models.map(m => [m.id, m.name, m.efforts ?? null, m.contextWindow ?? null]), [['gpt-6-luna', 'Luna', ['off', 'low', 'medium', 'high'], null], ['gpt-7-preview', 'gpt-7-preview', null, 200000]])

    // Models are checked against the changed list: a dropped one is refused, a listed new one takes any effort.
    ;({ body } = await api(gw, token, 'GET', '/v1/settings'))
    assert.equal((await api(gw, token, 'PATCH', '/v1/settings', { revision: body.revision, model: 'openai/gpt-6.1-terra' })).status, 400)
    assert.equal((await api(gw, token, 'PATCH', '/v1/settings', { revision: body.revision, model: 'openai/gpt-7-preview', reasoning: 'max' })).status, 200)
    await until(() => lastInit(agent)?.model === 'gpt-7-preview' && gw.gateway.conversation.status().state === 'idle')

    // An empty override is the built-in provider again.
    ;({ body } = await api(gw, token, 'GET', '/v1/settings'))
    const reset = await api(gw, token, 'PATCH', '/v1/settings', { revision: body.revision, model: 'deepseek/deepseek-flash', reasoning: null, overrides: { openai: null, deepseek: {} } })
    assert.equal(reset.status, 200)
    assert.equal(reset.body.overrides, undefined)

    // 获取可用模型: a built-in provider on its own endpoint answers from the catalog, without the agent.
    const own = await api(gw, token, 'POST', '/v1/models/discover', { provider: 'openai' })
    assert.deepEqual(own.body.models.map(m => m.id), ['gpt-6-luna', 'gpt-6.1-terra'])
    assert.equal(agent.state.discovered, undefined)
    // Another endpoint is asked by the agent, with the draft's key (never logged) or the stored one.
    const asked = await api(gw, token, 'POST', '/v1/models/discover', { provider: 'openai', baseURL: 'https://proxy.example/v1', key: SECRET })
    assert.deepEqual(asked.body.models, [{ id: 'listed-a' }, { id: 'listed-b', contextWindow: 32000 }])
    assert.deepEqual(agent.state.discovered, { api: 'openai-responses', baseURL: 'https://proxy.example/v1', keyName: 'OPENAI_API_KEY', withKey: true })
    await api(gw, token, 'POST', '/v1/models/discover', { api: 'anthropic-messages', baseURL: 'http://host.docker.internal:8080/v1' })
    assert.deepEqual(agent.state.discovered, { api: 'anthropic-messages', baseURL: 'http://host.docker.internal:8080/v1', withKey: false })
    assert.equal((await api(gw, token, 'POST', '/v1/models/discover', { baseURL: 'http://unreachable.example/v1' })).status, 502)
    assert.equal((await api(gw, token, 'POST', '/v1/models/discover', {})).status, 400)
    assert.equal((await api(gw, token, 'POST', '/v1/models/discover', { baseURL: 'http://x/v1', key: 'has space' })).status, 400)
    assert.ok(!gw.lines.join('\n').includes(SECRET))
  } finally {
    await gw.stop()
  }
})

test('a model the agent refuses rolls back to the last one that worked', async () => {
  const gw = await startGateway()
  try {
    const agent = await fakeAgent(gw, { settings: true, rejectModels: ['gpt-6.1-terra'] })
    const { token } = await pair(gw)
    const c = await connectClient(gw, token)
    await until(() => gw.gateway.conversation.status().state === 'idle')
    const { body } = await api(gw, token, 'GET', '/v1/settings')
    assert.equal((await api(gw, token, 'PATCH', '/v1/settings', { revision: body.revision, model: 'openai/gpt-6.1-terra', reasoning: 'low' })).status, 200)
    const notice = await c.event('notice', e => e.code === 'model_rejected')
    assert.equal(notice.data.model, 'openai/gpt-6.1-terra')
    await until(() => gw.gateway.conversation.status().state === 'idle')
    const after = await api(gw, token, 'GET', '/v1/settings')
    assert.equal(after.body.model, 'deepseek/deepseek-flash')
    assert.equal(after.body.reasoning, undefined)
    assert.match(after.body.lastError, /UNKNOWN_MODEL/)
    assert.equal(lastInit(agent).model, 'deepseek-flash')
    c.close()
  } finally {
    await gw.stop()
  }
})

test('a runtime another model initialized is restarted for the configured one', async () => {
  const gw = await startGateway()
  try {
    const agent = await fakeAgent(gw, { settings: true })
    // As if the gateway had restarted after the model changed: the runtime runs the old one.
    agent.state.initializedWith = JSON.stringify({ cwd: '/workspace', provider: 'openai', model: 'gpt-4o', approvalRequests: true, capabilities: { userQuestions: true } })
    await until(() => gw.gateway.conversation.status().state === 'idle')
    assert.equal(agent.state.runtime, 2)
    assert.equal(lastInit(agent).model, 'deepseek-flash')
  } finally {
    await gw.stop()
  }
})

test('agents that predate settings keep working; settings report them as unsupported', async () => {
  const gw = await startGateway()
  try {
    const agent = await fakeAgent(gw)
    const { token } = await pair(gw)
    await until(() => gw.gateway.conversation.status().state === 'idle')
    const { body } = await api(gw, token, 'GET', '/v1/settings')
    assert.deepEqual(body.agent, { connected: true, supported: false })
    assert.equal(body.credentials, undefined)
    assert.equal((await api(gw, token, 'PUT', '/v1/settings/credentials/OPENAI_API_KEY', { value: SECRET })).status, 501)
    const models = await api(gw, token, 'GET', '/v1/models')
    assert.equal(models.body.complete, false)
    // The model can still change (the catalog is unknown, so dsh has the last word).
    assert.equal((await api(gw, token, 'PATCH', '/v1/settings', { revision: body.revision, model: 'openai/gpt-6-luna' })).status, 200)
    await until(() => lastInit(agent)?.model === 'gpt-6-luna')
  } finally {
    await gw.stop()
  }
})

test('when to compact the conversation: one of the fixed points, sent to the agent, null for the default', async () => {
  const gw = await startGateway()
  try {
    const agent = await fakeAgent(gw, { settings: true })
    const { token } = await pair(gw)
    await until(() => gw.gateway.conversation.status().state === 'idle')
    let { body } = await api(gw, token, 'GET', '/v1/settings')
    assert.equal(body.compactAt, undefined)

    assert.equal((await api(gw, token, 'PATCH', '/v1/settings', { revision: body.revision, compactAt: 123 })).status, 400)
    const set = await api(gw, token, 'PATCH', '/v1/settings', { revision: body.revision, compactAt: 400000 })
    assert.equal(set.status, 200)
    assert.equal(set.body.compactAt, 400000)
    await until(() => agent.state.compaction?.thresholdTokens === 400000 && gw.gateway.conversation.status().state === 'idle')
    const applies = agent.state.applies

    // The same value again changes nothing.
    ;({ body } = await api(gw, token, 'GET', '/v1/settings'))
    await api(gw, token, 'PATCH', '/v1/settings', { revision: body.revision, compactAt: 400000 })
    assert.equal(agent.state.applies, applies)

    const reset = await api(gw, token, 'PATCH', '/v1/settings', { revision: body.revision, compactAt: null })
    assert.equal(reset.status, 200)
    assert.equal(reset.body.compactAt, undefined)
    await until(() => agent.state.applies === applies + 1 && agent.state.compaction === undefined)
  } finally {
    await gw.stop()
  }
})

test('custom providers saved with plain-string model lists come back as model entries', async () => {
  const gw = await startGateway()
  try {
    gw.store.setMeta('model_settings', JSON.stringify({ revision: 3, model: 'qwen/qwen-plus', providers: { qwen: { name: 'Qwen', api: 'openai-completions', baseURL: 'https://dashscope.example/v1', models: ['qwen-plus', 'qwen-max'], requiresKey: true } } }))
    const { token } = await pair(gw)
    const { status, body } = await api(gw, token, 'GET', '/v1/settings')
    assert.equal(status, 200)
    assert.deepEqual(body.providers.qwen.models, [{ id: 'qwen-plus' }, { id: 'qwen-max' }])
  } finally {
    await gw.stop()
  }
})
