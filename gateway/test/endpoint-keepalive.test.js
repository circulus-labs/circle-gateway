// A relay connection that goes silent (a laptop that slept or changed network) is dropped and redialed.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebSocketServer } from 'ws'
import { Endpoint } from '../dist/endpoint.js'
import { until } from './helpers.js'

test('the agent redials when the relay stops answering', async () => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise(resolve => wss.once('listening', resolve))
  const port = wss.address().port
  const sockets = []
  wss.on('connection', (ws, req) => {
    sockets.push(ws)
    ws.send(JSON.stringify({ type: 'hello', agentId: 'ak_test' }))
    // The first connection goes dark: stop reading, so pings get no pong and nothing comes back.
    if (sockets.length === 1) req.socket.pause()
  })
  const dir = mkdtempSync(join(tmpdir(), 'circle-keepalive-'))
  const lines = []
  const endpoint = new Endpoint({
    relayUrl: `ws://127.0.0.1:${port}/v2/agent`,
    publicUrl: `http://127.0.0.1:${port}`,
    dir,
    home: { url: 'http://127.0.0.1:1', createSetupCode: () => 'x', deviceActive: () => false },
    keepaliveMs: 100,
    printQr: false,
    log: line => lines.push(line),
  })
  try {
    endpoint.start()
    await until(() => endpoint.relay.connected)
    await until(() => sockets.length >= 2, 5000)
    assert.ok(lines.includes('the relay stopped answering; reconnecting'))
    await until(() => endpoint.relay.connected)
  } finally {
    await endpoint.stop()
    for (const ws of sockets) ws.terminate()
    await new Promise(resolve => wss.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})
