// A walk-through of what @circle/e2e does, in one process: a device pairs with an agent through a
// relay that logs everything it forwards, then the relay tries to cheat.
//
//   pnpm build && node examples/demo.mjs
import {
  acceptDeviceHandshake,
  decodePairingCode,
  encodePairingCode,
  fingerprint,
  generateIdentity,
  newPairingSecret,
  pairingSecretMatches,
  startDeviceHandshake,
} from '../dist/index.js'

const AGENT_ID = 'demo-agent'
const preview = (bytes) => `${bytes.length} 字节  ${Buffer.from(bytes).toString('base64').slice(0, 48)}…`
const say = (who, text) => console.log(`${who.padEnd(6)} ${text}`)

/** The gateway: forwards bytes, and writes down everything it sees. */
const seen = []
function relay(direction, bytes) {
  seen.push(bytes)
  say('网关', `${direction} 转发 ${preview(bytes)}`)
  return bytes
}

console.log('\n── 1. agent 生成身份密钥和配对码（不经过网关）')
const agent = generateIdentity()
const secret = newPairingSecret()
const code = encodePairingCode({ gateway: 'https://circle.example.com', agentId: AGENT_ID, agentKey: agent.publicKey, secret })
say('agent', `指纹 ${fingerprint(agent.publicKey)}`)
say('agent', `配对码 ${code.slice(0, 70)}…`)

console.log('\n── 2. 设备扫码配对：一次性密钥在加密的 hello 里')
const pairing = decodePairingCode(code)
const device = generateIdentity()
say('设备', `从配对码固定 agent 公钥，指纹 ${fingerprint(pairing.agentKey)}（和 agent 日志里的一致）`)
const start = startDeviceHandshake({ device, agentId: AGENT_ID, agentKey: pairing.agentKey, hello: { v: 1, pair: pairing.secret, name: 'MacBook' } })
const incoming = acceptDeviceHandshake({ agent, agentId: AGENT_ID, message: relay('设备→agent', start.message) })
say('agent', `一次性密钥${pairingSecretMatches(secret, incoming.hello.pair) ? '正确' : '错误'}，记下设备 "${incoming.hello.name}"，指纹 ${fingerprint(incoming.deviceKey)}`)
const answer = incoming.accept({ v: 1, deviceId: 'dev-1' })
const { channel: deviceChannel, welcome } = start.finish(relay('agent→设备', answer.message))
const agentChannel = answer.channel
say('设备', `握手完成，deviceId = ${welcome.deviceId}`)

console.log('\n── 3. 对话：网关只看到密文')
const exchange = [
  [deviceChannel, agentChannel, '设备→agent', '帮我登录 NTU 门户，密码是 hunter2-hunter2'],
  [agentChannel, deviceChannel, 'agent→设备', '{"type":"card","kind":"approval","text":"在 portal.ntu.edu.sg 填入密码？"}'],
  [deviceChannel, agentChannel, '设备→agent', '{"type":"card_response","approve":true}'],
]
for (const [from, to, direction, text] of exchange) {
  let received
  for (const frame of from.sealText(text)) received = to.openText(relay(direction, frame))
  say(direction.endsWith('agent') ? 'agent' : '设备', `收到明文：${received}`)
}
const leaked = seen.some((b) => Buffer.from(b).includes(Buffer.from('hunter2')))
say('网关', `在自己转发过的 ${seen.length} 帧里搜 "hunter2"：${leaked ? '找到了 ✗' : '找不到 ✓'}`)

console.log('\n── 4. 网关作恶')
// a. Swap in its own key and pretend to be the agent for a new device.
const evil = generateIdentity()
const victim = startDeviceHandshake({ device: generateIdentity(), agentId: AGENT_ID, agentKey: pairing.agentKey, hello: { v: 1, pair: newPairingSecret() } })
try {
  acceptDeviceHandshake({ agent: evil, agentId: AGENT_ID, message: victim.message })
  say('网关', '冒充 agent 成功 ✗')
} catch (error) {
  say('网关', `用自己的密钥冒充 agent、偷看配对 hello：失败 ✓（${error.message}）`)
}
// b. Flip one bit in an approval answer.
const [frame] = deviceChannel.sealText('{"type":"card_response","approve":false}')
const tampered = frame.slice()
tampered[10] ^= 1
try {
  agentChannel.openText(tampered)
  say('网关', '篡改审批回答成功 ✗')
} catch (error) {
  say('网关', `把"拒绝"篡改成别的：agent 拒收 ✓（${error.message}），通道作废，双方会重连重新握手`)
}
// c. Replay an old approval on a fresh session.
const fresh = startDeviceHandshake({ device, agentId: AGENT_ID, agentKey: pairing.agentKey, hello: { v: 1 } })
const freshIncoming = acceptDeviceHandshake({ agent, agentId: AGENT_ID, message: fresh.message })
const freshAnswer = freshIncoming.accept({ v: 1, deviceId: 'dev-1' })
fresh.finish(freshAnswer.message)
const [oldApproval] = deviceChannel.sealText('{"type":"card_response","approve":true}')
try {
  freshAnswer.channel.openText(oldApproval)
  say('网关', '重放旧的"批准"成功 ✗')
} catch (error) {
  say('网关', `把旧连接里的"批准"重放到新连接：agent 拒收 ✓（${error.message}）`)
}
console.log()
