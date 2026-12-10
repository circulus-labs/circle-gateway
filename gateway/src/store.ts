// Single-user mode persistence: one SQLite file (node:sqlite, no native dependency).
// Holds the server identity, paired devices, one-time setup codes, the conversation event
// log, cards, prompts waiting for the agent, attachments users sent (bytes included),
// connector grants, the user's reminders, and the mirror of the agent's paper library (PDFs
// included). Device and agent credentials are stored as SHA-256 hashes; connector
// refresh tokens are sealed by connectors.ts.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  Attachment,
  Card,
  CardCloseReason,
  CardResponse,
  ConversationEvent,
  DeviceInfo,
  Paper,
  PaperDocument,
  PaperDocumentInfo,
  PaperDocumentInput,
  PaperDocumentKind,
  PaperInput,
  FeedItem,
  FeedItemInput,
  FeedPatch,
  Reminder,
  ReminderRepeat,
} from '@circle/protocol'
import type { StoredSubscription } from './push.js'

export const hashSecret = (secret: string) => createHash('sha256').update(secret).digest('hex')
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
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
CREATE INDEX IF NOT EXISTS events_kind ON events (kind, seq);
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
CREATE TABLE IF NOT EXISTS plugins (
  id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS plugin_tools (
  plugin_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  policy TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, tool)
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
  fired_at INTEGER,
  task TEXT,
  repeat TEXT
);
CREATE INDEX IF NOT EXISTS reminders_open_due ON reminders (due_at) WHERE completed_at IS NULL;
CREATE TABLE IF NOT EXISTS push_subscriptions (
  device_id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS feed_items (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  url TEXT,
  url_key TEXT,
  source TEXT,
  topic TEXT,
  reason TEXT,
  published_at INTEGER,
  created_at INTEGER NOT NULL,
  liked INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  opened_at INTEGER,
  image BLOB,
  image_type TEXT,
  image_width INTEGER,
  image_height INTEGER
);
CREATE INDEX IF NOT EXISTS feed_items_created ON feed_items (created_at);
CREATE UNIQUE INDEX IF NOT EXISTS feed_items_url ON feed_items (url_key) WHERE url_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS papers (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  authors TEXT,
  year INTEGER,
  source TEXT NOT NULL,
  pages INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  pdf BLOB,
  sha256 TEXT
);
CREATE TABLE IF NOT EXISTS paper_documents (
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (kind, name)
);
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
    // Papers mirrored before the PDF's hash was kept: add it, and hash the PDFs already here so
    // the agent does not send them again.
    const papers = this.db.prepare('PRAGMA table_info(papers)').all() as Array<{ name: string }>
    if (!papers.some(c => c.name === 'sha256')) {
      this.db.exec('ALTER TABLE papers ADD COLUMN sha256 TEXT')
      const rows = this.db.prepare('SELECT id, pdf FROM papers WHERE pdf IS NOT NULL').all() as Array<{ id: string; pdf: Uint8Array }>
      const update = this.db.prepare('UPDATE papers SET sha256 = ? WHERE id = ?')
      for (const row of rows) update.run(sha256(row.pdf), row.id)
    }
    // Reminders from before scheduled tasks: add the columns. The old "not fired yet" index only
    // covered fired_at IS NULL; a repeating reminder waits again after firing, so it is replaced.
    const reminders = this.db.prepare('PRAGMA table_info(reminders)').all() as Array<{ name: string }>
    if (!reminders.some(c => c.name === 'task')) this.db.exec('ALTER TABLE reminders ADD COLUMN task TEXT')
    if (!reminders.some(c => c.name === 'repeat')) this.db.exec('ALTER TABLE reminders ADD COLUMN repeat TEXT')
    const feeds = this.db.prepare('PRAGMA table_info(feed_items)').all() as Array<{ name: string }>
    if (!feeds.some(c => c.name === 'opened_at')) this.db.exec('ALTER TABLE feed_items ADD COLUMN opened_at INTEGER')
    this.db.exec('DROP INDEX IF EXISTS reminders_pending')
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
    const revoked = this.db.prepare('UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, id).changes === 1
    // A revoked device gets no more notifications.
    if (revoked) this.deletePushSubscription(id)
    return revoked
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

  /** Events of one kind recorded at or after `time` (epoch ms), oldest first. */
  eventsOfKindSince(kind: string, time: number, limit: number): ConversationEvent[] {
    const rows = this.db
      .prepare('SELECT seq, time, kind, data FROM (SELECT seq, time, kind, data FROM events WHERE kind = ? AND time >= ? ORDER BY seq DESC LIMIT ?) ORDER BY seq')
      .all(kind, time, limit) as unknown as EventRow[]
    return rows.map(toEvent)
  }

  /** The newest event of one kind, if any. */
  lastEventOfKind(kind: string): ConversationEvent | undefined {
    const row = this.db.prepare('SELECT seq, time, kind, data FROM events WHERE kind = ? ORDER BY seq DESC LIMIT 1').get(kind) as unknown as EventRow | undefined
    return row ? toEvent(row) : undefined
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

  // ------------------------------------------------------------------ plugins

  /** A plugin is on until the user turns it off. */
  pluginEnabled(pluginId: string): boolean {
    const row = this.db.prepare('SELECT enabled FROM plugins WHERE id = ?').get(pluginId) as { enabled: number } | undefined
    return row === undefined || row.enabled === 1
  }

  setPluginEnabled(pluginId: string, enabled: boolean, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO plugins (id, enabled, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
      )
      .run(pluginId, enabled ? 1 : 0, now)
  }

  /** Tool policies the user changed for a plugin (tool name → allow / ask / deny). */
  pluginToolPolicies(pluginId: string): Map<string, string> {
    const rows = this.db.prepare('SELECT tool, policy FROM plugin_tools WHERE plugin_id = ?').all(pluginId) as Array<{ tool: string; policy: string }>
    return new Map(rows.map(r => [r.tool, r.policy]))
  }

  /** Sets one plugin tool's policy; `undefined` goes back to the default. Kept while the plugin is off. */
  setPluginToolPolicy(pluginId: string, tool: string, policy: string | undefined, now = Date.now()): void {
    if (policy === undefined) {
      this.db.prepare('DELETE FROM plugin_tools WHERE plugin_id = ? AND tool = ?').run(pluginId, tool)
      return
    }
    this.db
      .prepare(
        `INSERT INTO plugin_tools (plugin_id, tool, policy, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(plugin_id, tool) DO UPDATE SET policy = excluded.policy, updated_at = excluded.updated_at`,
      )
      .run(pluginId, tool, policy, now)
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
        `INSERT INTO reminders (id, title, notes, due_date, due_at, completed_at, created_at, updated_at, created_by, fired_at, task, repeat)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title = excluded.title, notes = excluded.notes, due_date = excluded.due_date,
           due_at = excluded.due_at, completed_at = excluded.completed_at, updated_at = excluded.updated_at, fired_at = excluded.fired_at,
           task = excluded.task, repeat = excluded.repeat`,
      )
      .run(r.id, r.title, r.notes ?? null, r.dueDate ?? null, r.dueAt ?? null, r.completedAt ?? null, r.createdAt, r.updatedAt, r.createdBy, r.firedAt ?? null, r.task ?? null, r.repeat ?? null)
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

  /** Open timed reminders that have not fired since their due time came, soonest first. */
  unfiredReminders(dueBy: number): Reminder[] {
    const rows = this.db
      .prepare(`SELECT * FROM reminders WHERE ${WAITING} AND due_at <= ? ORDER BY due_at`)
      .all(dueBy) as unknown as ReminderRow[]
    return rows.map(toReminder)
  }

  /** When the next waiting timed reminder is due, if any. */
  nextReminderDue(): number | undefined {
    const row = this.db.prepare(`SELECT MIN(due_at) AS at FROM reminders WHERE ${WAITING}`).get() as { at: number | null }
    return row.at ?? undefined
  }

  deleteReminder(id: string): boolean {
    return this.db.prepare('DELETE FROM reminders WHERE id = ?').run(id).changes === 1
  }

  // ------------------------------------------------------------------ feeds

  /**
   * Adds an item, unless one with the same link is already here (shown or hidden): then answers
   * that one and `created: false`.
   */
  addFeedItem(input: FeedItemInput, now = Date.now()): { item: FeedItem; created: boolean } {
    const urlKey = input.url ? feedUrlKey(input.url) : null
    if (urlKey) {
      const existing = this.db.prepare(`SELECT ${FEED_COLUMNS} FROM feed_items WHERE url_key = ?`).get(urlKey) as FeedRow | undefined
      if (existing) return { item: toFeedItem(existing), created: false }
    }
    const id = `feed_${randomUUID().replaceAll('-', '').slice(0, 16)}`
    this.db
      .prepare(
        `INSERT INTO feed_items (id, kind, title, summary, url, url_key, source, topic, reason, published_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.kind ?? 'news', input.title, input.summary, input.url ?? null, urlKey, input.source ?? null, input.topic ?? null, input.reason ?? null, input.publishedAt ?? null, now)
    return { item: this.getFeedItem(id)!, created: true }
  }

  getFeedItem(id: string): FeedItem | undefined {
    const row = this.db.prepare(`SELECT ${FEED_COLUMNS} FROM feed_items WHERE id = ?`).get(id) as FeedRow | undefined
    return row && toFeedItem(row)
  }

  /** Shown items, newest first, created before `before` (exclusive) when given; one extra tells whether there are more. */
  listFeedItems(limit: number, before?: number): { items: FeedItem[]; more: boolean } {
    const rows = (
      before === undefined
        ? this.db.prepare(`SELECT ${FEED_COLUMNS} FROM feed_items WHERE hidden = 0 ORDER BY created_at DESC, id DESC LIMIT ?`).all(limit + 1)
        : this.db.prepare(`SELECT ${FEED_COLUMNS} FROM feed_items WHERE hidden = 0 AND created_at < ? ORDER BY created_at DESC, id DESC LIMIT ?`).all(before, limit + 1)
    ) as unknown as FeedRow[]
    return { items: rows.slice(0, limit).map(toFeedItem), more: rows.length > limit }
  }

  /** The newest items for the agent, hidden ones included (it learns from what was hidden). */
  recentFeedItems(limit: number): Array<FeedItem & { hidden: boolean }> {
    const rows = this.db.prepare(`SELECT ${FEED_COLUMNS}, hidden FROM feed_items ORDER BY created_at DESC, id DESC LIMIT ?`).all(limit) as unknown as Array<FeedRow & { hidden: number }>
    return rows.map(row => ({ ...toFeedItem(row), hidden: row.hidden === 1 }))
  }

  patchFeedItem(id: string, patch: FeedPatch): FeedItem | undefined {
    if (patch.liked !== undefined) this.db.prepare('UPDATE feed_items SET liked = ? WHERE id = ?').run(patch.liked ? 1 : 0, id)
    if (patch.hidden !== undefined) this.db.prepare('UPDATE feed_items SET hidden = ? WHERE id = ?').run(patch.hidden ? 1 : 0, id)
    if (patch.opened) this.db.prepare('UPDATE feed_items SET opened_at = COALESCE(opened_at, ?) WHERE id = ?').run(Date.now(), id)
    return this.getFeedItem(id)
  }

  putFeedImage(id: string, data: Uint8Array, mimeType: string, size?: { width: number; height: number }): boolean {
    return (
      this.db
        .prepare('UPDATE feed_items SET image = ?, image_type = ?, image_width = ?, image_height = ? WHERE id = ?')
        .run(data, mimeType, size?.width ?? null, size?.height ?? null, id).changes === 1
    )
  }

  feedImage(id: string): { data: Uint8Array; mimeType: string } | undefined {
    const row = this.db.prepare('SELECT image, image_type FROM feed_items WHERE id = ?').get(id) as { image: Uint8Array | null; image_type: string | null } | undefined
    return row?.image && row.image_type ? { data: row.image, mimeType: row.image_type } : undefined
  }

  /** Keeps the newest `keep` items (liked ones always stay). */
  pruneFeed(keep: number): number {
    return this.db
      .prepare('DELETE FROM feed_items WHERE liked = 0 AND id NOT IN (SELECT id FROM feed_items ORDER BY created_at DESC, id DESC LIMIT ?)')
      .run(keep).changes as number
  }

  // ------------------------------------------------------------------ papers

  /** Adds or updates a paper's details; its PDF (if any) stays. */
  putPaper(id: string, input: PaperInput, now = Date.now()): Paper {
    this.db
      .prepare(
        `INSERT INTO papers (id, title, authors, year, source, pages, added_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET title = excluded.title, authors = excluded.authors, year = excluded.year,
           source = excluded.source, pages = excluded.pages, updated_at = excluded.updated_at`,
      )
      .run(id, input.title, input.authors?.length ? JSON.stringify(input.authors) : null, input.year ?? null, input.source, input.pages, input.addedAt ?? now, now)
    return this.getPaper(id)!
  }

  /** Stores a paper's PDF and its SHA-256. False when the paper is unknown (send its details first). */
  putPaperPdf(id: string, data: Uint8Array, now = Date.now()): boolean {
    return this.db.prepare('UPDATE papers SET pdf = ?, size = ?, sha256 = ?, updated_at = ? WHERE id = ?').run(data, data.length, sha256(data), now, id).changes === 1
  }

  getPaper(id: string): Paper | undefined {
    const row = this.db.prepare(`SELECT ${PAPER_COLUMNS} FROM papers WHERE id = ?`).get(id) as PaperRow | undefined
    return row && toPaper(row)
  }

  listPapers(): Paper[] {
    const rows = this.db.prepare(`SELECT ${PAPER_COLUMNS} FROM papers ORDER BY added_at DESC, id DESC`).all() as unknown as PaperRow[]
    return rows.map(toPaper)
  }

  paperPdf(id: string): Uint8Array | undefined {
    const row = this.db.prepare('SELECT pdf FROM papers WHERE id = ?').get(id) as { pdf: Uint8Array | null } | undefined
    return row?.pdf ?? undefined
  }

  deletePaper(id: string): boolean {
    return this.db.prepare('DELETE FROM papers WHERE id = ?').run(id).changes === 1
  }

  putPaperDocument(kind: PaperDocumentKind, name: string, input: PaperDocumentInput, now = Date.now()): PaperDocumentInfo {
    this.db
      .prepare(
        `INSERT INTO paper_documents (kind, name, title, content, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (kind, name) DO UPDATE SET title = excluded.title, content = excluded.content, updated_at = excluded.updated_at`,
      )
      .run(kind, name, input.title, input.content, now)
    return { kind, name, title: input.title, size: Buffer.byteLength(input.content), updatedAt: now }
  }

  listPaperDocuments(): PaperDocumentInfo[] {
    const rows = this.db
      .prepare('SELECT kind, name, title, length(CAST(content AS BLOB)) AS size, updated_at FROM paper_documents ORDER BY updated_at DESC')
      .all() as unknown as Array<{ kind: PaperDocumentKind; name: string; title: string; size: number; updated_at: number }>
    return rows.map(r => ({ kind: r.kind, name: r.name, title: r.title, size: r.size, updatedAt: r.updated_at }))
  }

  getPaperDocument(kind: PaperDocumentKind, name: string): PaperDocument | undefined {
    const row = this.db.prepare('SELECT kind, name, title, content, updated_at FROM paper_documents WHERE kind = ? AND name = ?').get(kind, name) as
      | { kind: PaperDocumentKind; name: string; title: string; content: string; updated_at: number }
      | undefined
    return row && { kind: row.kind, name: row.name, title: row.title, content: row.content, size: Buffer.byteLength(row.content), updatedAt: row.updated_at }
  }

  deletePaperDocument(kind: PaperDocumentKind, name: string): boolean {
    return this.db.prepare('DELETE FROM paper_documents WHERE kind = ? AND name = ?').run(kind, name).changes === 1
  }

  // ------------------------------------------------------------------ push subscriptions (push.ts)

  /** One per device; an endpoint another device had moves to this one (the same browser paired again). */
  putPushSubscription(s: StoredSubscription): void {
    this.db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND device_id != ?').run(s.endpoint, s.deviceId)
    this.db
      .prepare(
        'INSERT INTO push_subscriptions (device_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(device_id) DO UPDATE SET endpoint = excluded.endpoint, p256dh = excluded.p256dh, auth = excluded.auth, created_at = excluded.created_at',
      )
      .run(s.deviceId, s.endpoint, s.p256dh, s.auth, s.createdAt)
  }

  getPushSubscription(deviceId: string): StoredSubscription | undefined {
    const row = this.db.prepare('SELECT * FROM push_subscriptions WHERE device_id = ?').get(deviceId) as PushRow | undefined
    return row ? toSubscription(row) : undefined
  }

  /** The subscriptions of devices that are not revoked. */
  listPushSubscriptions(): StoredSubscription[] {
    const rows = this.db
      .prepare('SELECT p.* FROM push_subscriptions p JOIN devices d ON d.id = p.device_id WHERE d.revoked_at IS NULL ORDER BY p.created_at')
      .all() as unknown as PushRow[]
    return rows.map(toSubscription)
  }

  deletePushSubscription(deviceId: string): boolean {
    return this.db.prepare('DELETE FROM push_subscriptions WHERE device_id = ?').run(deviceId).changes === 1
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

interface PushRow {
  device_id: string
  endpoint: string
  p256dh: string
  auth: string
  created_at: number
}
const toSubscription = (row: PushRow): StoredSubscription => ({ deviceId: row.device_id, endpoint: row.endpoint, p256dh: row.p256dh, auth: row.auth, createdAt: row.created_at })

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
  task: string | null
  repeat: ReminderRepeat | null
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
  ...(row.task !== null ? { task: row.task } : {}),
  ...(row.repeat !== null ? { repeat: row.repeat } : {}),
})

/** Open, timed, and not fired since its due time came (a repeating reminder fires again at its next time). */
const WAITING = 'completed_at IS NULL AND due_at IS NOT NULL AND (fired_at IS NULL OR fired_at < due_at)'

interface FeedRow {
  id: string
  kind: FeedItem['kind']
  title: string
  summary: string
  url: string | null
  source: string | null
  topic: string | null
  reason: string | null
  published_at: number | null
  created_at: number
  liked: number
  opened_at: number | null
  image_type: string | null
  image_width: number | null
  image_height: number | null
}
const FEED_COLUMNS = 'id, kind, title, summary, url, source, topic, reason, published_at, created_at, liked, opened_at, image_type, image_width, image_height'
const toFeedItem = (row: FeedRow): FeedItem => ({
  id: row.id,
  kind: row.kind,
  title: row.title,
  summary: row.summary,
  ...(row.url !== null ? { url: row.url } : {}),
  ...(row.source !== null ? { source: row.source } : {}),
  ...(row.topic !== null ? { topic: row.topic } : {}),
  ...(row.reason !== null ? { reason: row.reason } : {}),
  ...(row.image_type !== null
    ? { image: { mimeType: row.image_type, ...(row.image_width !== null && row.image_height !== null ? { width: row.image_width, height: row.image_height } : {}) } }
    : {}),
  ...(row.published_at !== null ? { publishedAt: row.published_at } : {}),
  createdAt: row.created_at,
  ...(row.opened_at !== null ? { openedAt: row.opened_at } : {}),
  liked: row.liked === 1,
})

/** The same article under small link differences (scheme, www, trailing slash, tracking parameters) is one item. */
export function feedUrlKey(url: string): string {
  try {
    const u = new URL(url)
    for (const name of [...u.searchParams.keys()]) if (/^(utm_|fbclid$|gclid$|ref$|spm$)/i.test(name)) u.searchParams.delete(name)
    const host = u.hostname.replace(/^www\./, '').toLowerCase()
    const path = u.pathname.replace(/\/+$/, '')
    const query = u.searchParams.toString()
    return `${host}${path}${query ? `?${query}` : ''}`
  } catch {
    return url.trim().toLowerCase()
  }
}

interface PaperRow {
  id: string
  title: string
  authors: string | null
  year: number | null
  source: string
  pages: number
  added_at: number
  updated_at: number
  size: number
  sha256: string | null
}
const PAPER_COLUMNS = 'id, title, authors, year, source, pages, added_at, updated_at, size, sha256'
const toPaper = (row: PaperRow): Paper => ({
  id: row.id,
  title: row.title,
  ...(row.authors ? { authors: JSON.parse(row.authors) as string[] } : {}),
  ...(row.year !== null ? { year: row.year } : {}),
  source: row.source,
  pages: row.pages,
  size: row.size,
  ...(row.sha256 ? { sha256: row.sha256 } : {}),
  addedAt: row.added_at,
  updatedAt: row.updated_at,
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
