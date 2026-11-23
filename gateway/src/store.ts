// Single-user mode persistence: one SQLite file (node:sqlite, no native dependency).
// Holds the server identity, paired devices, one-time setup codes, the conversation event
// log, cards, prompts waiting for the agent, attachments users sent (bytes included),
// connector grants, and the user's reminders. Device and agent credentials are stored as SHA-256 hashes; connector
// refresh tokens are sealed by connectors.ts.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Attachment, Card, CardCloseReason, CardResponse, ConversationEvent, DeviceInfo, Reminder } from '@circle/protocol'

export const hashSecret = (secret: string) => createHash('sha256').update(secret).digest('hex')
export const newSecret = (bytes = 32) => randomBytes(bytes).toString('base64url')

/** Distributes `Omit` over a union, so each event kind keeps its own fields. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
export type NewEvent = DistributiveOmit<ConversationEvent, 'seq' | 'time'>

export interface StoredCard {
  card: Card
  /** JSON-encoded JSON-RPC id of the agent request this card answers. */
  rpcId: string
  /** dsh's requestId for questions (matches user-question.cancelled). */
  requestId?: string
  status: 'open' | 'closed'
  /** Set when answered while the agent was offline; sent when the agent asks again. */
  undeliveredResponse?: unknown
}

export interface ConnectorRow {
  id: string
  account?: string
  scopes: string[]
  /** The refresh token, sealed (see connectors.ts). */
  secret: string
  status: 'connected' | 'expired'
  connectedAt: number
}

export interface OutboxItem {
  clientId: string
  text: string
  seq: number
  /** Attachment ids, in order. */
  attachments: string[]
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  platform TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS setup_codes (
  code_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  time INTEGER NOT NULL,
  kind TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cards (
  id TEXT PRIMARY KEY,
  rpc_id TEXT NOT NULL,
  request_id TEXT,
  card TEXT NOT NULL,
  status TEXT NOT NULL,
  undelivered_response TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS cards_status ON cards (status);
CREATE TABLE IF NOT EXISTS connectors (
  id TEXT PRIMARY KEY,
  account TEXT,
  scopes TEXT NOT NULL,
  secret TEXT NOT NULL,
  status TEXT NOT NULL,
  connected_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS connector_tools (
  connector_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  policy TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (connector_id, tool)
);
CREATE TABLE IF NOT EXISTS outbox (
  client_id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  seq INTEGER NOT NULL,
  attachments TEXT
);
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  kind TEXT NOT NULL,
  device_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  data BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  notes TEXT,
  due_date TEXT,
  due_at INTEGER,
  completed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  fired_at INTEGER
);
CREATE INDEX IF NOT EXISTS reminders_pending ON reminders (due_at) WHERE completed_at IS NULL AND fired_at IS NULL;
`

export class Store {
  private readonly db: DatabaseSync

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;')
    this.db.exec(SCHEMA)
    this.migrate()
  }

  /** Brings databases created by older versions up to SCHEMA. */
  private migrate(): void {
    const outbox = this.db.prepare('PRAGMA table_info(outbox)').all() as Array<{ name: string }>
    if (!outbox.some(c => c.name === 'attachments')) this.db.exec('ALTER TABLE outbox ADD COLUMN attachments TEXT')
  }

  close(): void {
    this.db.close()
  }

  // ------------------------------------------------------------------ meta

  getMeta(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined
    return row?.value
  }

  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
  }

  /** Stable identity of this gateway's data; clients drop their cache when it changes. */
  serverId(): string {
    let id = this.getMeta('server_id')
    if (!id) {
      id = `srv_${randomUUID().replaceAll('-', '').slice(0, 20)}`
      this.setMeta('server_id', id)
    }
    return id
  }

  // ------------------------------------------------------------------ setup codes and devices

  /** Creates a one-time setup code and returns it in plain text (only the hash is stored). */
  createSetupCode(ttlMs: number, now = Date.now()): string {
    // 12 characters from an unambiguous alphabet, shown as XXXX-XXXX-XXXX.
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
    const bytes = randomBytes(12)
    const raw = Array.from(bytes, b => alphabet[b % alphabet.length]).join('')
    const code = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`
    this.db.prepare('INSERT INTO setup_codes (code_hash, created_at, expires_at) VALUES (?, ?, ?)').run(hashSecret(normalizeCode(code)), now, now + ttlMs)
    return code
  }

  hasUsableSetupCode(now = Date.now()): boolean {
    return this.db.prepare('SELECT 1 FROM setup_codes WHERE used_at IS NULL AND expires_at > ?').get(now) !== undefined
  }

  /** Consumes a setup code and registers a device. Returns undefined when the code is not valid. */
  pairDevice(code: string, name: string, platform: string | undefined, now = Date.now()): { deviceId: string; token: string } | undefined {
    const codeHash = hashSecret(normalizeCode(code))
    const used = this.db.prepare('UPDATE setup_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?').run(now, codeHash, now)
    if (used.changes !== 1) return undefined
    const deviceId = `dev_${randomUUID().replaceAll('-', '').slice(0, 16)}`
    const token = `cdt_${newSecret()}`
    this.db.prepare('INSERT INTO devices (id, name, platform, token_hash, created_at) VALUES (?, ?, ?, ?, ?)').run(deviceId, name, platform ?? null, hashSecret(token), now)
    return { deviceId, token }
  }

  /** Resolves a device credential to its device id, or undefined if unknown or revoked. */
  authenticateDevice(token: string, now = Date.now()): string | undefined {
    const row = this.db.prepare('SELECT id FROM devices WHERE token_hash = ? AND revoked_at IS NULL').get(hashSecret(token)) as { id: string } | undefined
    if (row) this.db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(now, row.id)
    return row?.id
  }

  listDevices(currentId: string): DeviceInfo[] {
    const rows = this.db.prepare('SELECT id, name, platform, created_at, last_seen_at FROM devices WHERE revoked_at IS NULL ORDER BY created_at').all() as Array<{
      id: string
      name: string
      platform: string | null
      created_at: number
      last_seen_at: number | null
    }>
    return rows.map(r => ({
      id: r.id,
      name: r.name,
      ...(r.platform ? { platform: r.platform } : {}),
      createdAt: r.created_at,
      ...(r.last_seen_at ? { lastSeenAt: r.last_seen_at } : {}),
      current: r.id === currentId,
    }))
  }

  revokeDevice(id: string, now = Date.now()): boolean {
    return this.db.prepare('UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, id).changes === 1
  }

  deviceCount(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM devices WHERE revoked_at IS NULL').get() as { n: number }).n
  }

  // ------------------------------------------------------------------ events

  appendEvent(event: NewEvent, now = Date.now()): ConversationEvent {
    const { kind, ...data } = event
    const result = this.db.prepare('INSERT INTO events (time, kind, data) VALUES (?, ?, ?)').run(now, kind, JSON.stringify(data))
    return { seq: Number(result.lastInsertRowid), time: now, ...event } as ConversationEvent
  }

  latestSeq(): number {
    return (this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events').get() as { seq: number }).seq
  }

  /** Events with seq > since, oldest first. */
  eventsSince(since: number, limit: number): ConversationEvent[] {
    const rows = this.db.prepare('SELECT seq, time, kind, data FROM events WHERE seq > ? ORDER BY seq LIMIT ?').all(since, limit) as unknown as EventRow[]
    return rows.map(toEvent)
  }

  /** The last `count` events, oldest first. */
  recentEvents(count: number): ConversationEvent[] {
    const rows = this.db.prepare('SELECT seq, time, kind, data FROM events ORDER BY seq DESC LIMIT ?').all(count) as unknown as EventRow[]
    return rows.reverse().map(toEvent)
  }

  // ------------------------------------------------------------------ cards

  putCard(stored: StoredCard): void {
    this.db
      .prepare('INSERT INTO cards (id, rpc_id, request_id, card, status, undelivered_response, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(stored.card.id, stored.rpcId, stored.requestId ?? null, JSON.stringify(stored.card), stored.status, null, stored.card.createdAt)
  }

  getCard(id: string): StoredCard | undefined {
    const row = this.db.prepare('SELECT * FROM cards WHERE id = ?').get(id) as CardRow | undefined
    return row && toStoredCard(row)
  }

  openCards(): StoredCard[] {
    return (this.db.prepare("SELECT * FROM cards WHERE status = 'open' ORDER BY created_at").all() as unknown as CardRow[]).map(toStoredCard)
  }

  /** Cards answered while the agent was away, keyed by rpc id; delivered when it asks again. */
  undeliveredCards(): StoredCard[] {
    return (this.db.prepare('SELECT * FROM cards WHERE undelivered_response IS NOT NULL').all() as unknown as CardRow[]).map(toStoredCard)
  }

  closeCard(id: string, undeliveredResponse?: unknown): void {
    this.db
      .prepare("UPDATE cards SET status = 'closed', undelivered_response = ? WHERE id = ?")
      .run(undeliveredResponse === undefined ? null : JSON.stringify(undeliveredResponse), id)
  }

  clearUndelivered(id: string): void {
    this.db.prepare('UPDATE cards SET undelivered_response = NULL WHERE id = ?').run(id)
  }

  /** Drops every pending answer (the runtime that asked is gone). */
  clearAllUndelivered(): void {
    this.db.prepare('UPDATE cards SET undelivered_response = NULL WHERE undelivered_response IS NOT NULL').run()
  }

  // ------------------------------------------------------------------ connectors

  getConnector(id: string): ConnectorRow | undefined {
    const row = this.db.prepare('SELECT id, account, scopes, secret, status, connected_at FROM connectors WHERE id = ?').get(id) as
      | { id: string; account: string | null; scopes: string; secret: string; status: 'connected' | 'expired'; connected_at: number }
      | undefined
    if (!row) return undefined
    return {
      id: row.id,
      ...(row.account ? { account: row.account } : {}),
      scopes: row.scopes.split(' ').filter(Boolean),
      secret: row.secret,
      status: row.status,
      connectedAt: row.connected_at,
    }
  }

  /** Inserts or replaces the grant for one connector. */
  putConnector(row: ConnectorRow, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO connectors (id, account, scopes, secret, status, connected_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET account = excluded.account, scopes = excluded.scopes, secret = excluded.secret,
           status = excluded.status, connected_at = excluded.connected_at, updated_at = excluded.updated_at`,
      )
      .run(row.id, row.account ?? null, row.scopes.join(' '), row.secret, row.status, row.connectedAt, now)
  }

  setConnectorStatus(id: string, status: ConnectorRow['status'], now = Date.now()): void {
    this.db.prepare('UPDATE connectors SET status = ?, updated_at = ? WHERE id = ?').run(status, now, id)
  }

  deleteConnector(id: string): void {
    this.db.prepare('DELETE FROM connectors WHERE id = ?').run(id)
  }

  /** The user's tool policies for one connector (only the ones changed from the default). */
  toolPolicies(connectorId: string): Map<string, string> {
    const rows = this.db.prepare('SELECT tool, policy FROM connector_tools WHERE connector_id = ?').all(connectorId) as Array<{ tool: string; policy: string }>
    return new Map(rows.map(r => [r.tool, r.policy]))
  }

  /** Sets one tool's policy; `undefined` goes back to the default. Kept across disconnects. */
  setToolPolicy(connectorId: string, tool: string, policy: string | undefined, now = Date.now()): void {
    if (policy === undefined) {
      this.db.prepare('DELETE FROM connector_tools WHERE connector_id = ? AND tool = ?').run(connectorId, tool)
      return
    }
    this.db
      .prepare(
        `INSERT INTO connector_tools (connector_id, tool, policy, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(connector_id, tool) DO UPDATE SET policy = excluded.policy, updated_at = excluded.updated_at`,
      )
      .run(connectorId, tool, policy, now)
  }

  // ------------------------------------------------------------------ outbox

  enqueuePrompt(item: OutboxItem): void {
    this.db
      .prepare('INSERT OR IGNORE INTO outbox (client_id, text, seq, attachments) VALUES (?, ?, ?, ?)')
      .run(item.clientId, item.text, item.seq, item.attachments.length > 0 ? JSON.stringify(item.attachments) : null)
  }

  outbox(): OutboxItem[] {
    const rows = this.db.prepare('SELECT client_id, text, seq, attachments FROM outbox ORDER BY seq').all() as Array<{
      client_id: string
      text: string
      seq: number
      attachments: string | null
    }>
    return rows.map(r => ({ clientId: r.client_id, text: r.text, seq: r.seq, attachments: r.attachments ? (JSON.parse(r.attachments) as string[]) : [] }))
  }

  removeFromOutbox(clientId: string): void {
    this.db.prepare('DELETE FROM outbox WHERE client_id = ?').run(clientId)
  }

  // ------------------------------------------------------------------ attachments

  putAttachment(attachment: Attachment, deviceId: string, data: Uint8Array, now = Date.now()): void {
    this.db
      .prepare('INSERT INTO attachments (id, name, mime_type, size, kind, device_id, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(attachment.id, attachment.name, attachment.mimeType, attachment.size, attachment.kind, deviceId, now, data)
  }

  /** An attachment's description, without its bytes. */
  getAttachment(id: string): Attachment | undefined {
    const row = this.db.prepare('SELECT id, name, mime_type, size, kind FROM attachments WHERE id = ?').get(id) as AttachmentRow | undefined
    return row && toAttachment(row)
  }

  attachmentData(id: string): Uint8Array | undefined {
    const row = this.db.prepare('SELECT data FROM attachments WHERE id = ?').get(id) as { data: Uint8Array } | undefined
    return row?.data
  }

  // ------------------------------------------------------------------ reminders

  putReminder(r: Reminder): void {
    this.db
      .prepare(
        `INSERT INTO reminders (id, title, notes, due_date, due_at, completed_at, created_at, updated_at, created_by, fired_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title = excluded.title, notes = excluded.notes, due_date = excluded.due_date,
           due_at = excluded.due_at, completed_at = excluded.completed_at, updated_at = excluded.updated_at, fired_at = excluded.fired_at`,
      )
      .run(r.id, r.title, r.notes ?? null, r.dueDate ?? null, r.dueAt ?? null, r.completedAt ?? null, r.createdAt, r.updatedAt, r.createdBy, r.firedAt ?? null)
  }

  getReminder(id: string): Reminder | undefined {
    const row = this.db.prepare('SELECT * FROM reminders WHERE id = ?').get(id) as ReminderRow | undefined
    return row && toReminder(row)
  }

  /** Open reminders (oldest first), then up to `completedLimit` completed ones, newest first. */
  listReminders(completedLimit: number): Reminder[] {
    const open = this.db.prepare('SELECT * FROM reminders WHERE completed_at IS NULL ORDER BY created_at').all() as unknown as ReminderRow[]
    const done = this.db.prepare('SELECT * FROM reminders WHERE completed_at IS NOT NULL ORDER BY completed_at DESC LIMIT ?').all(completedLimit) as unknown as ReminderRow[]
    return [...open, ...done].map(toReminder)
  }

  /** Open timed reminders the agent has not been told about, soonest first. */
  unfiredReminders(dueBy: number): Reminder[] {
    const rows = this.db
      .prepare('SELECT * FROM reminders WHERE completed_at IS NULL AND fired_at IS NULL AND due_at IS NOT NULL AND due_at <= ? ORDER BY due_at')
      .all(dueBy) as unknown as ReminderRow[]
    return rows.map(toReminder)
  }

  /** When the next unfired timed reminder is due, if any. */
  nextReminderDue(): number | undefined {
    const row = this.db.prepare('SELECT MIN(due_at) AS at FROM reminders WHERE completed_at IS NULL AND fired_at IS NULL AND due_at IS NOT NULL').get() as { at: number | null }
    return row.at ?? undefined
  }

  deleteReminder(id: string): boolean {
    return this.db.prepare('DELETE FROM reminders WHERE id = ?').run(id).changes === 1
  }

  /** True when a user message with this client id was already recorded (duplicate send). */
  hasUserMessage(clientId: string): number | undefined {
    const row = this.db
      .prepare("SELECT seq FROM events WHERE kind = 'user_message' AND json_extract(data, '$.clientId') = ?")
      .get(clientId) as { seq: number } | undefined
    return row?.seq
  }
}

/** Accepts codes typed with or without dashes, in any case. */
function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '')
}

interface EventRow {
  seq: number
  time: number
  kind: string
  data: string
}
const toEvent = (row: EventRow): ConversationEvent => ({ seq: row.seq, time: row.time, kind: row.kind, ...JSON.parse(row.data) }) as ConversationEvent

interface AttachmentRow {
  id: string
  name: string
  mime_type: string
  size: number
  kind: 'image' | 'file'
}
const toAttachment = (row: AttachmentRow): Attachment => ({ id: row.id, name: row.name, mimeType: row.mime_type, size: row.size, kind: row.kind })

interface ReminderRow {
  id: string
  title: string
  notes: string | null
  due_date: string | null
  due_at: number | null
  completed_at: number | null
  created_at: number
  updated_at: number
  created_by: 'user' | 'agent'
  fired_at: number | null
}
const toReminder = (row: ReminderRow): Reminder => ({
  id: row.id,
  title: row.title,
  ...(row.notes !== null ? { notes: row.notes } : {}),
  ...(row.due_date !== null ? { dueDate: row.due_date } : {}),
  ...(row.due_at !== null ? { dueAt: row.due_at } : {}),
  completed: row.completed_at !== null,
  ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  createdBy: row.created_by,
  ...(row.fired_at !== null ? { firedAt: row.fired_at } : {}),
})

interface CardRow {
  id: string
  rpc_id: string
  request_id: string | null
  card: string
  status: 'open' | 'closed'
  undelivered_response: string | null
}
const toStoredCard = (row: CardRow): StoredCard => ({
  card: JSON.parse(row.card) as Card,
  rpcId: row.rpc_id,
  ...(row.request_id ? { requestId: row.request_id } : {}),
  status: row.status,
  ...(row.undelivered_response ? { undeliveredResponse: JSON.parse(row.undelivered_response) } : {}),
})

export type { CardCloseReason, CardResponse }
