// Reminders: the list devices and the agent share, live updates, and timed reminders that the
// gateway hands to the agent when they come due (queued while the agent is away).
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LATE_GRACE_MS, Reminders } from '../dist/reminders.js'
import { Store } from '../dist/store.js'
import { AGENT_TOKEN, connectClient, fakeAgent, pair, startGateway, until } from './helpers.js'

const call = (base, token) => async (method, path, body) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  return { status: res.status, body: await res.json() }
}

test('devices and the agent share one reminder list, with live updates', async () => {
  const gw = await startGateway()
  try {
    const info = await (await fetch(`${gw.http}/v1/info`)).json()
    assert.deepEqual(info.features, ['reminders', 'settings'])

    const { token } = await pair(gw)
    const user = call(gw.http, token)
    const agent = call(gw.agentHttp, AGENT_TOKEN)
    const watcher = await connectClient(gw, (await pair(gw, 'phone')).token)

    assert.equal((await fetch(`${gw.http}/v1/reminders`)).status, 401, 'needs a device credential')
    assert.equal((await call(gw.agentHttp, 'wrong')('GET', '/v1/agent/reminders')).status, 401, 'needs the agent credential')

    // A device adds one without a date.
    const milk = await user('POST', '/v1/reminders', { title: '  买牛奶 ' })
    assert.equal(milk.status, 201)
    assert.match(milk.body.id, /^rem_/)
    assert.equal(milk.body.title, '买牛奶')
    assert.equal(milk.body.createdBy, 'user')
    assert.equal(milk.body.completed, false)
    assert.deepEqual((await watcher.next(f => f.type === 'reminder')).reminder, milk.body)

    // The agent adds one due on a day, and sees both.
    const essay = await agent('POST', '/v1/agent/reminders', { title: 'Essay', notes: 'Unit 2', dueDate: '2026-11-25' })
    assert.equal(essay.status, 201)
    assert.equal(essay.body.createdBy, 'agent')
    assert.deepEqual((await agent('GET', '/v1/agent/reminders')).body.reminders.map(r => r.title), ['买牛奶', 'Essay'])

    // Moving to a time clears the day; null clears notes.
    const timed = await user('PATCH', `/v1/reminders/${essay.body.id}`, { dueAt: Date.now() + 3_600_000, notes: null })
    assert.equal(timed.status, 200)
    assert.equal(timed.body.dueDate, undefined)
    assert.equal(timed.body.notes, undefined)
    assert.ok(timed.body.dueAt)

    // Completing moves it after the open ones; un-completing clears completedAt.
    const done = await user('PATCH', `/v1/reminders/${milk.body.id}`, { completed: true })
    assert.equal(done.body.completed, true)
    assert.ok(done.body.completedAt)
    assert.deepEqual((await user('GET', '/v1/reminders')).body.reminders.map(r => [r.title, r.completed]), [['Essay', false], ['买牛奶', true]])
    const undone = await user('PATCH', `/v1/reminders/${milk.body.id}`, { completed: false })
    assert.equal(undone.body.completedAt, undefined)

    // Validation and missing ids.
    for (const bad of [{}, { title: '' }, { title: 'x', dueDate: '2026-02-30' }, { title: 'x', dueAt: 'soon' }, { title: 'x', dueDate: '2026-11-25', dueAt: 1 }]) {
      const res = await user('POST', '/v1/reminders', bad)
      assert.equal(res.status, 400, JSON.stringify(bad))
      assert.equal(res.body.error, 'invalid')
    }
    assert.equal((await user('PATCH', '/v1/reminders/rem_nope', { title: 'x' })).status, 404)

    // The agent deletes one; devices hear about it.
    assert.equal((await agent('DELETE', `/v1/agent/reminders/${milk.body.id}`)).status, 200)
    assert.equal((await watcher.next(f => f.type === 'reminder_deleted')).id, milk.body.id)
    assert.equal((await user('DELETE', `/v1/reminders/${milk.body.id}`)).status, 404)
    watcher.close()
  } finally {
    await gw.stop()
  }
})

test('a timed reminder fires once: event for devices, a prompt for the agent', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    const user = call(gw.http, token)
    const client = await connectClient(gw, token)
    const agent = await fakeAgent(gw)
    await until(() => agent.state.resumed === 1)

    const created = await user('POST', '/v1/reminders', { title: 'Call Mum', notes: 'about Sunday', dueAt: Date.now() + 150 })
    const due = await client.event('reminder_due')
    assert.equal(due.reminder.id, created.body.id)
    assert.ok(due.reminder.firedAt)

    await until(() => agent.state.queries.length === 1)
    const prompt = agent.state.queries[0]
    assert.match(prompt, /<circle-reminder id="rem_\w+" due="\d{4}-\d\d-\d\d \d\d:\d\d \(UTC[+-]\d\d:\d\d\)">/)
    assert.match(prompt, /Title: Call Mum\nNotes: about Sunday/)
    assert.match(prompt, /not a message from the user/)
    // The agent's answer reaches devices like any reply.
    assert.match((await client.event('assistant_message')).text, /echo: <circle-reminder/)

    // It does not fire again, but a new time is a new appointment.
    await new Promise(r => setTimeout(r, 200))
    assert.equal(agent.state.queries.length, 1)
    const moved = await user('PATCH', `/v1/reminders/${created.body.id}`, { dueAt: Date.now() + 100 })
    assert.equal(moved.body.firedAt, undefined)
    await until(() => agent.state.queries.length === 2)

    // Completed ones never fire.
    await user('POST', '/v1/reminders', { title: 'done already', dueAt: Date.now() + 100, completed: true })
    await new Promise(r => setTimeout(r, 250))
    assert.equal(agent.state.queries.length, 2)
    client.close()
    agent.close()
  } finally {
    await gw.stop()
  }
})

test('a reminder due while the agent is away waits in the outbox', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    const client = await connectClient(gw, token)
    await call(gw.http, token)('POST', '/v1/reminders', { title: 'Stand-up', dueAt: Date.now() + 50 })
    await client.event('reminder_due')
    assert.equal(gw.store.outbox().length, 1)

    const agent = await fakeAgent(gw)
    await until(() => agent.state.queries.length === 1)
    assert.match(agent.state.queries[0], /Title: Stand-up/)
    assert.equal(gw.store.outbox().length, 0)
    client.close()
    agent.close()
  } finally {
    await gw.stop()
  }
})

test('on start, recently missed reminders are announced late; old ones quietly marked', () => {
  const dir = mkdtempSync(join(tmpdir(), 'circle-rem-'))
  const store = new Store(join(dir, 'gateway.db'))
  try {
    let now = 1_800_000_000_000
    const changes = []
    const due = []
    const make = () => new Reminders({ store, now: () => now, onChange: r => changes.push(r), onDue: r => due.push(r) })
    const setup = make()
    const recent = setup.create({ title: 'recent', dueAt: now + 1000 }, 'user')
    const old = setup.create({ title: 'old', dueAt: now + 2000 }, 'user')
    const later = setup.create({ title: 'later', dueAt: now + LATE_GRACE_MS * 3 }, 'user')

    // The gateway was down until `old` was past the grace period; `recent` came due a minute ago.
    now = old.dueAt + LATE_GRACE_MS + 1
    store.putReminder({ ...recent, dueAt: now - 60_000 })
    const reminders = make()
    reminders.start()
    assert.deepEqual(due.map(r => r.title), ['recent'])
    assert.ok(store.getReminder(old.id).firedAt, 'old one marked so it never fires')
    assert.equal(store.getReminder(later.id).firedAt, undefined)
    assert.equal(store.nextReminderDue(), later.dueAt)
    reminders.stop()
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
