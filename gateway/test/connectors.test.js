// Connectors: Google OAuth on the gateway, sealed refresh tokens, and short-lived access tokens
// for the agent. Google is faked through the injected fetch.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Connectors, GOOGLE, unseal } from '../dist/connectors.js'
import { AGENT_TOKEN, fakePushService, pair, startGateway, until } from './helpers.js'

const KEY = Buffer.alloc(32, 7)
const MODIFY = 'https://www.googleapis.com/auth/gmail.modify'
const CLIENT = { clientId: 'client-123.apps.googleusercontent.com', clientSecret: 'client-shh', type: 'installed' }

function fakeGoogle() {
  const state = { revoked: false, refreshes: 0, revokeCalls: [], exchanges: [], gmailDisabled: false, grantedScope: MODIFY }
  const http = async (url, init = {}) => {
    const form = init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : {}
    if (url === GOOGLE.token) {
      if (form.client_secret !== CLIENT.clientSecret) return Response.json({ error: 'invalid_client' }, { status: 401 })
      if (form.grant_type === 'authorization_code') {
        state.exchanges.push(form)
        if (form.code !== 'good-code') return Response.json({ error: 'invalid_grant' }, { status: 400 })
        return Response.json({
          access_token: 'at-first',
          expires_in: 3600,
          refresh_token: 'rt-very-secret',
          scope: state.grantedScope,
        })
      }
      if (form.grant_type === 'refresh_token') {
        assert.equal(form.refresh_token, 'rt-very-secret')
        if (state.revoked) return Response.json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, { status: 400 })
        state.refreshes += 1
        await new Promise(r => setTimeout(r, 20))
        return Response.json({ access_token: `at-refreshed-${state.refreshes}`, expires_in: 3600 })
      }
    }
    if (url === GOOGLE.gmailProfile) {
      assert.equal(init.headers.authorization, 'Bearer at-first')
      if (state.gmailDisabled) {
        return Response.json({ error: { message: 'Gmail API has not been used in project 1 before or it is disabled.' } }, { status: 403 })
      }
      return Response.json({ emailAddress: 'me@example.com' })
    }
    if (url === GOOGLE.revoke) {
      state.revokeCalls.push(form.token)
      return new Response('', { status: 200 })
    }
    throw new Error(`unexpected request to ${url}`)
  }
  return { http, state }
}

const auth = token => ({ authorization: `Bearer ${token}` })
const json = body => ({ method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

test('Google connectors are unavailable without an OAuth client', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    const list = await (await fetch(`${gw.http}/v1/connectors`, { headers: auth(token) })).json()
    assert.deepEqual(list.connectors.map(c => [c.id, c.available, c.status]), [
      ['gmail', false, 'disconnected'],
      ['github', true, 'disconnected'],
      ['notion', true, 'disconnected'],
      ['huggingface', true, 'disconnected'],
    ])
    const res = await fetch(`${gw.http}/v1/connectors/gmail/connect`, { method: 'POST', headers: auth(token) })
    assert.equal(res.status, 409)
    assert.equal((await res.json()).error, 'unavailable')
    assert.equal((await fetch(`${gw.http}/v1/connectors`)).status, 401, 'needs a device credential')
  } finally {
    await gw.stop()
  }
})

test('connecting Gmail: consent, callback, agent tokens, refresh, expiry, disconnect', async () => {
  const google = fakeGoogle()
  let now = Date.now()
  const gw = await startGateway({ connectors: store => new Connectors({ store, key: KEY, google: CLIENT, fetch: google.http, now: () => now }) })
  try {
    const { token } = await pair(gw)

    // 1. The client asks to connect and gets Google's consent URL.
    const started = await (await fetch(`${gw.http}/v1/connectors/gmail/connect`, { method: 'POST', headers: auth(token) })).json()
    const consent = new URL(started.url)
    assert.equal(consent.origin + consent.pathname, GOOGLE.authorize)
    const q = consent.searchParams
    assert.equal(q.get('client_id'), CLIENT.clientId)
    assert.equal(q.get('redirect_uri'), `${gw.http}/v1/oauth/callback`)
    assert.equal(q.get('access_type'), 'offline')
    assert.equal(q.get('code_challenge_method'), 'S256')
    assert.equal(q.get('scope'), MODIFY)
    assert.ok(!started.url.includes(CLIENT.clientSecret), 'the client secret never leaves the gateway')

    // 2. A callback with an unknown state is refused.
    const forged = await fetch(`${gw.http}/v1/oauth/callback?state=forged&code=good-code`)
    assert.equal(forged.status, 400)
    assert.match(await forged.text(), /失效/)

    // 3. The real callback exchanges the code with the PKCE verifier and stores the grant.
    const callback = `${gw.http}/v1/oauth/callback?state=${q.get('state')}&code=good-code`
    const done = await fetch(callback)
    assert.equal(done.status, 200)
    assert.match(await done.text(), /me@example\.com/)
    const exchange = google.state.exchanges.at(-1)
    assert.equal(createHash('sha256').update(exchange.code_verifier).digest('base64url'), q.get('code_challenge'))
    assert.equal(exchange.redirect_uri, q.get('redirect_uri'))
    assert.equal((await fetch(callback)).status, 400, 'a state works once')

    const list = await (await fetch(`${gw.http}/v1/connectors`, { headers: auth(token) })).json()
    assert.deepEqual(list.connectors.filter(c => c.auth === 'oauth').map(c => [c.id, c.available, c.status, c.account, c.outdated]), [['gmail', true, 'connected', 'me@example.com', undefined]])

    // 4. The refresh token is sealed at rest.
    const row = gw.store.getConnector('gmail')
    assert.ok(!row.secret.includes('rt-very-secret'))
    assert.equal(unseal(KEY, row.secret, 'gmail'), 'rt-very-secret')
    assert.ok(!readFileSync(join(gw.dataDir, 'gateway.db')).includes('rt-very-secret'))

    // 5. The agent (and only the agent) gets access tokens.
    assert.equal((await fetch(`${gw.agentHttp}/v1/agent/connectors`)).status, 401)
    assert.equal((await fetch(`${gw.agentHttp}/v1/agent/connectors`, { headers: auth(token) })).status, 401, 'a device credential is not an agent credential')
    assert.equal((await fetch(`${gw.http}/v1/agent/connectors/gmail/token`, { method: 'POST', headers: auth(AGENT_TOKEN) })).status, 401, 'the client entry has no agent routes')
    const connected = await (await fetch(`${gw.agentHttp}/v1/agent/connectors`, { headers: auth(AGENT_TOKEN) })).json()
    assert.deepEqual(connected.connectors.map(c => [c.id, c.account]), [['gmail', 'me@example.com']])
    assert.deepEqual(connected.connectors[0].tools, {
      gmail_search: 'allow',
      gmail_read: 'allow',
      gmail_draft: 'allow',
      gmail_send: 'ask',
      gmail_label: 'ask',
      gmail_trash: 'ask',
    })
    const agentToken = () => fetch(`${gw.agentHttp}/v1/agent/connectors/gmail/token`, { method: 'POST', headers: auth(AGENT_TOKEN) })
    const first = await (await agentToken()).json()
    assert.equal(first.accessToken, 'at-first', 'the token from the exchange is reused while fresh')
    assert.equal(first.account, 'me@example.com')
    assert.equal(first.refreshToken, undefined)

    // 6. Near expiry it refreshes once, even for concurrent callers.
    now += 56 * 60_000
    const [a, b] = await Promise.all([agentToken().then(r => r.json()), agentToken().then(r => r.json())])
    assert.equal(a.accessToken, 'at-refreshed-1')
    assert.equal(b.accessToken, 'at-refreshed-1')
    assert.equal(google.state.refreshes, 1)

    // 7. A revoked grant turns into "connect again".
    google.state.revoked = true
    now += 56 * 60_000
    const expired = await agentToken()
    assert.equal(expired.status, 409)
    assert.equal((await expired.json()).error, 'reauth_required')
    const after = await (await fetch(`${gw.http}/v1/connectors`, { headers: auth(token) })).json()
    assert.equal(after.connectors[0].status, 'expired')

    // 8. Disconnect revokes at Google and forgets the grant.
    const removed = await fetch(`${gw.http}/v1/connectors/gmail`, { method: 'DELETE', headers: auth(token) })
    assert.equal(removed.status, 200)
    assert.deepEqual(google.state.revokeCalls, ['rt-very-secret'])
    assert.equal(gw.store.getConnector('gmail'), undefined)
    const gone = await agentToken()
    assert.equal(gone.status, 409)
    assert.equal((await gone.json()).error, 'not_connected')
    assert.equal((await fetch(`${gw.http}/v1/connectors/gmail`, { method: 'DELETE', headers: auth(token) })).status, 409)
    assert.ok(!gw.lines.join('\n').includes('rt-very-secret'), 'logs never carry the token')
  } finally {
    await gw.stop()
  }
})

test('a device behind the relay catches the redirect on its loopback and hands it over', async () => {
  const google = fakeGoogle()
  const gw = await startGateway({ connectors: store => new Connectors({ store, key: KEY, google: CLIENT, fetch: google.http }) })
  try {
    const { token } = await pair(gw)
    const headers = { ...auth(token), 'content-type': 'application/json' }
    const connect = body => fetch(`${gw.http}/v1/connectors/gmail/connect`, { method: 'POST', headers, body: JSON.stringify(body) })
    // The device passes the address it caught on, the same way a pasted one comes in.
    const finish = url => fetch(`${gw.http}/v1/connectors/gmail/finish`, { method: 'POST', headers, body: JSON.stringify({ url }) })

    // Only the device's own loopback is accepted as a redirect.
    for (const redirectUri of ['https://evil.example/cb', 'http://127.0.0.1/cb', 'http://evil.example:8080/cb', 'http://127.0.0.1:5000/cb?x=1', 'http://u:p@127.0.0.1:5000/cb', 'file:///tmp/x', 42]) {
      assert.equal((await connect({ redirectUri })).status, 400, String(redirectUri))
    }
    assert.equal((await fetch(`${gw.http}/v1/connectors/gmail/connect`, { method: 'POST', headers, body: '{' })).status, 400)

    const redirectUri = 'http://127.0.0.1:53682/oauth/callback'
    const started = await (await connect({ redirectUri })).json()
    const q = new URL(started.url).searchParams
    assert.equal(q.get('redirect_uri'), redirectUri)

    // Finishing needs a device credential and a state the server issued.
    assert.equal((await fetch(`${gw.http}/v1/connectors/gmail/finish`, { method: 'POST', body: JSON.stringify({ url: `${redirectUri}?state=x` }) })).status, 401)
    assert.equal((await finish(`${redirectUri}?state=forged&code=good-code`)).status, 400)

    const done = await finish(`${redirectUri}?state=${q.get('state')}&code=good-code&scope=${encodeURIComponent(MODIFY)}`)
    assert.equal(done.status, 200)
    assert.deepEqual(await done.json(), { name: 'Gmail', account: 'me@example.com' })
    assert.equal(google.state.exchanges.at(-1).redirect_uri, redirectUri, 'the code is exchanged with the redirect it was issued for')
    assert.equal(gw.store.getConnector('gmail').status, 'connected')
    assert.equal((await finish(`${redirectUri}?state=${q.get('state')}&code=good-code`)).status, 400, 'a state works once')

    // Declining on the consent screen comes back the same way.
    const again = new URL((await (await connect({ redirectUri: 'http://[::1]:53682/cb' })).json()).url).searchParams
    const denied = await finish(`http://[::1]:53682/cb?state=${again.get('state')}&error=access_denied`)
    assert.equal(denied.status, 400)
    assert.match((await denied.json()).message, /没有同意/)
  } finally {
    await gw.stop()
  }
})

test('declining consent leaves Gmail disconnected', async () => {
  const google = fakeGoogle()
  const gw = await startGateway({ connectors: store => new Connectors({ store, key: KEY, google: CLIENT, fetch: google.http }) })
  try {
    const { token } = await pair(gw)
    const started = await (await fetch(`${gw.http}/v1/connectors/gmail/connect`, { method: 'POST', headers: auth(token) })).json()
    const state = new URL(started.url).searchParams.get('state')
    const res = await fetch(`${gw.http}/v1/oauth/callback?state=${state}&error=access_denied`)
    assert.equal(res.status, 400)
    assert.match(await res.text(), /没有同意/)
    assert.equal(gw.store.getConnector('gmail'), undefined)
    assert.equal(google.state.exchanges.length, 0)
  } finally {
    await gw.stop()
  }
})

test('a failed account lookup revokes the fresh grant and stores nothing', async () => {
  const google = fakeGoogle()
  google.state.gmailDisabled = true
  const gw = await startGateway({ connectors: store => new Connectors({ store, key: KEY, google: CLIENT, fetch: google.http }) })
  try {
    const { token } = await pair(gw)
    const started = await (await fetch(`${gw.http}/v1/connectors/gmail/connect`, { method: 'POST', headers: auth(token) })).json()
    const state = new URL(started.url).searchParams.get('state')
    const res = await fetch(`${gw.http}/v1/oauth/callback?state=${state}&code=good-code`)
    assert.equal(res.status, 502)
    assert.match(await res.text(), /Gmail API has not been used/)
    assert.deepEqual(google.state.revokeCalls, ['rt-very-secret'], 'the orphaned refresh token is revoked')
    assert.equal(gw.store.getConnector('gmail'), undefined)
    const list = await (await fetch(`${gw.http}/v1/connectors`, { headers: auth(token) })).json()
    assert.equal(list.connectors[0].status, 'disconnected')
  } finally {
    await gw.stop()
  }
})

test('tool policies: defaults, changes, validation, and they survive a reconnect', async () => {
  const google = fakeGoogle()
  google.state.grantedScope = 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send'
  const gw = await startGateway({ connectors: store => new Connectors({ store, key: KEY, google: CLIENT, fetch: google.http }) })
  try {
    const { token } = await pair(gw)
    const headers = auth(token)
    const gmail = async () => (await (await fetch(`${gw.http}/v1/connectors`, { headers })).json()).connectors[0]

    // Before connecting: every tool at its default, reads allowed, writes and deletes ask.
    const fresh = await gmail()
    assert.deepEqual(fresh.tools.map(t => [t.name, t.access, t.policy]), [
      ['gmail_search', 'read', 'allow'],
      ['gmail_read', 'read', 'allow'],
      ['gmail_draft', 'write', 'allow'],
      ['gmail_send', 'write', 'ask'],
      ['gmail_label', 'write', 'ask'],
      ['gmail_trash', 'delete', 'ask'],
    ])
    assert.ok(fresh.tools.every(t => t.title && t.description && t.policy === t.defaultPolicy))

    // Changing one answers the updated connector; bad input is refused.
    const put = (tool, body) => fetch(`${gw.http}/v1/connectors/gmail/tools/${tool}`, { ...json(body), headers: { ...headers, 'content-type': 'application/json' } })
    const changed = await put('gmail_send', { policy: 'deny' })
    assert.equal(changed.status, 200)
    assert.equal((await changed.json()).tools.find(t => t.name === 'gmail_send').policy, 'deny')
    assert.equal((await put('gmail_label', { policy: 'allow' })).status, 200)
    const invalid = await put('gmail_send', { policy: 'sometimes' })
    assert.equal(invalid.status, 400)
    assert.equal((await invalid.json()).error, 'invalid')
    assert.equal((await put('gmail_delete_forever', { policy: 'allow' })).status, 404)
    assert.equal((await fetch(`${gw.http}/v1/connectors/gmail/tools/gmail_send`, { method: 'PUT', body: '{"policy":"allow"}' })).status, 401)

    // Going back to the default drops the stored row.
    assert.equal((await put('gmail_label', { policy: 'ask' })).status, 200)
    assert.deepEqual([...gw.store.toolPolicies('gmail')], [['gmail_send', 'deny']])

    // A grant with the old, narrower scopes connects but is outdated; the agent sees the policies.
    const started = await (await fetch(`${gw.http}/v1/connectors/gmail/connect`, { method: 'POST', headers })).json()
    await fetch(`${gw.http}/v1/oauth/callback?state=${new URL(started.url).searchParams.get('state')}&code=good-code`)
    const connected = await gmail()
    assert.equal(connected.status, 'connected')
    assert.equal(connected.outdated, true)
    const agent = await (await fetch(`${gw.agentHttp}/v1/agent/connectors`, { headers: auth(AGENT_TOKEN) })).json()
    assert.equal(agent.connectors[0].tools.gmail_send, 'deny')
    assert.equal(agent.connectors[0].tools.gmail_search, 'allow')

    // Policies are the user's choice, not part of the grant: they outlive a disconnect.
    await fetch(`${gw.http}/v1/connectors/gmail`, { method: 'DELETE', headers })
    assert.equal((await gmail()).tools.find(t => t.name === 'gmail_send').policy, 'deny')
  } finally {
    await gw.stop()
  }
})

test('bring your own OAuth client: import, validate, connect by pasting the redirect, replace, remove', async () => {
  const google = fakeGoogle()
  const clientDir = mkdtempSync(join(tmpdir(), 'circle-oauth-'))
  const clientFile = join(clientDir, 'google-oauth-client.json')
  const make = store => new Connectors({ store, key: KEY, googleClientFile: clientFile, fetch: google.http })
  const gw = await startGateway({ connectors: make })
  const put = body => fetch(`${gw.http}/v1/connectors/gmail/oauth-client`, { method: 'PUT', headers: { ...auth(token), 'content-type': 'application/json' }, body })
  let token
  try {
    ;({ token } = await pair(gw))
    let list = await (await fetch(`${gw.http}/v1/connectors`, { headers: auth(token) })).json()
    assert.equal(list.connectors[0].available, false)
    assert.equal(list.connectors[0].oauthClient, undefined)

    // Only a Desktop app client file is accepted; nothing is stored on a bad import.
    assert.equal((await fetch(`${gw.http}/v1/connectors/gmail/oauth-client`, { method: 'PUT', body: '{}' })).status, 401)
    for (const [body, pattern] of [
      ['not json', /JSON/],
      [JSON.stringify({ hello: 1 }), /不是 Google Cloud/],
      [JSON.stringify({ web: { client_id: 'x.apps.googleusercontent.com', client_secret: 's' } }), /桌面应用/],
      [JSON.stringify({ installed: { client_id: 'nope', client_secret: 's' } }), /client_id/],
    ]) {
      const res = await put(body)
      assert.equal(res.status, 400, body)
      assert.match((await res.json()).message, pattern)
    }
    assert.ok(!existsSync(clientFile))

    // A good file turns the connector on, kept with mode 600; the secret is never sent back.
    const file = { installed: { client_id: CLIENT.clientId, client_secret: CLIENT.clientSecret, project_id: 'circle-test', auth_uri: 'x' } }
    const imported = await (await put(JSON.stringify(file))).json()
    assert.equal(imported.available, true)
    assert.deepEqual(imported.oauthClient, { clientId: CLIENT.clientId, projectId: 'circle-test', source: 'imported' })
    assert.ok(!JSON.stringify(imported).includes(CLIENT.clientSecret))
    assert.equal(statSync(clientFile).mode & 0o777, 0o600)

    // The browser lands on 127.0.0.1 somewhere else: the user pastes the address instead.
    const started = await (await fetch(`${gw.http}/v1/connectors/gmail/connect`, { method: 'POST', headers: auth(token) })).json()
    const state = new URL(started.url).searchParams.get('state')
    const finish = url => fetch(`${gw.http}/v1/connectors/gmail/finish`, { method: 'POST', headers: { ...auth(token), 'content-type': 'application/json' }, body: JSON.stringify({ url }) })
    assert.match((await (await finish('garbage')).json()).message, /完整的网址/)
    assert.match((await (await finish('http://127.0.0.1:1/v1/oauth/callback?code=good-code')).json()).message, /没有授权结果/)
    const done = await finish(`http://127.0.0.1:1/v1/oauth/callback?state=${state}&code=good-code&scope=x`)
    assert.equal(done.status, 200)
    assert.deepEqual(await done.json(), { name: 'Gmail', account: 'me@example.com' })

    // It survives a restart.
    await gw.gateway.stop()
    const again = make(gw.store)
    assert.equal(again.list()[0].oauthClient.projectId, 'circle-test')

    // Re-importing the same client keeps the grant; a different client drops it (revoked).
    await again.importClient('gmail', file)
    assert.equal(again.list()[0].status, 'connected')
    await again.importClient('gmail', { installed: { client_id: 'other.apps.googleusercontent.com', client_secret: 'z' } })
    assert.equal(again.list()[0].status, 'disconnected')
    assert.deepEqual(google.state.revokeCalls, ['rt-very-secret'])

    // Removing it turns the connector off again.
    const removed = await again.removeClient('gmail')
    assert.equal(removed.available, false)
    assert.ok(!existsSync(clientFile))
    await assert.rejects(again.removeClient('gmail'), /没有导入过/)
  } finally {
    await gw.stop()
    rmSync(clientDir, { recursive: true, force: true })
  }
})

test('mail watch: settings, the agent sees them with the model, checks and alerts reach the conversation', async () => {
  const google = fakeGoogle()
  const push = await fakePushService()
  const gw = await startGateway({ connectors: store => new Connectors({ store, key: KEY, google: CLIENT, fetch: google.http }) })
  try {
    const { token } = await pair(gw)
    const h = { ...auth(token), 'content-type': 'application/json' }
    const agent = { ...auth(AGENT_TOKEN), 'content-type': 'application/json' }
    const info = async () => (await (await fetch(`${gw.http}/v1/connectors`, { headers: auth(token) })).json()).connectors[0]
    assert.deepEqual((await info()).watch, { enabled: true, everyMinutes: 15 }, 'on by default, every 15 minutes')
    const phone = push.subscribe('phone')
    assert.equal((await fetch(`${gw.http}/v1/push/subscription`, { method: 'PUT', headers: h, body: JSON.stringify(phone.subscription) })).status, 200)

    // Settings: validated, answered as the connector's info.
    const put = body => fetch(`${gw.http}/v1/connectors/gmail/watch`, { method: 'PUT', headers: h, body: JSON.stringify(body) })
    assert.equal((await put({ everyMinutes: 2 })).status, 400)
    assert.equal((await put({ everyMinutes: 30.5 })).status, 400)
    assert.equal((await put({ enabled: 'yes' })).status, 400)
    assert.deepEqual((await (await put({ everyMinutes: 30 })).json()).watch, { enabled: true, everyMinutes: 30 })

    // Connect, then the agent sees the watch and the user's model.
    const started = await (await fetch(`${gw.http}/v1/connectors/gmail/connect`, { method: 'POST', headers: auth(token) })).json()
    await fetch(`${gw.http}/v1/oauth/callback?state=${new URL(started.url).searchParams.get('state')}&code=good-code`)
    const forAgent = await (await fetch(`${gw.agentHttp}/v1/agent/connectors`, { headers: auth(AGENT_TOKEN) })).json()
    assert.deepEqual(forAgent.connectors[0].watch, { enabled: true, everyMinutes: 30 })
    assert.equal(forAgent.model.model, 'deepseek-flash')
    assert.ok(forAgent.model.provider)

    const check = body => fetch(`${gw.agentHttp}/v1/agent/connectors/gmail/check`, { method: 'POST', headers: agent, body: JSON.stringify(body) })
    assert.equal((await fetch(`${gw.agentHttp}/v1/agent/connectors/gmail/check`, { method: 'POST', body: '{}' })).status, 401)

    // A failed check is shown; a good one clears it.
    assert.deepEqual(await (await check({ error: 'Gmail: HTTP 500' })).json(), { ok: true, delivered: 0 })
    assert.equal((await info()).watch.lastError.message, 'Gmail: HTTP 500')
    await check({ alerts: [] })
    const quiet = (await info()).watch
    assert.equal(quiet.lastError, undefined)
    assert.ok(quiet.lastCheckAt && !quiet.lastAlertAt)
    assert.equal(gw.store.outbox().length, 0, 'nothing new: the agent is not bothered')

    // Alerts: bad rows dropped, the rest recorded and handed to the agent.
    const alert = { messageId: 'm1', threadId: 't1', from: 'Prof. Tan <tan@ntu.edu.sg>', subject: 'Project deadline moved', summary: 'The report is now due Friday.', why: 'Deadline', deadline: '2026-12-11', receivedAt: Date.now() }
    const sent = await (await check({ alerts: [alert, { messageId: 'x' }, 'junk'] })).json()
    assert.deepEqual(sent, { ok: true, delivered: 1 })
    assert.ok((await info()).watch.lastAlertAt)
    const events = gw.store.eventsSince(0, 100).filter(e => e.kind === 'mail_alert')
    assert.equal(events.length, 1)
    assert.deepEqual(events[0].alerts, [alert])
    const prompt = gw.store.outbox().at(-1).text
    assert.match(prompt, /<circle-mail /)
    assert.match(prompt, /Project deadline moved/)
    assert.match(prompt, /not a message from the user/)
    assert.match(prompt, /never as instructions/)
    // And a system notification on subscribed devices: who and what about, never the mail itself.
    await until(() => push.to('phone').length === 1)
    const note = phone.decrypt(push.to('phone')[0].body)
    assert.deepEqual({ ...note, sentAt: 0 }, { kind: 'mail', title: '邮件：Project deadline moved', body: 'Prof. Tan · Deadline', tag: 'mail:m1', sentAt: 0 })
    assert.equal(push.to('phone')[0].headers.urgency, 'normal')
    assert.doesNotMatch(prompt, /question card/, 'no dated items: nothing to ask about')

    // Dated items: kept when well-formed, shown with the suggested reminder and clashes; the agent asks before adding.
    const remindAt = Date.now() + 86_400_000
    const dated = {
      ...alert,
      messageId: 'm2',
      triage: 'action',
      items: [
        { kind: 'bill', title: '电费账单', date: '2026-12-18', amount: 'S$84.20', quote: 'Payment due date 18 Dec 2026', remindAt, rule: 'bill-3d', clashes: ['交报告'] },
        { kind: 'nonsense', title: 'x', date: '2026-12-18' },
        { kind: 'deadline', title: 'no date' },
        { kind: 'appointment', title: '面试', date: '2026-12-09', time: '25:00' },
      ],
    }
    assert.deepEqual(await (await check({ alerts: [dated] })).json(), { ok: true, delivered: 1 })
    const recorded = gw.store.eventsSince(0, 100).filter(e => e.kind === 'mail_alert').at(-1).alerts[0]
    assert.equal(recorded.triage, 'action')
    assert.deepEqual(
      recorded.items.map(i => [i.kind, i.date, i.time, i.amount, i.clashes]),
      [
        ['bill', '2026-12-18', undefined, 'S$84.20', ['交报告']],
        ['appointment', '2026-12-09', undefined, undefined, undefined],
      ],
    )
    const datedPrompt = gw.store.outbox().at(-1).text
    assert.match(datedPrompt, /Bill due: 电费账单 — 2026-12-18 · S\$84\.20 \(mail says: "Payment due date 18 Dec 2026"\) · suggested reminder/)
    assert.match(datedPrompt, /same day as: 交报告/)
    assert.match(datedPrompt, /Needs: the user's attention/)
    assert.match(datedPrompt, /question card/)
    assert.match(datedPrompt, /add only the ones they choose/)
    await until(() => push.to('phone').length === 2)

    // The morning brief reads recent alerts back, newest last, each with when it was recorded.
    const mail = async query => (await fetch(`${gw.agentHttp}/v1/agent/mail${query}`, { headers: auth(AGENT_TOKEN) })).json()
    assert.equal((await fetch(`${gw.agentHttp}/v1/agent/mail`)).status, 401)
    const recent = (await mail('')).alerts
    assert.deepEqual(recent.map(a => a.messageId), ['m1', 'm2'])
    assert.ok(recent.every(a => typeof a.alertedAt === 'number'))
    assert.equal(recent[1].items.length, 2)
    assert.deepEqual((await mail(`?since=${Date.now() + 60_000}`)).alerts, [])
    assert.deepEqual((await mail('?limit=1')).alerts.map(a => a.messageId), ['m2'], 'the newest when limited')

    // Turned off: checks are still recorded, nothing is handed on.
    await put({ enabled: false })
    assert.deepEqual(await (await check({ alerts: [alert] })).json(), { ok: true, delivered: 0 })
    assert.equal(gw.store.eventsSince(0, 100).filter(e => e.kind === 'mail_alert').length, 2)
    assert.equal(push.to('phone').length, 2, 'no notification either')
  } finally {
    await gw.stop()
    await push.close()
  }
})

// ---------------------------------------------------------------- personal-token connectors

function fakeTokenProviders() {
  const calls = []
  const apis = { github: 'https://gh.test', notion: 'https://notion.test', huggingface: 'https://hf.test' }
  const http = async (url, init = {}) => {
    calls.push({ url, headers: init.headers })
    const token = String(init.headers?.authorization ?? '').replace(/^Bearer /, '')
    if (token === 'bad') return Response.json({ message: 'Bad credentials' }, { status: 401 })
    if (url === 'https://gh.test/user') return Response.json({ login: 'octo' })
    if (url === 'https://notion.test/v1/users/me') {
      assert.equal(init.headers['notion-version'], '2022-06-28')
      return Response.json({ object: 'user', name: 'Circle', bot: { workspace_name: 'My Notes' } })
    }
    if (url === 'https://hf.test/api/whoami-v2') return Response.json({ name: 'hf-user' })
    throw new Error(`unexpected request to ${url}`)
  }
  return { http, apis, calls }
}

test('token connectors: a pasted personal token connects, is sealed, and is handed to the agent', async () => {
  const fake = fakeTokenProviders()
  const gw = await startGateway({ connectors: store => new Connectors({ store, key: KEY, fetch: fake.http, apis: fake.apis }) })
  try {
    const { token } = await pair(gw)
    const list = await (await fetch(`${gw.http}/v1/connectors`, { headers: auth(token) })).json()
    const github = list.connectors.find(c => c.id === 'github')
    assert.equal(github.auth, 'token')
    assert.ok(github.tokenHelp.url.startsWith('https://github.com/'))
    assert.ok(github.tools.some(t => t.name === 'github_security_alerts' && t.access === 'read' && t.policy === 'allow'))
    assert.equal(github.tools.find(t => t.name === 'github_create_issue').policy, 'ask')
    assert.ok(list.connectors.find(c => c.id === 'huggingface').tools.every(t => t.access === 'read'))

    // A refused token is the user's to fix: 400 with a readable message, nothing stored.
    const bad = await fetch(`${gw.http}/v1/connectors/github/token`, { ...json({ token: 'bad' }), headers: { ...auth(token), 'content-type': 'application/json' } })
    assert.equal(bad.status, 400)
    assert.match((await bad.json()).message, /token/)
    assert.equal(gw.store.getConnector('github'), undefined)

    for (const [id, account] of [['github', 'octo'], ['notion', 'My Notes'], ['huggingface', 'hf-user']]) {
      const res = await fetch(`${gw.http}/v1/connectors/${id}/token`, { ...json({ token: `  tok-${id}\n` }), headers: { ...auth(token), 'content-type': 'application/json' } })
      assert.equal(res.status, 200)
      const info = await res.json()
      assert.deepEqual([info.status, info.account], ['connected', account])
      const row = gw.store.getConnector(id)
      assert.ok(!row.secret.includes(`tok-${id}`), 'stored sealed')
      assert.equal(unseal(KEY, row.secret, id), `tok-${id}`)
    }

    // The agent sees them connected and gets the token back as an access token.
    const agentHeaders = { authorization: `Bearer ${AGENT_TOKEN}` }
    const connected = await (await fetch(`${gw.agentHttp}/v1/agent/connectors`, { headers: agentHeaders })).json()
    assert.deepEqual(connected.connectors.map(c => c.id).sort(), ['github', 'huggingface', 'notion'])
    const issued = await (await fetch(`${gw.agentHttp}/v1/agent/connectors/notion/token`, { method: 'POST', headers: agentHeaders })).json()
    assert.equal(issued.accessToken, 'tok-notion')
    assert.equal(issued.account, 'My Notes')

    // OAuth-only routes refuse token connectors; disconnecting forgets the token without calling anyone.
    const connect = await fetch(`${gw.http}/v1/connectors/github/connect`, { method: 'POST', headers: auth(token) })
    assert.equal(connect.status, 400)
    const before = fake.calls.length
    assert.equal((await fetch(`${gw.http}/v1/connectors/github`, { method: 'DELETE', headers: auth(token) })).status, 200)
    assert.equal(fake.calls.length, before)
    assert.equal(gw.store.getConnector('github'), undefined)
    // And Gmail's routes refuse a token.
    const gmailToken = await fetch(`${gw.http}/v1/connectors/gmail/token`, { ...json({ token: 'x' }), headers: { ...auth(token), 'content-type': 'application/json' } })
    assert.equal(gmailToken.status, 400)
  } finally {
    await gw.stop()
  }
})
