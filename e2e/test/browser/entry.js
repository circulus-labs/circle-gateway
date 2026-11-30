// Runs in a real browser: the cacophony vectors plus one device ↔ agent session.
import vectorsFile from '../fixtures/noise-ik-blake2b.json'
import { IKInitiator, IKResponder, acceptDeviceHandshake, generateIdentity, startDeviceHandshake } from '../../dist/index.js'
import { keyPairFromSecret } from '../../dist/noise.js'

const hex = (s) => Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16))
const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const results = []
const check = (name, ok) => results.push(`${ok ? 'PASS' : 'FAIL'} ${name}`)

try {
  for (const v of vectorsFile.vectors) {
    const i = new IKInitiator(keyPairFromSecret(hex(v.init_static)), hex(v.init_remote_static), { prologue: hex(v.init_prologue), ephemeral: keyPairFromSecret(hex(v.init_ephemeral)) })
    const r = new IKResponder(keyPairFromSecret(hex(v.resp_static)), { prologue: hex(v.resp_prologue), ephemeral: keyPairFromSecret(hex(v.resp_ephemeral)) })
    const c1 = i.writeMessage1(hex(v.messages[0].payload))
    r.readMessage1(c1)
    const w2 = r.writeMessage2(hex(v.messages[1].payload))
    const r2 = i.readMessage2(w2.message)
    check('vector message 1', toHex(c1) === v.messages[0].ciphertext)
    check('vector message 2', toHex(w2.message) === v.messages[1].ciphertext)
    check('vector handshake hash', toHex(r2.session.handshakeHash) === v.handshake_hash)
  }
  const device = generateIdentity()
  const agent = generateIdentity()
  const start = startDeviceHandshake({ device, agentId: 'a', agentKey: agent.publicKey, hello: { v: 1, name: 'browser' } })
  const incoming = acceptDeviceHandshake({ agent, agentId: 'a', message: start.message })
  const answer = incoming.accept({ v: 1, deviceId: 'd' })
  const { channel } = start.finish(answer.message)
  const frames = channel.sealText('hello from a browser')
  check('session round trip', answer.channel.openText(frames[0]) === 'hello from a browser')
  check('runs without Node globals', typeof process === 'undefined' && typeof Buffer === 'undefined')
} catch (error) {
  results.push(`FAIL threw ${error && error.stack}`)
}
document.getElementById('out').textContent = results.join('\n')
