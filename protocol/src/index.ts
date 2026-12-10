// Circle client protocol: between Circle clients (web, desktop, mobile) and circle-gateway.
//
// Transport: one WebSocket per client connection at /v1/client, JSON text frames, one
// message per frame. Every device of a user sees the same conversation. Things that
// belong in the conversation history are *events*: the gateway stores them with a
// monotonically increasing `seq`, so a client that remembers the last `seq` it saw can
// catch up after a reconnect (`hello.since`) or page through history (`GET /v1/history`).
// Agent status is not history; it arrives as `agent` frames and in `ready`.
//
// Clients never see dsh's own protocol; the gateway translates. Keep changes additive and
// bump PROTOCOL_VERSION on breaking ones. The prose version lives in circle-docs/architecture.md.

export const PROTOCOL_VERSION = 1

/** Longest tool output the gateway forwards in `tool_end`. */
export const TOOL_OUTPUT_LIMIT = 8000

/** Largest file `POST /v1/attachments` accepts, in bytes. */
export const ATTACHMENT_SIZE_LIMIT = 20 * 1024 * 1024

/** Most attachments one user message may carry. */
export const ATTACHMENTS_PER_MESSAGE = 10

/**
 * Image types the agent sees as images (dsh admits these inline); anything else is a file the
 * agent reads on demand from its workspace.
 */
export const IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const

// ---------------------------------------------------------------------------
// Agent status
// ---------------------------------------------------------------------------

/**
 * What the user's agent is doing, as far as the gateway knows.
 * - offline: the agent container is not connected to the gateway
 * - starting: connected, the gateway is initializing the runtime / restoring the session
 * - idle / running: ready; running means a turn is in progress
 * - restarting: the runtime exited (crash or abort) and is coming back
 * - unavailable: connected but unusable until someone acts (see `detail`)
 */
export type AgentState = 'offline' | 'starting' | 'idle' | 'running' | 'restarting' | 'unavailable'

export interface AgentStatus {
  state: AgentState
  /** Human-readable reason for `unavailable` (or extra context for other states). */
  detail?: string
  /** Model as `provider/model`. */
  model?: string
  /**
   * Background work the agent delegated (subagents) that is still running. Absent when none: the
   * conversation is free while they run, and each one reports back when it ends.
   */
  background?: BackgroundTask[]
  /**
   * The conversation is being compacted (older history summarised), since `since`; `trigger` as in
   * the `compacted` event that follows. Absent when not compacting. Clients show a one-line
   * "compacting" row while it lasts.
   */
  compacting?: { since: number; trigger: CompactTrigger }
}

/** Who asked for a compaction: the user's /compact, the gateway after the user was away, or the agent as the context filled. */
/**
 * Tokens a run of model calls used, as the provider reported them. `input` counts every prompt
 * token sent, `cached` the part of it the provider served from its prompt cache (so the cache
 * rate is cached / input), `output` what the model wrote, reasoning included. `context` is the
 * last call's prompt: how full the context is now.
 */
export interface TokenUsage {
  calls: number
  input: number
  cached: number
  output: number
  context: number
}

export type CompactTrigger = 'idle' | 'auto' | 'manual'

/** A subagent the agent started from the main conversation; see `subagent_started`. */
export interface BackgroundTask {
  /** The child session id. */
  id: string
  /** The agent's short description of the work, when it gave one. */
  description?: string
  startedAt: number
}

// ---------------------------------------------------------------------------
// Cards: structured requests from the agent that wait for a person.
// ---------------------------------------------------------------------------

export interface QuestionOption {
  label: string
  description?: string
}

export interface QuestionItem {
  id: string
  question: string
  header?: string
  detail?: string
  options?: QuestionOption[]
  multiSelect?: boolean
}

interface CardBase {
  /** Unique per card; the client echoes it in `card_response`. */
  id: string
  /** Epoch ms when the agent asked. */
  createdAt: number
}

/** One or more questions asked together (dsh `user-question/ask`). Free text is always allowed. */
export interface QuestionCard extends CardBase {
  kind: 'question'
  questions: QuestionItem[]
}

/** The agent wants to run a tool that needs permission (dsh `approval/request`). */
export interface ApprovalCard extends CardBase {
  kind: 'approval'
  toolName: string
  reason?: string
  /** The tool call waiting for approval, when dsh names it (matches a `tool_start`). */
  toolCallId?: string
  /** That call's arguments, JSON text as in `tool_start.args`, so the card shows what it allows. */
  args?: string
}

/**
 * The agent needs a site login the user has not saved (feature "secrets"). The user types it on
 * their device and sends it with POST /v1/cards/:id/credential, which hands it to browserd: it
 * never travels in the client protocol, the event log or to the model. Dismiss with
 * `card_response` `cancel`. Answered cards close with a `provided` response (the handle only).
 */
export interface CredentialCard extends CardBase {
  kind: 'credential'
  /** The site the login is for, e.g. "https://login.microsoftonline.com". */
  origin: string
  /** What the agent calls it, e.g. "NTU 账号". */
  name?: string
  /** Why the agent needs it, in its words. */
  reason?: string
  /** The tool call waiting for it. */
  toolCallId?: string
}

/**
 * The agent asks the user to do something in its browser themselves (feature "browser-input"):
 * log in past a captcha or a phone check, pick something only they can. The user opens the
 * 浏览器 panel, takes the browser over, and answers `done` (or hands the browser back there,
 * which answers it too); `cancel` skips it. The tool waits until then.
 */
export interface BrowserCard extends CardBase {
  kind: 'browser'
  /** What the agent needs done, in its words. */
  reason: string
  /** The page the browser is on, when the agent knows. */
  url?: string
  /** The tool call waiting for it. */
  toolCallId?: string
}

export type Card = QuestionCard | ApprovalCard | CredentialCard | BrowserCard
export type CardKind = Card['kind']

export interface QuestionAnswer {
  /** The question id. */
  id: string
  /** Chosen option labels; may be empty when `custom` is given. */
  selected: string[]
  custom?: string
}

export type CardResponse =
  | { action: 'answer'; answers: QuestionAnswer[] } // question cards: one answer per question
  | { action: 'allow' } // approval cards: allow this one operation
  | { action: 'reject' } // approval cards
  | { action: 'cancel' } // any card: dismiss without answering
  /** Credential cards, set by the server once the login reached browserd: the handle the agent got, never the values. */
  | { action: 'provided'; secretId: string; saved: boolean }
  /** Browser cards: the user did it. `note`: anything they want to tell the agent. */
  | { action: 'done'; note?: string }

/**
 * - answered: someone answered it (on any device)
 * - canceled: the agent stopped waiting
 * - aborted: the runtime restarted before an answer arrived
 */
export type CardCloseReason = 'answered' | 'canceled' | 'aborted'

// ---------------------------------------------------------------------------
// Attachments: files a user sends with a message
// ---------------------------------------------------------------------------

/**
 * A file uploaded with `POST /v1/attachments`, then referenced by id in `user_message`.
 * Download it with `GET /v1/attachments/:id`.
 */
export interface Attachment {
  /** `att_…`, assigned by the gateway. */
  id: string
  /** The file name the client gave, for display. */
  name: string
  mimeType: string
  /** Bytes. */
  size: number
  /** `image`: one of IMAGE_MIME_TYPES, shown to the model as an image. `file`: anything else. */
  kind: 'image' | 'file'
}

// ---------------------------------------------------------------------------
// Conversation events (persisted, ordered by seq)
// ---------------------------------------------------------------------------

interface EventBase {
  seq: number
  /** Epoch ms. */
  time: number
}

export type ConversationEvent = EventBase &
  (
    | {
        kind: 'user_message'
        /** The client-chosen id from `user_message`. */
        clientId: string
        /** May be empty when the message only carries attachments. */
        text: string
        deviceId: string
        attachments?: Attachment[]
      }
    | { kind: 'assistant_message'; text: string; reasoning?: string }
    | { kind: 'tool_start'; toolCallId: string; name: string; args: string }
    | {
        kind: 'tool_end'
        toolCallId: string
        name: string
        isError: boolean
        /** The tool's text output, cut to the first TOOL_OUTPUT_LIMIT characters. */
        output?: string
        truncated?: boolean
      }
    | {
        kind: 'turn_end'
        outcome: 'completed' | 'aborted' | 'error' | 'max-tokens' | 'other'
        /** For `error`: the provider failure code and message. */
        error?: { code: string; message: string }
        /** What this turn's model calls used (the conversation's own, not its subagents'). */
        usage?: TokenUsage
      }
    | { kind: 'card'; card: Card }
    | { kind: 'card_closed'; cardId: string; reason: CardCloseReason; response?: CardResponse; deviceId?: string }
    /**
     * A timed reminder came due. The gateway also hands it to the agent (queued like a user
     * message while the agent is away), which tells the user in its own words.
     */
    | { kind: 'reminder_due'; reminder: Reminder }
    /**
     * A connector's watch found new mail worth the user's attention (Gmail's 主动查看新邮件). The
     * gateway also hands it to the agent, which tells the user in its own words.
     */
    | { kind: 'mail_alert'; connector: string; alerts: MailAlert[] }
    /**
     * The agent handed work to a subagent that runs in the background (dsh's `subagent` /
     * `subagent_fork` tools); the conversation stays free meanwhile. `id` is the child session.
     */
    | { kind: 'subagent_started'; id: string; description?: string }
    /**
     * That background work ended. `summary` is the start of the subagent's last answer (up to
     * SUBAGENT_SUMMARY_LIMIT characters); the agent itself then reports to the user in a new turn.
     */
    | {
        kind: 'subagent_finished'
        id: string
        description?: string
        outcome: 'completed' | 'error' | 'aborted' | 'other'
        summary?: string
        /** What the subagent's model calls used, all of its turns together. */
        usage?: TokenUsage
      }
    /**
     * The conversation was compacted: older history was summarised to make room (the agent keeps
     * the summary and the recent tail). `idle`: the gateway asked for it after the user had been
     * away for `ModelSettings.idleCompactHours`; `manual`: the user's /compact
     * (`POST /v1/conversation/compact`); `auto`: the agent did it on its own as the context
     * filled up. `tokens`: how much history was folded into the summary. Clients show a quiet
     * one-line note here.
     */
    | { kind: 'compacted'; trigger: CompactTrigger; items?: number; tokens?: number }
    /**
     * A recap the 回顾 plugin wrote while the user was away: a read-only look over their connected
     * accounts (recent GitHub work, Notion notes, mail…) with what needs attention. Markdown.
     */
    | { kind: 'recap'; title: string; text: string; sources?: string[] }
    | {
        kind: 'notice'
        level: 'info' | 'warning'
        /** English fallback text; clients localize by `code` when they know it. */
        text: string
        code?: NoticeCode
        /** Values the text was built from, e.g. `{ count }` for backlog_dropped. */
        data?: Record<string, string | number>
      }
  )

export type ConversationEventKind = ConversationEvent['kind']

export const SUBAGENT_SUMMARY_LIMIT = 600

/**
 * - backlog_dropped: some agent updates were lost while the gateway was disconnected (`count`)
 * - delivery_failed: the agent refused a user message (`clientId`, `reason`)
 * - model_rejected: the agent could not use a newly chosen model and is back on the previous one (`model`, `reason`)
 */
export type NoticeCode = 'backlog_dropped' | 'delivery_failed' | 'model_rejected' | 'compact_failed'

// ---------------------------------------------------------------------------
// Client -> gateway
// ---------------------------------------------------------------------------

export type ClientMessage =
  | {
      /** Must be the first frame. */
      type: 'hello'
      /** Last `seq` this client has; omit or null for "send recent history". */
      since?: number | null
      /** Client build, for compatibility checks later. */
      client?: { name: string; version: string }
    }
  | {
      type: 'user_message'
      /** Client-chosen id, echoed in `user_message_accepted` and the event. */
      id: string
      /** May be empty when `attachments` is not. */
      text: string
      /** Ids from `POST /v1/attachments`, in the order the user added them. */
      attachments?: string[]
    }
  | { type: 'card_response'; cardId: string; response: CardResponse }
  /** Stop what the agent is doing now (restarts the runtime; the conversation is kept). */
  | { type: 'abort' }
  | { type: 'ping' }

// ---------------------------------------------------------------------------
// Gateway -> client
// ---------------------------------------------------------------------------

export type ServerMessage =
  | {
      /** Answer to `hello`; history replay (`event` frames) follows. */
      type: 'ready'
      protocol: number
      serverId: string
      deviceId: string
      agent: AgentStatus
      /** Cards still waiting for an answer. */
      pendingCards: Card[]
      /** Highest seq stored right now. */
      latestSeq: number
      /**
       * What follows: the `count` events with seq > `from`, then live events. `from` is the
       * client's `since` when the gateway can replay everything after it; otherwise (no
       * `since`, or too far behind) the gateway sends only the most recent events and `from`
       * is larger than `since`: older ones can be paged with GET /v1/history.
       */
      replay: { from: number; count: number }
    }
  | { type: 'event'; event: ConversationEvent }
  | { type: 'agent'; agent: AgentStatus }
  | {
      type: 'user_message_accepted'
      id: string
      seq: number
      /** True when the agent is not ready; the gateway delivers it once the agent is back. */
      queued: boolean
    }
  /** A reminder was added or changed (by any device or the agent). Not history: refetch GET /v1/reminders after `ready`. */
  | { type: 'reminder'; reminder: Reminder }
  | { type: 'reminder_deleted'; id: string }
  /** The model settings changed (from any device, a config.json import, or a rollback). Not history. */
  | { type: 'settings'; settings: ModelSettings & { lastError?: string } }
  /** The paper library (papers, notes or translations) changed. Not history: refetch GET /v1/papers. */
  | { type: 'papers_changed' }
  /** The 动态 feed changed (new items, a like, a refresh started or ended). Not history: refetch GET /v1/feeds. */
  | { type: 'feeds_changed' }
  | { type: 'error'; code: ErrorCode; message: string }
  | { type: 'pong' }

export type ErrorCode = 'bad_frame' | 'hello_required' | 'unknown_card' | 'bad_response' | 'unknown_attachment' | 'agent_unavailable' | 'internal'

// ---------------------------------------------------------------------------
// HTTP API (JSON)
// ---------------------------------------------------------------------------

/** GET /v1/info (no auth). */
export interface InfoResponse {
  service: 'circle-gateway'
  mode: 'single-user' | 'multi-tenant'
  serverId: string
  version: string
  protocol: number
  pairing: Array<'setup-code'>
  /**
   * Optional features this server has; clients show the matching panels (sidebar entries) only
   * when listed. Absent on older gateways, which means none.
   */
  features?: Feature[]
  /**
   * Home mode: the relay other devices reach this agent through, and whether the agent is
   * connected to it now. For the client on the agent's own machine, which itself uses loopback.
   */
  relay?: { url: string; connected: boolean }
}

/**
 * - reminders: the user's reminders (GET /v1/reminders …): the 目标 panel shows the user's to-dos,
 *   the 定时任务 panel the agent's scheduled tasks (reminders with a task, with the tasks feature)
 * - settings: model settings (GET/PATCH /v1/settings, provider keys, GET /v1/models), the 模型 settings pane
 * - papers: the paper library the agent keeps (GET /v1/papers …), the 文献 panel
 * - plugins: the agent's Circle plugins, their switches and tool permissions (GET /v1/plugins …),
 *   the 插件 settings pane
 * - e2e-pairing: home mode, the agent's own Mac on the loopback entry asks for a pairing code for a
 *   device that comes through the relay (POST /v1/e2e/pairing), the 添加设备 settings section
 * - tasks: reminders can carry a `task` the agent runs in the background when they come due, and
 *   repeat (`repeat`); POST /v1/reminders/:id/run runs one now
 * - feeds: the 动态 feed the agent curates for the user (GET /v1/feeds …), the 动态 panel
 * - push: Web Push (GET /v1/push, PUT/DELETE /v1/push/subscription, POST /v1/push/test): due
 *   reminders and mail alerts reach a browser as system notifications with no Circle page open
 */
export type Feature = 'reminders' | 'settings' | 'papers' | 'plugins' | 'secrets' | 'browser' | 'browser-input' | 'browser-link' | 'e2e-pairing' | 'tasks' | 'feeds' | 'push' | 'extensions'

// ---- Web Push (feature "push")

/**
 * GET /v1/push (auth): the server's VAPID public key (an uncompressed P-256 point, base64url) for
 * `pushManager.subscribe({ applicationServerKey })`, and this device's subscription, if any.
 */
export interface PushInfo {
  publicKey: string
  subscription?: { endpoint: string; createdAt: number }
}

/**
 * PUT /v1/push/subscription (auth): this device's push subscription, as the browser's
 * `PushSubscription.toJSON()` gives it (other fields are ignored). One per device: it replaces
 * the device's earlier one. Answers PushInfo. DELETE /v1/push/subscription removes it.
 * POST /v1/push/test sends this device a test notification (404 without a subscription, 502
 * when the push service refuses).
 */
export interface PushSubscriptionInput {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

/**
 * What a push message carries (JSON, encrypted per RFC 8291), for the service worker to show.
 * Short on purpose: a title and one line, never a mail's body.
 */
export interface PushPayload {
  kind: 'reminder' | 'mail' | 'recap' | 'test'
  title: string
  body: string
  /** Notifications with the same tag replace each other (`reminder:<id>`, `mail:<messageId>`). */
  tag: string
  /** Epoch ms when the gateway sent it. */
  sentAt: number
}

/** POST /v1/pair (no auth). */
export interface PairRequest {
  setupCode: string
  deviceName: string
  platform?: string
}
export interface PairResponse {
  deviceId: string
  /** Device credential: `Authorization: Bearer <token>`. Shown once. */
  token: string
}

/** GET /v1/devices (auth). DELETE /v1/devices/:id revokes one. */
export interface DeviceInfo {
  id: string
  name: string
  platform?: string
  createdAt: number
  lastSeenAt?: number
  current: boolean
}

/**
 * GET /v1/connectors (auth): the connector catalog and this user's grants.
 * POST /v1/connectors/:id/connect starts authorization; DELETE /v1/connectors/:id disconnects.
 */
/**
 * How a connector tool may run. `allow`: on its own (read tools skip the agent's Auto review;
 * write and delete tools still go through it, so a suspicious call can still become a card).
 * `ask`: the user approves every call. `deny`: the agent does not get the tool.
 */
export type ToolPolicy = 'allow' | 'ask' | 'deny'

/** One tool a connector gives the agent, with the user's setting for it. */
export interface ConnectorTool {
  /** The agent's tool name, e.g. `gmail_send`. */
  name: string
  title: string
  description: string
  /** `read` tools only look; `write` and `delete` change something. */
  access: 'read' | 'write' | 'delete'
  policy: ToolPolicy
  /** What `policy` is until the user changes it. */
  defaultPolicy: ToolPolicy
}

export interface ConnectorInfo {
  /** Stable id, e.g. `gmail`. */
  id: string
  name: string
  description: string
  provider: ConnectorProvider
  /**
   * How the user connects it. `oauth`: through the provider's consent page, with an OAuth app the
   * user created and imported (Google). `token`: the user creates a personal access token at the
   * provider (GitHub, Notion, Hugging Face) and pastes it (PUT /v1/connectors/:id/token). Circle
   * has no apps of its own at any provider: the user makes whatever the provider needs.
   */
  auth: 'oauth' | 'token'
  /** For `token` connectors: where and how to make a token. */
  tokenHelp?: ConnectorTokenHelp
  /**
   * False when it cannot be connected yet: an `oauth` connector without an OAuth app for its
   * provider (each user creates their own in Google Cloud and imports it with
   * PUT /v1/connectors/:id/oauth-client). `token` connectors are always available.
   */
  available: boolean
  /** The provider's OAuth app this server uses, when it has one. */
  oauthClient?: OAuthClientInfo
  /** For connectors that can watch for new mail (Gmail): whether and how often the agent checks. */
  watch?: MailWatch
  /** `expired`: the grant stopped working (revoked, or a test-mode app's 7-day limit); connect again. */
  status: 'disconnected' | 'connected' | 'expired'
  /** Account the connector acts as, e.g. the Gmail address. */
  account?: string
  connectedAt?: number
  /** Connected, but the grant predates permissions newer tools need: connect again to use them. */
  outdated?: boolean
  tools: ConnectorTool[]
}
/**
 * The agent checks the inbox on its own every `everyMinutes` (only listing new messages: no model
 * call unless something new came) and tells the user about mail that matters.
 */
export interface MailWatch {
  enabled: boolean
  everyMinutes: number
  lastCheckAt?: number
  /** When the last check found something worth telling. */
  lastAlertAt?: number
  /** The last check failed: why, and when. Cleared by the next good check. */
  lastError?: { message: string; at: number }
}
export const MAIL_WATCH_DEFAULT_MINUTES = 15
export const MAIL_WATCH_MIN_MINUTES = 5
export const MAIL_WATCH_MAX_MINUTES = 24 * 60
/** PUT /v1/connectors/:id/watch (auth): change the watch; answers the updated ConnectorInfo. */
export interface MailWatchRequest {
  enabled?: boolean
  everyMinutes?: number
}

/** One message the watch picked for the user. Written by the agent's model from the mail itself. */
export interface MailAlert {
  messageId: string
  threadId?: string
  from: string
  subject: string
  receivedAt?: number
  /** One or two sentences: what it is. */
  summary: string
  /** Very short: why the user should look now (needs a reply, a deadline, a bill...). */
  why?: string
  /** A date or time in the mail the user must act by, as written or as YYYY-MM-DD[THH:MM]. */
  deadline?: string
  /** `action` when the mail needs the user's attention (something to do, attend, renew or know). Circle never answers mail on its own. */
  triage?: MailTriage
  /** Dated things the mail (or its PDFs) asks of the user, each checked against the mail's words. */
  items?: MailItem[]
}
export const MAIL_ALERT_LIMIT = 10

export type MailTriage = 'action'
export type MailItemKind = 'deadline' | 'bill' | 'renewal' | 'appointment'
export const MAIL_ITEM_KINDS: readonly MailItemKind[] = ['deadline', 'bill', 'renewal', 'appointment']
export const MAIL_ITEMS_LIMIT = 8

/**
 * A dated item found in a mail: a deadline, a bill's due date, a renewal or expiry, an
 * appointment. The agent suggests adding it to the user's 目标 and adds it only once they agree.
 */
export interface MailItem {
  kind: MailItemKind
  /** Short, in the user's language. */
  title: string
  /** `YYYY-MM-DD`, the user's time zone. */
  date: string
  /** `HH:MM`, only when the mail gives a time. */
  time?: string
  /** Bills: the amount as written. */
  amount?: string
  /** The words in the mail that give the date. */
  quote?: string
  /** When Circle suggests reminding the user (epoch ms), and the rule that chose it (`bill-3d`, …). */
  remindAt?: number
  rule?: string
  /** Other things due the same day: the user's open 目标 and other new mail. */
  clashes?: string[]
}

/**
 * POST /v1/agent/connectors/:id/check (agent credential): the agent reports one watch check:
 * `error` when it failed, else the alerts (often none). Alerts become a `mail_alert` event and a
 * message to the agent.
 */
export interface AgentMailCheck {
  error?: string
  alerts?: MailAlert[]
}

/** Which OAuth app a connector authorizes with (never the secret). */
export interface OAuthClientInfo {
  clientId: string
  /** The Google Cloud project, when the imported file names it. */
  projectId?: string
  /** `imported`: the user's own app, sent from a client, removable. `server`: set by the server's operator. */
  source: 'imported' | 'server'
}
export type ConnectorProvider = 'google' | 'github' | 'notion' | 'huggingface'

/** How to make a personal token for a `token` connector, shown next to the paste box. */
export interface ConnectorTokenHelp {
  /** The provider's page where tokens are made. */
  url: string
  /** Short steps, in the user's language. */
  steps: string[]
  /** What a token looks like, e.g. `github_pat_…`. */
  placeholder?: string
}

/**
 * PUT /v1/connectors/:id/token (auth), for `token` connectors: the server checks the token with
 * the provider (to learn the account), then keeps it sealed like a refresh token. Answers the
 * updated ConnectorInfo. DELETE /v1/connectors/:id forgets it.
 */
export interface ConnectorTokenRequest {
  token: string
}

export interface ConnectorsResponse {
  connectors: ConnectorInfo[]
}
/**
 * POST /v1/connectors/:id/connect (auth). Open `url` in the user's browser; the provider sends the
 * browser back to the server's `/v1/oauth/callback`, which finishes the grant. Poll
 * GET /v1/connectors to see the result. The link stops working at `expiresAt`.
 *
 * A device that reaches the server only through the relay (end-to-end) sends a ConnectRequest
 * with its own loopback `redirectUri`, catches the provider's redirect itself, and hands the
 * address over like a pasted one, to POST /v1/connectors/:id/finish.
 */
export interface ConnectRequest {
  /** `http://127.0.0.1:<port>/…` (or `localhost`, `[::1]`) on the device; nothing else is accepted. */
  redirectUri?: string
}
export interface ConnectResponse {
  url: string
  expiresAt: number
}

/**
 * PUT /v1/connectors/:id/oauth-client (auth): the body is the JSON file Google Cloud Console
 * downloads for an OAuth client of type "Desktop app" (`{"installed": {...}}`). It applies to every
 * connector of the same provider; grants made with a previous app are disconnected. Answers the
 * updated ConnectorInfo. DELETE removes an imported app (and disconnects its grants).
 */
export type OAuthClientFile = Record<string, unknown>

/**
 * POST /v1/connectors/:id/finish (auth): when the browser could not reach the server's callback
 * (it runs on another machine, e.g. a phone), the user pastes the address the browser ended up on;
 * a device that caught the redirect on its own loopback sends that address itself.
 * Answers ConnectorFinished.
 */
export interface ConnectorFinishRequest {
  url: string
}
export interface ConnectorFinished {
  name: string
  account: string
}

/** PUT /v1/connectors/:id/tools/:tool (auth): change one tool's policy; answers the updated ConnectorInfo. */
export interface ToolPolicyRequest {
  policy: ToolPolicy
}

/**
 * A Circle dsh plugin in the agent (circle-plugins), e.g. 文献 (papers) or 目标和定时任务 (reminders). Unlike
 * a connector it needs no account; the user can turn it off, and set each tool like a connector's.
 * Its tools use the same shape as a connector's (`access`, `policy`, `defaultPolicy`).
 */
export interface PluginInfo {
  /** Stable id, e.g. `papers`. */
  id: string
  name: string
  description: string
  /** Off: the agent gets none of its tools (the tool policies are kept). */
  enabled: boolean
  tools: ConnectorTool[]
  /** API keys for outside services the plugin calls (e.g. OpenAlex for 文献); may be empty. */
  keys: PluginKey[]
}
/**
 * One key a plugin can use. The value goes to the agent's credential store, like a model
 * provider's key (`PUT /v1/plugins/:id/keys/:name` with a CredentialRequest): write-only, and
 * never kept by the gateway.
 */
export interface PluginKey {
  /** The credential name the plugin reads, e.g. `OPENALEX_API_KEY`. */
  name: string
  title: string
  /** What it unlocks, and what happens without it. */
  description: string
  /** Where to get one. */
  url?: string
  /** Absent while the agent is offline or cannot report it. */
  status?: CredentialStatus
}
export interface PluginsResponse {
  plugins: PluginInfo[]
}
/** `PUT /v1/plugins/:id`. */
export interface PluginEnabledRequest {
  enabled: boolean
}
/**
 * A plugin or connector the user installed (Settings → 插件 / 连接器 → +): a dsh plugin package from
 * npm, a GitHub repository or a folder on the agent's computer. The agent keeps the files and the
 * list (agent-host); the gateway relays. Installed packages run with the agent's full trust, like
 * the built-in plugins, so only install code you trust. They load when the agent (re)starts.
 */
export interface ExtensionInfo {
  /** Derived from the package name, e.g. `circle-linear`. */
  id: string
  kind: ExtensionKind
  source: ExtensionSource
  /** What the user typed: an npm spec, `owner/repo[#ref]`, or an absolute path. */
  spec: string
  packageName: string
  version?: string
  /** From the package (`circle.name`, else its name). */
  name: string
  description?: string
  enabled: boolean
  installedAt: number
  /** Why it did not load last time, when it did not. */
  error?: string
}
export type ExtensionKind = 'plugin' | 'connector'
export type ExtensionSource = 'npm' | 'github' | 'local'
export const EXTENSION_SOURCES: readonly ExtensionSource[] = ['npm', 'github', 'local']
export const EXTENSION_KINDS: readonly ExtensionKind[] = ['plugin', 'connector']

/** GET /v1/extensions (auth), feature `extensions`. `agent.connected` false: the list is unknown. */
export interface ExtensionsResponse {
  extensions: ExtensionInfo[]
  agent: { connected: boolean; supported: boolean }
}
/** POST /v1/extensions (auth): install one; answers its ExtensionInfo (201). The agent restarts once idle. */
export interface ExtensionInstallRequest {
  kind: ExtensionKind
  source: ExtensionSource
  spec: string
}
/** PUT /v1/extensions/:id (auth): turn it on or off (applies at the next restart, which follows); DELETE removes it. */
export interface ExtensionPatch {
  enabled: boolean
}

/** Checks an install request; answers it normalized or an error for the user. */
export function parseExtensionInstall(value: unknown): ExtensionInstallRequest | { error: string } {
  if (!isObject(value)) return { error: 'send a JSON object' }
  if (!EXTENSION_KINDS.includes(value.kind as ExtensionKind)) return { error: 'kind 只能是 plugin 或 connector' }
  if (!EXTENSION_SOURCES.includes(value.source as ExtensionSource)) return { error: 'source 只能是 npm、github 或 local' }
  const spec = typeof value.spec === 'string' ? value.spec.trim() : ''
  if (!spec || spec.length > 300 || /[\u0000-\u001f]/.test(spec)) return { error: '请填写要安装的包' }
  const source = value.source as ExtensionSource
  if (source === 'npm' && !/^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(@[\w.^~<>=*|-]+)?$/i.test(spec)) return { error: 'npm 包名的格式是 name、@scope/name 或 name@版本' }
  if (source === 'github' && !/^(https:\/\/github\.com\/)?[\w.-]+\/[\w.-]+?(\.git)?(#[\w./-]+)?$/.test(spec)) return { error: 'GitHub 仓库的格式是 owner/repo，可以加 #分支或标签' }
  if (source === 'local' && !(spec.startsWith('/') || spec.startsWith('~/'))) return { error: '本地文件夹要写绝对路径（agent 所在电脑上的），如 /Users/me/my-plugin' }
  return { kind: value.kind as ExtensionKind, source, spec }
}

/** One plugin as the agent sees it (`GET /v1/agent/plugins`): its switch and each tool's policy. */
export interface AgentPlugin {
  id: string
  enabled: boolean
  tools: Record<string, ToolPolicy>
}

/**
 * POST /v1/attachments?name=<file name> (auth): the request body is the file's bytes and
 * `Content-Type` its type. Answers the stored `Attachment` (201); 413 above
 * ATTACHMENT_SIZE_LIMIT. GET /v1/attachments/:id (auth) answers the bytes.
 */
export type UploadAttachmentResponse = Attachment

/** GET /v1/history?since=<seq>&limit=<n> (auth): events with seq > since, oldest first. */
export interface HistoryResponse {
  events: ConversationEvent[]
  latestSeq: number
  /** True when more events exist after the last one returned. */
  more: boolean
}

// ---------------------------------------------------------------------------
// Settings: which model the agent runs, the user's own provider endpoints, and provider keys.
// The gateway keeps the settings (seeded from config.json on install, then changed by any
// device) and passes them to the agent. Keys go straight through to the agent container's
// credential store: the gateway does not keep them and no API returns them.
// ---------------------------------------------------------------------------

export const REASONING_EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number]

/** Wire protocols a custom endpoint can speak. */
export const CUSTOM_PROVIDER_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'] as const
export type CustomProviderApi = (typeof CUSTOM_PROVIDER_APIS)[number]

/** Route ids of custom endpoints: lowercase, e.g. `ollama`, `my-proxy`. */
export const CUSTOM_PROVIDER_ID = /^[a-z][a-z0-9-]{0,31}$/

/**
 * Which model-request failures the agent retries for a provider: `normal`, the transient ones
 * (rate limits, overload, dropped connections; dsh's default), or `always`, every failure until
 * it succeeds or the user stops the turn. Absent: dsh's default.
 */
export const RETRY_MODES = ['normal', 'always'] as const
export type RetryMode = (typeof RETRY_MODES)[number]

/** One model in a provider's catalog as the user lists it. Unset sizes come from the built-in catalog, then the route's defaults. */
export interface ModelEntry {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
}

/** An endpoint the user added (Ollama, vLLM, LM Studio, SiliconFlow, a proxy...). */
export interface CustomProvider {
  /** Display name. */
  name: string
  api: CustomProviderApi
  /** e.g. http://host.docker.internal:11434/v1 (the agent runs in a container). */
  baseURL: string
  /** Models the endpoint serves. */
  models: ModelEntry[]
  /** Whether requests carry a key (set it as credential `customKeyName(id)`); local servers often need none. */
  requiresKey: boolean
  /** Defaults for models that do not size themselves: 128000 and 8192. */
  contextWindow?: number
  maxTokens?: number
  retry?: RetryMode
}

/**
 * The user's changes to a built-in provider (Settings → 模型 → 自定义设置), keyed by the provider
 * id GET /v1/models lists. Unset fields keep the built-in values.
 */
export interface ProviderOverride {
  /** Another endpoint for the same protocol (a proxy, a regional endpoint). */
  baseURL?: string
  retry?: RetryMode
  /** Replaces the built-in model catalog; each entry defaults its unset fields from the built-in model of the same id. */
  models?: ModelEntry[]
}

/** The credential name of a custom endpoint's key. */
export function customKeyName(id: string): string {
  return `CUSTOM_${id.toUpperCase().replaceAll('-', '_')}_API_KEY`
}

export interface ModelSettings {
  /** Bumped on every change. Send it back with PATCH; a stale one gets 409. */
  revision: number
  /** `provider/model`. */
  model: string
  /** Absent: the model's own default. */
  reasoning?: ReasoningEffort
  /** Custom endpoints, keyed by route id. */
  providers: Record<string, CustomProvider>
  /** Changes to built-in providers, keyed by provider id. */
  overrides?: Record<string, ProviderOverride>
  /**
   * When a long conversation is compacted (summarised to make room), in tokens: one of
   * COMPACT_AT_TOKENS. Absent: the agent's default (80% of the model's context window). A model
   * with a smaller window compacts before it fills up anyway.
   */
  compactAt?: CompactAtTokens
  /**
   * Compact the conversation once the user has been away this many hours (one of
   * IDLE_COMPACT_HOURS), so the next message starts from a short context. Absent: 4. 0: never.
   */
  idleCompactHours?: IdleCompactHours
  /**
   * `provider/model` that writes compaction summaries. Absent: the conversation's own model (the
   * default, and usually right: it reuses the model's warm cache).
   */
  compactModel?: string
  /** What fills the model's context, by module (Settings → 上下文). Absent: the defaults. */
  context?: ContextSettings
}

/**
 * The model's context, by module. The agent applies it at startup (circle-agent
 * bundle/lib/context.js), so a change restarts the runtime once it is idle.
 */
export interface ContextSettings {
  /** Replaces Circle's persona section. Absent or empty: the default persona. */
  persona?: string
  /** The user's standing instructions, a prompt section of their own. */
  instructions?: string
  /** Prompt sections by name (as GET /v1/context reports them); false switches one off. */
  sections?: Record<string, boolean>
  /** Tools hidden from the agent. */
  tools?: { disabled?: string[] }
  /**
   * Tool outputs leave the context once used, replaced by a one-line placeholder: earlier turns'
   * always; inside a turn, the older ones once the turn holds more than `turnBudgetTokens` (0: never
   * inside a turn). Absent: on, 50000.
   */
  toolResults?: { enabled?: boolean; turnBudgetTokens?: number }
  /** Subagents without the user profile, the Gmail guide and the tools that act for the user. Absent: on. */
  subagents?: { slim?: boolean }
}
export const CONTEXT_TEXT_LIMIT = 8000
export const MEMORY_TEXT_LIMIT = 20_000

/** GET /v1/context (auth): where the tokens of the last request went, and the settings that shape it. */
export interface ContextReport {
  /** False while the agent has not answered a request since it started (nothing measured yet). */
  measured: boolean
  at?: string
  sections: { name: string; tokens: number; enabled: boolean }[]
  tools: { name: string; tokens: number }[]
  hiddenTools: string[]
  lastRequest?: { promptTokens: number; cachedTokens: number; outputTokens: number }
  /** Characters of tool output still in the context (not yet replaced by placeholders). */
  toolOutputChars?: number
  settings: ContextSettings
}

/** POST /v1/conversation/compact (auth): compact now (the composer's /compact); 409 while the agent works. */
export interface CompactResponse {
  text: string
}

/** GET/PUT /v1/context/memory (auth): USER.md, the user's profile the agent keeps. */
export interface MemoryDocument {
  text: string
}

export const IDLE_COMPACT_HOURS = [0, 1, 2, 4, 8, 12, 24] as const
export type IdleCompactHours = (typeof IDLE_COMPACT_HOURS)[number]
export const IDLE_COMPACT_DEFAULT_HOURS: IdleCompactHours = 4

/** The points the user can pick for compacting the conversation. */
export const COMPACT_AT_TOKENS = [300_000, 400_000, 500_000, 1_000_000] as const
export type CompactAtTokens = (typeof COMPACT_AT_TOKENS)[number]

export interface CredentialStatus {
  configured: boolean
  /** `store`: set through Circle. `env`: from the agent container's environment (the deployer's). */
  source?: 'store' | 'env'
  /** The last 4 characters, when the key is long enough. */
  hint?: string
}

/** GET /v1/settings (auth); also the answer to PATCH. */
export interface SettingsResponse extends ModelSettings {
  /** Key states by credential name; absent while the agent is offline or cannot report them. */
  credentials?: Record<string, CredentialStatus>
  agent: {
    connected: boolean
    /** False: the agent image predates settings; update it to set keys and endpoints. */
    supported: boolean
  }
  /** Why the last change did not take: the agent refused the model, and the previous one is back. */
  lastError?: string
}

/** PATCH /v1/settings (auth). Only the fields given change; `providers` entries set to null are removed. */
export interface SettingsPatch {
  revision: number
  model?: string
  /** null: back to the model's default. */
  reasoning?: ReasoningEffort | null
  providers?: Record<string, CustomProvider | null>
  /** Entries set to null go back to the built-in provider as shipped. */
  overrides?: Record<string, ProviderOverride | null>
  /** null: back to the agent's default. */
  compactAt?: CompactAtTokens | null
  /** null: back to the default (4 hours). */
  idleCompactHours?: IdleCompactHours | null
  /** null: summaries by the conversation's own model. */
  compactModel?: string | null
  /** Replaces the whole context settings; null: the defaults. */
  context?: ContextSettings | null
}

/** PUT /v1/settings/credentials/:name (auth). DELETE removes it. Both answer a CredentialStatus. */
export interface CredentialRequest {
  value: string
}

export interface ModelInfo {
  id: string
  name: string
  contextWindow?: number
  maxTokens?: number
  input?: Array<'text' | 'image'>
  reasoning?: boolean
  /** Reasoning efforts the model takes, least to most. */
  efforts?: ReasoningEffort[]
  /** USD per million tokens. */
  cost?: { input: number; output: number }
}

export interface ProviderInfo {
  /** The `provider` half of a model reference. */
  id: string
  name: string
  /** Credential name of its key; absent when it needs none. */
  keyName?: string
  custom: boolean
  /** The models it serves: the user's list when they changed it, else the built-in catalog. */
  models: ModelInfo[]
  /** Built-in providers: the endpoint and protocol they ship with (absent when the catalog does not say). */
  baseURL?: string
  api?: string
  /** Built-in providers: the user changed them (`ModelSettings.overrides`). */
  overridden?: boolean
}

/**
 * POST /v1/models/discover (auth): which models an endpoint serves, for 获取可用模型. Describes a
 * draft the user is still editing, so nothing is stored. `provider` names a built-in or custom
 * provider (its stored key is used when `key` is absent); `api` and `baseURL` describe the
 * endpoint (a built-in provider's own when absent). `key` is used for this request only.
 */
export interface ModelDiscoveryRequest {
  provider?: string
  api?: CustomProviderApi
  baseURL?: string
  key?: string
}
export interface ModelDiscoveryResponse {
  models: ModelEntry[]
}

/** GET /v1/models (auth): what the agent can run. `complete` is false while the agent's catalog is unknown (offline, old image). */
export interface ModelsResponse {
  providers: ProviderInfo[]
  complete: boolean
}

const isPositiveInt = (v: unknown, max: number) => typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= max

const MAX_KEY_LENGTH = 8192

/**
 * Validates a model list: entries are ids or `{ id, name?, contextWindow?, maxTokens? }`. `where`
 * prefixes the errors. Duplicates keep the first.
 */
export function parseModelEntries(where: string, value: unknown, min = 1): ModelEntry[] | { error: string } {
  if (!Array.isArray(value)) return { error: `${where}: models must be a list` }
  const out: ModelEntry[] = []
  const seen = new Set<string>()
  for (const item of value) {
    const entry = typeof item === 'string' ? { id: item } : item
    if (!isObject(entry)) return { error: `${where}: each model is an id or { id, name?, contextWindow?, maxTokens? }` }
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (id === '') continue
    if (id.length > 200 || /\s/.test(id)) return { error: `${where}: model id "${id.slice(0, 40)}" must have no spaces (200 characters at most)` }
    if (seen.has(id)) continue
    seen.add(id)
    if (entry.name !== undefined && typeof entry.name !== 'string') return { error: `${where}: the name of ${id} must be text` }
    if (entry.contextWindow !== undefined && !isPositiveInt(entry.contextWindow, 100_000_000)) return { error: `${where}: the context window of ${id} must be a positive integer` }
    if (entry.maxTokens !== undefined && !isPositiveInt(entry.maxTokens, 10_000_000)) return { error: `${where}: the output limit of ${id} must be a positive integer` }
    const name = typeof entry.name === 'string' ? entry.name.trim().slice(0, 100) : ''
    out.push({
      id,
      ...(name && name !== id ? { name } : {}),
      ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow as number } : {}),
      ...(entry.maxTokens !== undefined ? { maxTokens: entry.maxTokens as number } : {}),
    })
  }
  if (out.length < min || out.length > 500) return { error: min > 0 ? `${where}: list 1 to 500 models` : `${where}: list at most 500 models` }
  return out
}

/** An http(s) endpoint without credentials in it, normalized without a trailing slash. */
function parseBaseURL(where: string, value: unknown): string | { error: string } {
  let url: URL
  try {
    url = new URL(String(value ?? '').trim())
  } catch {
    return { error: `${where}: baseURL must be a URL` }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { error: `${where}: baseURL must be http(s)` }
  if (url.username || url.password) return { error: `${where}: put the key in its credential, not in the URL` }
  return url.toString().replace(/\/+$/, '')
}

function parseRetry(where: string, value: unknown): RetryMode | undefined | { error: string } {
  if (value === undefined || value === null) return undefined
  if (!RETRY_MODES.includes(value as RetryMode)) return { error: `${where}: retry must be one of ${RETRY_MODES.join(', ')}` }
  return value as RetryMode
}

/** Validates a custom endpoint. Returns it normalized, or an error string. */
export function parseCustomProvider(id: string, value: unknown): CustomProvider | { error: string } {
  if (!CUSTOM_PROVIDER_ID.test(id)) return { error: `endpoint id "${id}" must be lowercase letters, digits and "-", starting with a letter` }
  if (!isObject(value)) return { error: `endpoint ${id} must be an object` }
  const name = typeof value.name === 'string' && value.name.trim() !== '' ? value.name.trim().slice(0, 60) : id
  const api = value.api ?? 'openai-completions'
  if (!CUSTOM_PROVIDER_APIS.includes(api as CustomProviderApi)) return { error: `endpoint ${id}: api must be one of ${CUSTOM_PROVIDER_APIS.join(', ')}` }
  const baseURL = parseBaseURL(`endpoint ${id}`, value.baseURL)
  if (typeof baseURL !== 'string') return baseURL
  const models = parseModelEntries(`endpoint ${id}`, value.models ?? [])
  if ('error' in models) return models
  if (value.requiresKey !== undefined && typeof value.requiresKey !== 'boolean') return { error: `endpoint ${id}: requiresKey must be true or false` }
  if (value.contextWindow !== undefined && !isPositiveInt(value.contextWindow, 100_000_000)) return { error: `endpoint ${id}: contextWindow must be a positive integer` }
  if (value.maxTokens !== undefined && !isPositiveInt(value.maxTokens, 10_000_000)) return { error: `endpoint ${id}: maxTokens must be a positive integer` }
  const retry = parseRetry(`endpoint ${id}`, value.retry)
  if (typeof retry === 'object') return retry
  return {
    name,
    api: api as CustomProviderApi,
    baseURL,
    models,
    requiresKey: value.requiresKey ?? true,
    ...(value.contextWindow !== undefined ? { contextWindow: value.contextWindow as number } : {}),
    ...(value.maxTokens !== undefined ? { maxTokens: value.maxTokens as number } : {}),
    ...(retry ? { retry } : {}),
  }
}

/** Validates a change to a built-in provider. Empty fields are left out; an override with none left is `{}`. */
export function parseProviderOverride(id: string, value: unknown): ProviderOverride | { error: string } {
  if (!isObject(value)) return { error: `provider ${id}: the override must be an object` }
  const out: ProviderOverride = {}
  if (value.baseURL !== undefined && value.baseURL !== null && String(value.baseURL).trim() !== '') {
    const baseURL = parseBaseURL(`provider ${id}`, value.baseURL)
    if (typeof baseURL !== 'string') return baseURL
    out.baseURL = baseURL
  }
  const retry = parseRetry(`provider ${id}`, value.retry)
  if (typeof retry === 'object') return retry
  if (retry) out.retry = retry
  if (value.models !== undefined && value.models !== null) {
    const models = parseModelEntries(`provider ${id}`, value.models)
    if ('error' in models) return models
    out.models = models
  }
  return out
}

/** Validates a POST /v1/models/discover body. */
export function parseModelDiscoveryRequest(value: unknown): ModelDiscoveryRequest | { error: string } {
  if (!isObject(value)) return { error: 'send a JSON object' }
  const out: ModelDiscoveryRequest = {}
  if (value.provider !== undefined) {
    if (typeof value.provider !== 'string' || value.provider.length === 0 || value.provider.length > 64) return { error: 'provider must be a provider id' }
    out.provider = value.provider
  }
  if (value.api !== undefined) {
    if (!CUSTOM_PROVIDER_APIS.includes(value.api as CustomProviderApi)) return { error: `api must be one of ${CUSTOM_PROVIDER_APIS.join(', ')}` }
    out.api = value.api as CustomProviderApi
  }
  if (value.baseURL !== undefined && String(value.baseURL).trim() !== '') {
    const baseURL = parseBaseURL('discover', value.baseURL)
    if (typeof baseURL !== 'string') return baseURL
    out.baseURL = baseURL
  }
  if (value.key !== undefined && value.key !== '') {
    // Printable ASCII is what an HTTP header can carry; the value is never echoed back.
    if (typeof value.key !== 'string' || value.key.trim().length > MAX_KEY_LENGTH || !/^[\x21-\x7E]+$/.test(value.key.trim())) return { error: 'the key must be printable characters without spaces' }
    out.key = value.key.trim()
  }
  if (!out.provider && !out.baseURL) return { error: 'name a provider or a baseURL' }
  return out
}

/** Validates the shape of a PATCH /v1/settings body (the gateway checks the model against the agent's catalog). */
export function parseSettingsPatch(value: unknown): SettingsPatch | { error: string } {
  if (!isObject(value)) return { error: 'send a JSON object' }
  if (typeof value.revision !== 'number' || !Number.isInteger(value.revision)) return { error: 'revision is required (from GET /v1/settings)' }
  const patch: SettingsPatch = { revision: value.revision }
  if (value.model !== undefined) {
    if (typeof value.model !== 'string' || value.model.trim() === '' || value.model.length > 200) return { error: 'model must be "provider/model"' }
    patch.model = value.model.trim()
  }
  if (value.reasoning !== undefined) {
    if (value.reasoning !== null && !REASONING_EFFORTS.includes(value.reasoning as ReasoningEffort)) return { error: `reasoning must be one of ${REASONING_EFFORTS.join(', ')}, or null` }
    patch.reasoning = value.reasoning as ReasoningEffort | null
  }
  if (value.compactAt !== undefined) {
    if (value.compactAt !== null && !COMPACT_AT_TOKENS.includes(value.compactAt as CompactAtTokens)) return { error: `compactAt must be one of ${COMPACT_AT_TOKENS.join(', ')}, or null` }
    patch.compactAt = value.compactAt as CompactAtTokens | null
  }
  if (value.idleCompactHours !== undefined) {
    if (value.idleCompactHours !== null && !IDLE_COMPACT_HOURS.includes(value.idleCompactHours as IdleCompactHours)) return { error: `idleCompactHours must be one of ${IDLE_COMPACT_HOURS.join(', ')}, or null` }
    patch.idleCompactHours = value.idleCompactHours as IdleCompactHours | null
  }
  if (value.compactModel !== undefined) {
    if (value.compactModel !== null && (typeof value.compactModel !== 'string' || !value.compactModel.includes('/') || value.compactModel.length > 200)) return { error: 'compactModel must be "provider/model", or null' }
    patch.compactModel = value.compactModel === null ? null : (value.compactModel as string).trim()
  }
  if (value.context !== undefined) {
    if (value.context === null) patch.context = null
    else {
      const parsed = parseContextSettings(value.context)
      if ('error' in parsed) return parsed
      patch.context = parsed.context
    }
  }
  if (value.overrides !== undefined) {
    if (!isObject(value.overrides)) return { error: 'overrides must be an object' }
    patch.overrides = {}
    for (const [id, entry] of Object.entries(value.overrides)) {
      if (entry === null) {
        patch.overrides[id] = null
        continue
      }
      const parsed = parseProviderOverride(id, entry)
      if ('error' in parsed) return parsed
      patch.overrides[id] = parsed
    }
  }
  if (value.providers !== undefined) {
    if (!isObject(value.providers)) return { error: 'providers must be an object' }
    patch.providers = {}
    for (const [id, entry] of Object.entries(value.providers)) {
      if (entry === null) {
        patch.providers[id] = null
        continue
      }
      const parsed = parseCustomProvider(id, entry)
      if ('error' in parsed) return parsed
      patch.providers[id] = parsed
    }
  }
  return patch
}

// ---------------------------------------------------------------------------
// Reminders: the user's to-do list, kept by the gateway so every device (and the agent, through
// the same API on the agent entry) sees it even while the agent is away.
// ---------------------------------------------------------------------------

/**
 * One reminder. Undated, due on a day (`dueDate`), or due at a moment (`dueAt`); never both.
 * When a `dueAt` comes, the gateway records a `reminder_due` event and tells the agent.
 */
export interface Reminder {
  /** `rem_…`, assigned by the gateway. */
  id: string
  title: string
  notes?: string
  /** Due on this calendar day, no time of day: `YYYY-MM-DD`. */
  dueDate?: string
  /** Due at this moment (epoch ms). */
  dueAt?: number
  completed: boolean
  completedAt?: number
  createdAt: number
  updatedAt: number
  createdBy: 'user' | 'agent'
  /**
   * When the gateway last told the agent this reminder was due. A reminder is waiting to fire while
   * `firedAt` is absent or earlier than `dueAt` (a repeating one moves `dueAt` on when it fires).
   */
  firedAt?: number
  /**
   * A scheduled task (feature `tasks`): what the agent should do when the reminder comes due. The
   * agent runs it in the background (a subagent) and reports the result in the conversation. A
   * one-off task is marked completed when it fires; a repeating one moves on to its next time.
   * Clients list reminders with a task as the agent's 定时任务, the rest as the user's 目标 (to-dos).
   */
  task?: string
  /** Repeats (needs `dueAt`): when it fires, `dueAt` moves to the next occurrence in the gateway's time zone. */
  repeat?: ReminderRepeat
}

export type ReminderRepeat = 'daily' | 'weekdays' | 'weekly' | 'monthly'
export const REMINDER_REPEATS: readonly ReminderRepeat[] = ['daily', 'weekdays', 'weekly', 'monthly']

/**
 * POST /v1/reminders (auth) creates one (`title` required) and answers it (201); PATCH
 * /v1/reminders/:id changes the given fields (`null` clears notes / dueDate / dueAt) and
 * answers the result; DELETE /v1/reminders/:id removes it. Setting `dueDate` clears `dueAt`
 * and the other way round. The agent uses the same shapes on /v1/agent/reminders.
 */
export interface ReminderInput {
  title?: string
  notes?: string | null
  dueDate?: string | null
  dueAt?: number | null
  completed?: boolean
  /** `null` clears it (the reminder stops being a task). */
  task?: string | null
  /** `null` clears it. Needs a `dueAt` (given here or already on the reminder). */
  repeat?: ReminderRepeat | null
}

/** GET /v1/reminders (auth): every open reminder, then the most recently completed ones. */
export interface RemindersResponse {
  reminders: Reminder[]
}

export const REMINDER_TITLE_LIMIT = 500
export const REMINDER_NOTES_LIMIT = 4000
export const REMINDER_TASK_LIMIT = 4000

/** Validates a reminder body. `create` requires a title. Returns an error string instead of throwing. */
export function parseReminderInput(value: unknown, mode: 'create' | 'update'): ReminderInput | { error: string } {
  if (!isObject(value)) return { error: 'send a JSON object' }
  const input: ReminderInput = {}
  if (value.title !== undefined) {
    if (typeof value.title !== 'string' || value.title.trim() === '') return { error: 'title must be a non-empty string' }
    if (value.title.length > REMINDER_TITLE_LIMIT) return { error: `title can be up to ${REMINDER_TITLE_LIMIT} characters` }
    input.title = value.title.trim()
  } else if (mode === 'create') return { error: 'title is required' }
  if (value.notes !== undefined) {
    if (value.notes !== null && typeof value.notes !== 'string') return { error: 'notes must be a string or null' }
    if (typeof value.notes === 'string' && value.notes.length > REMINDER_NOTES_LIMIT) return { error: `notes can be up to ${REMINDER_NOTES_LIMIT} characters` }
    input.notes = typeof value.notes === 'string' && value.notes.trim() !== '' ? value.notes : null
  }
  if (value.dueDate !== undefined) {
    if (value.dueDate !== null && !(typeof value.dueDate === 'string' && isCalendarDate(value.dueDate))) return { error: 'dueDate must be YYYY-MM-DD or null' }
    input.dueDate = value.dueDate as string | null
  }
  if (value.dueAt !== undefined) {
    if (value.dueAt !== null && !(Number.isSafeInteger(value.dueAt) && (value.dueAt as number) > 0)) return { error: 'dueAt must be epoch milliseconds or null' }
    input.dueAt = value.dueAt as number | null
  }
  if (typeof input.dueDate === 'string' && typeof input.dueAt === 'number') return { error: 'give dueDate or dueAt, not both' }
  if (value.completed !== undefined) {
    if (typeof value.completed !== 'boolean') return { error: 'completed must be true or false' }
    input.completed = value.completed
  }
  if (value.task !== undefined) {
    if (value.task !== null && typeof value.task !== 'string') return { error: 'task must be a string or null' }
    if (typeof value.task === 'string' && value.task.length > REMINDER_TASK_LIMIT) return { error: `task can be up to ${REMINDER_TASK_LIMIT} characters` }
    input.task = typeof value.task === 'string' && value.task.trim() !== '' ? value.task.trim() : null
  }
  if (value.repeat !== undefined) {
    if (value.repeat !== null && !REMINDER_REPEATS.includes(value.repeat as ReminderRepeat)) return { error: `repeat must be one of ${REMINDER_REPEATS.join(', ')} or null` }
    input.repeat = value.repeat as ReminderRepeat | null
  }
  if (typeof input.repeat === 'string' && (input.dueDate !== undefined && input.dueDate !== null)) return { error: 'repeat needs a time (dueAt), not a day' }
  return input
}

// ---------------------------------------------------------------------------
// Papers: the agent's paper library (circle-plugins' @circle/dsh-papers). The agent keeps the
// PDFs in its workspace and mirrors the library here through the agent entry, so devices can
// browse papers, notes and translations while the agent is away. Devices only read; they add
// papers by sending the agent a PDF (an attachment) or an arXiv id in the conversation.
// ---------------------------------------------------------------------------

/** One paper in the library. */
export interface Paper {
  /** `p1`, `p2`, …: the agent's id, also what the user and the agent call it. */
  id: string
  title: string
  authors?: string[]
  year?: number
  /** Where it came from: "arXiv 1706.03762", a link, or a workspace path. */
  source: string
  pages: number
  /** Bytes of the PDF on the gateway; 0 while it has not arrived yet. */
  size: number
  /**
   * Hex SHA-256 of the PDF on the gateway, computed when it arrives; absent until then. The agent
   * compares it with its own copy's (in the answer to PUT /v1/agent/papers/:id) and sends the
   * PDF only when they differ. Clients can ignore it.
   */
  sha256?: string
  addedAt: number
  updatedAt: number
}

export type PaperDocumentKind = 'note' | 'translation'

/** A reading note or a side-by-side translation (Markdown), without its text. */
export interface PaperDocumentInfo {
  kind: PaperDocumentKind
  /** File name in the agent's library, e.g. `Attention-Is-All-You-Need.md`. */
  name: string
  title: string
  size: number
  updatedAt: number
}

/** GET /v1/papers/documents/:kind/:name (auth). */
export interface PaperDocument extends PaperDocumentInfo {
  content: string
}

/** GET /v1/papers (auth): the library, newest first. GET /v1/papers/:id/pdf answers the PDF's bytes. */
export interface PapersResponse {
  papers: Paper[]
  documents: PaperDocumentInfo[]
}

/**
 * The agent's writes. PUT /v1/agent/papers/:id (a PaperInput) adds or updates a paper; PUT
 * /v1/agent/papers/:id/pdf (the bytes, application/pdf) stores its PDF; DELETE
 * /v1/agent/papers/:id removes it. PUT /v1/agent/papers/documents/:kind/:name (a
 * PaperDocumentInput) stores a note or translation; DELETE removes it.
 */
export interface PaperInput {
  title: string
  authors?: string[]
  year?: number
  source: string
  pages: number
  addedAt?: number
}

export interface PaperDocumentInput {
  title: string
  content: string
}

export const PAPER_ID = /^p\d{1,6}$/
/** A document's file name: no directories or control characters, ends in .md. */
export const PAPER_DOCUMENT_NAME = /^[^\\/\u0000-\u001f]{1,120}\.md$/
export const PAPER_DOCUMENT_KINDS: readonly PaperDocumentKind[] = ['note', 'translation']
export const PAPER_PDF_LIMIT = 50 * 1024 * 1024
export const PAPER_DOCUMENT_LIMIT = 2 * 1024 * 1024

export function parsePaperInput(value: unknown): PaperInput | { error: string } {
  if (!isObject(value)) return { error: 'send a JSON object' }
  if (typeof value.title !== 'string' || !value.title.trim() || value.title.length > 500) return { error: 'title must be a string of 1–500 characters' }
  if (typeof value.source !== 'string' || !value.source.trim() || value.source.length > 2000) return { error: 'source must be a non-empty string' }
  if (!Number.isSafeInteger(value.pages) || (value.pages as number) < 0) return { error: 'pages must be a whole number' }
  const input: PaperInput = { title: value.title.trim(), source: value.source.trim(), pages: value.pages as number }
  if (value.authors !== undefined) {
    if (!Array.isArray(value.authors) || value.authors.some(a => typeof a !== 'string') || value.authors.length > 200) return { error: 'authors must be a list of names' }
    input.authors = (value.authors as string[]).map(a => a.trim()).filter(Boolean)
  }
  if (value.year !== undefined && value.year !== null) {
    if (!Number.isSafeInteger(value.year)) return { error: 'year must be a whole number' }
    input.year = value.year as number
  }
  if (value.addedAt !== undefined) {
    if (!Number.isSafeInteger(value.addedAt) || (value.addedAt as number) <= 0) return { error: 'addedAt must be epoch milliseconds' }
    input.addedAt = value.addedAt as number
  }
  return input
}

export function parsePaperDocumentInput(value: unknown): PaperDocumentInput | { error: string } {
  if (!isObject(value)) return { error: 'send a JSON object' }
  if (typeof value.title !== 'string' || !value.title.trim() || value.title.length > 500) return { error: 'title must be a string of 1–500 characters' }
  if (typeof value.content !== 'string') return { error: 'content must be a string' }
  return { title: value.title.trim(), content: value.content }
}

// ---------------------------------------------------------------------------
// Feeds (动态): things the agent picked for the user, mostly news on their interests (circle-plugins'
// @circle/dsh-feeds). The agent writes them through the agent entry, on a timer or whenever it
// comes across something worth showing ("callback"); devices read them, like or hide them, and ask
// for a refresh. Kept here so devices can browse while the agent is away.
// ---------------------------------------------------------------------------

/**
 * - news: an article from the web, picked for the user's interests
 * - note: something the agent wants the user to see that is not an article (a deadline it noticed
 *   in an email, the result of background work worth keeping, a tip)
 */
export type FeedKind = 'news' | 'note'
export const FEED_KINDS: readonly FeedKind[] = ['news', 'note']

export interface FeedItem {
  /** `feed_…`, assigned by the gateway. */
  id: string
  kind: FeedKind
  title: string
  /** A few sentences in the user's language. */
  summary: string
  url?: string
  /** Publisher or site, e.g. "The Verge". */
  source?: string
  /** The interest it was picked for, e.g. "AI 安全". */
  topic?: string
  /** Why the agent thinks the user cares, one short line. */
  reason?: string
  /** The image's bytes are at GET /v1/feeds/:id/image. */
  image?: { mimeType: string; width?: number; height?: number }
  publishedAt?: number
  createdAt: number
  /** When the user first opened it (detail or link); items shown for a while and never opened count as skipped. */
  openedAt?: number
  liked: boolean
}

/** GET /v1/feeds?before=<createdAt>&limit=<n> (auth): newest first; hidden items are left out. */
export interface FeedsResponse {
  items: FeedItem[]
  /** More, older items exist (page with `before` = the last item's `createdAt`). */
  more: boolean
  state: FeedState
}

/** How the agent's feed work is going. */
export interface FeedState {
  /** The agent is fetching new items right now. */
  refreshing: boolean
  lastRefreshAt?: number
  /** A device asked for a refresh at this time and the agent has not done it yet. */
  refreshRequestedAt?: number
  /** Why the last refresh produced nothing, for the client to explain: `no_profile`, `no_model`, `search_failed`, … */
  lastError?: { code: string; message: string; at: number }
  /** When the agent last updated the user profile (USER.md) the feed is picked by. */
  profiledAt?: number
}

/** PATCH /v1/feeds/:id (auth). */
export interface FeedPatch {
  liked?: boolean
  /** Hide it from the feed for good (the agent also learns from it). */
  hidden?: boolean
  /** The user opened the item (its detail or link). Only the first time is kept; there is no un-opening. */
  opened?: true
}

/** One item the agent posts (POST /v1/agent/feeds { items }). */
export interface FeedItemInput {
  kind?: FeedKind
  title: string
  summary: string
  url?: string
  source?: string
  topic?: string
  reason?: string
  publishedAt?: number
}

export const FEED_TITLE_LIMIT = 300
export const FEED_SUMMARY_LIMIT = 2000
export const FEED_IMAGE_LIMIT = 3 * 1024 * 1024
export const FEED_POST_LIMIT = 30

export function parseFeedItemInput(value: unknown): FeedItemInput | { error: string } {
  if (!isObject(value)) return { error: 'each item must be a JSON object' }
  const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined)
  const title = text(value.title, FEED_TITLE_LIMIT)
  const summary = text(value.summary, FEED_SUMMARY_LIMIT)
  if (!title) return { error: 'title must be a non-empty string' }
  if (!summary) return { error: 'summary must be a non-empty string' }
  if (value.kind !== undefined && !FEED_KINDS.includes(value.kind as FeedKind)) return { error: `kind must be one of ${FEED_KINDS.join(', ')}` }
  const input: FeedItemInput = { title, summary, ...(value.kind ? { kind: value.kind as FeedKind } : {}) }
  if (value.url !== undefined && value.url !== null) {
    if (typeof value.url !== 'string' || !/^https?:\/\/[^\s]+$/i.test(value.url.trim()) || value.url.length > 2000) return { error: 'url must be an http(s) link' }
    input.url = value.url.trim()
  }
  const source = text(value.source, 100)
  const topic = text(value.topic, 60)
  const reason = text(value.reason, 300)
  if (source) input.source = source
  if (topic) input.topic = topic
  if (reason) input.reason = reason
  if (value.publishedAt !== undefined && value.publishedAt !== null) {
    if (!Number.isSafeInteger(value.publishedAt) || (value.publishedAt as number) <= 0) return { error: 'publishedAt must be epoch milliseconds' }
    input.publishedAt = value.publishedAt as number
  }
  return input
}

/** The agent's report on its feed work (PUT /v1/agent/feeds/state). */
export interface FeedStatePatch {
  refreshing?: boolean
  /** A refresh finished (successfully or not) at this time. */
  lastRefreshAt?: number
  lastError?: { code: string; message: string } | null
  profiledAt?: number
}

/**
 * GET /v1/agent/feeds/state: the feed state plus what the agent needs to do its feed work: the
 * model the user picked (as a dsh route) and how far the profile has read the conversation.
 */
export interface AgentFeedState extends FeedState {
  model: { provider: string; model: string; reasoning?: string }
}

/**
 * GET /v1/agent/activity (agent credential): when the user last did something (sent a message),
 * for background work that waits until they are away (the 回顾 recap), with the model they chose.
 */
export interface AgentActivity {
  lastUserAt?: number
  lastRecapAt?: number
  model?: { provider: string; model: string; reasoning?: ReasoningEffort }
  timeZone?: string
}

/** POST /v1/agent/recap (agent credential): post a recap to the conversation (a `recap` event). */
export interface AgentRecapInput {
  title: string
  /** Markdown, up to RECAP_TEXT_LIMIT characters. */
  text: string
  /** What it looked at, e.g. `GitHub`, `Notion`. */
  sources?: string[]
}
export const RECAP_TEXT_LIMIT = 8000

/** GET /v1/agent/history?since=<seq>&limit=<n>: the conversation's words, for the profile (USER.md). */
export interface AgentHistoryResponse {
  messages: Array<{ seq: number; time: number; role: 'user' | 'assistant'; text: string }>
  latestSeq: number
}

/** A real calendar day written as YYYY-MM-DD. */
export function isCalendarDate(text: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (!match) return false
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const date = new Date(Date.UTC(y, m - 1, d))
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
}

/**
 * WebSocket authentication. Native clients send `Authorization: Bearer <token>`. Browsers
 * cannot set headers on a WebSocket, so they offer two subprotocols instead:
 * `circle.v1` and `circle.auth.<token>`; the gateway selects `circle.v1`.
 */
export const WS_SUBPROTOCOL = 'circle.v1'
export const WS_AUTH_PREFIX = 'circle.auth.'

// ---------------------------------------------------------------------------
// Parsing (no dependencies on purpose: the gateway and clients reuse this)
// ---------------------------------------------------------------------------

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(v => typeof v === 'string')

/** Validates an incoming client frame. Returns an error string instead of throwing. */
export function parseClientMessage(raw: string): ClientMessage | { error: string } {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return { error: 'frame is not valid JSON' }
  }
  if (!isObject(data) || typeof data.type !== 'string') return { error: 'frame needs a string "type"' }
  switch (data.type) {
    case 'hello': {
      const since = data.since
      if (since !== undefined && since !== null && !(Number.isSafeInteger(since) && (since as number) >= 0)) {
        return { error: 'hello.since must be a non-negative integer or null' }
      }
      const client = isObject(data.client) && typeof data.client.name === 'string' && typeof data.client.version === 'string'
        ? { name: data.client.name, version: data.client.version }
        : undefined
      return { type: 'hello', since: (since as number | null | undefined) ?? null, client }
    }
    case 'user_message': {
      if (typeof data.id !== 'string' || data.id === '' || data.id.length > 128) return { error: 'user_message needs a string "id" (1-128 chars)' }
      if (typeof data.text !== 'string') return { error: 'user_message needs a string "text"' }
      const attachments = data.attachments
      if (attachments !== undefined) {
        if (!isStringArray(attachments) || attachments.length > ATTACHMENTS_PER_MESSAGE) {
          return { error: `user_message.attachments must be a list of up to ${ATTACHMENTS_PER_MESSAGE} attachment ids` }
        }
        if (new Set(attachments).size !== attachments.length) return { error: 'user_message.attachments lists an id twice' }
      }
      const files = attachments ?? []
      if (data.text.trim() === '' && files.length === 0) return { error: 'user_message needs non-empty "text" or attachments' }
      return files.length > 0 ? { type: 'user_message', id: data.id, text: data.text, attachments: files } : { type: 'user_message', id: data.id, text: data.text }
    }
    case 'card_response': {
      if (typeof data.cardId !== 'string') return { error: 'card_response needs "cardId"' }
      const response = parseCardResponse(data.response)
      if ('error' in response) return response
      return { type: 'card_response', cardId: data.cardId, response }
    }
    case 'abort':
      return { type: 'abort' }
    case 'ping':
      return { type: 'ping' }
    default:
      return { error: `unknown message type "${data.type}"` }
  }
}

export function parseCardResponse(value: unknown): CardResponse | { error: string } {
  if (!isObject(value) || typeof value.action !== 'string') return { error: 'card_response needs "response.action"' }
  switch (value.action) {
    case 'allow':
    case 'reject':
    case 'cancel':
      return { action: value.action }
    case 'done':
      if (value.note !== undefined && (typeof value.note !== 'string' || value.note.length > 1000)) return { error: 'done.note must be text of at most 1000 characters' }
      return value.note?.trim() ? { action: 'done', note: value.note.trim() } : { action: 'done' }
    case 'answer': {
      if (!Array.isArray(value.answers)) return { error: 'answer needs "answers"' }
      const answers: QuestionAnswer[] = []
      for (const item of value.answers) {
        if (!isObject(item) || typeof item.id !== 'string' || !isStringArray(item.selected)) {
          return { error: 'each answer needs "id" and "selected" (list of strings)' }
        }
        if (item.custom !== undefined && typeof item.custom !== 'string') return { error: 'answer.custom must be a string' }
        answers.push(item.custom === undefined ? { id: item.id, selected: item.selected } : { id: item.id, selected: item.selected, custom: item.custom })
      }
      return { action: 'answer', answers }
    }
    default:
      return { error: `unknown card action "${value.action}"` }
  }
}

/** Checks a response against the card it answers. Returns an error string, or undefined when valid. */
export function checkCardResponse(card: Card, response: CardResponse): string | undefined {
  if (response.action === 'cancel') return undefined
  if (card.kind === 'credential') return 'credential cards are answered with POST /v1/cards/:id/credential, or "cancel"'
  if (card.kind === 'browser') return response.action === 'done' ? undefined : 'browser cards take "done" or "cancel"'
  if (response.action === 'done') return '"done" answers browser cards only'
  if (response.action === 'provided') return '"provided" is set by the server'
  if (card.kind === 'approval') {
    return response.action === 'allow' || response.action === 'reject' ? undefined : 'approval cards take "allow", "reject" or "cancel"'
  }
  if (response.action !== 'answer') return 'question cards take "answer" or "cancel"'
  const expected = new Set(card.questions.map(q => q.id))
  const given = new Set<string>()
  for (const answer of response.answers) {
    if (!expected.has(answer.id)) return `unknown question id "${answer.id}"`
    if (given.has(answer.id)) return `question "${answer.id}" answered twice`
    given.add(answer.id)
    const question = card.questions.find(q => q.id === answer.id)!
    if (answer.selected.length === 0 && !answer.custom?.trim()) return `question "${answer.id}" needs a choice or text`
    if (!question.multiSelect && answer.selected.length > 1) return `question "${answer.id}" takes one choice`
  }
  if (given.size !== expected.size) return 'answer every question'
  return undefined
}

// ---------------------------------------------------------------------------
// Site credentials and the agent's browser (feature "secrets" / "browser"; plan B home servers
// only, where they travel end-to-end encrypted to the agent's browserd)
// ---------------------------------------------------------------------------

/** A credential's handle: lowercase letters, digits and dashes, e.g. "ntu-portal". */
export const SECRET_ID = /^[a-z0-9][a-z0-9-]{0,47}$/

/**
 * When the agent may type a credential:
 * - auto: on its bound sites, without asking
 * - ask: each time it wants to (one approval covers the next few minutes on that site)
 */
export type SecretPolicy = 'auto' | 'ask'
export const SECRET_POLICIES: readonly SecretPolicy[] = ['auto', 'ask']

/** What a device sees of a stored credential: never the password or the TOTP seed, nor any part of them. */
export interface SecretInfo {
  /** The handle the agent uses; chosen by the server from the name or site. */
  id: string
  name: string
  /** Sites it may be typed into: "https://example.com" or "https://*.example.com". */
  origins: string[]
  username: string
  hasPassword: boolean
  hasTotp: boolean
  policy: SecretPolicy
  createdAt: number
  updatedAt: number
  lastUsedAt?: number
  /** The site it was last typed into. */
  lastUsedOn?: string
}

/**
 * POST /v1/secrets (a new one: origins and password required; the server picks the handle) and
 * PUT /v1/secrets/:id (a change). An omitted or empty password / totpSeed keeps the stored one;
 * totpSeed null removes it.
 */
export interface SecretInput {
  name?: string
  origins?: string[]
  username?: string
  password?: string
  totpSeed?: string | null
  policy?: SecretPolicy
}

/**
 * POST /v1/cards/:id/credential: the login a credential card asked for. With `save` false it is
 * kept in memory for this task only (an hour at most) and not listed in the settings.
 */
export interface CredentialAnswer {
  /** Defaults to the card's site. */
  origins?: string[]
  name?: string
  username: string
  password: string
  totpSeed?: string
  save: boolean
  policy?: SecretPolicy
}

export interface CredentialAnswerResponse {
  secretId: string
  saved: boolean
}

export interface SecretsResponse {
  secrets: SecretInfo[]
}

/** WS /v1/browser, server to device: the agent's browser as it changes. */
export type BrowserViewMessage =
  /** A JPEG of the page the agent works in, base64. */
  | { event: 'frame'; mime: string; data: string; url: string }
  /** No browser running right now. */
  | { event: 'idle' }
  /** Who drives the browser (feature "browser-input"): sent on subscribe and whenever it changes. */
  | { event: 'control'; by: 'user' | 'agent' }

/**
 * The user's input on the live view (feature "browser-input"). x and y are fractions (0..1) of
 * the frame shown. Single characters are typed with `text`; `key` is for named keys and for
 * shortcuts with ControlOrMeta (copy, select all…).
 */
export type BrowserInput =
  | { type: 'mouse'; action: 'move' | 'down' | 'up' | 'wheel'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number; dx?: number; dy?: number }
  | { type: 'key'; action: 'press' | 'down' | 'up'; key: string; modifiers?: Array<'Shift' | 'Alt' | 'ControlOrMeta'> }
  | { type: 'text'; text: string }
  | { type: 'nav'; action: 'open' | 'back' | 'forward' | 'reload'; url?: string }

/**
 * WS /v1/browser, device to server (feature "browser-input"). Any input takes the browser over:
 * the agent's page actions wait until the user hands it back (`control` with `take: false`, which
 * also answers an open browser card), stops touching it for 3 minutes, or closes the view.
 */
export type BrowserClientMessage = { type: 'input'; input: BrowserInput } | { type: 'control'; take: boolean }

/** Which browser the agent uses (feature "browser-link"): its own, or the user's Chrome through Circle's extension. */
export type BrowserProvider = 'own' | 'chrome'

/** GET / PUT /v1/browser/provider. `chrome.connected`: the extension is linked right now. */
export interface BrowserProviderInfo {
  provider: BrowserProvider
  chrome: { connected: boolean; product?: string; extension?: string }
}

/**
 * WS /v1/browser/link (feature "browser-link"): the user's Chrome, from the Circle app that its
 * extension's native host reached. Text frames, one JSON object each. The device sends
 * `hello` first (what the extension said); the server answers `ready`, then both sides carry
 * `cdp` frames (Chrome DevTools Protocol messages between browserd and the extension). The server
 * sends `release` when the agent lets go of the tabs. Closing the socket unlinks the Chrome.
 */
export type BrowserLinkFrame =
  | { type: 'hello'; version?: string; product?: string; userAgent?: string }
  | { type: 'ready' }
  | { type: 'cdp'; message: Record<string, unknown> }
  | { type: 'release' }
  | { type: 'error'; code: string; message: string }

/** POST /v1/agent/browser-handoffs (agent credential): asks the user to do something in the browser; answers when they are done. */
export interface BrowserHandoffRequest {
  reason: string
  url?: string
  toolCallId?: string
}

export type BrowserHandoffOutcome =
  | { status: 'done'; note?: string } // the user says they did it
  | { status: 'cancelled' } // the user skipped it
  | { status: 'aborted' } // the agent stopped waiting, or the runtime restarted


/** Validates ContextSettings from a device. */
export function parseContextSettings(value: unknown): { context: ContextSettings } | { error: string } {
  if (!isObject(value)) return { error: 'context must be an object' }
  const out: ContextSettings = {}
  for (const key of ['persona', 'instructions'] as const) {
    const v = value[key]
    if (v === undefined || v === null) continue
    if (typeof v !== 'string' || v.length > CONTEXT_TEXT_LIMIT) return { error: `context.${key} must be text up to ${CONTEXT_TEXT_LIMIT} characters` }
    if (v.trim()) out[key] = v
  }
  if (value.sections !== undefined) {
    if (!isObject(value.sections) || Object.values(value.sections).some(v => typeof v !== 'boolean') || Object.keys(value.sections).length > 200) return { error: 'context.sections must map section names to true or false' }
    out.sections = value.sections as Record<string, boolean>
  }
  if (value.tools !== undefined) {
    const disabled = isObject(value.tools) ? value.tools.disabled : undefined
    if (!isObject(value.tools) || (disabled !== undefined && (!Array.isArray(disabled) || disabled.length > 200 || disabled.some(n => typeof n !== 'string' || !/^[A-Za-z0-9_.-]{1,80}$/.test(n))))) return { error: 'context.tools.disabled must be a list of tool names' }
    if (disabled) out.tools = { disabled: disabled as string[] }
  }
  if (value.toolResults !== undefined) {
    const t = value.toolResults
    if (!isObject(t) || (t.enabled !== undefined && typeof t.enabled !== 'boolean') || (t.turnBudgetTokens !== undefined && (!Number.isInteger(t.turnBudgetTokens) || (t.turnBudgetTokens as number) < 0 || (t.turnBudgetTokens as number) > 1_000_000))) return { error: 'context.toolResults must be { enabled?: boolean, turnBudgetTokens?: 0-1000000 }' }
    out.toolResults = { ...(t.enabled !== undefined ? { enabled: t.enabled as boolean } : {}), ...(t.turnBudgetTokens !== undefined ? { turnBudgetTokens: t.turnBudgetTokens as number } : {}) }
  }
  if (value.subagents !== undefined) {
    if (!isObject(value.subagents) || (value.subagents.slim !== undefined && typeof value.subagents.slim !== 'boolean')) return { error: 'context.subagents must be { slim?: boolean }' }
    if (value.subagents.slim !== undefined) out.subagents = { slim: value.subagents.slim as boolean }
  }
  return { context: out }
}
