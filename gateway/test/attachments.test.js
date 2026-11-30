// Attachments: upload over HTTP, reference by id in user_message, delivery to the agent
// (images inline, other files saved in the container first), download, and the outbox
// keeping attachments across a gateway restart.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectClient, fakeAgent, pair, startGateway, until } from './helpers.js'

// The smallest valid PNG header is enough for the gateway's type check.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest of a png')])
const PDF = Buffer.from('%PDF-1.7\nnot really a pdf\n')

async function upload(gw, token, bytes, name, type) {
  const res = await fetch(`${gw.http}/v1/attachments?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, ...(type ? { 'content-type': type } : {}) },
    body: bytes,
  })
  return { status: res.status, body: await res.json() }
}

test('uploads are checked, typed by their bytes, and downloadable', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    assert.equal((await upload(gw, 'wrong', PNG, 'a.png', 'image/png')).status, 401)
    assert.equal((await upload(gw, token, Buffer.alloc(0), 'empty.txt', 'text/plain')).status, 400)

    const image = await upload(gw, token, PNG, 'shot.png', 'image/png')
    assert.equal(image.status, 201)
    assert.match(image.body.id, /^att_/)
    assert.deepEqual([image.body.name, image.body.mimeType, image.body.kind, image.body.size], ['shot.png', 'image/png', 'image', PNG.length])

    // Named like an image, but the bytes are not: a plain file, so dsh never sees a bad image.
    const fake = await upload(gw, token, PDF, 'fake.png', 'image/png')
    assert.deepEqual([fake.body.kind, fake.body.mimeType], ['file', 'image/png'])

    // Directories are dropped from names; an unknown type becomes octet-stream.
    const doc = await upload(gw, token, PDF, '../../etc/report.pdf', 'application/pdf')
    assert.deepEqual([doc.body.name, doc.body.mimeType, doc.body.kind], ['report.pdf', 'application/pdf', 'file'])
    const odd = await upload(gw, token, PDF, '', 'not a type')
    assert.deepEqual([odd.body.name, odd.body.mimeType], ['file', 'application/octet-stream'])

    const res = await fetch(`${gw.http}/v1/attachments/${doc.body.id}`, { headers: { authorization: `Bearer ${token}` } })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'application/pdf')
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PDF)
    assert.equal((await fetch(`${gw.http}/v1/attachments/${doc.body.id}`)).status, 401)
    assert.equal((await fetch(`${gw.http}/v1/attachments/att_missing`, { headers: { authorization: `Bearer ${token}` } })).status, 404)
  } finally {
    await gw.stop()
  }
})

test('a file over the size limit is refused with 413', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    const big = Buffer.alloc(20 * 1024 * 1024 + 1, 1)
    const res = await upload(gw, token, big, 'big.bin', 'application/octet-stream')
    assert.equal(res.status, 413)
    assert.equal(res.body.error, 'too_large')
  } finally {
    await gw.stop()
  }
})

test('a message with attachments reaches the agent: images inline, files saved first', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    const image = (await upload(gw, token, PNG, 'shot.png', 'image/png')).body
    const doc = (await upload(gw, token, PDF, '季度报告.pdf', 'application/pdf')).body
    const agent = await fakeAgent(gw)
    const c = await connectClient(gw, token)
    await until(() => agent.state.initialized === 1)

    c.send({ type: 'user_message', id: 'u1', text: 'what is in these?', attachments: [image.id, doc.id] })
    const event = await c.event('user_message')
    assert.equal(event.text, 'what is in these?')
    assert.deepEqual(event.attachments.map(a => [a.id, a.name, a.kind]), [[image.id, 'shot.png', 'image'], [doc.id, '季度报告.pdf', 'file']])
    await c.event('turn_end')

    assert.equal(agent.state.saved.length, 1)
    assert.deepEqual([agent.state.saved[0].id, agent.state.saved[0].name], [doc.id, '季度报告.pdf'])
    assert.deepEqual(agent.state.saved[0].bytes, PDF)
    const [blocks] = agent.state.blocks
    assert.deepEqual(blocks[0], { type: 'text', text: 'what is in these?' })
    assert.deepEqual(blocks[1], { type: 'image', data: PNG.toString('base64'), mimeType: 'image/png', name: 'shot.png' })
    assert.equal(blocks[2].type, 'text')
    assert.match(blocks[2].text, new RegExp(`季度报告\\.pdf \\(application/pdf, ${PDF.length} B\\)`))
    assert.match(blocks[2].text, /: \/workspace\/attachments\/att_\w+\/季度报告\.pdf/)
    assert.equal(blocks.length, 3)

    // Attachments alone are a message too; an unknown id is refused without recording anything.
    c.send({ type: 'user_message', id: 'u2', text: '', attachments: [image.id] })
    await c.event('user_message', e => e.clientId === 'u2')
    await until(() => agent.state.blocks.length === 2)
    assert.deepEqual(agent.state.blocks[1].map(b => b.type), ['image'])

    c.send({ type: 'user_message', id: 'u3', text: 'hi', attachments: ['att_nope'] })
    const error = await c.next(f => f.type === 'error')
    assert.equal(error.code, 'unknown_attachment')
    c.send({ type: 'user_message', id: 'u4', text: '   ' })
    assert.equal((await c.next(f => f.type === 'error')).code, 'bad_frame')
    c.close()
    agent.close()
  } finally {
    await gw.stop()
  }
})

test('an agent that cannot save files gets a clear delivery failure', async () => {
  const gw = await startGateway()
  try {
    const { token } = await pair(gw)
    const doc = (await upload(gw, token, PDF, 'a.pdf', 'application/pdf')).body
    const agent = await fakeAgent(gw)
    // An agent image from before attachments: the method falls through to dsh.
    agent.ws.removeAllListeners('message')
    agent.ws.on('message', data => {
      const frame = JSON.parse(data.toString())
      if (frame.method === 'initialize') return agent.send({ id: frame.id, result: {} })
      if (frame.method === 'session/resume') return agent.send({ id: frame.id, result: {} })
      if (frame.method) agent.send({ id: frame.id, error: { code: -32601, message: `Method not found: ${frame.method}` } })
    })
    const c = await connectClient(gw, token)
    c.send({ type: 'user_message', id: 'u1', text: 'read this', attachments: [doc.id] })
    const notice = await c.event('notice', e => e.code === 'delivery_failed')
    assert.equal(notice.data.clientId, 'u1')
    assert.match(notice.data.reason, /update the agent image/)
    assert.equal(gw.store.outbox().length, 0)
    c.close()
    agent.close()
  } finally {
    await gw.stop()
  }
})

test('queued attachments survive a gateway restart', async () => {
  const gw = await startGateway()
  const { token } = await pair(gw)
  const image = (await upload(gw, token, PNG, 'later.png', 'image/png')).body
  const c = await connectClient(gw, token)
  c.send({ type: 'user_message', id: 'u1', text: 'when you are back', attachments: [image.id] })
  assert.equal((await c.next(f => f.type === 'user_message_accepted')).queued, true)
  c.close()
  await gw.stop({ keep: true })

  const again = await startGateway({ dir: gw.dataDir })
  try {
    const agent = await fakeAgent(again)
    await until(() => agent.state.blocks.length === 1)
    assert.deepEqual(agent.state.blocks[0].map(b => b.type), ['text', 'image'])
    agent.close()
  } finally {
    await again.stop()
  }
})

test('a database from before attachments gets the outbox column', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'circle-gw-'))
  const old = new DatabaseSync(join(dir, 'gateway.db'))
  old.exec('CREATE TABLE outbox (client_id TEXT PRIMARY KEY, text TEXT NOT NULL, seq INTEGER NOT NULL)')
  old.prepare('INSERT INTO outbox VALUES (?, ?, ?)').run('old', 'queued before the upgrade', 1)
  old.close()
  const gw = await startGateway({ dir })
  try {
    assert.deepEqual(gw.store.outbox(), [{ clientId: 'old', text: 'queued before the upgrade', seq: 1, attachments: [] }])
  } finally {
    await gw.stop()
  }
})
