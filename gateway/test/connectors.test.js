// Connectors: Google OAuth on the gateway, sealed refresh tokens, and short-lived access tokens
// for the agent. Google is faked through the injected fetch.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Connectors, GOOGLE, unseal } from '../dist/connectors.js'
import { AGENT_TOKEN, pair, startGateway } from './helpers.js'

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
    assert.deepEqual(list.connectors.map(c => [c.id, c.available, c.status]), [['gmail', false, 'disconnected']])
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
    assert.deepEqual(list.connectors.map(c => [c.id, c.available, c.status, c.account, c.outdated]), [['gmail', true, 'connected', 'me@example.com', undefined]])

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

test('the agent asks which connector covers a site before signing in there', async () => {
  const google = fakeGoogle()
  const gw = await startGateway({ connectors: store => new Connectors({ store, key: KEY, google: CLIENT, fetch: google.http }) })
  try {
    const { token } = await pair(gw)
    const headers = auth(token)
    const forSite = async site => {
      const res = await fetch(`${gw.agentHttp}/v1/agent/connectors/for-site?site=${encodeURIComponent(site)}`, { headers: auth(AGENT_TOKEN) })
      assert.equal(res.status, 200)
      return (await res.json()).connectors
    }
    assert.equal((await fetch(`${gw.agentHttp}/v1/agent/connectors/for-site?site=https://mail.google.com`)).status, 401)

    // Not connected yet: the agent learns the user could connect it.
    assert.deepEqual(await forSite('https://mail.google.com/mail/u/0/#inbox'), [
      { id: 'gmail', name: 'Gmail', match: 'service', available: true, status: 'disconnected', tools: ['gmail_search', 'gmail_read', 'gmail_draft', 'gmail_send', 'gmail_label', 'gmail_trash'] },
    ])
    // The shared Google sign-in page is only a "login" match; other sites match nothing.
    assert.equal((await forSite('https://accounts.google.com/v3/signin/identifier?continue=x'))[0].match, 'login')
    assert.deepEqual(await forSite('https://login.microsoftonline.com/'), [])
    assert.deepEqual(await forSite('https://mail.google.com.evil.example/'), [])
    assert.deepEqual(await forSite('not a url'), [])
    assert.deepEqual(await forSite(''), [])

    // Connected, with a tool turned off: that tool is left out.
    await fetch(`${gw.http}/v1/connectors/gmail/tools/gmail_trash`, { ...json({ policy: 'deny' }), headers: { ...headers, 'content-type': 'application/json' } })
    const started = await (await fetch(`${gw.http}/v1/connectors/gmail/connect`, { method: 'POST', headers })).json()
    await fetch(`${gw.http}/v1/oauth/callback?state=${new URL(started.url).searchParams.get('state')}&code=good-code`)
    const [gmail] = await forSite('https://gmail.com')
    assert.equal(gmail.status, 'connected')
    assert.ok(!gmail.tools.includes('gmail_trash'))
  } finally {
    await gw.stop()
  }
})

test('without an OAuth client a covered site reports the connector as unavailable', async () => {
  const gw = await startGateway()
  try {
    const res = await fetch(`${gw.agentHttp}/v1/agent/connectors/for-site?site=https://mail.google.com`, { headers: auth(AGENT_TOKEN) })
    assert.deepEqual((await res.json()).connectors.map(c => [c.id, c.available, c.status]), [['gmail', false, 'disconnected']])
  } finally {
    await gw.stop()
  }
})
