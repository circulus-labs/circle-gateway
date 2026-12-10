// circle-gateway, single-user mode: two entry points on two ports.
//
//   client entry (public)     GET /v1/info · POST /v1/pair · GET/DELETE /v1/devices · GET /v1/history
//                             GET /v1/connectors · POST /v1/connectors/:id/connect · DELETE /v1/connectors/:id
//                             PUT /v1/connectors/:id/tools/:tool (a tool's allow / ask / deny)
//                             PUT /v1/connectors/:id/token (GitHub, Notion, Hugging Face: a personal token)
//                             GET/POST /v1/extensions · PUT/DELETE /v1/extensions/:id (installed packages, relayed to agent-host)
//                             GET /v1/plugins · PUT /v1/plugins/:id (on / off) · PUT /v1/plugins/:id/tools/:tool
//                             PUT/DELETE /v1/plugins/:id/keys/:name (relayed to the agent's credential store)
//                             POST /v1/attachments · GET /v1/attachments/:id
//                             GET/POST /v1/reminders · PATCH/DELETE /v1/reminders/:id · POST /v1/reminders/:id/run
//                             GET /v1/feeds · PATCH /v1/feeds/:id · GET /v1/feeds/:id/image · POST /v1/feeds/refresh
//                             GET/PATCH /v1/settings · PUT/DELETE /v1/settings/credentials/:name · GET /v1/models
//                             GET /v1/papers · GET /v1/papers/:id/pdf · GET /v1/papers/documents/:kind/:name
//                             GET/POST /v1/secrets · PUT/DELETE /v1/secrets/:id · POST /v1/cards/:id/credential
//                             POST /v1/e2e/pairing (home mode: a pairing code for a device that comes through the relay)
//                             WS /v1/browser (home mode, with browserd)
//                             GET/PUT /v1/browser/provider · WS /v1/browser/link (the user's Chrome, through Circle's extension)
//                             GET /v1/oauth/callback (the browser, back from the provider)
//                             GET /v1/push · PUT/DELETE /v1/push/subscription · POST /v1/push/test (Web Push)
//                             WS /v1/client (Circle client protocol) · GET /healthz
//   agent entry (internal)    WS /v1/agent (dsh SDK JSON-RPC; the agent container dials in) · GET /healthz
//                             GET /v1/agent/connectors · POST /v1/agent/connectors/:id/token
//                             GET /v1/agent/plugins
//                             GET/POST /v1/agent/reminders · PATCH/DELETE /v1/agent/reminders/:id
//                             PUT/DELETE /v1/agent/papers/:id · PUT /v1/agent/papers/:id/pdf
//                             PUT/DELETE /v1/agent/papers/documents/:kind/:name
//                             POST /v1/agent/credential-requests (answers once the user has)
//                             POST /v1/agent/browser-handoffs (answers once the user is done)
//                             GET/POST /v1/agent/feeds · PUT /v1/agent/feeds/:id/image · GET/PUT /v1/agent/feeds/state
//                             GET /v1/agent/history (the conversation's words, for the user profile)
//                             GET /v1/agent/mail (recent mail alerts, for the morning brief)
//                             GET /v1/agent/activity · POST /v1/agent/recap (the 回顾 plugin)
//
// Multi-tenant mode (SaaS, with circle-server) will route by user; not built yet.
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  ATTACHMENT_SIZE_LIMIT,
  FEED_IMAGE_LIMIT,
  IMAGE_MIME_TYPES,
  PAPER_DOCUMENT_KINDS,
  PAPER_DOCUMENT_LIMIT,
  PAPER_DOCUMENT_NAME,
  PAPER_ID,
  PAPER_PDF_LIMIT,
  PROTOCOL_VERSION,
  SECRET_ID,
  WS_AUTH_PREFIX,
  WS_SUBPROTOCOL,
  parseClientMessage,
  parsePaperDocumentInput,
  parsePaperInput,
  parseReminderInput,
  parseModelDiscoveryRequest,
  parseSettingsPatch,
  type CredentialRequest,
  type ModelDiscoveryResponse,
  type AgentHistoryResponse,
  type BrowserClientMessage,
  type BrowserLinkFrame,
  type BrowserProviderInfo,
  type FeedsResponse,
  type SettingsResponse,
  type PaperDocumentKind,
  type PapersResponse,
  type HistoryResponse,
  type ConnectRequest,
  type ConnectResponse,
  type ConnectorFinished,
  type ConnectorFinishRequest,
  type MailAlert,
  type MailWatchRequest,
  type PushInfo,
  type PushPayload,
  type ToolPolicyRequest,
  type PluginEnabledRequest,
  type PluginsResponse,
  type ConnectorsResponse,
  type ConnectorTokenRequest,
  type AgentActivity,
  type ExtensionPatch,
  type ContextReport,
  type ExtensionsResponse,
  MEMORY_TEXT_LIMIT,
  parseExtensionInstall,
  RECAP_TEXT_LIMIT,
  type InfoResponse,
  type PairResponse,
  type Reminder,
  type RemindersResponse,
  type ServerMessage,
  type UploadAttachmentResponse,
  type CredentialAnswer,
  type CredentialAnswerResponse,
  type SecretInfo,
  type SecretInput,
  type SecretsResponse,
  SECRET_POLICIES,
} from '@circle/protocol'
import { AgentCloseCodes } from './agent-link.js'
import { BrowserdAdmin, BrowserdError } from './browser.js'
import { CONNECTOR_ERROR_STATUS, ConnectorError, Connectors } from './connectors.js'
import { Conversation, type ClientPeer } from './conversation.js'
import { FeedError, Feeds, parseFeedStatePatch } from './feeds.js'
import { parseModelRef } from './model-ref.js'
import { PluginError, Plugins } from './plugins.js'
import { Push, PushError, type PushOptions } from './push.js'
import { ReminderInvalid, ReminderNotFound, Reminders } from './reminders.js'
import { ModelSettingsStore, SettingsError } from './settings.js'
import { hashSecret, Store } from './store.js'

export interface GatewayOptions {
  store: Store
  /** Plain-text agent credential; only its hash is compared. */
  agentToken: string
  /** The model (`provider/model`) until settings say otherwise. */
  model: string
  /** config.json: seeds the settings on install, imported again when its settings change (settings.ts). */
  configFile?: string
  cwd: string
  sessionId: string
  client: { host: string; port: number }
  agent: { host: string; port: number }
  version: string
  /** OAuth apps and grants; defaults to none configured. */
  connectors?: Connectors
  /**
   * Base URL browsers use to reach the client entry, for OAuth redirects. Defaults to the
   * Host the client called `connect` with, which is right when the browser runs on that machine.
   */
  publicUrl?: string
  keepaliveMs?: number
  /** Start a feed that never had anything with Circle's welcome notes (feeds.ts); default true. */
  feedWelcome?: boolean
  /**
   * browserd's admin socket (home mode in the agent container): turns on the "secrets" and
   * "browser" features, i.e. /v1/secrets and the live view at WS /v1/browser.
   */
  browserAdminSocket?: string
  /**
   * Home mode: the end-to-end endpoint. A device on the loopback entry (the Mac app next to its
   * own agent) asks it for pairing codes, and a device revoked here is dropped there too.
   */
  e2e?: {
    createPairing(): { code: string; fingerprint: string; expiresAt: number }
    forgetDevice(deviceId: string): void
    /** The relay devices pair through, for the loopback client to show. */
    relay?(): { url: string; connected: boolean } | undefined
  }
  /** Web Push (push.ts): the VAPID contact; tests also a fake push service. */
  push?: Pick<PushOptions, 'contact' | 'allowHttp' | 'fetch'>
  log?: (line: string) => void
}

const MAX_BODY = 16 * 1024
const PAIR_FAILURE_LIMIT = 10
const PAIR_FAILURE_WINDOW_MS = 10 * 60_000

export class Gateway {
  readonly conversation: Conversation
  readonly connectors: Connectors
  readonly plugins: Plugins
  readonly reminders: Reminders
  readonly feeds: Feeds
  readonly settings: ModelSettingsStore
  readonly push: Push
  private readonly store: Store
  private readonly log: (line: string) => void
  private readonly agentTokenHash: Buffer
  private clientServer: Server | undefined
  private agentServer: Server | undefined
  private readonly clientWss: WebSocketServer
  private readonly agentWss: WebSocketServer
  private readonly linkWss: WebSocketServer
  private pairFailures: number[] = []
  private readonly browserd: BrowserdAdmin | undefined

  constructor(private readonly options: GatewayOptions) {
    this.store = options.store
    this.log = options.log ?? (() => {})
    this.agentTokenHash = Buffer.from(hashSecret(options.agentToken), 'hex')
    this.connectors = options.connectors ?? new Connectors({ store: options.store, key: randomBytes(32), log: this.log })
    this.plugins = new Plugins(options.store, this.log)
    this.settings = new ModelSettingsStore(options.store, options.model)
    this.conversation = new Conversation({
      store: options.store,
      settings: this.settings,
      cwd: options.cwd,
      sessionId: options.sessionId,
      keepaliveMs: options.keepaliveMs ?? 30_000,
      log: this.log,
    })
    this.push = new Push({ store: options.store, log: this.log, ...options.push })
    this.reminders = new Reminders({
      store: options.store,
      log: this.log,
      onChange: (reminder, deleted) => this.conversation.broadcast(deleted ? { type: 'reminder_deleted', id: reminder.id } : { type: 'reminder', reminder }),
      onDue: (reminder, manual) => {
        this.conversation.remind(reminder, Date.now(), manual)
        // A reminder reaches the user's devices even with no Circle page open. A scheduled task is
        // the agent's work: its report is what the user hears about, not its start.
        if (!manual && !reminder.task) void this.push.notifyAll(reminderPush(reminder), { urgency: 'high' })
      },
    })
    this.feeds = new Feeds(options.store, () => this.conversation.broadcast({ type: 'feeds_changed' }))
    if (options.feedWelcome !== false) this.feeds.welcome()
    this.clientWss = new WebSocketServer({
      noServer: true,
      maxPayload: 4 * 1024 * 1024,
      handleProtocols: protocols => (protocols.has(WS_SUBPROTOCOL) ? WS_SUBPROTOCOL : false),
    })
    this.agentWss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 })
    // The Chrome link carries CDP: a screenshot or a large page's accessibility tree in one frame.
    this.linkWss = new WebSocketServer({
      noServer: true,
      maxPayload: 32 * 1024 * 1024,
      handleProtocols: protocols => (protocols.has(WS_SUBPROTOCOL) ? WS_SUBPROTOCOL : false),
    })
    this.browserd = options.browserAdminSocket ? new BrowserdAdmin(options.browserAdminSocket) : undefined
  }

  /** Starts both entry points; resolves with their base URLs. */
  async start(): Promise<{ client: string; agent: string }> {
    if (this.options.configFile) this.importConfig(this.options.configFile)
    this.clientServer = createServer((req, res) => void this.onClientHttp(req, res).catch(error => this.fail(res, error)))
    this.clientServer.on('upgrade', (req, socket, head) => this.onClientUpgrade(req, socket, head))
    this.agentServer = createServer((req, res) => void this.onAgentHttp(req, res).catch(error => this.fail(res, error)))
    this.agentServer.on('upgrade', (req, socket, head) => this.onAgentUpgrade(req, socket, head))
    const client = await listen(this.clientServer, this.options.client.host, this.options.client.port)
    const agent = await listen(this.agentServer, this.options.agent.host, this.options.agent.port)
    this.reminders.start()
    return { client, agent }
  }

  /** Imports config.json (settings.ts explains when); its keys go to the agent and then leave the file. */
  private importConfig(path: string): void {
    const result = this.settings.importFile(path)
    for (const problem of result.problems) this.log(`config: ${problem}`)
    if (result.imported) this.log(`config: imported the settings in ${path} (model ${this.settings.get().model})`)
    const names = Object.keys(result.credentials)
    if (names.length === 0) return
    this.log(`config: ${names.join(', ')} will be handed to the agent, then removed from ${path}`)
    this.conversation.queueCredentials(result.credentials, () => {
      if (this.settings.stripCredentials(path)) this.log(`config: the agent has the keys; removed them from ${path}`)
      else this.log(`config: the agent has the keys, but ${path} is not writable; delete its "credentials" yourself`)
    })
  }

  async stop(): Promise<void> {
    this.reminders.stop()
    this.conversation.stop()
    for (const ws of this.clientWss.clients) ws.close(1012, 'gateway restarting')
    for (const ws of this.linkWss.clients) ws.close(1012, 'gateway restarting')
    this.conversation.agent.close(1012, 'gateway restarting')
    for (const ws of this.agentWss.clients) ws.terminate()
    await Promise.all([this.clientServer, this.agentServer].map(server => new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()))))
    for (const server of [this.clientServer, this.agentServer]) server?.closeAllConnections()
  }

  // ------------------------------------------------------------------ agent entry

  private isAgent(req: IncomingMessage): boolean {
    const given = bearer(req)
    return given !== undefined && timingSafeEqual(Buffer.from(hashSecret(given), 'hex'), this.agentTokenHash)
  }

  private onAgentUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (pathOf(req) !== '/v1/agent') return reject(socket, 404, 'Not Found')
    if (!this.isAgent(req)) {
      this.log('agent connection with a wrong credential refused')
      return reject(socket, 401, 'Unauthorized')
    }
    this.agentWss.handleUpgrade(req, socket, head, ws => this.conversation.agent.attach(ws))
  }

  /** Connector access for tools running in the agent container. */
  private async onAgentHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const route = `${req.method} ${pathOf(req)}`
    if (route === 'GET /healthz') return json(res, 200, { ok: true, agent: this.conversation.status() })
    if (!route.includes(' /v1/agent/')) return json(res, 404, { error: 'not found' })
    if (!this.isAgent(req)) return json(res, 401, { error: 'unauthorized' })
    if (route === 'GET /v1/agent/connectors') {
      // The model too: the mail watch picks what matters with the user's chosen model.
      const settings = this.settings.get()
      const ref = parseModelRef(settings.model)
      const model = { provider: ref.provider, model: ref.model, ...(settings.reasoning ? { reasoning: settings.reasoning } : {}) }
      return json(res, 200, { connectors: this.connectors.connected(), model })
    }
    const check = /^POST \/v1\/agent\/connectors\/([\w-]+)\/check$/.exec(route)
    if (check) {
      let body: unknown
      try {
        body = await readJson(req, 128 * 1024)
      } catch {
        return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
      }
      return this.connectorCall(res, () => {
        const alerts = this.connectors.reportCheck(check[1]!, body)
        if (alerts.length) {
          this.conversation.mailAlert(check[1]!, alerts)
          void this.push.notifyAll(mailPush(alerts))
        }
        return { ok: true, delivered: alerts.length }
      })
    }
    if (route === 'GET /v1/agent/plugins') return json(res, 200, { plugins: this.plugins.forAgent() })
    const token = /^POST \/v1\/agent\/connectors\/([\w-]+)\/token$/.exec(route)
    if (token) return this.connectorCall(res, () => this.connectors.accessToken(token[1]!))
    if (route.startsWith(`${req.method} /v1/agent/reminders`)) return this.onReminders(req, res, route.replace(' /v1/agent/', ' /v1/'), 'agent')
    if (route.startsWith(`${req.method} /v1/agent/papers/`)) return this.onAgentPapers(req, res, route)
    if (route.startsWith(`${req.method} /v1/agent/credential-requests`)) return this.onCredentialRequest(req, res, route)
    if (route.startsWith(`${req.method} /v1/agent/browser-handoffs`)) return this.onBrowserHandoff(req, res, route)
    if (route.startsWith(`${req.method} /v1/agent/feeds`)) return this.onAgentFeeds(req, res, route)
    if (route === 'GET /v1/agent/history') return this.onAgentHistory(req, res)
    if (route === 'GET /v1/agent/mail') return this.onAgentMail(req, res)
    if (route === 'GET /v1/agent/activity') {
      const settings = this.settings.get()
      const ref = parseModelRef(settings.model)
      const body: AgentActivity = { ...this.conversation.activitySummary(), model: { provider: ref.provider, model: ref.model, ...(settings.reasoning ? { reasoning: settings.reasoning } : {}) } }
      return json(res, 200, body)
    }
    if (route === 'POST /v1/agent/recap') {
      let body: any
      try {
        body = await readJson(req, 64 * 1024)
      } catch {
        return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
      }
      const title = typeof body?.title === 'string' ? body.title.trim().slice(0, 200) : ''
      const text = typeof body?.text === 'string' ? body.text.trim().slice(0, RECAP_TEXT_LIMIT) : ''
      if (!title || !text) return json(res, 400, { error: 'invalid', message: 'title and text are required' })
      const sources = (Array.isArray(body?.sources) ? body.sources : []).filter((x: unknown): x is string => typeof x === 'string' && x.trim() !== '').map((x: string) => x.trim().slice(0, 40)).slice(0, 10)
      const event = this.conversation.recap({ title, text, sources })
      void this.push.notifyAll({ kind: 'recap', title, body: firstLine(text), tag: `recap:${event.seq}`, sentAt: Date.now() })
      return json(res, 200, { seq: event.seq })
    }
    json(res, 404, { error: 'not found' })
  }

  /** Mail alerts recorded since `since` (epoch ms, default the last day), oldest first, each with when it was recorded. */
  private onAgentMail(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://gateway')
    const since = Number(url.searchParams.get('since') ?? Date.now() - 86_400_000)
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 50) || 50, 1), 200)
    if (!Number.isFinite(since)) return json(res, 400, { error: 'invalid', message: 'since must be epoch milliseconds' })
    const alerts = this.store
      .eventsOfKindSince('mail_alert', since, limit)
      .flatMap(e => (e.kind === 'mail_alert' ? e.alerts.map(a => ({ ...a, alertedAt: e.time })) : []))
    json(res, 200, { alerts })
  }

  /** The agent's side of the 动态 feed: post items and their images, read recent ones, report its work. */
  private async onAgentFeeds(req: IncomingMessage, res: ServerResponse, route: string): Promise<void> {
    try {
      if (route === 'GET /v1/agent/feeds/state') {
        const settings = this.settings.get()
        const ref = parseModelRef(settings.model)
        return json(res, 200, this.feeds.agentState({ provider: ref.provider, model: ref.model, ...(settings.reasoning ? { reasoning: settings.reasoning } : {}) }))
      }
      if (route === 'PUT /v1/agent/feeds/state') {
        const patch = parseFeedStatePatch(await readJson(req, MAX_BODY))
        if ('error' in patch) return json(res, 400, { error: 'invalid', message: patch.error })
        return json(res, 200, this.feeds.report(patch))
      }
      if (route === 'GET /v1/agent/feeds') {
        const url = new URL(req.url ?? '/', 'http://gateway')
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 100) || 100, 1), 500)
        return json(res, 200, { items: this.store.recentFeedItems(limit) })
      }
      if (route === 'POST /v1/agent/feeds') return json(res, 200, this.feeds.post(await readJson(req, 512 * 1024)))
      const image = /^PUT \/v1\/agent\/feeds\/(feed_[\w-]+)\/image$/.exec(route)
      if (image) {
        const data = await readBytes(req, FEED_IMAGE_LIMIT)
        const type = imageType(data)
        if (!type) return json(res, 400, { error: 'invalid', message: 'not a PNG, JPEG, GIF or WebP image' })
        return json(res, 200, this.feeds.putImage(image[1]!, data, type, imageSize(data, type)))
      }
      return json(res, 404, { error: 'not found' })
    } catch (error) {
      if (error instanceof FeedError) return json(res, error.status, { error: error.code, message: error.message })
      if ((error as Error).message === 'body too large') return json(res, 413, { error: 'too_large', message: 'the body is too large' })
      throw error
    }
  }

  /** The words of the conversation (user and assistant messages, no tools or files), for the profile the feed is picked by. */
  private onAgentHistory(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://gateway')
    const since = Number(url.searchParams.get('since') ?? 0)
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 200), 1), 1000)
    if (!Number.isSafeInteger(since) || since < 0 || !Number.isSafeInteger(limit)) return json(res, 400, { error: 'invalid', message: 'since and limit must be integers' })
    const messages: AgentHistoryResponse['messages'] = []
    let cursor = since
    // Walk forward in pages until enough messages are found (tool events are most of the log).
    while (messages.length < limit) {
      const page = this.store.eventsSince(cursor, 1000)
      if (page.length === 0) break
      for (const event of page) {
        if (event.kind === 'user_message' && event.text.trim()) messages.push({ seq: event.seq, time: event.time, role: 'user', text: event.text })
        if (event.kind === 'assistant_message') messages.push({ seq: event.seq, time: event.time, role: 'assistant', text: event.text })
        if (messages.length >= limit) break
      }
      cursor = page[page.length - 1]!.seq
    }
    const body: AgentHistoryResponse = { messages, latestSeq: this.store.latestSeq() }
    json(res, 200, body)
  }

  /**
   * A tool in the agent asks the user for a site login (feature "secrets"). Opens a credential card
   * and answers when it ends: the moment the user submits or dismisses it, however long that takes.
   * Closing the request withdraws the card. The answer carries a handle for browser_fill_secret,
   * never the login.
   */
  private async onCredentialRequest(req: IncomingMessage, res: ServerResponse, route: string): Promise<void> {
    if (!this.browserd) return json(res, 404, { error: 'not_found', message: 'this server has no credential store' })
    if (route !== 'POST /v1/agent/credential-requests') return json(res, 404, { error: 'not found' })
    let body: Record<string, unknown>
    try {
      body = JSON.parse(await readBody(req)) as Record<string, unknown>
    } catch {
      return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
    }
    const origin = siteOrigin(body.origin)
    if (!origin) return json(res, 400, { error: 'invalid', message: 'origin must be an https URL, e.g. https://login.example.com' })
    const text = (value: unknown, max: number) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined)
    const name = text(body.name, 100)
    const reason = text(body.reason, 500)
    const toolCallId = text(body.toolCallId, 200)
    const gone = new AbortController()
    res.on('close', () => {
      if (!res.writableFinished) gone.abort()
    })
    const { cardId, outcome } = this.conversation.requestCredential(
      { origin, ...(name ? { name } : {}), ...(reason ? { reason } : {}), ...(toolCallId ? { toolCallId } : {}) },
      gone.signal,
    )
    this.log(`credential requested for ${origin} (${cardId})`)
    const result = await outcome
    if (!res.destroyed) json(res, 200, { cardId, ...result })
  }

  /**
   * A tool in the agent asks the user to do something in its browser (feature "browser-input"):
   * opens a browser card and answers when the user is done or skips it. Closing the request
   * withdraws the card.
   */
  private async onBrowserHandoff(req: IncomingMessage, res: ServerResponse, route: string): Promise<void> {
    if (!this.browserd) return json(res, 404, { error: 'not_found', message: 'this server has no browser' })
    if (route !== 'POST /v1/agent/browser-handoffs') return json(res, 404, { error: 'not found' })
    let body: Record<string, unknown>
    try {
      body = JSON.parse(await readBody(req)) as Record<string, unknown>
    } catch {
      return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
    }
    const text = (value: unknown, max: number) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined)
    const reason = text(body.reason, 500)
    if (!reason) return json(res, 400, { error: 'invalid', message: 'say what the user should do: "reason"' })
    const url = text(body.url, 2000)
    const toolCallId = text(body.toolCallId, 200)
    const gone = new AbortController()
    res.on('close', () => {
      if (!res.writableFinished) gone.abort()
    })
    const { cardId, outcome } = this.conversation.requestBrowserHandoff(
      { reason, ...(url && /^https?:\/\//.test(url) ? { url } : {}), ...(toolCallId ? { toolCallId } : {}) },
      gone.signal,
    )
    this.log(`browser handoff asked (${cardId})`)
    const result = await outcome
    if (!res.destroyed) json(res, 200, { cardId, ...result })
  }

  /** The agent mirrors its paper library here (see @circle/protocol, Papers). Every change tells devices to refetch. */
  private async onAgentPapers(req: IncomingMessage, res: ServerResponse, route: string): Promise<void> {
    try {
      await this.agentPapers(req, res, route)
    } catch (error) {
      if ((error as Error).message !== 'body too large') throw error
      json(res, 413, { error: 'too_large', message: 'the body is too large' })
    }
  }

  private async agentPapers(req: IncomingMessage, res: ServerResponse, route: string): Promise<void> {
    const doc = /^(PUT|DELETE) \/v1\/agent\/papers\/documents\/([a-z]+)\/([^/]+)$/.exec(route)
    if (doc) {
      const kind = doc[2] as PaperDocumentKind
      const name = safeDecode(doc[3]!)
      if (!PAPER_DOCUMENT_KINDS.includes(kind) || !name || !PAPER_DOCUMENT_NAME.test(name)) return json(res, 400, { error: 'invalid', message: 'unknown document kind or bad name' })
      if (doc[1] === 'DELETE') {
        this.store.deletePaperDocument(kind, name)
        this.papersChanged()
        return json(res, 200, { ok: true })
      }
      const input = parsePaperDocumentInput(await readJson(req, PAPER_DOCUMENT_LIMIT))
      if ('error' in input) return json(res, 400, { error: 'invalid', message: input.error })
      const info = this.store.putPaperDocument(kind, name, input)
      this.papersChanged()
      return json(res, 200, info)
    }
    const pdf = /^PUT \/v1\/agent\/papers\/(p\d+)\/pdf$/.exec(route)
    if (pdf) {
      if (!PAPER_ID.test(pdf[1]!)) return json(res, 400, { error: 'invalid', message: 'bad paper id' })
      const data = await readBytes(req, PAPER_PDF_LIMIT)
      if (!data.subarray(0, 1024).toString('latin1').includes('%PDF-')) return json(res, 400, { error: 'invalid', message: 'not a PDF' })
      if (!this.store.putPaperPdf(pdf[1]!, data)) return json(res, 404, { error: 'not_found', message: `paper ${pdf[1]} does not exist; PUT its details first` })
      this.papersChanged()
      return json(res, 200, this.store.getPaper(pdf[1]!))
    }
    const one = /^(PUT|DELETE) \/v1\/agent\/papers\/(p\d+)$/.exec(route)
    if (!one || !PAPER_ID.test(one[2]!)) return json(res, 404, { error: 'not found' })
    if (one[1] === 'DELETE') {
      this.store.deletePaper(one[2]!)
      this.papersChanged()
      return json(res, 200, { ok: true })
    }
    const input = parsePaperInput(await readJson(req, MAX_BODY))
    if ('error' in input) return json(res, 400, { error: 'invalid', message: input.error })
    const paper = this.store.putPaper(one[2]!, input)
    this.papersChanged()
    json(res, 200, paper)
  }

  private papersChanged(): void {
    this.conversation.broadcast({ type: 'papers_changed' })
  }

  /** Runs a connector operation, mapping ConnectorError to its status and code. */
  private async connectorCall(res: ServerResponse, run: () => unknown): Promise<void> {
    try {
      json(res, 200, await run())
    } catch (error) {
      if (!(error instanceof ConnectorError)) throw error
      json(res, CONNECTOR_ERROR_STATUS[error.code], { error: error.code, message: error.message })
    }
  }

  /** Packages the user installs from Settings (+): kept by agent-host, relayed here. */
  /** Settings → 上下文: where the tokens go (the agent's report) and USER.md, the user's profile. */
  private async onContext(req: IncomingMessage, res: ServerResponse, route: string, deviceId: string): Promise<void> {
    try {
      if (route === 'GET /v1/context') {
        const report = await this.conversation.contextReport()
        const settings = this.settings.get().context ?? {}
        const body: ContextReport = report
          ? {
              measured: true,
              ...(typeof report.at === 'string' ? { at: report.at } : {}),
              sections: (Array.isArray(report.sections) ? report.sections : []).map((s: any) => ({ name: String(s.name), tokens: Number(s.tokens) || 0, enabled: s.enabled !== false })),
              tools: (Array.isArray(report.tools) ? report.tools : []).map((t: any) => ({ name: String(t.name), tokens: Number(t.tokens) || 0 })),
              hiddenTools: Array.isArray(report.hiddenTools) ? report.hiddenTools.map(String) : [],
              ...(report.lastRequest ? { lastRequest: { promptTokens: Number(report.lastRequest.promptTokens) || 0, cachedTokens: Number(report.lastRequest.cachedTokens) || 0, outputTokens: Number(report.lastRequest.outputTokens) || 0 } } : {}),
              ...(report.toolResults ? { toolOutputChars: Number(report.toolResults.onSurface) || 0 } : {}),
              settings,
            }
          : { measured: false, sections: [], tools: [], hiddenTools: [], settings }
        return json(res, 200, body)
      }
      if (route === 'GET /v1/context/memory') return json(res, 200, await this.conversation.readMemory())
      let body: unknown
      try {
        body = JSON.parse(await readBody(req))
      } catch {
        return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
      }
      const text = (body as { text?: unknown } | null)?.text
      if (typeof text !== 'string' || text.length > MEMORY_TEXT_LIMIT) return json(res, 400, { error: 'invalid', message: `text must be up to ${MEMORY_TEXT_LIMIT} characters` })
      const saved = await this.conversation.writeMemory(text)
      this.log(`device ${deviceId} edited the memory (USER.md)`)
      return json(res, 200, saved)
    } catch (error) {
      if (!(error instanceof SettingsError)) throw error
      return json(res, error.status, { error: error.code, message: error.message })
    }
  }

  private async onExtensions(req: IncomingMessage, res: ServerResponse, route: string, deviceId: string): Promise<void> {
    const fail = (error: unknown) => {
      if (!(error instanceof SettingsError)) throw error
      json(res, error.status, { error: error.code, message: error.message })
    }
    try {
      if (route === 'GET /v1/extensions') {
        let supported = true
        let extensions: ExtensionsResponse['extensions'] | undefined
        try {
          extensions = await this.conversation.extensions()
        } catch (error) {
          if (!(error instanceof SettingsError) || error.status !== 501) throw error
          supported = false
        }
        const body: ExtensionsResponse = { extensions: extensions ?? [], agent: { connected: this.conversation.agent.connected, supported } }
        return json(res, 200, body)
      }
      let body: unknown
      if (req.method !== 'DELETE') {
        try {
          body = JSON.parse(await readBody(req))
        } catch {
          return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
        }
      }
      if (route === 'POST /v1/extensions') {
        const request = parseExtensionInstall(body)
        if ('error' in request) return json(res, 400, { error: 'invalid', message: request.error })
        this.log(`device ${deviceId} installs ${request.kind} ${request.source}:${request.spec}`)
        return json(res, 201, await this.conversation.installExtension(request))
      }
      const id = decodeURIComponent(route.slice(route.lastIndexOf('/') + 1))
      if (req.method === 'DELETE') {
        await this.conversation.removeExtension(id)
        this.log(`device ${deviceId} removed the installed package ${id}`)
        return json(res, 200, { ok: true })
      }
      const enabled = (body as Partial<ExtensionPatch> | undefined)?.enabled
      if (typeof enabled !== 'boolean') return json(res, 400, { error: 'invalid', message: 'enabled must be true or false' })
      return json(res, 200, await this.conversation.setExtensionEnabled(id, enabled))
    } catch (error) {
      return fail(error)
    }
  }

  /** A plugin's key: checked against the catalog, then relayed like a model key (never kept here). */
  private async onPluginKey(req: IncomingMessage, res: ServerResponse, deviceId: string, method: 'PUT' | 'DELETE', id: string, name: string): Promise<void> {
    try {
      this.plugins.checkKey(id, name)
    } catch (error) {
      if (!(error instanceof PluginError)) throw error
      return json(res, 404, { error: error.code, message: error.message })
    }
    let value: string | undefined
    if (method === 'PUT') {
      let body: Partial<CredentialRequest> | undefined
      try {
        body = JSON.parse(await readBody(req)) as Partial<CredentialRequest>
      } catch {
        return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
      }
      if (typeof body?.value !== 'string' || body.value.trim() === '') return json(res, 400, { error: 'invalid', message: 'value must be a non-empty string' })
      value = body.value.trim()
    }
    try {
      await this.conversation.setCredential(name, value)
    } catch (error) {
      if (!(error instanceof SettingsError)) throw error
      return json(res, error.status, { error: error.code, message: error.message })
    }
    this.log(`device ${deviceId} ${value === undefined ? 'removed' : 'set'} the key ${name} for plugin ${id}`)
    const keys = await this.conversation.credentialStatus(this.plugins.keyNames())
    return json(res, 200, this.plugins.get(id, keys))
  }

  private pluginCall(res: ServerResponse, run: () => unknown): void {
    try {
      json(res, 200, run())
    } catch (error) {
      if (!(error instanceof PluginError)) throw error
      json(res, error.code === 'unknown' ? 404 : 400, { error: error.code, message: error.message })
    }
  }

  // ------------------------------------------------------------------ client entry

  private onClientUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const path = pathOf(req)
    if (path !== '/v1/client' && !((path === '/v1/browser' || path === '/v1/browser/link') && this.browserd)) return reject(socket, 404, 'Not Found')
    const token = bearer(req) ?? subprotocolToken(req)
    const deviceId = token ? this.store.authenticateDevice(token) : undefined
    if (!deviceId) return reject(socket, 401, 'Unauthorized')
    if (path === '/v1/browser') return this.clientWss.handleUpgrade(req, socket, head, ws => this.onBrowserView(ws, deviceId))
    if (path === '/v1/browser/link') return this.linkWss.handleUpgrade(req, socket, head, ws => this.onBrowserLink(ws, deviceId))
    this.clientWss.handleUpgrade(req, socket, head, ws => this.onClientConnection(ws, deviceId))
  }

  /**
   * WS /v1/browser: the agent's browser, live, for as long as the device watches; and the user's
   * input on it (BrowserClientMessage), relayed to browserd on the same connection.
   */
  private onBrowserView(ws: WebSocket, deviceId: string): void {
    const view = this.browserd!.subscribe(
      event => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(event))
      },
      () => ws.close(1011, 'browserd went away'),
    )
    ws.on('message', (data, isBinary) => {
      if (isBinary) return
      const text = data.toString()
      if (text.length > 16_384) return
      let message: Partial<BrowserClientMessage>
      try {
        message = JSON.parse(text) as Partial<BrowserClientMessage>
      } catch {
        return
      }
      // browserd checks each input in full; this only routes.
      if (message.type === 'input' && typeof message.input === 'object' && message.input !== null) view.send('view.input', message.input as unknown as Record<string, unknown>)
      else if (message.type === 'control' && typeof message.take === 'boolean') {
        view.send('view.control', { take: message.take })
        if (!message.take) this.conversation.finishBrowserHandoffs(deviceId)
      }
    })
    ws.on('close', view.stop)
    ws.on('error', () => {})
  }

  /**
   * WS /v1/browser/link: the user's Chrome, through Circle's extension and the Circle app on that
   * computer (circle-docs/chrome-extension.md). The first frame is the extension's hello; then
   * frames are relayed both ways between the device and browserd without being read here.
   */
  private onBrowserLink(ws: WebSocket, deviceId: string): void {
    let link: { send: (line: string) => void; stop: () => void } | undefined
    const close = (code: number, reason: string) => {
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(code, reason)
    }
    ws.on('message', (data, isBinary) => {
      if (isBinary) return close(1003, 'text frames only')
      const text = data.toString()
      if (link) return link.send(text)
      let hello: Partial<BrowserLinkFrame>
      try {
        hello = JSON.parse(text) as Partial<BrowserLinkFrame>
      } catch {
        return close(1003, 'send JSON')
      }
      if (hello.type !== 'hello') return close(1003, 'send hello first')
      const { type: _type, ...fields } = hello
      link = this.browserd!.link(
        Object.fromEntries(Object.entries(fields).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k, (v as string).slice(0, 300)])),
        () => {
          this.log(`the user's Chrome is linked (device ${deviceId})`)
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'ready' } satisfies BrowserLinkFrame))
        },
        line => {
          if (ws.readyState === ws.OPEN) ws.send(line)
        },
        () => close(1011, 'browserd went away'),
      )
    })
    ws.on('close', () => link?.stop())
    ws.on('error', () => {})
  }

  private onClientConnection(ws: WebSocket, deviceId: string): void {
    const peer: ClientPeer = {
      deviceId,
      send: (message: ServerMessage) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message))
      },
      close: (code, reason) => ws.close(code, reason),
    }
    this.conversation.addClient(peer)
    let alive = true
    ws.on('pong', () => {
      alive = true
    })
    const every = this.options.keepaliveMs ?? 30_000
    const keepalive = every > 0
      ? setInterval(() => {
          if (!alive) return ws.terminate()
          alive = false
          ws.ping()
        }, every)
      : undefined
    keepalive?.unref()
    ws.on('message', (data, isBinary) => {
      if (isBinary) return peer.send({ type: 'error', code: 'bad_frame', message: 'send JSON text frames' })
      const message = parseClientMessage(data.toString())
      if ('error' in message) return peer.send({ type: 'error', code: 'bad_frame', message: message.error })
      try {
        this.conversation.handleClientMessage(peer, message)
      } catch (error) {
        this.log(`client message failed: ${(error as Error).stack ?? error}`)
        peer.send({ type: 'error', code: 'internal', message: 'internal error' })
      }
    })
    ws.on('close', () => {
      clearInterval(keepalive)
      this.conversation.removeClient(peer)
    })
  }

  private async onClientHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Clients authenticate with a bearer token, never cookies, so any origin may call the API.
    res.setHeader('access-control-allow-origin', '*')
    res.setHeader('access-control-allow-headers', 'authorization, content-type')
    res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
    if (req.method === 'OPTIONS') return void res.writeHead(204).end()

    const url = new URL(req.url ?? '/', 'http://gateway')
    const route = `${req.method} ${url.pathname}`

    if (route === 'GET /healthz') return json(res, 200, { ok: true, agent: this.conversation.status() })
    if (route === 'GET /v1/info') {
      const info: InfoResponse = {
        service: 'circle-gateway',
        mode: 'single-user',
        serverId: this.store.serverId(),
        version: this.options.version,
        protocol: PROTOCOL_VERSION,
        pairing: ['setup-code'],
        features: ['reminders', 'tasks', 'feeds', 'settings', 'papers', 'plugins', 'push', 'extensions', ...(this.browserd ? (['secrets', 'browser', 'browser-input', 'browser-link'] as const) : []), ...(this.options.e2e ? (['e2e-pairing'] as const) : [])],
      }
      const relay = this.options.e2e?.relay?.()
      if (relay) info.relay = relay
      return json(res, 200, info)
    }
    if (route === 'POST /v1/pair') return this.onPair(req, res)
    if (route === 'GET /v1/oauth/callback') return this.onOAuthCallback(url, res)

    // Everything below needs a device credential.
    const token = bearer(req)
    const deviceId = token ? this.store.authenticateDevice(token) : undefined
    if (!deviceId) return json(res, 401, { error: 'unauthorized' })

    if (route === 'GET /v1/devices') return json(res, 200, { devices: this.store.listDevices(deviceId) })
    const revoke = /^DELETE \/v1\/devices\/([\w-]+)$/.exec(route)
    if (revoke) {
      const id = revoke[1]!
      if (!this.store.revokeDevice(id)) return json(res, 404, { error: 'no such device' })
      this.log(`device ${id} revoked by ${deviceId}`)
      this.conversation.disconnectDevice(id)
      this.options.e2e?.forgetDevice(id)
      return json(res, 200, { ok: true })
    }
    if (route === 'POST /v1/e2e/pairing') {
      if (!this.options.e2e) return json(res, 404, { error: 'not found' })
      return json(res, 200, this.options.e2e.createPairing())
    }
    if (route === 'GET /v1/connectors') {
      const body: ConnectorsResponse = { connectors: this.connectors.list() }
      return json(res, 200, body)
    }
    const connect = /^POST \/v1\/connectors\/([\w-]+)\/connect$/.exec(route)
    if (connect) {
      // Older clients send no body; a device behind the relay sends its own loopback redirect.
      let body: ConnectRequest = {}
      try {
        const text = await readBody(req)
        if (text.trim()) body = JSON.parse(text) as ConnectRequest
      } catch {
        return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
      }
      let redirectUri: string
      if (body.redirectUri !== undefined) {
        if (!isLoopbackRedirect(body.redirectUri)) {
          return json(res, 400, { error: 'invalid', message: 'redirectUri must be http://127.0.0.1:<port>/… on the device' })
        }
        redirectUri = body.redirectUri
      } else {
        const base = (this.options.publicUrl ?? `http://${req.headers.host ?? 'localhost'}`).replace(/\/+$/, '')
        redirectUri = `${base}/v1/oauth/callback`
      }
      return this.connectorCall(res, (): ConnectResponse => {
        const started = this.connectors.begin(connect[1]!, redirectUri)
        this.log(`device ${deviceId} started connecting ${connect[1]}${body.redirectUri !== undefined ? ' (device callback)' : ''}`)
        return started
      })
    }
    const oauthClient = /^(PUT|DELETE) \/v1\/connectors\/([\w-]+)\/oauth-client$/.exec(route)
    if (oauthClient) {
      const id = oauthClient[2]!
      if (oauthClient[1] === 'DELETE') {
        return this.connectorCall(res, () => {
          this.log(`device ${deviceId} removed the OAuth client for ${id}`)
          return this.connectors.removeClient(id)
        })
      }
      let file: unknown
      try {
        file = JSON.parse(await readBody(req))
      } catch {
        return json(res, 400, { error: 'invalid', message: '这不是 JSON 文件。要导入的是 Google Cloud 下载的 client_secret_….json。' })
      }
      return this.connectorCall(res, () => {
        this.log(`device ${deviceId} imported an OAuth client for ${id}`)
        return this.connectors.importClient(id, file)
      })
    }
    const watch = /^PUT \/v1\/connectors\/([\w-]+)\/watch$/.exec(route)
    if (watch) {
      let body: Partial<MailWatchRequest> | undefined
      try {
        body = JSON.parse(await readBody(req)) as Partial<MailWatchRequest>
      } catch {
        return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
      }
      return this.connectorCall(res, () => this.connectors.setWatch(watch[1]!, body))
    }
    const finish = /^POST \/v1\/connectors\/([\w-]+)\/finish$/.exec(route)
    if (finish) {
      let body: Partial<ConnectorFinishRequest> | undefined
      try {
        body = JSON.parse(await readBody(req)) as Partial<ConnectorFinishRequest>
      } catch {
        return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
      }
      return this.connectorCall(res, async (): Promise<ConnectorFinished> => {
        const done = await this.connectors.finishFromUrl(body?.url)
        this.log(`device ${deviceId} finished connecting ${finish[1]} by pasting the redirect`)
        return done
      })
    }
    const policy = /^PUT \/v1\/connectors\/([\w-]+)\/tools\/([\w-]+)$/.exec(route)
    if (policy) {
      let body: Partial<ToolPolicyRequest> | undefined
      try {
        body = JSON.parse(await readBody(req)) as Partial<ToolPolicyRequest>
      } catch {
        return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
      }
      return this.connectorCall(res, () => this.connectors.setPolicy(policy[1]!, policy[2]!, body?.policy))
    }
    const personal = /^PUT \/v1\/connectors\/([\w-]+)\/token$/.exec(route)
    if (personal) {
      let body: Partial<ConnectorTokenRequest> | undefined
      try {
        body = JSON.parse(await readBody(req)) as Partial<ConnectorTokenRequest>
      } catch {
        return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
      }
      return this.connectorCall(res, async () => {
        const info = await this.connectors.setToken(personal[1]!, body)
        this.log(`device ${deviceId} connected ${personal[1]} with a personal token`)
        return info
      })
    }
    const disconnect = /^DELETE \/v1\/connectors\/([\w-]+)$/.exec(route)
    if (disconnect) {
      return this.connectorCall(res, async () => {
        if (!(await this.connectors.disconnect(disconnect[1]!))) throw new ConnectorError('not_connected', `${disconnect[1]} is not connected`)
        return { ok: true }
      })
    }
    if (route === 'GET /v1/plugins') {
      const body: PluginsResponse = { plugins: this.plugins.list(await this.conversation.credentialStatus(this.plugins.keyNames())) }
      return json(res, 200, body)
    }
    const pluginKey = /^(PUT|DELETE) \/v1\/plugins\/([\w-]+)\/keys\/([\w-]+)$/.exec(route)
    if (pluginKey) return this.onPluginKey(req, res, deviceId, pluginKey[1] as 'PUT' | 'DELETE', pluginKey[2]!, pluginKey[3]!)
    const pluginTool = /^PUT \/v1\/plugins\/([\w-]+)\/tools\/([\w-]+)$/.exec(route)
    const pluginSwitch = /^PUT \/v1\/plugins\/([\w-]+)$/.exec(route)
    if (pluginTool || pluginSwitch) {
      let body: Partial<ToolPolicyRequest & PluginEnabledRequest> | undefined
      try {
        body = JSON.parse(await readBody(req)) as Partial<ToolPolicyRequest & PluginEnabledRequest>
      } catch {
        return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
      }
      // The answer replaces the client's copy of the plugin, so it carries the key states too.
      const keys = await this.conversation.credentialStatus(this.plugins.keyNames())
      return this.pluginCall(res, () =>
        pluginTool ? this.plugins.setPolicy(pluginTool[1]!, pluginTool[2]!, body?.policy, keys) : this.plugins.setEnabled(pluginSwitch![1]!, body?.enabled, keys),
      )
    }
    if (route === 'GET /v1/context' || route === 'GET /v1/context/memory' || route === 'PUT /v1/context/memory') return this.onContext(req, res, route, deviceId)
    if (route === 'POST /v1/conversation/compact') {
      try {
        this.log(`device ${deviceId} asked to compact the conversation`)
        return json(res, 200, await this.conversation.compactNow())
      } catch (error) {
        if (!(error instanceof SettingsError)) throw error
        return json(res, error.status, { error: error.code, message: error.message })
      }
    }
    if (route === 'GET /v1/extensions' || route === 'POST /v1/extensions' || /^(PUT|DELETE) \/v1\/extensions\/[\w.-]+$/.test(route)) return this.onExtensions(req, res, route, deviceId)
    if (route.startsWith(`${req.method} /v1/secrets`)) return this.onSecrets(req, res, route, deviceId)
    if (route === 'GET /v1/browser/provider' || route === 'PUT /v1/browser/provider') return this.onBrowserProvider(req, res, route)
    const credentialAnswer = /^POST \/v1\/cards\/(card_[\w-]+)\/credential$/.exec(route)
    if (credentialAnswer) return this.onCredentialAnswer(req, res, credentialAnswer[1]!, deviceId)
    if (route.startsWith(`${req.method} /v1/reminders`)) return this.onReminders(req, res, route, 'user')
    if (route.startsWith(`${req.method} /v1/push`)) return this.onPush(req, res, route, deviceId)
    if (route.startsWith(`${req.method} /v1/feeds`)) return this.onFeeds(req, res, url, route)
    if (route.startsWith(`${req.method} /v1/settings`) || route === 'GET /v1/models' || route === 'POST /v1/models/discover') return this.onSettings(req, res, route, deviceId)
    if (route === 'GET /v1/papers') {
      const body: PapersResponse = { papers: this.store.listPapers(), documents: this.store.listPaperDocuments() }
      return json(res, 200, body)
    }
    const paperPdf = /^GET \/v1\/papers\/(p\d+)\/pdf$/.exec(route)
    if (paperPdf) return this.onPaperPdf(res, paperPdf[1]!)
    const paperDoc = /^GET \/v1\/papers\/documents\/([a-z]+)\/([^/]+)$/.exec(route)
    if (paperDoc) {
      const kind = paperDoc[1] as PaperDocumentKind
      const name = safeDecode(paperDoc[2]!)
      const found = PAPER_DOCUMENT_KINDS.includes(kind) && name ? this.store.getPaperDocument(kind, name) : undefined
      return found ? json(res, 200, found) : json(res, 404, { error: 'not_found', message: 'no such note or translation' })
    }
    if (route === 'POST /v1/attachments') return this.onUpload(req, res, url, deviceId)
    const download = /^GET \/v1\/attachments\/(att_[\w-]+)$/.exec(route)
    if (download) return this.onDownload(res, download[1]!)
    if (route === 'GET /v1/history') {
      const since = Number(url.searchParams.get('since') ?? 0)
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 200), 1), 1000)
      if (!Number.isSafeInteger(since) || since < 0 || !Number.isSafeInteger(limit)) return json(res, 400, { error: 'since and limit must be integers' })
      const events = this.store.eventsSince(since, limit + 1)
      const body: HistoryResponse = { events: events.slice(0, limit), latestSeq: this.store.latestSeq(), more: events.length > limit }
      return json(res, 200, body)
    }
    json(res, 404, { error: 'not found' })
  }

  /** Which browser the agent uses (feature "browser-link"); browserd keeps the choice. */
  private async onBrowserProvider(req: IncomingMessage, res: ServerResponse, route: string): Promise<void> {
    const browserd = this.browserd
    if (!browserd) return json(res, 404, { error: 'not_found', message: 'this server has no browser' })
    try {
      if (route === 'GET /v1/browser/provider') return json(res, 200, await browserd.call<BrowserProviderInfo>('provider.get'))
      let body: { provider?: unknown }
      try {
        body = (await readJson(req, 4096)) as { provider?: unknown }
      } catch {
        return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
      }
      if (body?.provider !== 'own' && body?.provider !== 'chrome') return json(res, 400, { error: 'invalid', message: 'provider must be "own" or "chrome"' })
      return json(res, 200, await browserd.call<BrowserProviderInfo>('provider.set', { provider: body.provider }))
    } catch (error) {
      if (!(error instanceof BrowserdError)) throw error
      return json(res, 503, { error: 'unavailable', message: error.message })
    }
  }

  /** Site credentials: handed to browserd, never stored or logged here; only their metadata comes back. */
  private async onSecrets(req: IncomingMessage, res: ServerResponse, route: string, deviceId: string): Promise<void> {
    const browserd = this.browserd
    if (!browserd) return json(res, 404, { error: 'not_found', message: 'this server has no credential store' })
    try {
      if (route === 'GET /v1/secrets') return json(res, 200, await browserd.call<SecretsResponse>('secrets.list'))
      if (route === 'POST /v1/secrets') {
        let input: SecretInput
        try {
          input = JSON.parse(await readBody(req)) as SecretInput
        } catch {
          return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
        }
        if (input.policy !== undefined && !SECRET_POLICIES.includes(input.policy)) return json(res, 400, { error: 'invalid', message: 'policy is "auto" or "ask"' })
        const { secret } = await browserd.call<{ secret: SecretInfo }>('secrets.create', { input })
        this.log(`credential ${secret.id} added by ${deviceId}`)
        return json(res, 200, secret)
      }
      const one = /^(PUT|DELETE) \/v1\/secrets\/([^/]+)$/.exec(route)
      const id = one ? safeDecode(one[2]!) : undefined
      if (!one || !id || !SECRET_ID.test(id)) return json(res, 404, { error: 'not_found' })
      if (one[1] === 'DELETE') {
        const { deleted } = await browserd.call<{ deleted: boolean }>('secrets.delete', { id })
        if (!deleted) return json(res, 404, { error: 'not_found', message: 'no such credential' })
        this.log(`credential ${id} deleted by ${deviceId}`)
        return json(res, 200, { ok: true })
      }
      let input: SecretInput
      try {
        input = JSON.parse(await readBody(req)) as SecretInput
      } catch {
        return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
      }
      const { secret } = await browserd.call<{ secret: SecretInfo }>('secrets.set', { id, input })
      this.log(`credential ${id} saved by ${deviceId}`)
      return json(res, 200, secret)
    } catch (error) {
      if (!(error instanceof BrowserdError)) throw error
      if (error.code.startsWith('secret_')) return json(res, 400, { error: 'invalid', message: error.message })
      return json(res, 503, { error: 'unavailable', message: error.message })
    }
  }

  /**
   * A device answers a credential card with the login the agent asked for. It goes straight to
   * browserd (saved, or for this task only); the card closes with the handle, which is all the
   * agent gets.
   */
  private async onCredentialAnswer(req: IncomingMessage, res: ServerResponse, cardId: string, deviceId: string): Promise<void> {
    const browserd = this.browserd
    if (!browserd) return json(res, 404, { error: 'not_found', message: 'this server has no credential store' })
    let answer: CredentialAnswer
    try {
      answer = JSON.parse(await readBody(req)) as CredentialAnswer
    } catch {
      return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
    }
    if (typeof answer?.password !== 'string' || !answer.password) return json(res, 400, { error: 'invalid', message: 'a password is required' })
    if (typeof answer.username !== 'string') return json(res, 400, { error: 'invalid', message: 'username must be a string' })
    if (answer.policy !== undefined && !SECRET_POLICIES.includes(answer.policy)) return json(res, 400, { error: 'invalid', message: 'policy is "auto" or "ask"' })
    const card = this.conversation.beginCredentialAnswer(cardId)
    if (!card) return json(res, 404, { error: 'unknown_card', message: 'this card is no longer waiting for a login' })
    const save = answer.save !== false
    let result: CredentialAnswerResponse | undefined
    try {
      const input: SecretInput = {
        name: typeof answer.name === 'string' && answer.name.trim() ? answer.name.trim() : (card.name ?? new URL(card.origin).hostname),
        origins: Array.isArray(answer.origins) && answer.origins.length > 0 ? answer.origins : [card.origin],
        username: answer.username,
        password: answer.password,
        ...(typeof answer.totpSeed === 'string' && answer.totpSeed.trim() ? { totpSeed: answer.totpSeed } : {}),
        ...(answer.policy ? { policy: answer.policy } : {}),
      }
      const { secret } = await browserd.call<{ secret: SecretInfo }>('secrets.create', { input, temporary: !save })
      result = { secretId: secret.id, saved: save }
      this.log(`credential ${secret.id} provided for ${card.origin} by ${deviceId}${save ? '' : ' (this task only)'}`)
      return json(res, 200, result)
    } catch (error) {
      if (!(error instanceof BrowserdError)) throw error
      if (error.code.startsWith('secret_')) return json(res, 400, { error: 'invalid', message: error.message })
      return json(res, 503, { error: 'unavailable', message: error.message })
    } finally {
      this.conversation.endCredentialAnswer(cardId, result, deviceId)
    }
  }

  /** Model settings, provider keys (relayed to the agent, never stored or logged here) and the model list. */
  private async onSettings(req: IncomingMessage, res: ServerResponse, route: string, deviceId: string): Promise<void> {
    try {
      if (route === 'GET /v1/settings') return json(res, 200, await this.settingsResponse())
      if (route === 'GET /v1/models') return json(res, 200, this.settings.models(await this.conversation.agentCatalog()))
      if (route === 'POST /v1/models/discover') {
        let body: unknown
        try {
          body = JSON.parse(await readBody(req))
        } catch {
          return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
        }
        const request = parseModelDiscoveryRequest(body)
        if ('error' in request) return json(res, 400, { error: 'invalid', message: request.error })
        const target = this.settings.discoveryTarget(request, await this.conversation.agentCatalog())
        if ('models' in target) return json(res, 200, target satisfies ModelDiscoveryResponse)
        const models = await this.conversation.discoverModels({ ...target, ...(request.key ? { key: request.key } : {}) })
        return json(res, 200, { models } satisfies ModelDiscoveryResponse)
      }
      if (route === 'PATCH /v1/settings') {
        let body: unknown
        try {
          body = JSON.parse(await readBody(req))
        } catch {
          return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
        }
        const patch = parseSettingsPatch(body)
        if ('error' in patch) return json(res, 400, { error: 'invalid', message: patch.error })
        const change = this.settings.update(patch, await this.conversation.agentCatalog())
        if (change.modelChanged || change.providersChanged) {
          this.log(`device ${deviceId} changed the model settings (revision ${change.settings.revision}, model ${change.settings.model})`)
          await this.conversation.applySettings(change)
        }
        return json(res, 200, await this.settingsResponse())
      }
      const credential = /^(PUT|DELETE) \/v1\/settings\/credentials\/([\w-]+)$/.exec(route)
      if (credential) {
        const name = credential[2]!
        this.settings.checkCredentialName(name, await this.conversation.agentCatalog())
        let value: string | undefined
        if (credential[1] === 'PUT') {
          let body: Partial<CredentialRequest> | undefined
          try {
            body = JSON.parse(await readBody(req)) as Partial<CredentialRequest>
          } catch {
            return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
          }
          if (typeof body?.value !== 'string' || body.value.trim() === '') return json(res, 400, { error: 'invalid', message: 'value must be a non-empty string' })
          value = body.value
        }
        const status = await this.conversation.setCredential(name, value)
        this.log(`device ${deviceId} ${value === undefined ? 'removed' : 'set'} the key ${name}`)
        return json(res, 200, status)
      }
      return json(res, 404, { error: 'not found' })
    } catch (error) {
      if (error instanceof SettingsError) {
        const body: Record<string, unknown> = { error: error.code, message: error.message }
        if (error.status === 409) body.settings = await this.settingsResponse()
        return json(res, error.status, body)
      }
      throw error
    }
  }

  private async settingsResponse(): Promise<SettingsResponse> {
    const settings = this.settings.get()
    const catalog = await this.conversation.agentCatalog()
    const credentials = await this.conversation.credentialStatus(this.settings.credentialNames(catalog, settings))
    const lastError = this.settings.lastError()
    return { ...settings, ...(credentials ? { credentials } : {}), agent: this.conversation.agentSettingsInfo(), ...(lastError ? { lastError } : {}) }
  }

  /** The 动态 feed for devices: read, like or hide, the images, and asking the agent for new items. */
  private async onFeeds(req: IncomingMessage, res: ServerResponse, url: URL, route: string): Promise<void> {
    try {
      if (route === 'GET /v1/feeds') {
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 40) || 40, 1), 200)
        const beforeParam = url.searchParams.get('before')
        const before = beforeParam === null ? undefined : Number(beforeParam)
        if (before !== undefined && !Number.isSafeInteger(before)) return json(res, 400, { error: 'invalid', message: 'before must be epoch milliseconds' })
        const body: FeedsResponse = { ...this.feeds.list(limit, before), state: this.feeds.state() }
        return json(res, 200, body)
      }
      if (route === 'POST /v1/feeds/refresh') return json(res, 200, this.feeds.requestRefresh())
      const image = /^GET \/v1\/feeds\/(feed_[\w-]+)\/image$/.exec(route)
      if (image) {
        const found = this.feeds.image(image[1]!)
        if (!found) return json(res, 404, { error: 'not_found', message: 'this item has no image' })
        res.writeHead(200, {
          'content-type': found.mimeType,
          'content-length': String(found.data.length),
          'content-security-policy': 'sandbox',
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, max-age=31536000, immutable',
        })
        return void res.end(found.data)
      }
      const one = /^PATCH \/v1\/feeds\/(feed_[\w-]+)$/.exec(route)
      if (one) {
        const body = (await readJson(req, MAX_BODY)) as Record<string, unknown> | undefined
        if (!body || typeof body !== 'object') return json(res, 400, { error: 'invalid', message: 'send a JSON object' })
        for (const key of ['liked', 'hidden'] as const) if (body[key] !== undefined && typeof body[key] !== 'boolean') return json(res, 400, { error: 'invalid', message: `${key} must be true or false` })
        if (body.opened !== undefined && body.opened !== true) return json(res, 400, { error: 'invalid', message: 'opened can only be true' })
        return json(
          res,
          200,
          this.feeds.patch(one[1]!, {
            ...(body.liked !== undefined ? { liked: body.liked as boolean } : {}),
            ...(body.hidden !== undefined ? { hidden: body.hidden as boolean } : {}),
            ...(body.opened === true ? { opened: true } : {}),
          }),
        )
      }
      return json(res, 404, { error: 'not found' })
    } catch (error) {
      if (error instanceof FeedError) return json(res, error.status, { error: error.code, message: error.message })
      throw error
    }
  }

  /** Web Push for this device: the server's key, its subscription, a test notification. */
  private async onPush(req: IncomingMessage, res: ServerResponse, route: string, deviceId: string): Promise<void> {
    const info = (): PushInfo => {
      const subscription = this.push.subscription(deviceId)
      return { publicKey: this.push.publicKey(), ...(subscription ? { subscription: { endpoint: subscription.endpoint, createdAt: subscription.createdAt } } : {}) }
    }
    try {
      if (route === 'GET /v1/push') return json(res, 200, info())
      if (route === 'PUT /v1/push/subscription') {
        let body: unknown
        try {
          body = await readJson(req, 8 * 1024)
        } catch {
          return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
        }
        this.push.subscribe(deviceId, body)
        return json(res, 200, info())
      }
      if (route === 'DELETE /v1/push/subscription') {
        this.push.unsubscribe(deviceId)
        return json(res, 200, info())
      }
      if (route === 'POST /v1/push/test') {
        await this.push.notifyDevice(deviceId, { kind: 'test', title: 'Circle 通知已开启', body: '提醒和重要邮件会这样出现，即使没有打开 Circle。', tag: 'test', sentAt: Date.now() }, { ttl: 60 * 60, urgency: 'high' })
        return json(res, 200, { ok: true })
      }
      return json(res, 404, { error: 'not found' })
    } catch (error) {
      if (error instanceof PushError) return json(res, error.status, { error: error.code, message: error.message })
      // The push service could not be reached.
      if (error instanceof Error && route === 'POST /v1/push/test') return json(res, 502, { error: 'push_failed', message: error.message })
      throw error
    }
  }

  /** The reminders API, shared by devices (`user`) and the agent; `route` is `METHOD /v1/reminders…`. */
  private async onReminders(req: IncomingMessage, res: ServerResponse, route: string, by: Reminder['createdBy']): Promise<void> {
    if (route === 'GET /v1/reminders') {
      const body: RemindersResponse = { reminders: this.reminders.list() }
      return json(res, 200, body)
    }
    const run = /^POST \/v1\/reminders\/(rem_[\w-]+)\/run$/.exec(route)
    if (run) {
      try {
        return json(res, 200, this.reminders.run(run[1]!))
      } catch (error) {
        if (error instanceof ReminderNotFound) return json(res, 404, { error: 'not_found', message: error.message })
        if (error instanceof ReminderInvalid) return json(res, 400, { error: 'invalid', message: error.message })
        throw error
      }
    }
    const one = /^(PATCH|DELETE) \/v1\/reminders\/(rem_[\w-]+)$/.exec(route)
    if (route !== 'POST /v1/reminders' && !one) return json(res, 404, { error: 'not found' })
    try {
      if (one?.[1] === 'DELETE') {
        this.reminders.remove(one[2]!)
        return json(res, 200, { ok: true })
      }
      let body: unknown
      try {
        body = JSON.parse(await readBody(req))
      } catch {
        return json(res, 400, { error: 'invalid', message: 'send a JSON body' })
      }
      const input = parseReminderInput(body, one ? 'update' : 'create')
      if ('error' in input) return json(res, 400, { error: 'invalid', message: input.error })
      if (one) return json(res, 200, this.reminders.update(one[2]!, input))
      return json(res, 201, this.reminders.create(input, by))
    } catch (error) {
      if (error instanceof ReminderNotFound) return json(res, 404, { error: 'not_found', message: error.message })
      if (error instanceof ReminderInvalid) return json(res, 400, { error: 'invalid', message: error.message })
      throw error
    }
  }

  private async onPair(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const now = Date.now()
    this.pairFailures = this.pairFailures.filter(t => now - t < PAIR_FAILURE_WINDOW_MS)
    if (this.pairFailures.length >= PAIR_FAILURE_LIMIT) return json(res, 429, { error: 'too many failed attempts; try again later' })
    let body: any
    try {
      body = JSON.parse(await readBody(req))
    } catch {
      return json(res, 400, { error: 'send a JSON body' })
    }
    const name = typeof body?.deviceName === 'string' ? body.deviceName.trim().slice(0, 100) : ''
    if (typeof body?.setupCode !== 'string' || name === '') return json(res, 400, { error: 'setupCode and deviceName are required' })
    const platform = typeof body.platform === 'string' ? body.platform.slice(0, 50) : undefined
    const paired = this.store.pairDevice(body.setupCode, name, platform, now)
    if (!paired) {
      this.pairFailures.push(now)
      return json(res, 403, { error: 'setup code is wrong, used or expired' })
    }
    this.log(`paired device ${paired.deviceId} (${name})`)
    const response: PairResponse = paired
    json(res, 200, response)
  }

  /** POST /v1/attachments?name=…: the body is the file. Stored until the message that uses it is sent (and kept for history). */
  private async onUpload(req: IncomingMessage, res: ServerResponse, url: URL, deviceId: string): Promise<void> {
    const declared = Number(req.headers['content-length'] ?? NaN)
    if (declared > ATTACHMENT_SIZE_LIMIT) {
      req.resume()
      return json(res, 413, { error: 'too_large', message: `files can be up to ${ATTACHMENT_SIZE_LIMIT / 1024 / 1024} MB` })
    }
    let data: Buffer
    try {
      data = await readBytes(req, ATTACHMENT_SIZE_LIMIT)
    } catch (error) {
      if ((error as Error).message === 'body too large') return json(res, 413, { error: 'too_large', message: `files can be up to ${ATTACHMENT_SIZE_LIMIT / 1024 / 1024} MB` })
      throw error
    }
    if (data.length === 0) return json(res, 400, { error: 'invalid', message: 'the file is empty' })
    const name = fileName(url.searchParams.get('name'))
    const declaredType = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase()
    const sniffed = imageType(data)
    // An image only when the bytes say so: dsh refuses images whose bytes do not match their type.
    const kind = sniffed && (declaredType === sniffed || declaredType.startsWith('image/') || declaredType === '' || declaredType === 'application/octet-stream') ? 'image' : 'file'
    const mimeType = kind === 'image' ? sniffed! : /^[\w.+-]+\/[\w.+-]+$/.test(declaredType) ? declaredType : 'application/octet-stream'
    const attachment: UploadAttachmentResponse = { id: `att_${randomUUID().replaceAll('-', '').slice(0, 20)}`, name, mimeType, size: data.length, kind }
    this.store.putAttachment(attachment, deviceId, data)
    this.log(`device ${deviceId} uploaded ${attachment.id} (${kind}, ${data.length} bytes)`)
    json(res, 201, attachment)
  }

  private onDownload(res: ServerResponse, id: string): void {
    const attachment = this.store.getAttachment(id)
    const data = attachment && this.store.attachmentData(id)
    if (!attachment || !data) return json(res, 404, { error: 'not found' })
    res.writeHead(200, {
      'content-type': attachment.mimeType,
      'content-length': String(data.length),
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(attachment.name)}`,
      'content-security-policy': 'sandbox',
      'x-content-type-options': 'nosniff',
      // Attachments never change; devices may keep them.
      'cache-control': 'private, max-age=31536000, immutable',
    })
    res.end(data)
  }

  /** A paper's PDF, to show in the client's reader. */
  private onPaperPdf(res: ServerResponse, id: string): void {
    const paper = this.store.getPaper(id)
    const data = paper && this.store.paperPdf(id)
    if (!paper || !data) return json(res, 404, { error: 'not_found', message: paper ? 'the PDF has not arrived yet' : `no paper ${id}` })
    res.writeHead(200, {
      'content-type': 'application/pdf',
      'content-length': String(data.length),
      'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(`${paper.title.slice(0, 120)}.pdf`)}`,
      'content-security-policy': 'sandbox',
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-cache',
    })
    res.end(data)
  }

  /** The provider sends the user's browser here after consent; answer with a page they can close. */
  private async onOAuthCallback(url: URL, res: ServerResponse): Promise<void> {
    try {
      const { name, account } = await this.connectors.finish(url.searchParams)
      html(res, 200, '已连接', `${name} 已连接到 Circle（${account}）。`, '可以关掉这个页面，回到 Circle 了。')
    } catch (error) {
      if (!(error instanceof ConnectorError)) throw error
      this.log(`oauth callback failed: ${error.code}: ${error.message}`)
      const detail = error.code === 'upstream' ? `连接没有完成：${error.message}` : error.message
      html(res, CONNECTOR_ERROR_STATUS[error.code], '没有连上', detail, '回到 Circle 的设置里再试一次。')
    }
  }

  private fail(res: ServerResponse, error: unknown): void {
    this.log(`request failed: ${(error as Error).stack ?? error}`)
    if (!res.headersSent) json(res, 500, { error: 'internal error' })
    else res.end()
  }
}

// -------------------------------------------------------------------- helpers

function listen(server: Server, host: string, port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      const address = server.address()
      const actual = typeof address === 'object' && address ? address.port : port
      resolve(`http://${host}:${actual}`)
    })
  })
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

/** A small standalone page for the browser tab the OAuth flow ends in. */
function html(res: ServerResponse, status: number, title: string, line: string, hint: string): void {
  const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
    'referrer-policy': 'no-referrer',
  })
  res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Circle · ${esc(title)}</title><style>
:root{color-scheme:light dark;--bg:#f6f6f4;--card:#fff;--fg:#1d1d1b;--muted:#6b6b66}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--card:#20201e;--fg:#ececea;--muted:#9a9a94}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif}
main{background:var(--card);border-radius:20px;padding:36px 40px;max-width:420px;margin:16px;box-shadow:0 10px 40px rgba(0,0,0,.08)}
h1{font-size:20px;margin:0 0 8px}p{margin:4px 0}.muted{color:var(--muted);font-size:14px}
</style></head><body><main><h1>${esc(title)}</h1><p>${esc(line)}</p><p class="muted">${esc(hint)}</p></main></body></html>`)
}

/**
 * A device's own loopback redirect for OAuth (RFC 8252 §7.3): plain http on 127.0.0.1, [::1] or
 * localhost with an explicit port, nothing that could send the code anywhere else.
 */
export function isLoopbackRedirect(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 512) return false
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  return (
    url.protocol === 'http:' &&
    ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) &&
    url.port !== '' &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  )
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function readBytes(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        req.removeAllListeners('data')
        req.resume() // drain the rest so the 413 reaches the client
        reject(new Error('body too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/** A JSON body up to `limit` bytes; undefined when it is not JSON (the parsers then say what is wrong). */
async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const data = await readBytes(req, limit)
  try {
    return JSON.parse(data.toString('utf8'))
  } catch {
    return undefined
  }
}

/** decodeURIComponent that answers undefined for malformed escapes. */
/** The origin of an https URL (plain http only for this machine), or undefined. */
function siteOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    return undefined
  }
  const local = ['localhost', '127.0.0.1'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return undefined
  if (!url.hostname.includes('.') && !local) return undefined
  return url.origin
}

function safeDecode(text: string): string | undefined {
  try {
    return decodeURIComponent(text)
  } catch {
    return undefined
  }
}

/** A display name from the client: no directories, no control characters, not too long. */
function fileName(raw: string | null): string {
  const base = (raw ?? '').split(/[\\/]/).pop() ?? ''
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200)
  return clean === '' || clean === '.' || clean === '..' ? 'file' : clean
}

/** The image type the bytes start with, if it is one dsh accepts. */
function imageType(data: Buffer): (typeof IMAGE_MIME_TYPES)[number] | undefined {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 6 && /^GIF8[79]a$/.test(data.subarray(0, 6).toString('latin1'))) return 'image/gif'
  if (data.length >= 12 && data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  return undefined
}

/** Width and height from the image header, when it is easy to read; the client keeps tiles from jumping with it. */
export function imageSize(data: Buffer, type: string): { width: number; height: number } | undefined {
  try {
    if (type === 'image/png' && data.length >= 24) return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
    if (type === 'image/gif' && data.length >= 10) return { width: data.readUInt16LE(6), height: data.readUInt16LE(8) }
    if (type === 'image/webp' && data.length >= 30) {
      const chunk = data.subarray(12, 16).toString('latin1')
      if (chunk === 'VP8 ') return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff }
      if (chunk === 'VP8L') {
        const bits = data.readUInt32LE(21)
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
      }
      if (chunk === 'VP8X') return { width: data.readUIntLE(24, 3) + 1, height: data.readUIntLE(27, 3) + 1 }
    }
    if (type === 'image/jpeg') {
      let i = 2
      while (i + 9 < data.length) {
        if (data[i] !== 0xff) return undefined
        const marker = data[i + 1]!
        const length = data.readUInt16BE(i + 2)
        // Start-of-frame markers carry the size (not DHT 0xc4, JPG 0xc8, DAC 0xcc).
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { width: data.readUInt16BE(i + 7), height: data.readUInt16BE(i + 5) }
        i += 2 + length
      }
    }
  } catch {
    // a truncated header: no size
  }
  return undefined
}

const pathOf = (req: IncomingMessage) => new URL(req.url ?? '/', 'http://gateway').pathname

function bearer(req: IncomingMessage): string | undefined {
  return /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1]
}

/** Browsers: `new WebSocket(url, ['circle.v1', 'circle.auth.<token>'])`. */
function subprotocolToken(req: IncomingMessage): string | undefined {
  const offered = (req.headers['sec-websocket-protocol'] ?? '').split(',').map(p => p.trim())
  return offered.find(p => p.startsWith(WS_AUTH_PREFIX))?.slice(WS_AUTH_PREFIX.length) || undefined
}

function reject(socket: Duplex, status: number, text: string): void {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
}

export { AgentCloseCodes }

/** A due reminder as a notification: its title, and the first line of its notes. */
function reminderPush(reminder: Reminder): PushPayload {
  const note = reminder.notes?.split('\n').find(line => line.trim())
  return { kind: 'reminder', title: `提醒：${reminder.title}`, body: note?.trim() || '到时间了', tag: `reminder:${reminder.id}`, sentAt: Date.now() }
}

/** Mail the watch picked: who and what about, never the mail itself. */
/** The first non-empty line of a markdown text, without its markup, for a notification. */
function firstLine(text: string): string {
  const line = text.split('\n').map(l => l.replace(/^[#>*\-\s]+/, '').trim()).find(l => l !== '') ?? ''
  return line.length > 140 ? `${line.slice(0, 139)}…` : line
}

function mailPush(alerts: MailAlert[]): PushPayload {
  const sender = (from: string) => from.replace(/\s*<[^>]*>\s*$/, '').replace(/^"|"$/g, '').trim() || from
  const first = alerts[0]!
  if (alerts.length === 1) {
    return { kind: 'mail', title: `邮件：${first.subject || '（无主题）'}`, body: [sender(first.from), first.why].filter(Boolean).join(' · '), tag: `mail:${first.messageId}`, sentAt: Date.now() }
  }
  return { kind: 'mail', title: `${alerts.length} 封邮件值得看看`, body: alerts.map(a => a.subject || sender(a.from)).join('；'), tag: `mail:${first.messageId}`, sentAt: Date.now() }
}
