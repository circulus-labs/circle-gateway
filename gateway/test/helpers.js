// Test helpers: a gateway on random ports with a fresh database, a fake agent that dials in
// and answers like dsh (behind agent-host), and a small client.
import { mkdtempSync, rmSync } from 'node:fs'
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

/** `connectors`: optional factory `store => Connectors` (the default has no OAuth client). */
export async function startGateway({ dir, connectors } = {}) {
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
    ...(connectors ? { connectors: connectors(store) } : {}),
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
 */
export async function fakeAgent(gw, { token = AGENT_TOKEN, hello } = {}) {
  const ws = new WebSocket(gw.agentWs, { headers: { authorization: `Bearer ${token}` } })
  const { inbox, next } = inboxOf(ws)
  const state = { initialized: 0, resumed: 0, queries: [], blocks: [], saved: [], answers: [], runtime: 1 }
  let nextReq = 1
  const send = frame => ws.send(JSON.stringify({ jsonrpc: '2.0', ...frame }))
  const notify = (method, params) => send({ method, params })
  const event = (type, data) => notify('session.event', { sessionId: 'main', event: { type, seq: 0, time: Date.now(), data } })
  const say = text => event('assistant/message', { turn: 1, step: 1, message: { id: 'm', role: 'assistant', content: [{ type: 'text', text }] }, stream: [] })

  const ask = (method, params, id = `${method}-${nextReq++}`) => {
    send({ id, method, params })
    return next(f => f.id === id && f.method === undefined, 5000).then(f => f.result)
  }

  ws.on('message', async data => {
    const frame = JSON.parse(data.toString())
    if (frame.method === undefined) return
    const reply = result => send({ id: frame.id, result })
    switch (frame.method) {
      case 'initialize':
        state.initialized += 1
        return reply({ serverInfo: { name: 'deepseek-harness-sdk-runtime', version: 'fake' } })
      case 'session/resume':
        state.resumed += 1
        return send({ id: frame.id, error: { code: -32602, message: 'session not found' } })
      case 'session/query': {
        const text = frame.params.contentBlocks.find(b => b.type === 'text')?.text ?? ''
        state.queries.push(text)
        state.blocks.push(frame.params.contentBlocks)
        reply({ kind: 'prompt', messageId: `msg-${state.queries.length}` })
        notify('session.status', { sessionId: 'main', status: 'running' })
        if (text === 'ask') {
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
      case 'circle/runtime.restart':
        reply({})
        state.runtime += 1
        notify('circle/runtime.exited', { code: 0, signal: null, requested: true })
        setTimeout(() => notify('circle/runtime.started', { restarts: state.runtime - 1 }), 20)
        return
      default:
        return send({ id: frame.id, error: { code: -32601, message: `no ${frame.method}` } })
    }
  })
  const opened = new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  const closed = new Promise(resolve => ws.once('close', code => resolve(code)))
  await opened.catch(() => {})
  if (hello) notify('circle/agent.hello', { protocol: 1, host: { version: 'fake' }, runtime: { state: 'running', initialized: hello.initialized, restarts: 0 } })
  return { ws, state, inbox, next, send, notify, ask, opened, closed, close: () => ws.close() }
}
