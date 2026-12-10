// Test helpers: a gateway on random ports with a fresh database, a fake agent that dials in
// and answers like dsh (behind agent-host), and a small client.
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { Gateway } from '../dist/gateway.js'
import { Store } from '../dist/store.js'

export const AGENT_TOKEN = 'test-agent-credential'

export async function until(check, timeoutMs = 5000) {
  const start = Date.now()
  while (!(await check())) {
    if (Date.now() - start > timeoutMs) throw new Error('condition not met in time')
    await new Promise(r => setTimeout(r, 10))
  }
}

/**
 * `connectors`: optional factory `store => Connectors` (the default has no OAuth client).
 * `configFile`: a config.json to import on start.
 */
export async function startGateway({ dir, connectors, configFile, browserAdminSocket, e2e, feedWelcome = false, push = { allowHttp: true } } = {}) {
  const dataDir = dir ?? mkdtempSync(join(tmpdir(), 'circle-gw-'))
  const store = new Store(join(dataDir, 'gateway.db'))
  const lines = []
  const gateway = new Gateway({
    store,
    agentToken: AGENT_TOKEN,
    model: 'deepseek/deepseek-flash',
    cwd: '/workspace',
    sessionId: 'main',
    client: { host: '127.0.0.1', port: 0 },
    agent: { host: '127.0.0.1', port: 0 },
    version: 'test',
    keepaliveMs: 0,
    feedWelcome,
    push,
    ...(connectors ? { connectors: connectors(store) } : {}),
    ...(configFile ? { configFile } : {}),
    ...(browserAdminSocket ? { browserAdminSocket } : {}),
    ...(e2e ? { e2e } : {}),
    log: line => lines.push(line),
  })
  const urls = await gateway.start()
  return {
    gateway,
    store,
    dataDir,
    lines,
    http: urls.client,
    agentHttp: urls.agent,
    clientWs: urls.client.replace('http', 'ws') + '/v1/client',
    agentWs: urls.agent.replace('http', 'ws') + '/v1/agent',
    async stop({ keep = false } = {}) {
      await gateway.stop()
      store.close()
      if (!keep) rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

/**
 * A push service on loopback (Web Push, RFC 8030): keeps every message it is sent and answers
 * `status(path)` (201 by default). `subscribe(name)` makes a browser's side of a subscription:
 * the JSON a device registers, and `decrypt(body)` to read what the gateway sent it.
 */
export async function fakePushService() {
  const received = []
  const service = {
    received,
    status: () => 201,
    url: '',
    subscribe(name) {
      const ua = createECDH('prime256v1')
      ua.generateKeys()
      const auth = randomBytes(16)
      return {
        subscription: { endpoint: `${service.url}/push/${name}`, expirationTime: null, keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } },
        decrypt: body => JSON.parse(decryptPush(body, ua, auth).toString()),
      }
    },
    /** The messages sent to `name`'s endpoint so far. */
    to: name => received.filter(m => m.path === `/push/${name}`),
    close: () => new Promise(resolve => server.close(() => resolve())),
  }
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      received.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks) })
      res.writeHead(service.status(req.url)).end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  service.url = `http://127.0.0.1:${server.address().port}`
  return service
}

/** RFC 8291, the browser's side: one aes128gcm record for the subscription's key and secret. */
export function decryptPush(body, ua, auth) {
  const salt = body.subarray(0, 16)
  const idLength = body[20]
  const asPublic = body.subarray(21, 21 + idLength)
  const ikm = Buffer.from(hkdfSync('sha256', ua.computeSecret(asPublic), auth, Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPublic]), 32))
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16))
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12))
  const record = body.subarray(21 + idLength)
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce)
  decipher.setAuthTag(record.subarray(record.length - 16))
  const plain = Buffer.concat([decipher.update(record.subarray(0, record.length - 16)), decipher.final()])
  if (plain.at(-1) !== 2) throw new Error('not a last record')
  return plain.subarray(0, -1)
}

/** Pairs a device with a fresh setup code; returns its token. */
export async function pair(gw, name = 'test device') {
  const setupCode = gw.store.createSetupCode(60_000)
  const res = await fetch(`${gw.http}/v1/pair`, { method: 'POST', body: JSON.stringify({ setupCode, deviceName: name }) })
  if (res.status !== 200) throw new Error(`pair failed: ${res.status}`)
  return res.json()
}

/** A frame inbox with `next(match)`. */
function inboxOf(ws) {
  const inbox = []
  const waiters = []
  ws.on('message', data => {
    const frame = JSON.parse(data.toString())
    inbox.push(frame)
    for (const w of [...waiters]) if (w.match(frame)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(frame) }
  })
  const next = (match, timeoutMs = 5000) => {
    const found = inbox.find(match)
    if (found) { inbox.splice(inbox.indexOf(found), 1); return Promise.resolve(found) }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout; inbox ${JSON.stringify(inbox).slice(0, 2000)}`)), timeoutMs)
      waiters.push({ match, resolve: f => { clearTimeout(timer); inbox.splice(inbox.indexOf(f), 1); resolve(f) } })
    })
  }
  return { inbox, next }
}

export async function connectClient(gw, token, { since, subprotocol = false } = {}) {
  const ws = subprotocol
    ? new WebSocket(gw.clientWs, ['circle.v1', `circle.auth.${token}`])
    : new WebSocket(gw.clientWs, { headers: { authorization: `Bearer ${token}` } })
  const { inbox, next } = inboxOf(ws)
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  ws.send(JSON.stringify({ type: 'hello', since: since ?? null }))
  const ready = await next(f => f.type === 'ready')
  const send = frame => ws.send(JSON.stringify(frame))
  const event = (kind, extra = () => true, timeoutMs) => next(f => f.type === 'event' && f.event.kind === kind && extra(f.event), timeoutMs).then(f => f.event)
  const closed = new Promise(resolve => ws.once('close', code => resolve(code)))
  return { ws, inbox, next, ready, send, event, closed, close: () => ws.close() }
}

/**
 * Plays agent-host + dsh: answers initialize (cached per "runtime"), session/resume,
 * session/query (echo; "ask" and "approve" trigger a card), circle/runtime.restart.
 * `hello` sends agent-host's `circle/agent.hello` first, with `runtime.initialized` as given.
 * `settings` plays an agent-host that takes circle/settings.* (credentials kept in
 * `state.credentials`, endpoints in `state.settings`) with `catalog` as its model catalog;
 * `rejectModels` lists models whose initialize fails like dsh's UNKNOWN_MODEL.
 */
export const CATALOG = {
  source: 'test',
  providers: [
    { id: 'openai', name: 'OpenAI', key: 'OPENAI_API_KEY', baseURL: 'https://api.openai.com/v1', api: 'openai-responses', models: [{ id: 'gpt-6-luna', name: 'GPT-6 Luna', reasoning: true, efforts: ['off', 'low', 'medium', 'high'] }, { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', reasoning: true, efforts: ['low', 'high'] }] },
    { id: 'deepseek-official', name: 'DeepSeek', key: 'DEEPSEEK_API_KEY', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] },
  ],
}

export async function fakeAgent(gw, { token = AGENT_TOKEN, hello, settings = false, catalog = CATALOG, rejectModels = [], extensions = false, compactMs = 30 } = {}) {
  const ws = new WebSocket(gw.agentWs, { headers: { authorization: `Bearer ${token}` } })
  const { inbox, next } = inboxOf(ws)
  const state = { initialized: 0, resumed: 0, queries: [], blocks: [], saved: [], answers: [], runtime: 1, inits: [], settings: null, settingsHash: null, credentials: {}, applies: 0, initializedWith: null, extensions: [] }
  let nextReq = 1
  const send = frame => ws.send(JSON.stringify({ jsonrpc: '2.0', ...frame }))
  const notify = (method, params) => send({ method, params })
  const event = (type, data) => notify('session.event', { sessionId: 'main', event: { type, seq: 0, time: Date.now(), data } })
  // Each call: 1000 prompt tokens, 900 of them read from cache, 20 written.
  const usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900, cacheWriteTokens: 0, totalTokens: 1020 }
  const say = text => event('assistant/message', { turn: 1, step: 1, message: { id: 'm', role: 'assistant', content: [{ type: 'text', text }] }, stream: [], usage })

  const ask = (method, params, id = `${method}-${nextReq++}`) => {
    send({ id, method, params })
    return next(f => f.id === id && f.method === undefined, 5000).then(f => f.result)
  }

  ws.on('message', async data => {
    const frame = JSON.parse(data.toString())
    if (frame.method === undefined) return
    const reply = result => send({ id: frame.id, result })
    switch (frame.method) {
      case 'initialize': {
        const key = JSON.stringify(frame.params)
        state.inits.push(frame.params)
        if (rejectModels.includes(frame.params.model)) return send({ id: frame.id, error: { code: -32602, message: `UNKNOWN_MODEL: ${frame.params.model}` } })
        // Like agent-host: one initialize per runtime process.
        if (state.initializedWith !== null && state.initializedWith !== key) return send({ id: frame.id, error: { code: -32002, message: 'runtime is already initialized with different parameters' } })
        state.initializedWith = key
        state.initialized += 1
        return reply({ serverInfo: { name: 'deepseek-harness-sdk-runtime', version: 'fake' } })
      }
      case 'session/resume':
        state.resumed += 1
        return send({ id: frame.id, error: { code: -32602, message: 'session not found' } })
      case 'session/query': {
        const text = frame.params.contentBlocks.find(b => b.type === 'text')?.text ?? ''
        state.queries.push(text)
        state.blocks.push(frame.params.contentBlocks)
        reply({ kind: 'prompt', messageId: `msg-${state.queries.length}` })
        notify('session.status', { sessionId: 'main', status: 'running' })
        if (text === '/compact') {
          // Like dsh-command-compact: older history becomes one summary, no assistant message.
          // dsh has answered the query by now and compacts in the background.
          state.compacts = (state.compacts ?? 0) + 1
          const id = `c${state.compacts}`
          // compaction/start comes at once; the summary when the model has written it.
          setTimeout(() => event('compaction/start', { compactionId: id }), 5)
          setTimeout(() => {
            event('compaction/summary', { compactionId: id, summary: 'earlier talk', shadowedSeqs: [1, 2, 3], shadowedTokenCount: 4200 })
            event('compaction/end', { compactionId: id })
            notify('session.status', { sessionId: 'main', status: 'idle' })
          }, compactMs)
          return
        } else if (text === 'long') {
          // A turn long enough that the agent compacts on its own on the way.
          event('compaction/summary', { compactionId: 'auto', summary: 'x', shadowedSeqs: [1], shadowedTokenCount: 900 })
          say('done after compacting')
        } else if (text === 'ask') {
          const answer = await ask('user-question/ask', { requestId: 'r1', sessionId: 'main', questions: [{ id: 'q', question: 'Which time?', options: [{ label: '15:30' }, { label: '16:00' }] }] })
          state.answers.push(answer)
          say(`you picked ${JSON.stringify(answer)}`)
        } else if (text === 'approve') {
          event('tool/call', { turn: 1, step: 1, callId: 'c2', name: 'bash', arguments: '{"command":"curl example.com"}' })
          const answer = await ask('approval/request', { sessionId: 'main', toolName: 'bash', callId: 'c2', reason: 'needs network' })
          state.answers.push(answer)
          say(`approval ${answer.outcome}`)
        } else if (text === 'hang') {
          return // stays running until restarted
        } else if (text === 'delegate' || text.includes('<circle-task')) {
          // Like dsh-tool-subagent: the call returns at once, the child runs in its own session and
          // its end is a notification; the parent then reports in a new turn.
          const child = `child-${state.queries.length}`
          event('tool/call', { turn: 1, step: 1, callId: `d${state.queries.length}`, name: 'subagent', arguments: JSON.stringify({ description: 'Look up the weather', prompt: 'Find the forecast' }) })
          notify('subagent.started', { parentSessionId: 'main', childSessionId: child })
          event('tool/result', { turn: 1, step: 1, message: { id: 't', role: 'tool', toolCallId: `d${state.queries.length}`, content: [{ type: 'text', text: `started subagent ${child}` }] } })
          say('Started it in the background.')
          event('turn/end', { turn: 1, reason: { kind: 'completed' } })
          notify('session.status', { sessionId: 'main', status: 'idle' })
          // The child's own tool call: not shown, but remembered for its approval cards.
          notify('session.event', { sessionId: child, event: { type: 'tool/call', seq: 0, time: Date.now(), data: { turn: 1, step: 1, callId: `${child}-c`, name: 'web_fetch', arguments: '{"url":"https://weather.example"}' } } })
          for (const prompt of [3000, 5000]) notify('session.event', { sessionId: child, event: { type: 'assistant/message', seq: 0, time: Date.now(), data: { turn: 1, step: 1, message: { id: 'cm', role: 'assistant', content: [] }, usage: { inputTokens: prompt - 2000, outputTokens: 50, cacheReadTokens: 2000 } } } })
          await new Promise(r => setTimeout(r, state.delegateMs ?? 50))
          notify('subagent.finished', { provider: 'spawn', agentId: child, parentSessionId: 'main', childSessionId: child, status: 'ok', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Sunny, 31°C.' }] })
          notify('session.status', { sessionId: 'main', status: 'running' })
          say('The forecast is sunny, 31°C.')
          event('turn/end', { turn: 2, reason: { kind: 'completed' } })
          notify('session.status', { sessionId: 'main', status: 'idle' })
          return
        } else {
          event('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{"path":"a"}' })
          event('tool/result', { turn: 1, step: 1, message: { id: 't', role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'file a' }] } })
          say(`echo: ${text}`)
        }
        event('turn/end', { turn: 1, reason: { kind: 'completed' } })
        notify('session.status', { sessionId: 'main', status: 'idle' })
        return
      }
      case 'circle/attachment.save': {
        const { id, name, data } = frame.params
        state.saved.push({ id, name, bytes: Buffer.from(data, 'base64') })
        return reply({ path: `/workspace/attachments/${id}/${name}` })
      }
      case 'circle/settings.status':
        if (!settings) break
        return reply({ features: ['settings', 'credentials', 'models'], hash: state.settingsHash })
      case 'circle/settings.apply': {
        if (!settings) break
        const changed = frame.params.hash !== state.settingsHash
        state.settingsHash = frame.params.hash
        state.settings = frame.params.providers
        state.compaction = frame.params.compaction
        state.context = frame.params.context
        state.overrides = frame.params.overrides
        if (changed) state.applies += 1
        reply({ changed, restarting: changed })
        if (changed) restart()
        return
      }
      case 'circle/credentials.set':
        if (!settings) break
        state.credentials[frame.params.name] = frame.params.value
        return reply({ configured: true, source: 'store', hint: `…${frame.params.value.slice(-4)}` })
      case 'circle/credentials.unset':
        if (!settings) break
        delete state.credentials[frame.params.name]
        return reply({ configured: false })
      case 'circle/credentials.status': {
        if (!settings) break
        const out = {}
        for (const name of frame.params.names) out[name] = state.credentials[name] ? { configured: true, source: 'store', hint: `…${state.credentials[name].slice(-4)}` } : { configured: false }
        return reply({ credentials: out })
      }
      case 'circle/models.list':
        if (!settings) break
        return reply(catalog)
      case 'circle/models.discover': {
        if (!settings) break
        // Echoes what it was asked, minus the key (whether one came is all a test needs).
        const { key, ...asked } = frame.params
        state.discovered = { ...asked, withKey: key !== undefined }
        if (String(asked.baseURL).includes('unreachable')) return send({ id: frame.id, error: { code: -32000, message: 'could not reach the endpoint' } })
        return reply({ models: [{ id: 'listed-a' }, { id: 'listed-b', contextWindow: 32000 }] })
      }
      case 'circle/runtime.restart':
        reply({})
        restart()
        return
      case 'circle/context.report':
        if (!settings) break
        return reply(state.contextReport ?? null)
      case 'circle/context.memory.get':
        if (!settings) break
        return reply({ text: state.memory ?? '' })
      case 'circle/context.memory.set':
        if (!settings) break
        state.memory = frame.params.text
        return reply({ text: frame.params.text })
      case 'circle/extensions.list':
        if (!extensions) break
        return reply({ extensions: state.extensions })
      case 'circle/extensions.install': {
        if (!extensions) break
        const { kind, source, spec } = frame.params
        if (spec.includes('missing')) return send({ id: frame.id, error: { code: -32003, message: `npm has no package ${spec}` } })
        const id = spec.replace(/^@/, '').replace(/[/@#].*$/, '').replace(/[^\w.-]/g, '-')
        const ext = { id, kind, source, spec, packageName: spec, name: spec, enabled: true, installedAt: Date.now() }
        state.extensions = [...state.extensions.filter(e => e.id !== id), ext]
        return reply({ extension: ext })
      }
      case 'circle/extensions.set': {
        if (!extensions) break
        const ext = state.extensions.find(e => e.id === frame.params.id)
        if (!ext) return send({ id: frame.id, error: { code: -32004, message: 'no such package' } })
        ext.enabled = frame.params.enabled
        return reply({ extension: ext })
      }
      case 'circle/extensions.remove':
        if (!extensions) break
        if (!state.extensions.some(e => e.id === frame.params.id)) return send({ id: frame.id, error: { code: -32004, message: 'no such package' } })
        state.extensions = state.extensions.filter(e => e.id !== frame.params.id)
        return reply({ ok: true })
    }
    return send({ id: frame.id, error: { code: -32601, message: `no ${frame.method}` } })
  })
  function restart() {
        state.initializedWith = null
        state.runtime += 1
        notify('circle/runtime.exited', { code: 0, signal: null, requested: true })
        setTimeout(() => notify('circle/runtime.started', { restarts: state.runtime - 1 }), 20)
  }
  const opened = new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  const closed = new Promise(resolve => ws.once('close', code => resolve(code)))
  await opened.catch(() => {})
  if (hello) notify('circle/agent.hello', { protocol: 1, host: { version: 'fake' }, runtime: { state: 'running', initialized: hello.initialized, restarts: 0 } })
  return { ws, state, inbox, next, send, notify, ask, opened, closed, close: () => ws.close() }
}
