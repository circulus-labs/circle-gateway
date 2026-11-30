// Dev helper: relay + home server with the fake agent + endpoint in one process, for trying
// circle-chat's end-to-end mode without Docker. Prints the relay URL and a pairing code.
//   node test/stack.mjs
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Endpoint } from '../dist/endpoint.js'
import { Relay } from '../dist/relay.js'
import { fakeAgent, startGateway, until } from './helpers.js'

const relay = new Relay({ database: ':memory:', host: '127.0.0.1', port: Number(process.env.PORT ?? 0), agentTokens: ['dev-relay-credential'], version: 'dev', keepaliveMs: 0 })
const relayUrl = await relay.start()
const gw = await startGateway()
await fakeAgent(gw)
const endpoint = new Endpoint({
  relayUrl: relayUrl.replace('http', 'ws') + '/v2/agent',
  relayToken: 'dev-relay-credential',
  publicUrl: relayUrl,
  dir: mkdtempSync(join(tmpdir(), 'circle-e2e-stack-')),
  home: { url: gw.http, createSetupCode: () => gw.store.createSetupCode(60_000), deviceActive: t => gw.store.authenticateDevice(t) !== undefined },
  log: line => console.log(`[e2e] ${line}`),
})
endpoint.start()
await until(() => endpoint.agentId !== undefined)
console.log(`relay ${relayUrl}`)
