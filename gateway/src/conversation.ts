// One user's conversation: the agent connection, the devices watching it, and the glue.
//
// Agent side: when the agent connects (or its runtime restarts) the gateway brings the
// container's model settings up to date (settings.ts), initializes the runtime with the user's
// model and resumes the user's single session; dsh notifications become conversation
// events; dsh requests become cards. A changed model restarts the runtime once it is idle. Client side: every device sees the same event log;
// user messages go through a persistent outbox so nothing is lost while the agent is away.
import { randomUUID } from 'node:crypto'
import {
  checkCardResponse,
  type AgentStatus,
  type Attachment,
  type BackgroundTask,
  type Card,
  type CardResponse,
  type BrowserCard,
  type BrowserHandoffOutcome,
  type BrowserHandoffRequest,
  type CredentialCard,
  type ClientMessage,
  type CompactTrigger,
  type TokenUsage,
  type ConversationEvent,
  type ErrorCode,
  type CredentialStatus,
  type ExtensionInfo,
  type ExtensionInstallRequest,
  type ModelEntry,
  type ModelSettings,
  type MailAlert,
  type Reminder,
  type ServerMessage,
  PROTOCOL_VERSION,
} from '@circle/protocol'
import { AgentHostErrors, AgentLink, RpcError, type JsonRpcId } from './agent-link.js'
import { parseModelRef } from './model-ref.js'
import { SettingsError, type AgentCatalog, type ModelSettingsStore } from './settings.js'
import type { NewEvent, OutboxItem, Store } from './store.js'
import {
  approvalCard,
  delegationDescription,
  dshResult,
  promptBlocks,
  questionCard,
  mailPrompt,
  reminderPrompt,
  SUBAGENT_TOOLS,
  subagentResult,
  taskPrompt,
  translateSessionEvent,
  addUsage,
  type PendingTool,
  type PromptAttachment,
} from './translate.js'

export interface ConversationOptions {
  store: Store
  /** The model the agent runs, its reasoning effort and the user's custom endpoints. */
  settings: ModelSettingsStore
  /** Working directory inside the agent container. */
  cwd: string
  /** The user's single dsh session. */
  sessionId: string
  keepaliveMs: number
  log: (line: string) => void
}

/** How a credential card ended, for the tool waiting on it. Never the login itself. */
export type CredentialOutcome =
  | { status: 'provided'; secretId: string; saved: boolean }
  | { status: 'cancelled' } // the user dismissed it
  | { status: 'aborted' } // the agent stopped waiting, or the runtime restarted

export interface CredentialRequest {
  origin: string
  name?: string
  reason?: string
  toolCallId?: string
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
const SETTINGS_CALL_TIMEOUT_MS = 15_000
/** agent-host bounds its endpoint request below this. */
const DISCOVER_CALL_TIMEOUT_MS = 30_000
/** Installing a package downloads it and may run npm; give it time. */
const EXTENSION_INSTALL_TIMEOUT_MS = 5 * 60_000
/** How often the idle check looks. */
const IDLE_CHECK_MS = 60_000
/** A /compact can take a model call over a long history. */
const COMPACT_TIMEOUT_MS = 10 * 60_000
/** How long a /compact's trigger waits for its `compacted` event. */
const COMPACT_TRIGGER_TTL_MS = 10 * 60_000
const IDLE_TRIED_KEY = 'idle_compact_tried_seq'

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
  /** Token usage so far, by dsh session: the conversation's current turn, each subagent's run. */
  private readonly usage = new Map<string, TokenUsage>()
  /** Descriptions of delegation calls (`subagent`) whose child has not started yet, oldest first. */
  private readonly delegations: Array<string | undefined> = []
  /** Subagents started from the main session that are still running, by child session id. */
  private readonly background = new Map<string, BackgroundTask>()
  private flushing: Promise<void> | undefined
  private flushAgain = false

  /** The connected agent-host takes circle/settings.* (false for images that predate them). */
  private agentSupported = false
  /** The connected agent's model catalog. */
  private catalog: AgentCatalog | undefined
  /** The model and effort the runtime last initialized with, to roll back to if a new one fails. */
  private lastGood: { model: string; reasoning?: ModelSettings['reasoning'] } | undefined
  /** Set once we restarted a runtime that another model had initialized; cleared when one initializes. */
  private autoRestarted = false
  /** Settings changed during a turn; applied when the agent goes idle. */
  private pendingApply: { modelChanged: boolean; providersChanged: boolean } | undefined
  /** Provider keys from config.json waiting for the agent; `onDelivered` runs once all are in. */
  private pendingCredentials: { values: Record<string, string>; onDelivered: Array<() => void> } | undefined
  /** The delivery in progress; callers share it instead of sending the same keys twice. */
  private delivering: Promise<void> | undefined

  // Credential cards (see requestCredential): the tool call waiting on each, and the ones a device
  // is answering right now.
  private readonly credentialWaiters = new Map<string, (outcome: CredentialOutcome) => void>()
  private readonly answeringCredential = new Set<string>()
  // Browser cards (see requestBrowserHandoff): the tool call waiting on each.
  private readonly browserWaiters = new Map<string, (outcome: BrowserHandoffOutcome) => void>()
  /** The gateway asked for a /compact because the user is away, and it has not answered yet. */
  private idleCompacting = false
  /**
   * Who asked for the compaction in flight. dsh answers the /compact query at once and compacts in
   * the background, so this waits for the next `compacted` event (or expires).
   */
  private compactTrigger: { trigger: 'idle' | 'manual'; until: number } | undefined
  /** The compaction in progress, between dsh's compaction/start and compaction/end. */
  private compacting: { since: number; trigger: CompactTrigger } | undefined
  private readonly idleTimer: ReturnType<typeof setInterval>
  /** Installed packages changed while a turn ran: restart the runtime once it is idle. */
  private pendingExtensionRestart = false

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
    // Credential cards from before a restart: nothing polls for them any more.
    for (const stored of this.store.openCards()) if (stored.card.kind === 'credential' || stored.card.kind === 'browser') this.closeCard(stored.card.id, 'aborted')
    this.idleTimer = setInterval(() => void this.checkIdle(), IDLE_CHECK_MS)
    this.idleTimer.unref?.()
  }

  stop(): void {
    clearInterval(this.idleTimer)
  }

  /**
   * Compacts the conversation once the user has been away for the chosen number of hours
   * (ModelSettings.idleCompactHours), so their next message starts from a short context instead
   * of a cold, long one. Only when the agent is ready and idle with nothing queued, and once per
   * absence: not again until the user has written since. Answers whether it asked.
   */
  async checkIdle(now = Date.now()): Promise<boolean> {
    const hours = this.options.settings.idleCompactHours()
    if (hours <= 0 || this.idleCompacting) return false
    if (!this.agent.connected || this.phase !== 'ready' || this.activity !== 'idle' || this.store.outbox().length > 0) return false
    const lastUser = this.store.lastEventOfKind('user_message')
    if (!lastUser || now - lastUser.time < hours * 3_600_000) return false
    const lastCompact = this.store.lastEventOfKind('compacted')
    if (lastCompact && lastCompact.seq > lastUser.seq) return false
    if (this.store.getMeta(IDLE_TRIED_KEY) === String(lastUser.seq)) return false
    this.store.setMeta(IDLE_TRIED_KEY, String(lastUser.seq))
    this.idleCompacting = true
    this.compactTrigger = { trigger: 'idle', until: Date.now() + COMPACT_TRIGGER_TTL_MS }
    this.log(`user away ${hours}h: compacting the conversation`)
    try {
      // session/query understands dsh's own commands; /compact is not a user message.
      await this.agent.request('session/query', { sessionId: this.options.sessionId, contentBlocks: [{ type: 'text', text: '/compact' }] }, COMPACT_TIMEOUT_MS)
    } catch (error) {
      this.log(`idle compaction failed: ${(error as Error).message}`)
    } finally {
      this.idleCompacting = false
    }
    return true
  }

  /**
   * The user's /compact: compact the conversation now through dsh's own command (not a user
   * message). The `compacted` event follows from the agent's compaction events.
   */
  async compactNow(): Promise<{ text: string }> {
    if (!this.agent.connected || this.phase !== 'ready') throw new SettingsError(503, 'agent_offline', 'Circle 的 agent 现在不在线，等它连上再试。')
    if (this.activity !== 'idle' || this.idleCompacting) throw new SettingsError(409, 'busy', 'agent 正在工作，等它停下再压缩。')
    this.idleCompacting = true
    this.compactTrigger = { trigger: 'manual', until: Date.now() + COMPACT_TRIGGER_TTL_MS }
    try {
      // dsh accepts the command and compacts in the background; the `compacted` event marks the end.
      await this.agent.request('session/query', { sessionId: this.options.sessionId, contentBlocks: [{ type: 'text', text: '/compact' }] }, COMPACT_TIMEOUT_MS)
      return { text: '正在压缩对话。' }
    } catch (error) {
      this.compactTrigger = undefined
      throw new SettingsError(409, 'compact_failed', (error as Error).message)
    } finally {
      this.idleCompacting = false
    }
  }

  status(): AgentStatus {
    const model = this.options.settings.get().model
    if (!this.agent.connected) return { state: 'offline', model }
    const background = [...this.background.values()]
    const base = { model, ...(this.detail ? { detail: this.detail } : {}), ...(background.length > 0 ? { background } : {}), ...(this.compacting ? { compacting: this.compacting } : {}) }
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
    this.agentSupported = false
    this.catalog = undefined
    this.readyGeneration += 1
    this.phase = 'starting'
    this.detail = undefined
    this.compacting = undefined
    this.broadcastStatus()
  }

  /** The runtime process is gone: end its turn for clients and close the questions it asked. */
  private forgetRuntime(): void {
    // dsh writes no turn/end for a turn cut short by its process exiting.
    if (this.activity === 'running') {
      const usage = this.usage.get(this.options.sessionId)
      this.record({ kind: 'turn_end', outcome: 'aborted', ...(usage ? { usage } : {}) })
    }
    this.activity = 'idle'
    this.pendingTools.clear()
    this.usage.clear()
    // Subagents live in the runtime process: they are gone with it.
    for (const task of this.background.values()) this.record({ kind: 'subagent_finished', id: task.id, ...(task.description ? { description: task.description } : {}), outcome: 'aborted' })
    this.background.clear()
    this.delegations.length = 0
    this.compacting = undefined
    for (const card of this.store.openCards()) {
      this.closeCard(card.card.id, 'aborted')
      if (card.card.kind === 'credential') this.settleCredential(card.card.id, { status: 'aborted' })
      if (card.card.kind === 'browser') this.settleBrowser(card.card.id, { status: 'aborted' })
    }
    this.store.clearAllUndelivered()
  }

  /**
   * Brings the container's settings up to date, initializes the runtime (agent-host caches it)
   * with the user's model and resumes the user's session. Idempotent.
   */
  private async ensureReady(): Promise<void> {
    const generation = ++this.readyGeneration
    const stale = () => generation !== this.readyGeneration
    this.setPhase('starting')
    const synced = await this.syncAgentSettings()
    if (stale()) return
    if (synced === 'restarting') return this.setPhase('restarting') // runtime.started brings us back here
    const settings = this.options.settings.get()
    const route = parseModelRef(settings.model)
    try {
      await this.agent.request('initialize', {
        cwd: this.options.cwd,
        provider: route.provider,
        model: route.model,
        ...(settings.reasoning ? { reasoningEffort: settings.reasoning } : {}),
        approvalRequests: true,
        capabilities: { userQuestions: true },
      })
    } catch (error) {
      if (stale()) return
      const e = error as RpcError
      this.log(`initialize failed: ${e.message}`)
      if (e.code === AgentHostErrors.alreadyInitialized) {
        // The runtime still runs the previous model (the gateway restarted, or the model changed
        // while it was away). The gateway owns the model, so restart the runtime, once.
        if (this.autoRestarted) return this.setPhase('unavailable', `the agent runtime runs a different model than ${settings.model}; restart the agent container`)
        this.autoRestarted = true
        this.log(`the runtime runs another model; restarting it for ${settings.model}`)
        this.agent.request('circle/runtime.restart', undefined, 30_000).catch(() => {})
        return this.setPhase('restarting')
      }
      if (e.code === AgentHostErrors.runtimeUnavailable) return this.setPhase('restarting') // runtime.started will bring us back here
      const good = this.lastGood
      if (good && (good.model !== settings.model || good.reasoning !== settings.reasoning)) {
        // A new model the agent refused: back to the one that worked, so the user keeps an agent.
        this.log(`rolling back to ${good.model}`)
        const restored = this.options.settings.rollback(good, e.message)
        this.broadcast({ type: 'settings', settings: { ...restored, lastError: this.options.settings.lastError() } })
        this.record({ kind: 'notice', level: 'warning', code: 'model_rejected', data: { model: settings.model, reason: e.message }, text: `The agent could not use ${settings.model} (${e.message}); it is back on ${good.model}.` })
        return void this.ensureReady()
      }
      return this.setPhase('unavailable', `initialize failed: ${e.message}`)
    }
    this.lastGood = { model: settings.model, ...(settings.reasoning ? { reasoning: settings.reasoning } : {}) }
    this.autoRestarted = false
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
      case 'session.event': {
        // A subagent's own session: not shown, but its tool calls are remembered so an approval
        // card it asks for can show the call.
        if (params?.event?.type === 'assistant/message' && typeof params.sessionId === 'string') {
          const total = addUsage(this.usage.get(params.sessionId), params.event.data?.usage)
          if (total) this.usage.set(params.sessionId, total)
        }
        if (params?.sessionId !== this.options.sessionId) return void translateSessionEvent(params?.event, this.pendingTools)
        const event = params.event
        if (event?.type === 'tool/call' && SUBAGENT_TOOLS.has(String(event.data?.name))) this.delegations.push(delegationDescription(event.data?.arguments))
        if (event?.type === 'compaction/start') {
          const asked = this.compactTrigger && this.compactTrigger.until > Date.now() ? this.compactTrigger.trigger : 'auto'
          this.compacting = { since: Date.now(), trigger: asked }
          this.broadcastStatus()
        } else if (event?.type === 'compaction/end') {
          const failed = typeof event.data?.error === 'string' || (event.data?.error !== undefined && event.data?.error !== null)
          if (failed) {
            if (this.compacting?.trigger === 'manual' || this.compactTrigger?.trigger === 'manual') this.compactTrigger = undefined
            this.record({ kind: 'notice', level: 'warning', code: 'compact_failed', text: 'Compacting the conversation failed; it was left as it was.' })
          }
          this.compacting = undefined
          this.broadcastStatus()
        }
        for (const translated of translateSessionEvent(event, this.pendingTools)) {
          if (translated.kind === 'turn_end') {
            const usage = this.usage.get(this.options.sessionId)
            this.usage.delete(this.options.sessionId)
            this.record(usage ? { ...translated, usage } : translated)
            continue
          }
          if (translated.kind !== 'compacted') {
            this.record(translated)
            continue
          }
          const asked = this.compactTrigger && this.compactTrigger.until > Date.now() ? this.compactTrigger.trigger : undefined
          this.compactTrigger = undefined
          this.record(asked ? { ...translated, trigger: asked } : translated)
        }
        return
      }
      case 'subagent.started': {
        if (params?.parentSessionId !== this.options.sessionId || typeof params.childSessionId !== 'string') return
        const description = this.delegations.shift()
        const task: BackgroundTask = { id: params.childSessionId, ...(description ? { description } : {}), startedAt: Date.now() }
        this.background.set(task.id, task)
        this.record({ kind: 'subagent_started', id: task.id, ...(description ? { description } : {}) })
        this.broadcastStatus()
        return
      }
      case 'subagent.finished': {
        if (params?.parentSessionId !== this.options.sessionId || typeof params.childSessionId !== 'string') return
        const task = this.background.get(params.childSessionId)
        this.background.delete(params.childSessionId)
        const usage = this.usage.get(params.childSessionId)
        this.usage.delete(params.childSessionId)
        this.record({ kind: 'subagent_finished', id: params.childSessionId, ...(task?.description ? { description: task.description } : {}), ...subagentResult(params), ...(usage ? { usage } : {}) })
        this.broadcastStatus()
        return
      }
      case 'session.status':
        if (params?.sessionId !== this.options.sessionId) return
        this.activity = params.status === 'running' ? 'running' : 'idle'
        if (this.phase === 'ready') this.broadcastStatus()
        if (this.activity === 'idle' && this.pendingApply) void this.applySettings(this.pendingApply)
        if (this.activity === 'idle' && this.pendingExtensionRestart) void this.restartForExtensions()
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
        return // session.query.completed: not shown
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
    const cardId = newCardId()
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
    if (stored.card.kind === 'credential') {
      // Dismissed: the only answer a credential card takes here.
      this.closeCard(cardId, 'answered', response, peer.deviceId)
      return this.settleCredential(cardId, { status: 'cancelled' })
    }
    if (stored.card.kind === 'browser') {
      this.closeCard(cardId, 'answered', response, peer.deviceId)
      return this.settleBrowser(cardId, response.action === 'done' ? { status: 'done', ...(response.note ? { note: response.note } : {}) } : { status: 'cancelled' })
    }
    const result = dshResult(stored.card.kind, response)
    const delivered = this.agent.respond(JSON.parse(stored.rpcId) as JsonRpcId, result)
    this.closeCard(cardId, 'answered', response, peer.deviceId, delivered ? undefined : result)
  }

  // ------------------------------------------------------------------ credential cards
  //
  // A tool in the agent needs a login the user has not saved. It opens a card here and waits; the
  // user types the login on a device, which sends it to the gateway's POST /v1/cards/:id/credential
  // and on to browserd (gateway.ts). Only the handle comes back here, and goes to the waiting tool.

  /**
   * Opens a credential card. `outcome` settles when the user answers or dismisses it, the agent
   * stops waiting (`signal`), or the runtime restarts.
   */
  requestCredential(request: CredentialRequest, signal: AbortSignal): { cardId: string; outcome: Promise<CredentialOutcome> } {
    const card: CredentialCard = { id: newCardId(), kind: 'credential', createdAt: Date.now(), ...request }
    this.store.putCard({ card, rpcId: JSON.stringify(`credential:${card.id}`), status: 'open' })
    this.record({ kind: 'card', card })
    const outcome = new Promise<CredentialOutcome>(resolve => this.credentialWaiters.set(card.id, resolve))
    const withdraw = () => {
      if (!this.credentialWaiters.has(card.id) || this.store.getCard(card.id)?.status !== 'open') return
      this.closeCard(card.id, 'canceled')
      this.settleCredential(card.id, { status: 'aborted' })
    }
    if (signal.aborted) withdraw()
    else signal.addEventListener('abort', withdraw, { once: true })
    void outcome.then(() => signal.removeEventListener('abort', withdraw))
    return { cardId: card.id, outcome }
  }

  /** A device starts answering: the open credential card, unless another device is already at it. */
  beginCredentialAnswer(cardId: string): CredentialCard | undefined {
    const stored = this.store.getCard(cardId)
    if (!stored || stored.card.kind !== 'credential' || stored.status !== 'open' || this.answeringCredential.has(cardId)) return undefined
    this.answeringCredential.add(cardId)
    return stored.card
  }

  /** The login reached browserd (`result`), or did not (undefined: the card stays open). */
  endCredentialAnswer(cardId: string, result?: { secretId: string; saved: boolean }, deviceId?: string): void {
    this.answeringCredential.delete(cardId)
    if (!result) return
    const stored = this.store.getCard(cardId)
    if (stored?.status !== 'open') return // the agent stopped waiting meanwhile
    this.closeCard(cardId, 'answered', { action: 'provided', ...result }, deviceId)
    this.settleCredential(cardId, { status: 'provided', ...result })
  }

  private settleCredential(cardId: string, outcome: CredentialOutcome): void {
    const waiter = this.credentialWaiters.get(cardId)
    this.credentialWaiters.delete(cardId)
    waiter?.(outcome)
  }

  // ------------------------------------------------------------------ browser cards
  //
  // A tool in the agent needs the user to do something in its browser (a captcha, a phone check).
  // It opens a card here and waits; the user takes the browser over in the 浏览器 panel and says
  // done on the card, or hands the browser back there (finishBrowserHandoffs).

  /** Opens a browser card. `outcome` settles when the user is done or skips it, the agent stops waiting, or the runtime restarts. */
  requestBrowserHandoff(request: BrowserHandoffRequest, signal: AbortSignal): { cardId: string; outcome: Promise<BrowserHandoffOutcome> } {
    const card: BrowserCard = { id: newCardId(), kind: 'browser', createdAt: Date.now(), ...request }
    this.store.putCard({ card, rpcId: JSON.stringify(`browser:${card.id}`), status: 'open' })
    this.record({ kind: 'card', card })
    const outcome = new Promise<BrowserHandoffOutcome>(resolve => this.browserWaiters.set(card.id, resolve))
    const withdraw = () => {
      if (!this.browserWaiters.has(card.id) || this.store.getCard(card.id)?.status !== 'open') return
      this.closeCard(card.id, 'canceled')
      this.settleBrowser(card.id, { status: 'aborted' })
    }
    if (signal.aborted) withdraw()
    else signal.addEventListener('abort', withdraw, { once: true })
    void outcome.then(() => signal.removeEventListener('abort', withdraw))
    return { cardId: card.id, outcome }
  }

  /** The user handed the browser back from the live view: that answers every open browser card. */
  finishBrowserHandoffs(deviceId?: string): void {
    for (const stored of this.store.openCards()) {
      if (stored.card.kind !== 'browser') continue
      this.closeCard(stored.card.id, 'answered', { action: 'done' }, deviceId)
      this.settleBrowser(stored.card.id, { status: 'done' })
    }
  }

  private settleBrowser(cardId: string, outcome: BrowserHandoffOutcome): void {
    const waiter = this.browserWaiters.get(cardId)
    this.browserWaiters.delete(cardId)
    waiter?.(outcome)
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

  // ------------------------------------------------------------------ settings

  /**
   * Asks agent-host for its settings state and fixes what differs: hands over keys from
   * config.json and sends the custom endpoints. 'restarting' when that restarts the runtime.
   * Agent images that predate settings answer -32601 and keep running with their own setup.
   */
  private async syncAgentSettings(): Promise<'ok' | 'restarting' | 'legacy'> {
    let status: { hash?: unknown }
    try {
      status = await this.agent.request('circle/settings.status', undefined, SETTINGS_CALL_TIMEOUT_MS)
    } catch (error) {
      const e = error as RpcError
      if (e.code === -32601) {
        this.agentSupported = false
        return 'legacy'
      }
      // An old agent-host forwards unknown methods to dsh, which may be restarting.
      if (e.code === AgentHostErrors.runtimeUnavailable) return 'restarting'
      this.log(`settings status failed: ${e.message}`)
      return 'legacy'
    }
    this.agentSupported = true
    if (!this.catalog) {
      try {
        const catalog = await this.agent.request<AgentCatalog>('circle/models.list', undefined, SETTINGS_CALL_TIMEOUT_MS)
        if (Array.isArray(catalog?.providers) && catalog.providers.length > 0) this.catalog = catalog
      } catch (error) {
        this.log(`model catalog unavailable: ${(error as Error).message}`)
      }
    }
    await this.deliverPendingCredentials()
    const hash = this.options.settings.agentHash()
    const routes = this.options.settings.agentRoutes()
    const compaction = this.options.settings.agentCompaction()
    const context = this.options.settings.agentContext()
    const overrides = this.options.settings.agentOverrides()
    // A fresh container has no settings file, which means no endpoints and the default compaction: nothing to restart for.
    if (status.hash === hash || (status.hash === null && Object.keys(routes).length === 0 && !compaction && !context && !overrides)) return 'ok'
    try {
      const result = await this.agent.request<{ restarting?: boolean }>(
        'circle/settings.apply',
        { hash, providers: routes, ...(compaction ? { compaction } : {}), ...(context ? { context } : {}), ...(overrides ? { overrides } : {}) },
        SETTINGS_CALL_TIMEOUT_MS,
      )
      this.log('sent the model endpoints to the agent')
      return result?.restarting ? 'restarting' : 'ok'
    } catch (error) {
      this.log(`could not send the model endpoints: ${(error as Error).message}`)
      return 'ok'
    }
  }

  /** Keys from config.json: handed to the agent when it is next connected (now, if it is). */
  queueCredentials(values: Record<string, string>, onDelivered: () => void): void {
    if (Object.keys(values).length === 0) return
    // Merge with keys still waiting, keeping every caller's callback.
    const pending = (this.pendingCredentials ??= { values: {}, onDelivered: [] })
    Object.assign(pending.values, values)
    pending.onDelivered.push(onDelivered)
    if (this.agent.connected && this.agentSupported) void this.deliverPendingCredentials()
  }

  private deliverPendingCredentials(): Promise<void> {
    this.delivering ??= this.deliverOnce().finally(() => {
      this.delivering = undefined
    })
    return this.delivering
  }

  private async deliverOnce(): Promise<void> {
    const pending = this.pendingCredentials
    if (!pending) return
    for (const [name, value] of Object.entries(pending.values)) {
      try {
        await this.agent.request('circle/credentials.set', { name, value }, SETTINGS_CALL_TIMEOUT_MS)
        if (pending.values[name] === value) delete pending.values[name] // a newer value waits for the next round
        this.log(`handed ${name} from config.json to the agent`)
      } catch (error) {
        this.log(`could not hand ${name} to the agent: ${(error as Error).message}`)
      }
    }
    if (Object.keys(pending.values).length === 0 && this.pendingCredentials === pending) {
      this.pendingCredentials = undefined
      for (const done of pending.onDelivered) done()
    }
  }

  /** The model catalog of the connected agent, fetched on demand. */
  async agentCatalog(): Promise<AgentCatalog | undefined> {
    if (!this.catalog && this.agent.connected && this.agentSupported) {
      try {
        const catalog = await this.agent.request<AgentCatalog>('circle/models.list', undefined, SETTINGS_CALL_TIMEOUT_MS)
        if (Array.isArray(catalog?.providers) && catalog.providers.length > 0) this.catalog = catalog
      } catch {
        // stays unknown
      }
    }
    return this.catalog
  }

  agentSettingsInfo(): { connected: boolean; supported: boolean } {
    return { connected: this.agent.connected, supported: this.agent.connected && this.agentSupported }
  }

  /**
   * Puts changed settings into effect. New endpoints go to agent-host, which restarts the runtime;
   * a new model alone restarts it here. Either way `runtime.started` initializes the new model.
   * During a turn this waits until the agent is idle.
   */
  async applySettings(change: { modelChanged: boolean; providersChanged: boolean }): Promise<void> {
    const settings = this.options.settings.get()
    this.broadcast({ type: 'settings', settings: { ...settings, ...(this.options.settings.lastError() ? { lastError: this.options.settings.lastError() } : {}) } })
    if (!this.agent.connected) return // the next connection starts with them
    if (this.activity === 'running') {
      this.pendingApply = { modelChanged: change.modelChanged || !!this.pendingApply?.modelChanged, providersChanged: change.providersChanged || !!this.pendingApply?.providersChanged }
      this.log('settings changed during a turn; applying them when it ends')
      return
    }
    this.pendingApply = undefined
    if (change.providersChanged && this.agentSupported) {
      const synced = await this.syncAgentSettings()
      if (synced === 'restarting' || !change.modelChanged) return
    }
    if (change.modelChanged) {
      this.log(`switching the agent to ${settings.model}${settings.reasoning ? ` (reasoning ${settings.reasoning})` : ''}`)
      try {
        await this.agent.request('circle/runtime.restart', undefined, 30_000)
      } catch (error) {
        this.log(`could not restart the runtime: ${(error as Error).message}`)
      }
    }
  }

  /** Relays a key to the agent's credential store. The value is not logged or kept. */
  async setCredential(name: string, value: string | undefined): Promise<CredentialStatus> {
    if (!this.agent.connected) throw new SettingsError(503, 'agent_offline', 'the agent is offline; try again when it is connected')
    if (!this.agentSupported) throw new SettingsError(501, 'agent_outdated', 'this agent image cannot store keys yet; update circle-agent')
    try {
      return value === undefined
        ? await this.agent.request<CredentialStatus>('circle/credentials.unset', { name }, SETTINGS_CALL_TIMEOUT_MS)
        : await this.agent.request<CredentialStatus>('circle/credentials.set', { name, value }, SETTINGS_CALL_TIMEOUT_MS)
    } catch (error) {
      const e = error as RpcError
      throw new SettingsError(e.code === -32602 ? 400 : 503, e.code === -32602 ? 'invalid' : 'agent_unavailable', e.message)
    }
  }

  /**
   * Asks agent-host which models an endpoint serves (`circle/models.discover`). It runs in the
   * container, so `localhost` and `host.docker.internal` mean what they mean to the agent. The key
   * is passed through and not kept.
   */
  async discoverModels(params: { api: string; baseURL: string; key?: string; keyName?: string }): Promise<ModelEntry[]> {
    if (!this.agent.connected) throw new SettingsError(503, 'agent_offline', 'the agent is offline; try again when it is connected')
    if (!this.agentSupported) throw new SettingsError(501, 'agent_outdated', 'this agent image cannot list models yet; update circle-agent')
    try {
      const result = await this.agent.request<{ models?: ModelEntry[] }>('circle/models.discover', params, DISCOVER_CALL_TIMEOUT_MS)
      return Array.isArray(result?.models) ? result.models : []
    } catch (error) {
      const e = error as RpcError
      if (e.code === -32601) throw new SettingsError(501, 'agent_outdated', 'this agent image cannot list models yet; update circle-agent')
      throw new SettingsError(e.code === -32602 ? 400 : 502, e.code === -32602 ? 'invalid' : 'discovery_failed', e.message)
    }
  }

  async credentialStatus(names: string[]): Promise<Record<string, CredentialStatus> | undefined> {
    if (!this.agent.connected || !this.agentSupported || names.length === 0) return undefined
    try {
      const result = await this.agent.request<{ credentials?: Record<string, CredentialStatus> }>('circle/credentials.status', { names }, SETTINGS_CALL_TIMEOUT_MS)
      return result?.credentials
    } catch {
      return undefined
    }
  }

  // ------------------------------------------------------------------ reminders

  /**
   * A timed reminder came due (or the user started a scheduled task by hand, `manual`): record it
   * for every device and hand it to the agent through the outbox (so it waits there while the agent
   * is away). A reminder is told to the user in the agent's own words; a task is run in the
   * background and reported.
   */
  remind(reminder: Reminder, now = Date.now(), manual = false): void {
    const event = this.record({ kind: 'reminder_due', reminder })
    const text = reminder.task ? taskPrompt(reminder, now, manual) : reminderPrompt(reminder, now)
    this.store.enqueuePrompt({ clientId: `reminder:${reminder.id}:${reminder.firedAt ?? reminder.dueAt ?? now}`, text, seq: event.seq, attachments: [] })
    void this.flushOutbox()
  }

  /**
   * The mail watch found mail worth the user's attention: record it for every device and hand it
   * to the agent like a reminder, to tell the user in its own words.
   */
  mailAlert(connector: string, alerts: MailAlert[], now = Date.now()): void {
    const event = this.record({ kind: 'mail_alert', connector, alerts })
    this.store.enqueuePrompt({ clientId: `mail:${connector}:${event.seq}`, text: mailPrompt(alerts, now), seq: event.seq, attachments: [] })
    void this.flushOutbox()
  }

  /** A recap the 回顾 plugin wrote while the user was away: shown in the conversation as is. */
  recap(input: { title: string; text: string; sources?: string[] }): ConversationEvent {
    return this.record({ kind: 'recap', title: input.title, text: input.text, ...(input.sources?.length ? { sources: input.sources } : {}) })
  }

  /** When the user last wrote, and the last recap: for background work that waits until they are away. */
  activitySummary(): { lastUserAt?: number; lastRecapAt?: number } {
    const user = this.store.lastEventOfKind('user_message')
    const recap = this.store.lastEventOfKind('recap')
    return { ...(user ? { lastUserAt: user.time } : {}), ...(recap ? { lastRecapAt: recap.time } : {}) }
  }

  // ------------------------------------------------------------------ installed plugins and connectors

  /**
   * The packages the user installed, as agent-host keeps them. Undefined while the agent is
   * offline; throws SettingsError(501) for an agent that cannot install packages.
   */
  async extensions(): Promise<ExtensionInfo[] | undefined> {
    if (!this.agent.connected) return undefined
    const answer = await this.extensionCall('circle/extensions.list', {}, SETTINGS_CALL_TIMEOUT_MS)
    return Array.isArray(answer?.extensions) ? (answer.extensions as ExtensionInfo[]) : []
  }

  async installExtension(request: ExtensionInstallRequest): Promise<ExtensionInfo> {
    const answer = await this.extensionCall('circle/extensions.install', request, EXTENSION_INSTALL_TIMEOUT_MS)
    this.requestExtensionRestart()
    return answer.extension as ExtensionInfo
  }

  async setExtensionEnabled(id: string, enabled: boolean): Promise<ExtensionInfo> {
    const answer = await this.extensionCall('circle/extensions.set', { id, enabled }, SETTINGS_CALL_TIMEOUT_MS)
    this.requestExtensionRestart()
    return answer.extension as ExtensionInfo
  }

  async removeExtension(id: string): Promise<void> {
    await this.extensionCall('circle/extensions.remove', { id }, SETTINGS_CALL_TIMEOUT_MS)
    this.requestExtensionRestart()
  }

  /** The agent's context report (circle-agent bundle/lib/context.js), or null before it measured one. */
  async contextReport(): Promise<Record<string, any> | null> {
    return (await this.contextCall('circle/context.report', undefined)) as Record<string, any> | null
  }

  async readMemory(): Promise<{ text: string }> {
    return (await this.contextCall('circle/context.memory.get', undefined)) as { text: string }
  }

  async writeMemory(text: string): Promise<{ text: string }> {
    return (await this.contextCall('circle/context.memory.set', { text })) as { text: string }
  }

  private async contextCall(method: string, params: unknown): Promise<unknown> {
    if (!this.agent.connected) throw new SettingsError(503, 'agent_offline', 'Circle 的 agent 现在不在线，等它连上再试。')
    try {
      return await this.agent.request(method, params, SETTINGS_CALL_TIMEOUT_MS)
    } catch (error) {
      const e = error as RpcError
      if (e.code === -32601) throw new SettingsError(501, 'unsupported', '这个版本的 agent 还不能管理上下文，先更新 Circle。')
      if (e.code === -32602) throw new SettingsError(400, 'invalid', e.message)
      throw new SettingsError(409, 'agent_error', e.message)
    }
  }

  private async extensionCall(method: string, params: unknown, timeoutMs: number): Promise<any> {
    if (!this.agent.connected) throw new SettingsError(503, 'agent_offline', 'Circle 的 agent 现在不在线，等它连上再试。')
    try {
      return await this.agent.request(method, params, timeoutMs)
    } catch (error) {
      const e = error as RpcError
      if (e.code === -32601) throw new SettingsError(501, 'unsupported', '这个版本的 agent 还不能安装插件，先更新 Circle。')
      if (e.code === -32602) throw new SettingsError(400, 'invalid', e.message)
      if (e.code === -32004) throw new SettingsError(404, 'not_found', e.message)
      throw new SettingsError(409, 'install_failed', e.message)
    }
  }

  /** Packages load when dsh starts: restart it now if idle, else when the turn ends. */
  private requestExtensionRestart(): void {
    if (this.activity === 'running') {
      this.pendingExtensionRestart = true
      return
    }
    void this.restartForExtensions()
  }

  private async restartForExtensions(): Promise<void> {
    this.pendingExtensionRestart = false
    try {
      await this.agent.request('circle/runtime.restart', undefined, 30_000)
      this.log('runtime restarting to load the installed plugins')
    } catch (error) {
      this.log(`could not restart the runtime for plugins: ${(error as Error).message}`)
    }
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

const newCardId = () => `card_${randomUUID().replaceAll('-', '').slice(0, 16)}`
