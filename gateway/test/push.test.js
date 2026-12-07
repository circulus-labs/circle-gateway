// Web Push: devices register their browser's push subscription; due reminders and mail alerts are
// sent to every subscription, encrypted (RFC 8291) and signed (VAPID, RFC 8292); subscriptions the
// push service no longer knows are dropped.
import assert from 'node:assert/strict'
import { createPublicKey, verify } from 'node:crypto'
import { test } from 'node:test'
import { encryptPayload, fromBase64Url } from '../dist/push.js'
import { fakePushService, pair, startGateway, until } from './helpers.js'

const call = (base, token) => async (method, path, body) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  return { status: res.status, body: await res.json() }
}

/** Checks a message's VAPID header against the server's public key; returns the JWT's claims. */
function checkVapid(message, publicKey) {
  const match = /^vapid t=([\w-]+\.[\w-]+\.[\w-]+), k=([\w-]+)$/.exec(message.headers.authorization)
  assert.ok(match, `a VAPID authorization header: ${message.headers.authorization}`)
  assert.equal(match[2], publicKey)
  const [header, claims, signature] = match[1].split('.')
  const point = fromBase64Url(publicKey)
  const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') }, format: 'jwk' })
  assert.ok(verify('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }, fromBase64Url(signature)), 'signed with the VAPID key')
  assert.deepEqual(JSON.parse(fromBase64Url(header)), { typ: 'JWT', alg: 'ES256' })
  return JSON.parse(fromBase64Url(claims))
}

test('encryption matches RFC 8291 section 5', () => {
  const body = encryptPayload(
    Buffer.from('When I grow up, I want to be a watermelon'),
    fromBase64Url('BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'),
    fromBase64Url('BTBZMqHH6r4Tts7J_aSIgg'),
    fromBase64Url('DGv6ra1nlYgDCS1FRnbzlw'),
    fromBase64Url('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'),
  )
  assert.equal(
    body.toString('base64url'),
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
  )
})

test('a device subscribes, sees its subscription, unsubscribes; a revoked device loses it', async () => {
  const service = await fakePushService()
  const gw = await startGateway()
  try {
    const info = await (await fetch(`${gw.http}/v1/info`)).json()
    assert.ok(info.features.includes('push'))
    assert.equal((await fetch(`${gw.http}/v1/push`)).status, 401, 'needs a device credential')

    const phone = await pair(gw, 'phone')
    const laptop = await pair(gw, 'laptop')
    const user = call(gw.http, phone.token)

    const first = await user('GET', '/v1/push')
    assert.equal(first.status, 200)
    assert.equal(fromBase64Url(first.body.publicKey).length, 65, 'an uncompressed P-256 point')
    assert.equal(first.body.subscription, undefined)
    assert.equal((await call(gw.http, laptop.token)('GET', '/v1/push')).body.publicKey, first.body.publicKey, 'one key per server')

    // Bad subscriptions are refused.
    const { subscription } = service.subscribe('phone')
    for (const bad of [
      'nope',
      { endpoint: 'ftp://push.example/x', keys: subscription.keys },
      { endpoint: 'not a url', keys: subscription.keys },
      { endpoint: subscription.endpoint },
      { endpoint: subscription.endpoint, keys: { p256dh: 'AAAA', auth: subscription.keys.auth } },
      { endpoint: subscription.endpoint, keys: { p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString('base64url'), auth: subscription.keys.auth } },
      { endpoint: subscription.endpoint, keys: { p256dh: subscription.keys.p256dh, auth: 'AAAA' } },
    ]) {
      const res = await user('PUT', '/v1/push/subscription', bad)
      assert.equal(res.status, 400, JSON.stringify(bad))
      assert.equal(res.body.error, 'invalid')
    }

    const subscribed = await user('PUT', '/v1/push/subscription', subscription)
    assert.equal(subscribed.status, 200)
    assert.equal(subscribed.body.subscription.endpoint, subscription.endpoint)
    assert.equal((await user('GET', '/v1/push')).body.subscription.endpoint, subscription.endpoint)
    assert.equal((await call(gw.http, laptop.token)('GET', '/v1/push')).body.subscription, undefined, 'per device')

    // The same browser registered again by another device moves there.
    await call(gw.http, laptop.token)('PUT', '/v1/push/subscription', subscription)
    assert.equal((await user('GET', '/v1/push')).body.subscription, undefined)
    assert.equal(gw.store.listPushSubscriptions().length, 1)

    // Unsubscribing is idempotent.
    assert.equal((await call(gw.http, laptop.token)('DELETE', '/v1/push/subscription')).body.subscription, undefined)
    assert.equal((await call(gw.http, laptop.token)('DELETE', '/v1/push/subscription')).status, 200)
    assert.equal(gw.store.listPushSubscriptions().length, 0)

    // A revoked device's subscription goes with it.
    await user('PUT', '/v1/push/subscription', subscription)
    assert.equal((await call(gw.http, laptop.token)('DELETE', `/v1/devices/${phone.deviceId}`)).status, 200)
    assert.equal(gw.store.getPushSubscription(phone.deviceId), undefined)

    // The key pair stays with the data across restarts, and never shows in the log.
    const key = first.body.publicKey
    await gw.gateway.stop()
    const again = await startGateway({ dir: gw.dataDir })
    try {
      assert.equal((await call(again.http, laptop.token)('GET', '/v1/push')).body.publicKey, key)
    } finally {
      await again.stop({ keep: true })
    }
    assert.ok(!gw.lines.some(l => /PRIVATE KEY|\/push\/phone/.test(l)), gw.lines.join('\n'))
  } finally {
    await gw.stop()
    await service.close()
  }
})

test('a due reminder is pushed to every subscribed device; tasks and runs by hand are not', async () => {
  const service = await fakePushService()
  const gw = await startGateway()
  try {
    const phone = await pair(gw, 'phone')
    const laptop = await pair(gw, 'laptop')
    const quiet = await pair(gw, 'no notifications')
    const a = service.subscribe('phone')
    const b = service.subscribe('laptop')
    await call(gw.http, phone.token)('PUT', '/v1/push/subscription', a.subscription)
    await call(gw.http, laptop.token)('PUT', '/v1/push/subscription', b.subscription)
    const user = call(gw.http, quiet.token)
    const { publicKey } = (await user('GET', '/v1/push')).body

    // A scheduled task (the agent's work) and one run by hand send nothing.
    const task = await user('POST', '/v1/reminders', { title: 'Digest', task: 'Summarise the news', dueAt: Date.now() + 150 })
    await until(() => gw.store.getReminder(task.body.id).firedAt)
    await user('POST', `/v1/reminders/${(await user('POST', '/v1/reminders', { title: 'Later', task: 'x', dueAt: Date.now() + 3_600_000 })).body.id}/run`)

    const before = Date.now()
    const due = await user('POST', '/v1/reminders', { title: '交论文', notes: '\n  Unit 2 report\nsecond line', dueAt: Date.now() + 200 })
    await until(() => service.to('phone').length === 1 && service.to('laptop').length === 1)
    assert.equal(service.received.length, 2, 'only the reminder was pushed')

    const message = service.to('phone')[0]
    assert.equal(message.headers['content-encoding'], 'aes128gcm')
    assert.equal(message.headers['content-type'], 'application/octet-stream')
    assert.equal(message.headers.urgency, 'high')
    assert.ok(Number(message.headers.ttl) > 0)
    const claims = checkVapid(message, publicKey)
    assert.equal(claims.aud, service.url, 'the push service origin')
    assert.match(claims.sub, /^(mailto:|https:)/)
    assert.ok(claims.exp > before / 1000 && claims.exp <= Date.now() / 1000 + 24 * 3600)

    const payload = a.decrypt(message.body)
    assert.deepEqual({ ...payload, sentAt: undefined }, { kind: 'reminder', title: '提醒：交论文', body: 'Unit 2 report', tag: `reminder:${due.body.id}`, sentAt: undefined })
    assert.deepEqual(b.decrypt(service.to('laptop')[0].body).tag, payload.tag, 'the same message, encrypted for each device')
  } finally {
    await gw.stop()
    await service.close()
  }
})

test('subscriptions the push service no longer knows (404, 410) are dropped; other failures are kept', async () => {
  const service = await fakePushService()
  service.status = path => (path === '/push/gone' ? 410 : path === '/push/unknown' ? 404 : path === '/push/busy' ? 429 : 201)
  const gw = await startGateway()
  try {
    const devices = {}
    for (const name of ['gone', 'unknown', 'busy', 'fine']) {
      devices[name] = await pair(gw, name)
      await call(gw.http, devices[name].token)('PUT', '/v1/push/subscription', service.subscribe(name).subscription)
    }
    assert.equal(gw.store.listPushSubscriptions().length, 4)

    await call(gw.http, devices.fine.token)('POST', '/v1/reminders', { title: 'Stand up', dueAt: Date.now() + 100 })
    await until(() => service.received.length === 4)
    await until(() => gw.store.listPushSubscriptions().length === 2)
    assert.deepEqual(gw.store.listPushSubscriptions().map(s => s.deviceId).sort(), [devices.busy.deviceId, devices.fine.deviceId].sort())
    assert.ok(gw.lines.some(l => l.includes('answered 429')))

    // The settings' test notification says what happened.
    const test = await call(gw.http, devices.fine.token)('POST', '/v1/push/test')
    assert.equal(test.status, 200)
    assert.equal(service.to('fine').length, 2)
    assert.equal((await call(gw.http, devices.busy.token)('POST', '/v1/push/test')).status, 502)
    assert.equal((await call(gw.http, devices.gone.token)('POST', '/v1/push/test')).status, 404, 'no subscription any more')
    service.status = () => 410
    const lost = await call(gw.http, devices.fine.token)('POST', '/v1/push/test')
    assert.equal(lost.status, 404)
    assert.equal(lost.body.error, 'not_subscribed')
    assert.equal(gw.store.getPushSubscription(devices.fine.deviceId), undefined)
  } finally {
    await gw.stop()
    await service.close()
  }
})

test('a push service that cannot be reached does not stop the reminder', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    const service = await fakePushService()
    await call(gw.http, token)('PUT', '/v1/push/subscription', service.subscribe('x').subscription)
    await service.close()
    const due = await call(gw.http, token)('POST', '/v1/reminders', { title: 'x', dueAt: Date.now() + 50 })
    await until(() => gw.store.eventsSince(0, 100).some(e => e.kind === 'reminder_due' && e.reminder.id === due.body.id))
    await until(() => gw.lines.some(l => l.includes('failed')))
    assert.equal(gw.store.listPushSubscriptions().length, 1, 'kept: the service may be back later')
    assert.equal((await call(gw.http, token)('POST', '/v1/push/test')).status, 502)
  } finally {
    await gw.stop()
  }
})
