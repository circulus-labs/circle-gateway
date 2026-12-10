// Scheduled tasks (reminders with a `task`), repeating reminders, and background subagents: the
// gateway asks the agent to run a due task in a subagent, shows the subagent's start and end in the
// conversation, and keeps the running ones in the agent status.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { nextOccurrence, Reminders } from '../dist/reminders.js'
import { Store } from '../dist/store.js'
import { connectClient, fakeAgent, pair, startGateway, until } from './helpers.js'

const call = (base, token) => async (method, path, body) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  return { status: res.status, body: await res.json() }
}

test('a due task goes to the agent as a background job; its subagent shows in the conversation', async () => {
  const gw = await startGateway()
  try {
    const info = await (await fetch(`${gw.http}/v1/info`)).json()
    assert.ok(info.features.includes('tasks'))
    const { token } = await pair(gw)
    const user = call(gw.http, token)
    const client = await connectClient(gw, token)
    const agent = await fakeAgent(gw)
    await until(() => agent.state.resumed === 1)

    const created = await user('POST', '/v1/reminders', { title: '天气', task: '  查一下明天新加坡的天气  ', dueAt: Date.now() + 150 })
    assert.equal(created.status, 201)
    assert.equal(created.body.task, '查一下明天新加坡的天气')

    const due = await client.event('reminder_due')
    assert.equal(due.reminder.task, '查一下明天新加坡的天气')
    await until(() => agent.state.queries.length === 1)
    const prompt = agent.state.queries[0]
    assert.match(prompt, /<circle-task id="rem_\w+" due="[^"]+">/)
    assert.match(prompt, /Task: 查一下明天新加坡的天气/)
    assert.match(prompt, /`subagent` tool/)

    // A one-off task that ran is done.
    await until(() => gw.store.getReminder(created.body.id).completed)

    // The subagent: started (with the model's description), running in the status, then finished.
    const started = await client.event('subagent_started')
    assert.equal(started.description, 'Look up the weather')
    const running = await client.next(f => f.type === 'agent' && f.agent.background?.length === 1)
    assert.equal(running.agent.background[0].id, started.id)
    const finished = await client.event('subagent_finished')
    assert.deepEqual([finished.id, finished.outcome, finished.summary, finished.description], [started.id, 'completed', 'Sunny, 31°C.', 'Look up the weather'])
    // The subagent's own calls, apart from the conversation's.
    assert.deepEqual(finished.usage, { calls: 2, input: 8000, cached: 4000, output: 100, context: 5000 })
    await client.next(f => f.type === 'agent' && f.agent.background === undefined)
    assert.match((await client.event('assistant_message', e => /forecast/.test(e.text))).text, /sunny/)
    client.close()
    agent.close()
  } finally {
    await gw.stop()
  }
})

test('a subagent still running when the runtime goes away ends as aborted', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    const client = await connectClient(gw, token)
    const agent = await fakeAgent(gw)
    agent.state.delegateMs = 60_000
    await until(() => agent.state.resumed === 1)
    client.send({ type: 'user_message', id: 'u1', text: 'delegate' })
    await client.event('subagent_started')
    agent.close()
    // A new runtime (initialized: false) means the old one and its subagents are gone.
    const again = await fakeAgent(gw, { hello: { initialized: false } })
    const ended = await client.event('subagent_finished')
    assert.equal(ended.outcome, 'aborted')
    client.close()
    again.close()
  } finally {
    await gw.stop()
  }
})

test('run now, repeats, and their validation', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    const user = call(gw.http, token)
    const agentApi = call(gw.agentHttp, 'test-agent-credential')
    const agent = await fakeAgent(gw)
    await until(() => agent.state.resumed === 1)

    // 立即开始 on a task due tomorrow: it runs now and, being one-off, is done.
    const later = await user('POST', '/v1/reminders', { title: '周报', task: '整理本周邮件', dueAt: Date.now() + 86_400_000 })
    const ran = await user('POST', `/v1/reminders/${later.body.id}/run`)
    assert.equal(ran.status, 200)
    assert.equal(ran.body.completed, true)
    await until(() => agent.state.queries.length === 1)
    assert.match(agent.state.queries[0], /立即开始/)

    // A plain reminder has nothing to run.
    const plain = await user('POST', '/v1/reminders', { title: 'just a note' })
    assert.equal((await user('POST', `/v1/reminders/${plain.body.id}/run`)).status, 400)
    assert.equal((await user('POST', '/v1/reminders/rem_nope/run')).status, 404)

    // Repeat needs a time.
    for (const bad of [{ title: 'x', repeat: 'daily' }, { title: 'x', dueDate: '2026-12-24', repeat: 'daily' }, { title: 'x', dueAt: Date.now() + 1000, repeat: 'hourly' }]) {
      assert.equal((await user('POST', '/v1/reminders', bad)).status, 400, JSON.stringify(bad))
    }
    // The agent can make repeating tasks too.
    const daily = await agentApi('POST', '/v1/agent/reminders', { title: '早报', task: '汇总 AI 新闻', dueAt: Date.now() + 100, repeat: 'daily' })
    assert.equal(daily.status, 201)
    assert.equal(daily.body.repeat, 'daily')
    const first = daily.body.dueAt
    // It fires, stays open, and moves to the same time tomorrow.
    await until(() => agent.state.queries.length === 2)
    await until(() => gw.store.getReminder(daily.body.id).dueAt !== first)
    const after = gw.store.getReminder(daily.body.id)
    assert.equal(after.completed, false)
    assert.equal(new Date(after.dueAt).getHours(), new Date(first).getHours())
    assert.ok(after.dueAt - first >= 23 * 3_600_000 && after.dueAt - first <= 25 * 3_600_000)
    assert.ok(after.firedAt < after.dueAt, 'waits again')
    assert.equal(gw.store.nextReminderDue(), Math.min(after.dueAt, gw.store.nextReminderDue()))

    // Moving a repeating reminder to a day drops the repeat; clearing the task makes it a reminder.
    const moved = await user('PATCH', `/v1/reminders/${daily.body.id}`, { dueDate: '2026-12-24', task: null })
    assert.equal(moved.status, 200)
    assert.equal(moved.body.repeat, undefined)
    assert.equal(moved.body.task, undefined)
    agent.close()
  } finally {
    await gw.stop()
  }
})

test('nextOccurrence: daily keeps the clock time, weekdays skip weekends, monthly clamps to short months', () => {
  const at = (y, m, d, h = 9) => new Date(y, m - 1, d, h).getTime()
  assert.equal(nextOccurrence(at(2026, 12, 4), 'daily', at(2026, 12, 4, 10)), at(2026, 12, 5))
  // Missed for a while: the next one after now, not the next after the old one.
  assert.equal(nextOccurrence(at(2026, 12, 1), 'daily', at(2026, 12, 4, 10)), at(2026, 12, 5))
  // Friday -> Monday.
  assert.equal(nextOccurrence(at(2026, 12, 4), 'weekdays', at(2026, 12, 4, 10)), at(2026, 12, 7))
  assert.equal(nextOccurrence(at(2026, 12, 4), 'weekly', at(2026, 12, 4, 10)), at(2026, 12, 11))
  assert.equal(nextOccurrence(at(2027, 1, 31), 'monthly', at(2027, 1, 31, 10)), at(2027, 2, 28))
  assert.equal(nextOccurrence(at(2026, 12, 15), 'monthly', at(2026, 12, 15, 10)), at(2027, 1, 15))
})

test('a repeating reminder missed for long while the gateway was down moves on quietly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'circle-rem-'))
  const store = new Store(join(dir, 'gateway.db'))
  try {
    let now = new Date(2026, 11, 1, 8).getTime()
    const due = []
    const make = () => new Reminders({ store, now: () => now, onChange: () => {}, onDue: r => due.push(r) })
    const r = make().create({ title: 'standup', task: 'summarize', dueAt: new Date(2026, 11, 1, 9).getTime(), repeat: 'weekdays' }, 'user')
    now = new Date(2026, 11, 4, 8).getTime() // three days later, before Friday's 09:00
    const reminders = make()
    reminders.start()
    assert.equal(due.length, 0, 'too late to announce')
    assert.equal(store.getReminder(r.id).dueAt, new Date(2026, 11, 4, 9).getTime())
    assert.equal(store.getReminder(r.id).completed, false)
    reminders.stop()
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
