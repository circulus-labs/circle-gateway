// The 动态 feed: the agent posts items (deduplicated by link) and their images, devices read, like,
// hide and ask for a refresh, and the agent reports its work and reads the conversation for the
// user profile.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WELCOME_ITEMS } from '../dist/feeds.js'
import { feedUrlKey } from '../dist/store.js'
import { imageSize } from '../dist/gateway.js'
import { AGENT_TOKEN, connectClient, fakeAgent, pair, startGateway, until } from './helpers.js'

const call = (base, token) => async (method, path, body) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  return { status: res.status, body: await res.json() }
}

/** A 3×2 PNG: signature, then IHDR with width and height. */
function png(width, height) {
  const ihdr = Buffer.alloc(25)
  ihdr.writeUInt32BE(13, 0)
  ihdr.write('IHDR', 4, 'latin1')
  ihdr.writeUInt32BE(width, 8)
  ihdr.writeUInt32BE(height, 12)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr])
}

test('the agent posts to the feed; devices read, like, hide and ask for more', async () => {
  const gw = await startGateway()
  try {
    const info = await (await fetch(`${gw.http}/v1/info`)).json()
    assert.ok(info.features.includes('feeds'))
    const { token } = await pair(gw)
    const user = call(gw.http, token)
    const agent = call(gw.agentHttp, AGENT_TOKEN)
    const client = await connectClient(gw, token)

    assert.equal((await fetch(`${gw.http}/v1/feeds`)).status, 401)
    assert.equal((await call(gw.agentHttp, 'nope')('POST', '/v1/agent/feeds', { items: [] })).status, 401)
    const empty = await user('GET', '/v1/feeds')
    assert.deepEqual(empty.body, { items: [], more: false, state: { refreshing: false } })

    const posted = await agent('POST', '/v1/agent/feeds', {
      items: [
        { title: '微软 Agent Framework 被植入窃密代码', summary: 'PyPI 上两个版本含窃取凭证的代码。', url: 'https://example.com/news/1?utm_source=x', source: 'Example', topic: 'AI 安全' },
        { kind: 'note', title: 'SC6117 作业 12 月 9 日截止', summary: 'Kaggle 邮件说还有五天。' },
      ],
    })
    assert.equal(posted.status, 200)
    assert.equal(posted.body.created, 2)
    const [news, note] = posted.body.items
    assert.match(news.id, /^feed_/)
    assert.equal(news.kind, 'news')
    assert.equal(note.kind, 'note')
    await client.next(f => f.type === 'feeds_changed')

    // The same article again (tracking parameters and www differ): answered, not repeated.
    const again = await agent('POST', '/v1/agent/feeds', { items: [{ title: 'dup', summary: 'dup', url: 'https://www.example.com/news/1/' }] })
    assert.equal(again.body.created, 0)
    assert.equal(again.body.items[0].id, news.id)

    // Bad items are refused whole.
    for (const bad of [{ items: [] }, { items: [{ title: 'x' }] }, { items: [{ title: 'x', summary: 'y', url: 'javascript:alert(1)' }] }, { items: [{ title: 'x', summary: 'y', kind: 'ad' }] }]) {
      assert.equal((await agent('POST', '/v1/agent/feeds', bad)).status, 400, JSON.stringify(bad))
    }

    // An image, with its size read from the header.
    const put = await fetch(`${gw.agentHttp}/v1/agent/feeds/${news.id}/image`, { method: 'PUT', headers: { authorization: `Bearer ${AGENT_TOKEN}` }, body: png(3, 2) })
    assert.equal(put.status, 200)
    assert.deepEqual((await put.json()).image, { mimeType: 'image/png', width: 3, height: 2 })
    const notImage = await fetch(`${gw.agentHttp}/v1/agent/feeds/${news.id}/image`, { method: 'PUT', headers: { authorization: `Bearer ${AGENT_TOKEN}` }, body: 'hello' })
    assert.equal(notImage.status, 400)
    const image = await fetch(`${gw.http}/v1/feeds/${news.id}/image`, { headers: { authorization: `Bearer ${token}` } })
    assert.equal(image.headers.get('content-type'), 'image/png')
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), png(3, 2))
    assert.equal((await fetch(`${gw.http}/v1/feeds/${note.id}/image`, { headers: { authorization: `Bearer ${token}` } })).status, 404)

    // Newest first: the first item of a batch is the newest.
    const list = await user('GET', '/v1/feeds')
    assert.deepEqual(list.body.items.map(i => i.id), [news.id, note.id])
    const page = await user('GET', `/v1/feeds?limit=1`)
    assert.equal(page.body.more, true)
    const next = await user('GET', `/v1/feeds?limit=1&before=${page.body.items[0].createdAt}`)
    assert.deepEqual(next.body.items.map(i => i.id), [note.id])

    // Like and hide; hidden ones leave the device's list but the agent still sees them.
    assert.equal((await user('PATCH', `/v1/feeds/${news.id}`, { liked: true })).body.liked, true)
    assert.equal((await user('PATCH', `/v1/feeds/${note.id}`, { hidden: true })).status, 200)
    assert.equal((await user('PATCH', `/v1/feeds/${note.id}`, { liked: 'yes' })).status, 400)
    assert.equal((await user('PATCH', '/v1/feeds/feed_nope', { liked: true })).status, 404)
    // Opening: the first time is kept, for the agent to learn what the user reads.
    const opened = (await user('PATCH', `/v1/feeds/${news.id}`, { opened: true })).body.openedAt
    assert.ok(opened > 0)
    assert.equal((await user('PATCH', `/v1/feeds/${news.id}`, { opened: true })).body.openedAt, opened)
    assert.equal((await user('PATCH', `/v1/feeds/${news.id}`, { opened: false })).status, 400)
    assert.deepEqual((await user('GET', '/v1/feeds')).body.items.map(i => i.id), [news.id])
    const recent = await agent('GET', '/v1/agent/feeds?limit=10')
    assert.deepEqual(recent.body.items.map(i => [i.id, i.liked, i.hidden, Boolean(i.openedAt)]), [[news.id, true, false, true], [note.id, false, true, false]])

    // A refresh request waits for the agent; a refresh that started after it answers it.
    const asked = await user('POST', '/v1/feeds/refresh')
    assert.ok(asked.body.refreshRequestedAt)
    const state = await agent('GET', '/v1/agent/feeds/state')
    assert.equal(state.body.refreshRequestedAt, asked.body.refreshRequestedAt)
    assert.deepEqual(state.body.model, { provider: 'deepseek-official', model: 'deepseek-flash' })
    await new Promise(r => setTimeout(r, 5))
    assert.equal((await agent('PUT', '/v1/agent/feeds/state', { refreshing: true })).body.refreshing, true)
    assert.equal((await user('GET', '/v1/feeds')).body.state.refreshing, true)
    const done = await agent('PUT', '/v1/agent/feeds/state', { refreshing: false, lastRefreshAt: Date.now(), lastError: { code: 'no_profile', message: 'not enough to go on' }, profiledAt: 123 })
    assert.equal(done.body.refreshing, false)
    assert.equal(done.body.refreshRequestedAt, undefined)
    assert.equal(done.body.lastError.code, 'no_profile')
    assert.equal(done.body.profiledAt, 123)
    assert.equal((await agent('PUT', '/v1/agent/feeds/state', { lastError: null })).body.lastError, undefined)
    assert.equal((await agent('PUT', '/v1/agent/feeds/state', { refreshing: 'yes' })).status, 400)
    client.close()
  } finally {
    await gw.stop()
  }
})

test('the agent reads the words of the conversation for the profile', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    const client = await connectClient(gw, token)
    const fake = await fakeAgent(gw)
    await until(() => fake.state.resumed === 1)
    client.send({ type: 'user_message', id: 'u1', text: '我在 NTU 读数据科学' })
    await client.event('turn_end')
    const agent = call(gw.agentHttp, AGENT_TOKEN)
    const history = await agent('GET', '/v1/agent/history?since=0')
    assert.deepEqual(history.body.messages.map(m => [m.role, m.text]), [['user', '我在 NTU 读数据科学'], ['assistant', 'echo: 我在 NTU 读数据科学']])
    assert.ok(history.body.latestSeq >= history.body.messages.at(-1).seq)
    const later = await agent('GET', `/v1/agent/history?since=${history.body.messages[0].seq}`)
    assert.deepEqual(later.body.messages.map(m => m.role), ['assistant'])
    assert.equal((await agent('GET', '/v1/agent/history?since=x')).status, 400)
    client.close()
    fake.close()
  } finally {
    await gw.stop()
  }
})

test('feed links and image sizes', () => {
  assert.equal(feedUrlKey('https://www.Example.com/a/?utm_source=x&id=3'), 'example.com/a?id=3')
  assert.equal(feedUrlKey('http://example.com/a'), feedUrlKey('https://example.com/a/'))
  assert.deepEqual(imageSize(png(640, 480), 'image/png'), { width: 640, height: 480 })
  const gif = Buffer.from('GIF89a\x10\x00\x08\x00', 'latin1')
  assert.deepEqual(imageSize(gif, 'image/gif'), { width: 16, height: 8 })
  // JPEG: SOI, an APP0 segment, then SOF0 with height 300 and width 400.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x2c, 0x01, 0x90, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0])
  assert.deepEqual(imageSize(jpeg, 'image/jpeg'), { width: 400, height: 300 })
  assert.equal(imageSize(Buffer.from([0xff, 0xd8]), 'image/jpeg'), undefined)
})

test("a new feed starts with Circle's welcome notes, once; a feed that has items gets none", async () => {
  let gw = await startGateway({ feedWelcome: true })
  const dir = gw.dataDir
  try {
    const { token } = await pair(gw)
    const user = call(gw.http, token)
    const first = (await user('GET', '/v1/feeds')).body.items
    assert.deepEqual(
      first.map(i => i.title),
      WELCOME_ITEMS.map(i => i.title),
    )
    assert.ok(first.every(i => i.kind === 'note' && i.source === 'Circle' && !i.url))
    assert.equal((await user('PATCH', `/v1/feeds/${first[0].id}`, { hidden: true })).status, 200)

    // Restarted: nothing comes back or is added again.
    await gw.stop({ keep: true })
    gw = await startGateway({ dir, feedWelcome: true })
    assert.deepEqual(
      (await call(gw.http, token)('GET', '/v1/feeds')).body.items.map(i => i.id),
      first.slice(1).map(i => i.id),
    )
  } finally {
    await gw.stop()
  }

  // A server that already has items (it ran before welcome notes existed) gets none.
  let old = await startGateway()
  const oldDir = old.dataDir
  try {
    await call(old.agentHttp, AGENT_TOKEN)('POST', '/v1/agent/feeds', { items: [{ title: '旧新闻', summary: '已经在动态里。', url: 'https://example.com/old' }] })
    await old.stop({ keep: true })
    old = await startGateway({ dir: oldDir, feedWelcome: true })
    const { token } = await pair(old)
    assert.deepEqual(
      (await call(old.http, token)('GET', '/v1/feeds')).body.items.map(i => i.title),
      ['旧新闻'],
    )
  } finally {
    await old.stop()
  }
})
