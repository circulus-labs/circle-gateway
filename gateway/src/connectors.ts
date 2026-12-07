// Connectors: the OAuth apps and the user's grants. In single-user mode the gateway stands in
// for circle-server's vault: the OAuth client secret and the user's refresh tokens stay in this
// process (refresh tokens sealed in SQLite). The agent container never gets them; a tool asks for
// a short-lived access token over the agent entry when it needs one, and keeps it in memory only.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  MAIL_ALERT_LIMIT,
  MAIL_ITEM_KINDS,
  MAIL_ITEMS_LIMIT,
  MAIL_WATCH_DEFAULT_MINUTES,
  MAIL_WATCH_MAX_MINUTES,
  MAIL_WATCH_MIN_MINUTES,
  type ConnectorInfo,
  type ConnectorTool,
  type MailAlert,
  type MailItem,
  type MailWatch,
  type OAuthClientInfo,
  type ToolPolicy,
} from '@circle/protocol'
import type { Store } from './store.js'

/** An OAuth client as downloaded from Google Cloud Console ("installed" = Desktop app). */
export interface OAuthClient {
  clientId: string
  clientSecret: string
  type: 'installed' | 'web'
  projectId?: string
}

export interface GoogleEndpoints {
  authorize: string
  token: string
  revoke: string
  gmailProfile: string
}

export const GOOGLE: GoogleEndpoints = {
  authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  revoke: 'https://oauth2.googleapis.com/revoke',
  gmailProfile: 'https://gmail.googleapis.com/gmail/v1/users/me/profile',
}

/** A tool the connector's dsh plugin registers. Names must match the plugin (circle-plugins). */
interface CatalogTool {
  name: string
  title: string
  description: string
  access: ConnectorTool['access']
  defaultPolicy: ToolPolicy
}

interface CatalogEntry {
  id: string
  name: string
  description: string
  provider: 'google'
  /** Scopes a new grant asks for; a stored grant missing any of them is `outdated`. */
  scopes: string[]
  tools: CatalogTool[]
  /** The agent can watch it for new mail on its own (MailWatch). */
  watch?: boolean
  /** Finds the account a fresh grant acts as (shown to the user, given to the agent). */
  account(accessToken: string, http: Http): Promise<string>
}

type Http = (url: string, init?: RequestInit) => Promise<Response>

export const CATALOG: readonly CatalogEntry[] = [
  {
    id: 'gmail',
    name: 'Gmail',
    description: '搜索、阅读和整理你的邮件，帮你写草稿和回信',
    provider: 'google',
    // gmail.modify covers reading, drafts, sending, labels and trash (not permanent deletion).
    scopes: ['https://www.googleapis.com/auth/gmail.modify'],
    watch: true,
    tools: [
      { name: 'gmail_search', title: '搜索邮件', description: '按发件人、主题、日期等条件找邮件', access: 'read', defaultPolicy: 'allow' },
      { name: 'gmail_read', title: '读取邮件', description: '打开一封邮件或整个会话，看正文和附件名', access: 'read', defaultPolicy: 'allow' },
      { name: 'gmail_draft', title: '写草稿', description: '在你的草稿箱里存一封草稿，不会发出去', access: 'write', defaultPolicy: 'allow' },
      { name: 'gmail_send', title: '发邮件', description: '用你的账号发出邮件或回复', access: 'write', defaultPolicy: 'ask' },
      { name: 'gmail_label', title: '整理邮件', description: '归档、标为已读或未读、加星标、加减标签', access: 'write', defaultPolicy: 'ask' },
      { name: 'gmail_trash', title: '删除邮件', description: '移到垃圾箱，30 天内可以在 Gmail 里恢复', access: 'delete', defaultPolicy: 'ask' },
    ],
    async account(accessToken, http) {
      const res = await http(GOOGLE.gmailProfile, { headers: { authorization: `Bearer ${accessToken}` } })
      const body = (await res.json().catch(() => ({}))) as { emailAddress?: string; error?: { message?: string } }
      if (!res.ok || !body.emailAddress) throw new ConnectorError('upstream', `Gmail profile: ${body.error?.message ?? `HTTP ${res.status}`}`)
      return body.emailAddress
    },
  },
]

export type ConnectorErrorCode = 'unknown' | 'invalid' | 'unavailable' | 'bad_state' | 'denied' | 'not_connected' | 'reauth_required' | 'upstream'

const POLICIES: readonly ToolPolicy[] = ['allow', 'ask', 'deny']

export class ConnectorError extends Error {
  constructor(
    readonly code: ConnectorErrorCode,
    message: string,
  ) {
    super(message)
  }
}

/** Reads the client JSON Google Cloud Console hands out ({"installed": {...}} or {"web": {...}}). */
export function loadOAuthClient(file: string): OAuthClient {
  const client = parseOAuthClient(JSON.parse(readFileSync(file, 'utf8')))
  if (!client) throw new Error(`${file} is not an OAuth client file from Google Cloud Console`)
  return client
}

/** The client in a parsed Google Cloud Console file, or undefined when it holds none. */
export function parseOAuthClient(parsed: unknown): OAuthClient | undefined {
  if (!parsed || typeof parsed !== 'object') return undefined
  for (const type of ['installed', 'web'] as const) {
    const entry = (parsed as Record<string, { client_id?: unknown; client_secret?: unknown; project_id?: unknown } | undefined>)[type]
    if (typeof entry?.client_id === 'string' && entry.client_id && typeof entry.client_secret === 'string' && entry.client_secret) {
      return {
        clientId: entry.client_id,
        clientSecret: entry.client_secret,
        type,
        ...(typeof entry.project_id === 'string' && entry.project_id ? { projectId: entry.project_id } : {}),
      }
    }
  }
  return undefined
}

/** The key that seals stored grants; created (32 random bytes, mode 600) when missing. */
export function loadSecretKey(file: string): Buffer {
  if (existsSync(file)) {
    const key = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64')
    if (key.length !== 32) throw new Error(`${file} must hold a base64 32-byte key`)
    return key
  }
  mkdirSync(dirname(file), { recursive: true })
  const key = randomBytes(32)
  writeFileSync(file, `${key.toString('base64')}\n`, { mode: 0o600 })
  return key
}

/** AES-256-GCM; the connector id is bound as associated data so rows cannot be swapped. */
export function seal(key: Buffer, plain: string, aad: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(aad))
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return `v1.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url')}`
}

export function unseal(key: Buffer, sealed: string, aad: string): string {
  if (!sealed.startsWith('v1.')) throw new Error('unknown sealed format')
  const raw = Buffer.from(sealed.slice(3), 'base64url')
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
  decipher.setAAD(Buffer.from(aad))
  decipher.setAuthTag(raw.subarray(12, 28))
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
}

export interface ConnectorsOptions {
  store: Store
  key: Buffer
  /** Google OAuth client set by the server's operator; without one Google connectors show as unavailable. */
  google?: OAuthClient
  /**
   * Where a Google OAuth client the user imports is kept (mode 600). Circle has no shared Google
   * app: each user brings their own. An imported client takes precedence over `google`.
   */
  googleClientFile?: string
  endpoints?: Partial<GoogleEndpoints>
  fetch?: Http
  now?: () => number
  log?: (line: string) => void
}

interface PendingGrant {
  connector: CatalogEntry
  verifier: string
  redirectUri: string
  expiresAt: number
}

interface CachedToken {
  accessToken: string
  expiresAt: number
}

export interface AgentToken {
  accessToken: string
  expiresAt: number
  account: string
  scopes: string[]
}

const GRANT_TTL_MS = 10 * 60_000
/** Hand out a cached access token only while it has at least this long left. */
const TOKEN_MARGIN_MS = 5 * 60_000

export class Connectors {
  private readonly store: Store
  private readonly key: Buffer
  /** The operator's client (`google`), used when the user has imported none. */
  private readonly serverGoogle: OAuthClient | undefined
  private imported: OAuthClient | undefined
  private readonly googleClientFile: string | undefined
  private readonly endpoints: GoogleEndpoints
  private readonly http: Http
  private readonly now: () => number
  private readonly log: (line: string) => void
  /** Authorizations in flight, by OAuth `state`. Lost on restart; the user just starts again. */
  private readonly pending = new Map<string, PendingGrant>()
  private readonly cache = new Map<string, CachedToken>()
  private readonly refreshing = new Map<string, Promise<AgentToken>>()

  constructor(options: ConnectorsOptions) {
    this.store = options.store
    this.key = options.key
    this.serverGoogle = options.google
    this.googleClientFile = options.googleClientFile
    this.endpoints = { ...GOOGLE, ...options.endpoints }
    this.http = options.fetch ?? ((url, init) => fetch(url, init))
    this.now = options.now ?? Date.now
    this.log = options.log ?? (() => {})
    if (this.googleClientFile && existsSync(this.googleClientFile)) {
      try {
        this.imported = loadOAuthClient(this.googleClientFile)
      } catch (error) {
        this.log(`imported Google OAuth client unreadable, ignored: ${(error as Error).message}`)
      }
    }
  }

  list(): ConnectorInfo[] {
    return CATALOG.map(entry => this.info(entry))
  }

  /** Sets how one tool may run (see ToolPolicy); answers the connector's updated info. */
  setPolicy(id: string, tool: string, policy: unknown): ConnectorInfo {
    const entry = this.entry(id)
    const spec = entry.tools.find(t => t.name === tool)
    if (!spec) throw new ConnectorError('unknown', `${entry.name} 没有 ${tool} 这个工具。`)
    if (!POLICIES.includes(policy as ToolPolicy)) throw new ConnectorError('invalid', 'policy 只能是 allow、ask 或 deny。')
    this.store.setToolPolicy(id, tool, policy === spec.defaultPolicy ? undefined : (policy as ToolPolicy))
    this.log(`connector ${id}: ${tool} set to ${policy}`)
    return this.info(entry)
  }

  private info(entry: CatalogEntry): ConnectorInfo {
    const row = this.store.getConnector(entry.id)
    const outdated = row?.status === 'connected' && entry.scopes.some(scope => !row.scopes.includes(scope))
    return {
      id: entry.id,
      name: entry.name,
      description: entry.description,
      provider: entry.provider,
      available: this.google !== undefined,
      ...(this.google ? { oauthClient: this.clientInfo() } : {}),
      status: row ? row.status : 'disconnected',
      ...(row?.account ? { account: row.account } : {}),
      ...(row ? { connectedAt: row.connectedAt } : {}),
      ...(outdated ? { outdated: true } : {}),
      ...(entry.watch ? { watch: this.watchOf(entry.id) } : {}),
      tools: this.tools(entry),
    }
  }

  // ---------------------------------------------------------------- mail watch

  private watchOf(id: string): MailWatch {
    let stored: Partial<MailWatch> = {}
    try {
      stored = JSON.parse(this.store.getMeta(`connector.watch.${id}`) ?? '{}') as Partial<MailWatch>
    } catch {
      // a broken row means the defaults
    }
    return {
      enabled: stored.enabled ?? true,
      everyMinutes: stored.everyMinutes ?? MAIL_WATCH_DEFAULT_MINUTES,
      ...(stored.lastCheckAt ? { lastCheckAt: stored.lastCheckAt } : {}),
      ...(stored.lastAlertAt ? { lastAlertAt: stored.lastAlertAt } : {}),
      ...(stored.lastError ? { lastError: stored.lastError } : {}),
    }
  }

  private saveWatch(id: string, watch: MailWatch): void {
    this.store.setMeta(`connector.watch.${id}`, JSON.stringify(watch))
  }

  private watchable(id: string): CatalogEntry {
    const entry = this.entry(id)
    if (!entry.watch) throw new ConnectorError('invalid', `${entry.name} 不能主动查看新邮件。`)
    return entry
  }

  /** Turns the watch on or off, or changes how often it checks; answers the connector's info. */
  setWatch(id: string, body: unknown): ConnectorInfo {
    const entry = this.watchable(id)
    const input = (body && typeof body === 'object' ? body : {}) as { enabled?: unknown; everyMinutes?: unknown }
    const watch = this.watchOf(id)
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== 'boolean') throw new ConnectorError('invalid', 'enabled 要是 true 或 false。')
      watch.enabled = input.enabled
    }
    if (input.everyMinutes !== undefined) {
      const minutes = input.everyMinutes
      if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < MAIL_WATCH_MIN_MINUTES || minutes > MAIL_WATCH_MAX_MINUTES) {
        throw new ConnectorError('invalid', `间隔要在 ${MAIL_WATCH_MIN_MINUTES} 到 ${MAIL_WATCH_MAX_MINUTES} 分钟之间。`)
      }
      watch.everyMinutes = minutes
    }
    this.saveWatch(id, watch)
    this.log(`connector ${id}: watch ${watch.enabled ? `every ${watch.everyMinutes} min` : 'off'}`)
    return this.info(entry)
  }

  /**
   * The agent's report of one watch check. Answers the alerts worth handing on (checked and cut
   * to size); none when the check failed, found nothing, or the watch was turned off meanwhile.
   */
  reportCheck(id: string, body: unknown): MailAlert[] {
    this.watchable(id)
    const input = (body && typeof body === 'object' ? body : {}) as { error?: unknown; alerts?: unknown }
    const now = this.now()
    const watch = this.watchOf(id)
    watch.lastCheckAt = now
    if (typeof input.error === 'string' && input.error) {
      watch.lastError = { message: input.error.slice(0, 300), at: now }
      this.saveWatch(id, watch)
      return []
    }
    delete watch.lastError
    const alerts = (Array.isArray(input.alerts) ? input.alerts : []).map(parseMailAlert).filter((a): a is MailAlert => a !== undefined).slice(0, MAIL_ALERT_LIMIT)
    if (alerts.length && watch.enabled) watch.lastAlertAt = now
    this.saveWatch(id, watch)
    return watch.enabled ? alerts : []
  }

  private tools(entry: CatalogEntry): ConnectorTool[] {
    const chosen = this.store.toolPolicies(entry.id)
    return entry.tools.map(tool => {
      const stored = chosen.get(tool.name) as ToolPolicy | undefined
      return { ...tool, policy: stored && POLICIES.includes(stored) ? stored : tool.defaultPolicy }
    })
  }

  private get google(): OAuthClient | undefined {
    return this.imported ?? this.serverGoogle
  }

  private clientInfo(): OAuthClientInfo | undefined {
    const client = this.google
    if (!client) return undefined
    return {
      clientId: client.clientId,
      ...(client.projectId ? { projectId: client.projectId } : {}),
      source: this.imported ? 'imported' : 'server',
    }
  }

  /**
   * Imports the user's own OAuth client (the JSON file Google Cloud Console downloads) for the
   * connector's provider. Grants made with another client stop working, so they are disconnected.
   */
  async importClient(id: string, file: unknown): Promise<ConnectorInfo> {
    const entry = this.entry(id)
    if (!this.googleClientFile) throw new ConnectorError('unavailable', '这台服务器不能导入 OAuth 客户端。')
    const client = parseOAuthClient(file)
    if (!client) {
      throw new ConnectorError('invalid', '这不是 Google Cloud 下载的 OAuth 客户端文件。在「凭据」页面创建 OAuth 客户端 ID 后，点「下载 JSON」得到的才是。')
    }
    if (client.type !== 'installed') {
      throw new ConnectorError('invalid', '这是「Web 应用」类型的客户端。请重新创建一个，应用类型选「桌面应用」（Desktop app）。')
    }
    if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(client.clientId)) {
      throw new ConnectorError('invalid', '文件里的 client_id 不像 Google 的 OAuth 客户端 ID。')
    }
    if (this.google?.clientId !== client.clientId) await this.disconnectProvider(entry.provider)
    mkdirSync(dirname(this.googleClientFile), { recursive: true })
    const tmp = `${this.googleClientFile}.tmp`
    const stored = { installed: { client_id: client.clientId, client_secret: client.clientSecret, ...(client.projectId ? { project_id: client.projectId } : {}) } }
    writeFileSync(tmp, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, this.googleClientFile)
    this.imported = client
    this.log(`Google OAuth client imported (${client.projectId ?? client.clientId})`)
    return this.info(entry)
  }

  /** Forgets the imported OAuth client and disconnects the grants made with it. */
  async removeClient(id: string): Promise<ConnectorInfo> {
    const entry = this.entry(id)
    if (!this.imported) throw new ConnectorError('not_connected', '没有导入过 OAuth 客户端。')
    await this.disconnectProvider(entry.provider)
    if (this.googleClientFile) rmSync(this.googleClientFile, { force: true })
    this.imported = undefined
    this.pending.clear()
    this.log('imported Google OAuth client removed')
    return this.info(entry)
  }

  private async disconnectProvider(provider: CatalogEntry['provider']): Promise<void> {
    for (const other of CATALOG) if (other.provider === provider) await this.disconnect(other.id)
  }

  /**
   * Finishes authorization from the address the browser ended up on, pasted by the user when
   * the browser could not reach the callback (it runs on another machine than this server).
   */
  finishFromUrl(pasted: unknown): Promise<{ name: string; account: string }> {
    let url: URL
    try {
      url = new URL(String(pasted ?? '').trim())
    } catch {
      return Promise.reject(new ConnectorError('invalid', '这不是一个完整的网址。把浏览器地址栏里的整个地址复制过来。'))
    }
    if (!url.searchParams.has('state')) {
      return Promise.reject(new ConnectorError('invalid', '这个地址里没有授权结果。要复制的是在 Google 页面点了「继续」之后，浏览器跳转到的那个地址（以 http://127.0.0.1 开头）。'))
    }
    return this.finish(url.searchParams)
  }

  /** Starts authorization: returns the provider URL to open in the user's browser. */
  begin(id: string, redirectUri: string): { url: string; expiresAt: number } {
    const connector = this.entry(id)
    const client = this.client()
    const now = this.now()
    for (const [state, grant] of this.pending) if (grant.expiresAt <= now) this.pending.delete(state)
    const state = randomBytes(24).toString('base64url')
    const verifier = randomBytes(32).toString('base64url')
    const expiresAt = now + GRANT_TTL_MS
    this.pending.set(state, { connector, verifier, redirectUri, expiresAt })
    const url = new URL(this.endpoints.authorize)
    url.search = new URLSearchParams({
      client_id: client.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: connector.scopes.join(' '),
      // A refresh token, and the consent screen every time so Google always returns one.
      access_type: 'offline',
      prompt: 'consent',
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    }).toString()
    return { url: url.toString(), expiresAt }
  }

  /** Finishes authorization from the provider's redirect (the `/v1/oauth/callback` query). */
  async finish(query: URLSearchParams): Promise<{ name: string; account: string }> {
    const state = query.get('state') ?? ''
    const grant = this.pending.get(state)
    if (!grant || grant.expiresAt <= this.now()) {
      this.pending.delete(state)
      throw new ConnectorError('bad_state', '这个授权链接已经失效了。回到 Circle 的设置里重新连接。')
    }
    this.pending.delete(state)
    const denied = query.get('error')
    if (denied) throw new ConnectorError('denied', denied === 'access_denied' ? '你没有同意授权，没有连接。' : `授权失败：${denied}`)
    const code = query.get('code')
    if (!code) throw new ConnectorError('bad_state', '回调里没有授权码。')

    const token = await this.tokenRequest({
      grant_type: 'authorization_code',
      code,
      redirect_uri: grant.redirectUri,
      code_verifier: grant.verifier,
    })
    if (!token.refresh_token) throw new ConnectorError('upstream', 'Google 没有返回 refresh token，请重新连接。')
    const scopes = (token.scope ?? grant.connector.scopes.join(' ')).split(' ').filter(Boolean)
    const missing = grant.connector.scopes.filter(s => !scopes.includes(s))
    let account: string
    try {
      account = await grant.connector.account(token.access_token, this.http)
    } catch (error) {
      // Nothing was stored, so don't leave an orphaned grant on the user's account.
      await this.revoke(grant.connector.id, token.refresh_token)
      throw error
    }
    const now = this.now()
    this.store.putConnector({
      id: grant.connector.id,
      account,
      scopes,
      secret: seal(this.key, token.refresh_token, grant.connector.id),
      status: 'connected',
      connectedAt: now,
    })
    this.cache.set(grant.connector.id, { accessToken: token.access_token, expiresAt: now + token.expires_in * 1000 })
    this.log(`connector ${grant.connector.id} connected${missing.length ? ` without ${missing.join(', ')}` : ''}`)
    return { name: grant.connector.name, account }
  }

  /** Revokes the grant at the provider (best effort) and forgets it. */
  async disconnect(id: string): Promise<boolean> {
    this.entry(id)
    const row = this.store.getConnector(id)
    this.cache.delete(id)
    if (!row) return false
    let refreshToken: string | undefined
    try {
      refreshToken = unseal(this.key, row.secret, id)
    } catch (error) {
      this.log(`connector ${id}: stored grant unreadable, not revoked: ${(error as Error).message}`)
    }
    if (refreshToken) await this.revoke(id, refreshToken)
    this.store.deleteConnector(id)
    this.log(`connector ${id} disconnected`)
    return true
  }

  /** Connectors the agent may use now, with the user's policy for each of their tools. */
  connected(): Array<{ id: string; account?: string; scopes: string[]; tools: Record<string, ToolPolicy>; watch?: MailWatch }> {
    return CATALOG.flatMap(entry => {
      const row = this.store.getConnector(entry.id)
      if (row?.status !== 'connected') return []
      const tools = Object.fromEntries(this.tools(entry).map(t => [t.name, t.policy]))
      return [{ id: entry.id, ...(row.account ? { account: row.account } : {}), scopes: row.scopes, tools, ...(entry.watch ? { watch: this.watchOf(entry.id) } : {}) }]
    })
  }

  /** A short-lived access token for the agent, refreshed when the cached one is about to expire. */
  accessToken(id: string): Promise<AgentToken> {
    this.entry(id)
    const row = this.store.getConnector(id)
    if (!row) throw new ConnectorError('not_connected', `${id} is not connected`)
    if (row.status !== 'connected') throw new ConnectorError('reauth_required', `${id} needs to be connected again`)
    const cached = this.cache.get(id)
    if (cached && cached.expiresAt - this.now() > TOKEN_MARGIN_MS) {
      return Promise.resolve({ ...cached, account: row.account ?? '', scopes: row.scopes })
    }
    let refresh = this.refreshing.get(id)
    if (!refresh) {
      refresh = this.refresh(id, row.secret, row.account ?? '', row.scopes).finally(() => this.refreshing.delete(id))
      this.refreshing.set(id, refresh)
    }
    return refresh
  }

  private async refresh(id: string, secret: string, account: string, scopes: string[]): Promise<AgentToken> {
    let token: TokenResponse
    try {
      token = await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: unseal(this.key, secret, id) })
    } catch (error) {
      if (error instanceof ConnectorError && error.message.startsWith('invalid_grant')) {
        this.store.setConnectorStatus(id, 'expired')
        this.cache.delete(id)
        this.log(`connector ${id}: the grant no longer works; marked expired`)
        throw new ConnectorError('reauth_required', `${id} needs to be connected again`)
      }
      throw error
    }
    const cached = { accessToken: token.access_token, expiresAt: this.now() + token.expires_in * 1000 }
    this.cache.set(id, cached)
    return { ...cached, account, scopes }
  }

  /** Best-effort revocation at the provider; failures are logged, never thrown. */
  private async revoke(id: string, refreshToken: string): Promise<void> {
    try {
      const res = await this.http(this.endpoints.revoke, { method: 'POST', body: new URLSearchParams({ token: refreshToken }), signal: AbortSignal.timeout(15_000) })
      if (!res.ok && res.status !== 400) this.log(`connector ${id}: revoke answered HTTP ${res.status}`)
    } catch (error) {
      this.log(`connector ${id}: revoke failed: ${(error as Error).message}`)
    }
  }

  private async tokenRequest(params: Record<string, string>): Promise<TokenResponse> {
    const client = this.client()
    const body = new URLSearchParams({ ...params, client_id: client.clientId, client_secret: client.clientSecret })
    let res: Response
    try {
      res = await this.http(this.endpoints.token, { method: 'POST', body, signal: AbortSignal.timeout(15_000) })
    } catch (error) {
      throw new ConnectorError('upstream', `Google token endpoint unreachable: ${(error as Error).message}`)
    }
    const json = (await res.json().catch(() => ({}))) as Partial<TokenResponse> & { error?: string; error_description?: string }
    if (!res.ok || !json.access_token) {
      // The message starts with Google's error code; `refresh` matches on invalid_grant.
      throw new ConnectorError('upstream', `${json.error ?? `HTTP ${res.status}`}${json.error_description ? `: ${json.error_description}` : ''}`)
    }
    return { access_token: json.access_token, expires_in: Number(json.expires_in ?? 3600), ...(json.refresh_token ? { refresh_token: json.refresh_token } : {}), ...(json.scope ? { scope: json.scope } : {}) }
  }

  private entry(id: string): CatalogEntry {
    const entry = CATALOG.find(e => e.id === id)
    if (!entry) throw new ConnectorError('unknown', `no connector "${id}"`)
    return entry
  }

  private client(): OAuthClient {
    const client = this.google
    if (!client) throw new ConnectorError('unavailable', '还没有导入 Google OAuth 客户端。')
    return client
  }
}

const clip = (value: unknown, max: number): string | undefined => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined)

/** One alert from the agent, or undefined when it lacks what a row needs. */
function parseMailAlert(raw: unknown): MailAlert | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const a = raw as Record<string, unknown>
  const messageId = clip(a.messageId, 100)
  const subject = clip(a.subject, 300) ?? '(无主题)'
  const from = clip(a.from, 300)
  const summary = clip(a.summary, 600)
  if (!messageId || !from || !summary) return undefined
  const threadId = clip(a.threadId, 100)
  const why = clip(a.why, 200)
  const deadline = clip(a.deadline, 60)
  const receivedAt = typeof a.receivedAt === 'number' && Number.isFinite(a.receivedAt) ? a.receivedAt : undefined
  const triage = a.triage === 'reply' || a.triage === 'action' ? a.triage : undefined
  const items = (Array.isArray(a.items) ? a.items : []).map(parseMailItem).filter((i): i is MailItem => i !== undefined).slice(0, MAIL_ITEMS_LIMIT)
  return {
    messageId,
    from,
    subject,
    summary,
    ...(threadId ? { threadId } : {}),
    ...(receivedAt ? { receivedAt } : {}),
    ...(why ? { why } : {}),
    ...(deadline ? { deadline } : {}),
    ...(triage ? { triage } : {}),
    ...(items.length ? { items } : {}),
  }
}

/** One dated item of an alert, or undefined when its kind, title or date is missing. */
function parseMailItem(raw: unknown): MailItem | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const i = raw as Record<string, unknown>
  const kind = MAIL_ITEM_KINDS.find(k => k === i.kind)
  const title = clip(i.title, 200)
  const date = typeof i.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(i.date) ? i.date : undefined
  if (!kind || !title || !date) return undefined
  const time = typeof i.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(i.time) ? i.time : undefined
  const amount = clip(i.amount, 60)
  const quote = clip(i.quote, 300)
  const remindAt = typeof i.remindAt === 'number' && Number.isFinite(i.remindAt) ? i.remindAt : undefined
  const rule = clip(i.rule, 60)
  const clashes = (Array.isArray(i.clashes) ? i.clashes : []).map(c => clip(c, 200)).filter((c): c is string => c !== undefined).slice(0, 5)
  return {
    kind,
    title,
    date,
    ...(time ? { time } : {}),
    ...(amount ? { amount } : {}),
    ...(quote ? { quote } : {}),
    ...(remindAt ? { remindAt } : {}),
    ...(rule ? { rule } : {}),
    ...(clashes.length ? { clashes } : {}),
  }
}

interface TokenResponse {
  access_token: string
  expires_in: number
  refresh_token?: string
  scope?: string
}

/** HTTP status for each error code, shared by the client and agent entries. */
export const CONNECTOR_ERROR_STATUS: Record<ConnectorErrorCode, number> = {
  unknown: 404,
  invalid: 400,
  unavailable: 409,
  bad_state: 400,
  denied: 400,
  not_connected: 409,
  reauth_required: 409,
  upstream: 502,
}
