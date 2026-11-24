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

export type Card = QuestionCard | ApprovalCard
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
      }
    | { kind: 'card'; card: Card }
    | { kind: 'card_closed'; cardId: string; reason: CardCloseReason; response?: CardResponse; deviceId?: string }
    /**
     * A timed reminder came due. The gateway also hands it to the agent (queued like a user
     * message while the agent is away), which tells the user in its own words.
     */
    | { kind: 'reminder_due'; reminder: Reminder }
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

/**
 * - backlog_dropped: some agent updates were lost while the gateway was disconnected (`count`)
 * - delivery_failed: the agent refused a user message (`clientId`, `reason`)
 */
export type NoticeCode = 'backlog_dropped' | 'delivery_failed'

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
}

/** - reminders: the user's reminders (GET /v1/reminders …), the 日程 panel */
export type Feature = 'reminders'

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
  provider: 'google'
  /** False when the server has no OAuth app for this provider, so it cannot be connected. */
  available: boolean
  /** `expired`: the grant stopped working (revoked, or a test-mode app's 7-day limit); connect again. */
  status: 'disconnected' | 'connected' | 'expired'
  /** Account the connector acts as, e.g. the Gmail address. */
  account?: string
  connectedAt?: number
  /** Connected, but the grant predates permissions newer tools need: connect again to use them. */
  outdated?: boolean
  tools: ConnectorTool[]
}
export interface ConnectorsResponse {
  connectors: ConnectorInfo[]
}
/**
 * POST /v1/connectors/:id/connect (auth). Open `url` in the user's browser; the provider sends the
 * browser back to the server's `/v1/oauth/callback`, which finishes the grant. Poll
 * GET /v1/connectors to see the result. The link stops working at `expiresAt`.
 */
export interface ConnectResponse {
  url: string
  expiresAt: number
}

/** PUT /v1/connectors/:id/tools/:tool (auth): change one tool's policy; answers the updated ConnectorInfo. */
export interface ToolPolicyRequest {
  policy: ToolPolicy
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
  /** When the gateway told the agent this reminder was due. Cleared when `dueAt` changes. */
  firedAt?: number
}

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
}

/** GET /v1/reminders (auth): every open reminder, then the most recently completed ones. */
export interface RemindersResponse {
  reminders: Reminder[]
}

export const REMINDER_TITLE_LIMIT = 500
export const REMINDER_NOTES_LIMIT = 4000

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
  return input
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
