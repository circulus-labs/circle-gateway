// Papers: the agent mirrors its paper library through the agent entry; devices read it (list,
// PDFs, notes, translations) and hear when it changes.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { AGENT_TOKEN, connectClient, pair, startGateway } from './helpers.js'

const PDF = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\n%%EOF\n')
const SHA = createHash('sha256').update(PDF).digest('hex')

const call = (base, token) => async (method, path, body, raw) => {
  const headers = { authorization: `Bearer ${token}` }
  if (raw) headers['content-type'] = 'application/pdf'
  else if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${base}${path}`, { method, headers, ...(raw ? { body: raw } : body !== undefined ? { body: JSON.stringify(body) } : {}) })
  const type = res.headers.get('content-type') ?? ''
  return { status: res.status, headers: res.headers, body: type.startsWith('application/json') ? await res.json() : Buffer.from(await res.arrayBuffer()) }
}

test('the agent mirrors papers, PDFs, notes and translations; devices read them and hear changes', async () => {
  const gw = await startGateway()
  try {
    const info = await (await fetch(`${gw.http}/v1/info`)).json()
    assert.ok(info.features.includes('papers'))

    const { token } = await pair(gw)
    const user = call(gw.http, token)
    const agent = call(gw.agentHttp, AGENT_TOKEN)
    const watcher = await connectClient(gw, (await pair(gw, 'phone')).token)

    assert.equal((await fetch(`${gw.http}/v1/papers`)).status, 401, 'devices need their credential')
    assert.equal((await call(gw.agentHttp, 'wrong')('PUT', '/v1/agent/papers/p1', { title: 'x', source: 'y', pages: 1 })).status, 401)
    assert.deepEqual((await user('GET', '/v1/papers')).body, { papers: [], documents: [] })

    // Details first, then the PDF.
    const put = await agent('PUT', '/v1/agent/papers/p1', { title: ' Attention Is All You Need ', authors: ['Vaswani', ' '], year: 2017, source: 'arXiv 1706.03762', pages: 15 })
    assert.equal(put.status, 200)
    assert.equal(put.body.title, 'Attention Is All You Need')
    assert.deepEqual(put.body.authors, ['Vaswani'])
    assert.equal(put.body.size, 0)
    await watcher.next(f => f.type === 'papers_changed')
    assert.equal((await user('GET', '/v1/papers/p1/pdf')).status, 404, 'no PDF yet')

    assert.equal((await agent('PUT', '/v1/agent/papers/p2/pdf', undefined, PDF)).status, 404, 'unknown paper')
    assert.equal((await agent('PUT', '/v1/agent/papers/p1/pdf', undefined, Buffer.from('<html>'))).status, 400, 'not a PDF')
    assert.equal(put.body.sha256, undefined, 'no hash before the PDF arrives')
    const stored = await agent('PUT', '/v1/agent/papers/p1/pdf', undefined, PDF)
    assert.equal(stored.status, 200)
    assert.equal(stored.body.size, PDF.length)
    assert.equal(stored.body.sha256, SHA)
    // The agent learns from the details' answer that the gateway already has this PDF.
    assert.equal((await agent('PUT', '/v1/agent/papers/p1', { title: 'Attention Is All You Need', source: 'arXiv 1706.03762', pages: 15 })).body.sha256, SHA)

    const pdf = await user('GET', '/v1/papers/p1/pdf')
    assert.equal(pdf.status, 200)
    assert.equal(pdf.headers.get('content-type'), 'application/pdf')
    assert.deepEqual(pdf.body, PDF)

    // Updating details keeps the PDF.
    await agent('PUT', '/v1/agent/papers/p1', { title: 'Attention', source: 'arXiv 1706.03762', pages: 15 })
    assert.equal((await user('GET', '/v1/papers')).body.papers[0].size, PDF.length)

    // Notes and translations, by kind and file name (names may be CJK).
    const name = encodeURIComponent('Attention-精读笔记.md')
    const note = await agent('PUT', `/v1/agent/papers/documents/note/${name}`, { title: 'Attention 精读笔记', content: '# Attention 精读笔记\n\n- 多头 [p.5]\n' })
    assert.equal(note.status, 200)
    assert.equal(note.body.name, 'Attention-精读笔记.md')
    await agent('PUT', '/v1/agent/papers/documents/translation/Attention.md', { title: 'Attention（中英对照）', content: '> a\n\nb\n' })
    for (const [kind, bad] of [['memo', 'x.md'], ['note', 'x.txt'], ['note', encodeURIComponent('../x.md')]]) {
      assert.equal((await agent('PUT', `/v1/agent/papers/documents/${kind}/${bad}`, { title: 't', content: 'c' })).status, 400, `${kind}/${bad}`)
    }

    const listing = (await user('GET', '/v1/papers')).body
    assert.deepEqual(listing.papers.map(p => [p.id, p.title, p.pages]), [['p1', 'Attention', 15]])
    assert.deepEqual(listing.documents.map(d => [d.kind, d.name]).sort(), [['note', 'Attention-精读笔记.md'], ['translation', 'Attention.md']])
    assert.equal(listing.documents.find(d => d.kind === 'note').size, Buffer.byteLength('# Attention 精读笔记\n\n- 多头 [p.5]\n'))

    const read = await user('GET', `/v1/papers/documents/note/${name}`)
    assert.equal(read.status, 200)
    assert.equal(read.body.content, '# Attention 精读笔记\n\n- 多头 [p.5]\n')
    assert.equal((await user('GET', '/v1/papers/documents/note/nope.md')).status, 404)

    // Validation.
    for (const bad of [{}, { title: 'x', source: 's' }, { title: '', source: 's', pages: 1 }, { title: 'x', source: 's', pages: -1 }, { title: 'x', source: 's', pages: 1, year: 'old' }]) {
      assert.equal((await agent('PUT', '/v1/agent/papers/p3', bad)).status, 400, JSON.stringify(bad))
    }
    assert.equal((await agent('PUT', '/v1/agent/papers/x1', { title: 'x', source: 's', pages: 1 })).status, 404)

    // Deleting.
    assert.equal((await agent('DELETE', `/v1/agent/papers/documents/note/${name}`)).status, 200)
    assert.equal((await agent('DELETE', '/v1/agent/papers/p1')).status, 200)
    assert.deepEqual((await user('GET', '/v1/papers')).body, { papers: [], documents: [{ ...listing.documents.find(d => d.kind === 'translation') }] })
    watcher.close()
  } finally {
    await gw.stop()
  }
})

test('a library mirrored before PDF hashes were kept gets them on upgrade', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'circle-gw-'))
  const old = new DatabaseSync(join(dir, 'gateway.db'))
  old.exec(`CREATE TABLE papers (id TEXT PRIMARY KEY, title TEXT NOT NULL, authors TEXT, year INTEGER, source TEXT NOT NULL,
    pages INTEGER NOT NULL, added_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, size INTEGER NOT NULL DEFAULT 0, pdf BLOB)`)
  old.prepare('INSERT INTO papers VALUES (?, ?, NULL, NULL, ?, ?, 1, 1, ?, ?)').run('p1', 'With PDF', 'arXiv 1', 15, PDF.length, PDF)
  old.prepare('INSERT INTO papers VALUES (?, ?, NULL, NULL, ?, ?, 1, 1, 0, NULL)').run('p2', 'Without PDF', 'arXiv 2', 3)
  old.close()
  const gw = await startGateway({ dir })
  try {
    assert.equal(gw.store.getPaper('p1').sha256, SHA)
    assert.equal(gw.store.getPaper('p2').sha256, undefined)
  } finally {
    await gw.stop()
  }
})
