#!/usr/bin/env node
// circle-chat: a minimal terminal client for the Circle client protocol, for development
// and end-to-end checks. Not a product client (that is circle-client).
//
//   circle-chat pair <setup-code> [--name "my laptop"]   pair this machine with the gateway
//   circle-chat pair 'circle://pair?…' [--name …]        pair end-to-end encrypted, through a relay (plan B)
//   circle-chat pairing-code                             (end-to-end) a one-time code for another device
//   circle-chat info                                     (end-to-end) agent and device fingerprints
//   circle-chat                                          interactive chat
//   circle-chat --say "text" [--auto]                    send one message, wait for the turn to end, exit
//   circle-chat --abort                                  stop what the agent is doing
//
// Env: CIRCLE_GATEWAY (http://127.0.0.1:8080), CIRCLE_CHAT_CONFIG (~/.config/circle/chat.json)
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createInterface } from 'node:readline'
import WebSocket from 'ws'
import { E2EClient, type DeviceState, type TunnelSocket } from '@circle/e2e'
import type { Card, ClientMessage, ConversationEvent, PairResponse, ServerMessage } from '@circle/protocol'

const args = process.argv.slice(2)
const option = (name: string) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}
const configPath = process.env.CIRCLE_CHAT_CONFIG ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'circle', 'chat.json')

interface ChatConfig {
  baseUrl: string
  deviceId: string
  token: string
  serverId: string
  /** Paired end-to-end through a relay: everything goes over the encrypted channel. */
  e2e?: DeviceState
}

/** What chat() needs from a connection: the ws package's API, or a tunnelled socket wrapped to look like it. */
interface ChatSocket {
  on(event: string, listener: (...args: any[]) => void): unknown
  send(text: string): void
  close(): void
}

if (args[0] === 'pair') await pairCommand()
else if (args[0] === 'pairing-code') await e2eCommand('pairing-code')
else if (args[0] === 'info') await e2eCommand('info')
else await chat()

function loadConfig(): ChatConfig {
  try {
    return JSON.parse(readFileSync(configPath, 'utf8'))
  } catch {
    fail(`not paired yet: run "circle-chat pair <setup-code or circle://pair code>" (config ${configPath})`)
  }
}

function saveConfig(config: ChatConfig): void {
  mkdirSync(dirname(configPath), { recursive: true })
  writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 })
}

async function connectE2E(state: DeviceState): Promise<E2EClient> {
  try {
    return await E2EClient.connect(state)
  } catch (error) {
    fail(`could not reach the agent through ${state.gateway}: ${(error as Error).message}`)
  }
}

async function e2eCommand(command: 'pairing-code' | 'info'): Promise<void> {
  const config = loadConfig()
  if (!config.e2e) fail('this device is paired without end-to-end encryption; pair with a circle://pair code first')
  const client = await connectE2E(config.e2e)
  if (command === 'pairing-code') {
    const res = await client.request('POST', '/e2e/pairing')
    const { code, expiresAt } = res.json<{ code: string; expiresAt: number }>()
    console.log(`one-time pairing code (valid until ${new Date(expiresAt).toLocaleTimeString()}):\n${code}`)
  } else {
    const info = (await client.request('GET', '/e2e/info')).json<Record<string, string>>()
    console.log(`relay   ${config.e2e.gateway}\nagent   ${info.agentId}  fingerprint ${info.agentFingerprint}\ndevice  ${info.deviceId}  fingerprint ${info.deviceFingerprint}`)
  }
  client.close()
  process.exit(0)
}

async function pairE2E(code: string): Promise<void> {
  let paired
  try {
    paired = await E2EClient.pair(code, { name: option('--name') ?? `circle-chat on ${hostname()}`, platform: 'cli' })
  } catch (error) {
    fail(`pairing failed: ${(error as Error).message}`)
  }
  const info = (await paired.client.request('GET', '/v1/info')).json<{ serverId: string }>()
  saveConfig({ baseUrl: paired.state.gateway, deviceId: paired.state.deviceId, token: '', serverId: info.serverId, e2e: paired.state })
  console.log(`paired end-to-end as ${paired.state.deviceId} through ${paired.state.gateway}`)
  console.log(`agent fingerprint ${paired.client.agentFingerprint}  (compare with the agent's log)`)
  console.log(`saved to ${configPath}`)
  paired.client.close()
  process.exit(0)
}

function wrapTunnelSocket(socket: TunnelSocket): ChatSocket {
  const events = new EventEmitter()
  socket.onopen = () => events.emit('open')
  socket.onmessage = ({ data }) => events.emit('message', data)
  socket.onclose = ({ code }) => events.emit('close', code === 1006 ? 1006 : code)
  return { on: (event, listener) => events.on(event, listener), send: text => socket.send(text), close: () => socket.close() }
}

async function pairCommand(): Promise<void> {
  const setupCode = args[1]
  if (!setupCode) fail('usage: circle-chat pair <setup-code | circle://pair code> [--name "device name"]')
  if (setupCode.startsWith('circle://')) return pairE2E(setupCode)
  const baseUrl = (process.env.CIRCLE_GATEWAY ?? 'http://127.0.0.1:8080').replace(/\/$/, '')
  const info = await fetch(`${baseUrl}/v1/info`).then(r => r.json() as Promise<any>).catch(() => undefined)
  if (info?.service !== 'circle-gateway') fail(`no Circle gateway at ${baseUrl}`)
  const res = await fetch(`${baseUrl}/v1/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ setupCode, deviceName: option('--name') ?? `circle-chat on ${hostname()}`, platform: 'cli' }),
  })
  if (res.status !== 200) fail(`pairing failed: ${((await res.json()) as any).error ?? res.status}`)
  const paired = (await res.json()) as PairResponse
  const config: ChatConfig = { baseUrl, deviceId: paired.deviceId, token: paired.token, serverId: info.serverId }
  saveConfig(config)
  console.log(`paired as ${paired.deviceId} with ${baseUrl} (server ${info.serverId}); saved to ${configPath}`)
}

async function chat(): Promise<void> {
  const config = loadConfig()
  const say = option('--say')
  const auto = args.includes('--auto')
  const abort = args.includes('--abort')
  const oneShot = say !== undefined || abort

  const ws: ChatSocket = config.e2e
    ? wrapTunnelSocket((await connectE2E(config.e2e)).socket('/v1/client'))
    : (new WebSocket(config.baseUrl.replace(/^http/, 'ws') + '/v1/client', { headers: { authorization: `Bearer ${config.token}` } }) as unknown as ChatSocket)
  if (config.e2e) console.log(`end-to-end encrypted through ${config.e2e.gateway}`)
  const send = (message: ClientMessage) => ws.send(JSON.stringify(message))
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const cards: Card[] = []
  let replayLeft = 0
  let skip = 0
  let mySeq: number | undefined
  let sentId: string | undefined

  const showCard = (card: Card) => {
    if (card.kind === 'credential') {
      console.log(`\n┌─ login needed for ${card.origin}${card.name ? ` (${card.name})` : ''}${card.reason ? ` — ${card.reason}` : ''}\n└─ enter it in the Circle app (logins are not typed here); /cancel to dismiss`)
      return
    }
    if (card.kind === 'browser') {
      console.log(`\n┌─ do this in the agent's browser: ${card.reason}${card.url ? ` (${card.url})` : ''}\n└─ take it over in the Circle app; /cancel to skip, or type "done" when done`)
      return
    }
    if (card.kind === 'approval') {
      console.log(`\n┌─ approval: ${card.toolName}${card.reason ? ` — ${card.reason}` : ''}${card.args ? `\n│  ${card.args}` : ''}\n└─ allow once? y / n`)
    } else {
      for (const q of card.questions) {
        console.log(`\n┌─ ${q.header ? `[${q.header}] ` : ''}${q.question}`)
        q.options?.forEach((o, i) => console.log(`│ ${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ''}`))
        console.log('└─ number(s), or type an answer; /cancel to dismiss')
      }
    }
    if (auto) answer(card.kind === 'approval' ? 'y' : '1')
  }

  const answer = (line: string) => {
    const card = cards.shift()
    if (!card) return
    if (card.kind === 'credential' && line !== '/cancel') {
      cards.unshift(card)
      return console.log('  (answer this one in the Circle app, or /cancel)')
    }
    if (line === '/cancel') send({ type: 'card_response', cardId: card.id, response: { action: 'cancel' } })
    else if (card.kind === 'browser') send({ type: 'card_response', cardId: card.id, response: { action: 'done' } })
    else if (card.kind === 'credential') return
    else if (card.kind === 'approval') send({ type: 'card_response', cardId: card.id, response: { action: /^y/i.test(line) ? 'allow' : 'reject' } })
    else {
      const answers = card.questions.map(q => {
        const picked = line.split(/[,\s，]+/).map(n => q.options?.[Number(n) - 1]?.label).filter((l): l is string => Boolean(l))
        return picked.length > 0 ? { id: q.id, selected: q.multiSelect ? picked : picked.slice(0, 1) } : { id: q.id, selected: [], custom: line }
      })
      send({ type: 'card_response', cardId: card.id, response: { action: 'answer', answers } })
    }
    if (cards[0]) showCard(cards[0])
  }

  const print = (event: ConversationEvent, replay: boolean) => {
    const dim = (text: string) => (replay ? `\x1b[2m${text}\x1b[0m` : text)
    switch (event.kind) {
      case 'user_message':
        if (replay || event.deviceId !== config.deviceId) {
          const files = event.attachments?.length ? ` [${event.attachments.map(a => a.name).join(', ')}]` : ''
          console.log(dim(`you${event.deviceId === config.deviceId ? '' : ` (${event.deviceId})`}: ${event.text}${files}`))
        }
        break
      case 'assistant_message':
        console.log(dim(`circle: ${event.text}`))
        break
      case 'tool_start':
        console.log(dim(`  · ${event.name} ${event.args.slice(0, 140)}`))
        break
      case 'tool_end':
        if (event.isError) console.log(dim(`  · ${event.name} failed`))
        break
      case 'turn_end':
        if (event.outcome === 'error') console.log(dim(`! turn failed [${event.error?.code}]: ${event.error?.message}`))
        else if (event.outcome !== 'completed') console.log(dim(`  (turn ${event.outcome})`))
        if (!replay && say !== undefined && mySeq !== undefined && event.seq > mySeq) {
          setTimeout(() => process.exit(event.outcome === 'error' ? 1 : 0), 100)
        }
        break
      case 'card':
        if (replay) break
        cards.push(event.card)
        if (cards.length === 1) showCard(event.card)
        break
      case 'card_closed': {
        const i = cards.findIndex(c => c.id === event.cardId)
        if (i >= 0) {
          cards.splice(i, 1)
          if (!replay) console.log(`  (card ${event.reason}${event.deviceId && event.deviceId !== config.deviceId ? ` on ${event.deviceId}` : ''})`)
          if (i === 0 && cards[0]) showCard(cards[0])
        } else if (!replay && event.deviceId === config.deviceId) {
          console.log('  (answered)')
        }
        break
      }
      case 'reminder_due':
        console.log(dim(`  ⏰ ${event.reminder.title}`))
        break
      case 'mail_alert':
        console.log(dim(`  ✉ ${event.alerts.map(a => a.subject).join(' · ')}`))
        break
      case 'notice':
        console.log(dim(`  [${event.level}] ${event.text}`))
        break
    }
  }

  ws.on('open', () => send({ type: 'hello', since: null, client: { name: 'circle-chat', version: '0.1.0' } }))
  ws.on('message', data => {
    const message = JSON.parse(data.toString()) as ServerMessage
    switch (message.type) {
      case 'ready': {
        const shown = oneShot ? 0 : 20
        replayLeft = message.replay.count
        skip = Math.max(0, replayLeft - shown)
        console.log(`connected to ${config.baseUrl} · agent ${message.agent.state}${message.agent.detail ? ` (${message.agent.detail})` : ''} · ${message.agent.model ?? ''}`)
        if (message.serverId !== config.serverId) console.log('! this gateway was reset (server id changed)')
        for (const card of message.pendingCards) cards.push(card)
        if (replayLeft === 0) afterReplay()
        break
      }
      case 'event': {
        if (replayLeft > 0) {
          replayLeft -= 1
          if (skip > 0) skip -= 1
          else print(message.event, true)
          if (replayLeft === 0) afterReplay()
        } else print(message.event, false)
        break
      }
      case 'agent':
        console.log(`  [agent ${message.agent.state}${message.agent.detail ? `: ${message.agent.detail}` : ''}]`)
        break
      case 'user_message_accepted':
        if (message.id === sentId) mySeq = message.seq
        if (message.queued) console.log('  (queued until the agent is back)')
        break
      case 'error':
        console.log(`! ${message.code}: ${message.message}`)
        if (oneShot) process.exit(1)
        break
      case 'reminder':
      case 'reminder_deleted':
      case 'pong':
        break
    }
  })
  ws.on('unexpected-response', (_req, res) => fail(res.statusCode === 401 ? 'this device is not paired (or was revoked); pair again' : `gateway answered HTTP ${res.statusCode}`))
  ws.on('error', error => fail(`connection failed: ${error.message}`))
  ws.on('close', code => {
    console.log(`disconnected (${code})`)
    process.exit(code === 1000 || code === 1005 ? 0 : 1)
  })

  function afterReplay() {
    if (cards[0]) showCard(cards[0])
    if (abort) {
      send({ type: 'abort' })
      setTimeout(() => process.exit(0), 500)
    } else if (say !== undefined) {
      sentId = randomUUID()
      send({ type: 'user_message', id: sentId, text: say })
    } else rl.prompt()
  }

  rl.on('line', raw => {
    const line = raw.trim()
    if (!line) return
    if (line === '/quit') return ws.close()
    if (line === '/stop') return send({ type: 'abort' })
    if (cards.length > 0) return answer(line)
    sentId = randomUUID()
    send({ type: 'user_message', id: sentId, text: line })
  })
  if (say !== undefined) setTimeout(() => fail('timed out'), Number(process.env.CIRCLE_CHAT_TIMEOUT_MS ?? 180_000)).unref()
}

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}
