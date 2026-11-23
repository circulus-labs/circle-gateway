// One user's conversation: the agent connection, the devices watching it, and the glue.
//
// Agent side: when the agent connects (or its runtime restarts) the gateway initializes the
// runtime and resumes the user's single session; dsh notifications become conversation
// events; dsh requests become cards. Client side: every device sees the same event log;
// user messages go through a persistent outbox so nothing is lost while the agent is away.
import { randomUUID } from 'node:crypto'
import {
  checkCardResponse,
  type AgentStatus,
  type Attachment,
  type Card,
  type CardResponse,
  type ClientMessage,
  type ConversationEvent,
  type ErrorCode,
  type Reminder,
  type ServerMessage,
  PROTOCOL_VERSION,
} from '@circle/protocol'
import { AgentHostErrors, AgentLink, RpcError, type JsonRpcId } from './agent-link.js'
import { parseModelRef } from './model-ref.js'
import type { NewEvent, OutboxItem, Store } from './store.js'
import { approvalCard, dshResult, promptBlocks, questionCard, reminderPrompt, translateSessionEvent, type PendingTool, type PromptAttachment } from './translate.js'

export interface ConversationOptions {
  store: Store
  /** `provider/model`. */
  model: string
  /** Working directory inside the agent container. */
  cwd: string
  /** The user's single dsh session. */
  sessionId: string
  keepaliveMs: number
  log: (line: string) => void
}

/** A connected client device, as the conversation sees it. */
export interface ClientPeer {
  deviceId: string
  send(message: ServerMessage): void
  close(code: number, reason: string): void
}

const RECENT_ON_CONNECT = 200
const MAX_REPLAY = 1000
/** Saving a large file in the container can take a while over a slow link. */
const ATTACHMENT_SAVE_TIMEOUT_MS = 120_000

type Phase = 'starting' | 'ready' | 'restarting' | 'unavailable'

export class Conversation {
  readonly agent: AgentLink
  private readonly store: Store
  private readonly log: (line: string) => void
  private readonly clients = new Set<ClientPeer>()
  /** Clients that sent `hello` and got their replay; only these receive live frames. */
  private readonly synced = new Set<ClientPeer>()

  private phase: Phase = 'starting'
  private detail: string | undefined
  private activity: 'idle' | 'running' = 'idle'
  /** Bumped whenever a new (re)initialization starts; stale ones stop early. */
  private readyGeneration = 0
  private readonly pendingTools = new Map<string, PendingTool>()
  private flushing: Promise<void> | undefined
  private flushAgain = false

  constructor(private readonly options: ConversationOptions) {
    this.store = options.store
    this.log = options.log
    this.agent = new AgentLink(
      {
        connected: () => this.onAgentConnected(),
        disconnected: () => this.onAgentDisconnected(),
        notification: (method, params) => this.onAgentNotification(method, params),
        request: (id, method, params) => this.onAgentRequest(id, method, params),
      },
      { keepaliveMs: options.keepaliveMs, log: options.log },
    )
  }

  status(): AgentStatus {
    const model = this.options.model
    if (!this.agent.connected) return { state: 'offline', model }
    const base = { model, ...(this.detail ? { detail: this.detail } : {}) }
    if (this.phase === 'ready') return { state: this.activity, ...base }
    return { state: this.phase, ...base }
  }

  // ------------------------------------------------------------------ agent side

  private onAgentConnected(): void {
    this.log('agent connected')
    void this.ensureReady()
  }

  private onAgentDisconnected(): void {
    this.log('agent disconnected')
    this.readyGeneration += 1
    this.phase = 'starting'
    this.detail = undefined
    this.broadcastStatus()
  }

  /** The runtime process is gone: end its turn for clients and close the questions it asked. */
  private forgetRuntime(): void {
    // dsh writes no turn/end for a turn cut short by its process exiting.
    if (this.activity === 'running') this.record({ kind: 'turn_end', outcome: 'aborted' })
    this.activity = 'idle'
    this.pendingTools.clear()
    for (const card of this.store.openCards()) this.closeCard(card.card.id, 'aborted')
    this.store.clearAllUndelivered()
  }

  /** Initializes the runtime (agent-host caches it) and resumes the user's session. Idempotent. */
  private async ensureReady(): Promise<void> {
    const generation = ++this.readyGeneration
    const stale = () => generation !== this.readyGeneration
    this.setPhase('starting')
    const route = parseModelRef(this.options.model)
    try {
      await this.agent.request('initialize', {
        cwd: this.options.cwd,
        provider: route.provider,
        model: route.model,
        approvalRequests: true,
        capabilities: { userQuestions: true },
      })
    } catch (error) {
      if (stale()) return
      const e = error as RpcError
      if (e.code === AgentHostErrors.alreadyInitialized) {
        this.setPhase('unavailable', `the agent runtime runs a different model than ${this.options.model}; restart the agent container`)
      } else if (e.code === AgentHostErrors.runtimeUnavailable) {
        this.setPhase('restarting') // runtime.started will bring us back here
      } else {
        this.setPhase('unavailable', `initialize failed: ${e.message}`)
      }
      this.log(`initialize failed: ${e.message}`)
      return
    }
    if (stale()) return
    try {
      await this.agent.request('session/resume', { sessionId: this.options.sessionId })
      this.log(`resumed session ${this.options.sessionId}`)
    } catch (error) {
      if (stale()) return
      const e = error as RpcError
      if (e.code === AgentHostErrors.runtimeUnavailable) return this.setPhase('restarting')
      // Not found: the first prompt creates it. Already owned: it is live in this runtime.
      this.log(`session ${this.options.sessionId} not resumed (${e.message}); continuing`)
    }
    if (stale()) return
    this.setPhase('ready')
    void this.flushOutbox()
  }

  private onAgentNotification(method: string, params: any): void {
    switch (method) {
      case 'session.event':
        if (params?.sessionId !== this.options.sessionId) return
        for (const event of translateSessionEvent(params.event, this.pendingTools)) this.record(event)
        return
      case 'session.status':
        if (params?.sessionId !== this.options.sessionId) return
        this.activity = params.status === 'running' ? 'running' : 'idle'
        if (this.phase === 'ready') this.broadcastStatus()
        return
      case 'user-question.cancelled': {
        const card = this.store.openCards().find(c => c.requestId === params?.requestId)
        if (card) this.closeCard(card.card.id, 'canceled')
        return
      }
      case 'circle/agent.hello':
        this.log(`agent-host ${params?.host?.version ?? '?'} (protocol ${params?.protocol ?? '?'}), runtime ${params?.runtime?.state ?? '?'}`)
        // agent-host forgets `initialized` (and the requests it would replay) whenever dsh
        // exits, so an uninitialized runtime is a new process — e.g. the container restarted
        // while we were apart. Whatever the previous one was doing or asking is gone.
        if (params?.runtime?.initialized === false) this.forgetRuntime()
        return
      case 'circle/runtime.exited':
        this.readyGeneration += 1
        this.forgetRuntime()
        this.setPhase('restarting')
        return
      case 'circle/runtime.started':
        void this.ensureReady()
        return
      case 'circle/backlog.dropped':
        this.record({
          kind: 'notice',
          level: 'warning',
          code: 'backlog_dropped',
          data: { count: Number(params?.count ?? 0) },
          text: `${params?.count ?? 'Some'} agent updates were lost while the gateway was disconnected.`,
        })
        return
      default:
        return // subagent.*, session.query.completed: not shown yet
    }
  }

  private onAgentRequest(id: JsonRpcId, method: string, params: any): void {
    if (method !== 'user-question/ask' && method !== 'approval/request') {
      this.agent.respondError(id, -32601, `the gateway does not handle ${method}`)
      return
    }
    const rpcId = JSON.stringify(id)
    // Answered while the agent was away: agent-host asks again after reconnecting.
    const answered = this.store.undeliveredCards().find(c => c.rpcId === rpcId)
    if (answered) {
      if (this.agent.respond(id, answered.undeliveredResponse)) this.store.clearUndelivered(answered.card.id)
      return
    }
    if (this.store.openCards().some(c => c.rpcId === rpcId)) return // asked again after a reconnect; already shown
    const cardId = `card_${randomUUID().replaceAll('-', '').slice(0, 16)}`
    const now = Date.now()
    const card: Card = method === 'user-question/ask' ? questionCard(cardId, params, now) : approvalCard(cardId, params, now, this.pendingTools)
    this.store.putCard({ card, rpcId, ...(method === 'user-question/ask' && params?.requestId ? { requestId: String(params.requestId) } : {}), status: 'open' })
    this.record({ kind: 'card', card })
  }

  // ------------------------------------------------------------------ client side

  addClient(peer: ClientPeer): void {
    this.clients.add(peer)
  }

  removeClient(peer: ClientPeer): void {
    this.clients.delete(peer)
    this.synced.delete(peer)
  }

  /** Closes every connection of a revoked device. */
  disconnectDevice(deviceId: string): void {
    for (const peer of this.clients) if (peer.deviceId === deviceId) peer.close(4001, 'device revoked')
  }

  handleClientMessage(peer: ClientPeer, message: ClientMessage): void {
    if (message.type === 'ping') return peer.send({ type: 'pong' })
    if (message.type === 'hello') return this.onHello(peer, message.since ?? null)
    if (!this.synced.has(peer)) return this.sendError(peer, 'hello_required', 'send "hello" first')
    switch (message.type) {
      case 'user_message':
        return this.onUserMessage(peer, message.id, message.text, message.attachments ?? [])
      case 'card_response':
        return this.onCardResponse(peer, message.cardId, message.response)
      case 'abort':
        return void this.onAbort(peer)
    }
  }

  private onHello(peer: ClientPeer, since: number | null): void {
    const latestSeq = this.store.latestSeq()
    let events: ConversationEvent[]
    let from: number
    if (since !== null && since <= latestSeq && latestSeq - since <= MAX_REPLAY) {
      events = this.store.eventsSince(since, MAX_REPLAY)
      from = since
    } else if (since !== null && since >= latestSeq) {
      events = []
      from = latestSeq
    } else {
      events = this.store.recentEvents(RECENT_ON_CONNECT)
      from = events.length > 0 ? events[0]!.seq - 1 : latestSeq
    }
    peer.send({
      type: 'ready',
      protocol: PROTOCOL_VERSION,
      serverId: this.store.serverId(),
      deviceId: peer.deviceId,
      agent: this.status(),
      pendingCards: this.store.openCards().map(c => c.card),
      latestSeq,
      replay: { from, count: events.length },
    })
    for (const event of events) peer.send({ type: 'event', event })
    this.synced.add(peer)
  }

  private onUserMessage(peer: ClientPeer, clientId: string, text: string, attachmentIds: string[]): void {
    const existing = this.store.hasUserMessage(clientId)
    if (existing !== undefined) {
      // A retry of something we already have (e.g. sent again after a reconnect).
      peer.send({ type: 'user_message_accepted', id: clientId, seq: existing, queued: this.store.outbox().some(o => o.clientId === clientId) })
      return
    }
    const attachments: Attachment[] = []
    for (const id of attachmentIds) {
      const attachment = this.store.getAttachment(id)
      if (!attachment) return this.sendError(peer, 'unknown_attachment', `attachment ${id} does not exist; upload it again`)
      attachments.push(attachment)
    }
    const event = this.record({ kind: 'user_message', clientId, text, deviceId: peer.deviceId, ...(attachments.length > 0 ? { attachments } : {}) })
    this.store.enqueuePrompt({ clientId, text, seq: event.seq, attachments: attachmentIds })
    const queued = !(this.agent.connected && this.phase === 'ready')
    peer.send({ type: 'user_message_accepted', id: clientId, seq: event.seq, queued })
    void this.flushOutbox()
  }

  private onCardResponse(peer: ClientPeer, cardId: string, response: CardResponse): void {
    const stored = this.store.getCard(cardId)
    if (!stored || stored.status !== 'open') return this.sendError(peer, 'unknown_card', `card ${cardId} is not waiting for an answer`)
    const problem = checkCardResponse(stored.card, response)
    if (problem) return this.sendError(peer, 'bad_response', problem)
    const result = dshResult(stored.card.kind, response)
    const delivered = this.agent.respond(JSON.parse(stored.rpcId) as JsonRpcId, result)
    this.closeCard(cardId, 'answered', response, peer.deviceId, delivered ? undefined : result)
  }

  private async onAbort(peer: ClientPeer): Promise<void> {
    if (!this.agent.connected || this.phase !== 'ready') return this.sendError(peer, 'agent_unavailable', 'the agent is not running')
    // The interrupted turn is recorded as turn_end { outcome: 'aborted' } when the runtime exits.
    try {
      await this.agent.request('circle/runtime.restart', undefined, 30_000)
    } catch (error) {
      this.sendError(peer, 'agent_unavailable', `could not stop the agent: ${(error as Error).message}`)
    }
  }

  // ------------------------------------------------------------------ reminders

  /**
   * A timed reminder came due: record it for every device and hand it to the agent through the
   * outbox (so it waits there while the agent is away), which tells the user in its own words.
   */
  remind(reminder: Reminder, now = Date.now()): void {
    const event = this.record({ kind: 'reminder_due', reminder })
    this.store.enqueuePrompt({ clientId: `reminder:${reminder.id}:${reminder.dueAt ?? now}`, text: reminderPrompt(reminder, now), seq: event.seq, attachments: [] })
    void this.flushOutbox()
  }

  /** Live, non-history frames (reminder changes) for every synced device. */
  broadcast(message: ServerMessage): void {
    for (const peer of this.synced) peer.send(message)
  }

  // ------------------------------------------------------------------ helpers

  /** Sends queued user messages to the agent, oldest first, one at a time. */
  private flushOutbox(): Promise<void> {
    if (this.flushing) {
      this.flushAgain = true
      return this.flushing
    }
    this.flushing = (async () => {
      do {
        this.flushAgain = false
        for (const item of this.store.outbox()) {
          if (!this.agent.connected || this.phase !== 'ready') return
          try {
            const contentBlocks = promptBlocks(item.text, await this.prepareAttachments(item))
            // session/query also understands dsh's native commands (/compact, /plan, /goal ...).
            await this.agent.request('session/query', { sessionId: this.options.sessionId, contentBlocks })
            this.store.removeFromOutbox(item.clientId)
          } catch (error) {
            const e = error as RpcError
            if (e.code === AgentHostErrors.runtimeUnavailable) return // stays queued
            this.store.removeFromOutbox(item.clientId)
            this.record({
              kind: 'notice',
              level: 'warning',
              code: 'delivery_failed',
              data: { clientId: item.clientId, reason: e.message },
              text: `A message could not be delivered: ${e.message}`,
            })
          }
        }
      } while (this.flushAgain)
    })().finally(() => {
      this.flushing = undefined
    })
    return this.flushing
  }

  /**
   * Gets a queued message's attachments ready for the agent: images as bytes, other files
   * saved in the container first (agent-host answers with the path the model can read).
   */
  private async prepareAttachments(item: OutboxItem): Promise<PromptAttachment[]> {
    const prepared: PromptAttachment[] = []
    for (const id of item.attachments) {
      const attachment = this.store.getAttachment(id)
      const data = this.store.attachmentData(id)
      if (!attachment || !data) throw new RpcError(-32000, `attachment ${id} is gone`)
      if (attachment.kind === 'image') {
        prepared.push({ kind: 'image', name: attachment.name, mimeType: attachment.mimeType, data })
        continue
      }
      let saved: { path?: unknown }
      try {
        saved = await this.agent.request('circle/attachment.save', { id, name: attachment.name, data: Buffer.from(data).toString('base64') }, ATTACHMENT_SAVE_TIMEOUT_MS)
      } catch (error) {
        const e = error as RpcError
        // An agent image from before attachments: agent-host passes the method on to dsh, which does not know it.
        if (e.code === -32601) throw new RpcError(e.code, 'the agent cannot receive files yet; update the agent image')
        throw error
      }
      if (typeof saved?.path !== 'string') throw new RpcError(-32000, 'the agent did not say where it saved the file')
      prepared.push({ kind: 'file', name: attachment.name, mimeType: attachment.mimeType, size: attachment.size, path: saved.path })
    }
    return prepared
  }

  private closeCard(cardId: string, reason: 'answered' | 'canceled' | 'aborted', response?: CardResponse, deviceId?: string, undelivered?: unknown): void {
    this.store.closeCard(cardId, undelivered)
    this.record({ kind: 'card_closed', cardId, reason, ...(response ? { response } : {}), ...(deviceId ? { deviceId } : {}) })
  }

  private record(event: NewEvent): ConversationEvent {
    const stored = this.store.appendEvent(event)
    for (const peer of this.synced) peer.send({ type: 'event', event: stored })
    return stored
  }

  private setPhase(phase: Phase, detail?: string): void {
    this.phase = phase
    this.detail = detail
    this.broadcastStatus()
  }

  private broadcastStatus(): void {
    const agent = this.status()
    for (const peer of this.synced) peer.send({ type: 'agent', agent })
  }

  private sendError(peer: ClientPeer, code: ErrorCode, message: string): void {
    peer.send({ type: 'error', code, message })
  }
}
