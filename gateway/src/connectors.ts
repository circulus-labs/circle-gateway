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
  type ConnectorProvider,
  type ConnectorTokenHelp,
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
  provider: ConnectorProvider
  /** `oauth`: Google's consent flow with the user's own OAuth app. `token`: a personal token the user pastes. */
  auth: 'oauth' | 'token'
  tokenHelp?: ConnectorTokenHelp
  /** Scopes a new grant asks for; a stored grant missing any of them is `outdated`. Token connectors have none. */
  scopes: string[]
  tools: CatalogTool[]
  /** The agent can watch it for new mail on its own (MailWatch). */
  watch?: boolean
  /** Finds the account a fresh grant or token acts as (shown to the user, given to the agent). */
  account(accessToken: string, http: Http, api: ProviderApis): Promise<string>
}

type Http = (url: string, init?: RequestInit) => Promise<Response>

/** API origins of the token providers (tests point them at a fake). */
export interface ProviderApis {
  github: string
  notion: string
  huggingface: string
}
export const PROVIDER_APIS: ProviderApis = {
  github: 'https://api.github.com',
  notion: 'https://api.notion.com',
  huggingface: 'https://huggingface.co',
}
/** Notion's API needs a version header; the plugin uses the same one. */
export const NOTION_VERSION = '2022-06-28'

/** Asks a token provider who the token belongs to; a refused token is the user's to fix. */
async function whoAmI(http: Http, url: string, headers: Record<string, string>, provider: string, pick: (body: any) => unknown): Promise<string> {
  let res: Response
  try {
    res = await http(url, { headers, signal: AbortSignal.timeout(15_000) })
  } catch (error) {
    throw new ConnectorError('upstream', `连不上 ${provider}：${(error as Error).message}`)
  }
  const body = (await res.json().catch(() => ({}))) as any
  if (res.status === 401 || res.status === 403) throw new ConnectorError('invalid', `${provider} 不认这个 token（HTTP ${res.status}）。检查有没有复制完整、是否已过期或被撤销。`)
  const account = pick(body)
  if (!res.ok || typeof account !== 'string' || !account) throw new ConnectorError('upstream', `${provider}：${body?.message ?? body?.error ?? `HTTP ${res.status}`}`)
  return account
}

export const CATALOG: readonly CatalogEntry[] = [
  {
    id: 'gmail',
    name: 'Gmail',
    description: '搜索、阅读和整理你的邮件，帮你写草稿和回信',
    provider: 'google',
    auth: 'oauth',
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
  {
    id: 'github',
    name: 'GitHub',
    description: '看你最近的提交、PR、issue 和通知，读仓库里的代码，查依赖的安全提醒；经你同意可以开 issue、写评论',
    provider: 'github',
    auth: 'token',
    tokenHelp: {
      url: 'https://github.com/settings/personal-access-tokens/new',
      steps: [
        '在 GitHub 打开 Settings → Developer settings → Personal access tokens，新建一个 token（fine-grained 或 classic 都行）',
        '选要让 Circle 看的仓库；权限给 Contents、Issues、Pull requests、Metadata 的读取，想让 Circle 开 issue、写评论再给 Issues 的写入；要看安全提醒加 Dependabot alerts 的读取',
        '想让 Circle 看你的通知，用 classic token 并勾选 notifications、repo',
        '复制生成的 token，粘贴到这里',
      ],
      placeholder: 'github_pat_… 或 ghp_…',
    },
    scopes: [],
    tools: [
      { name: 'github_activity', title: '最近动态', description: '你最近的推送、PR、issue 和评论', access: 'read', defaultPolicy: 'allow' },
      { name: 'github_notifications', title: '查看通知', description: '未读的 GitHub 通知：被提到、请你审查、CI 失败等', access: 'read', defaultPolicy: 'allow' },
      { name: 'github_search', title: '搜索', description: '搜仓库、issue 和 PR、代码', access: 'read', defaultPolicy: 'allow' },
      { name: 'github_repo', title: '查看仓库', description: '仓库概况、最近的提交和 CI 状态', access: 'read', defaultPolicy: 'allow' },
      { name: 'github_read_file', title: '读文件', description: '读仓库里的文件或列出目录', access: 'read', defaultPolicy: 'allow' },
      { name: 'github_issues', title: '查看 issue 和 PR', description: '列出仓库的、或和你有关的 issue 和 PR，打开一条看讨论', access: 'read', defaultPolicy: 'allow' },
      { name: 'github_security_alerts', title: '安全提醒', description: '仓库里 Dependabot 和代码扫描发现的漏洞', access: 'read', defaultPolicy: 'allow' },
      { name: 'github_create_issue', title: '开 issue', description: '用你的账号在仓库里开一个 issue', access: 'write', defaultPolicy: 'ask' },
      { name: 'github_comment', title: '写评论', description: '用你的账号在 issue 或 PR 下评论', access: 'write', defaultPolicy: 'ask' },
    ],
    account: (token, http, api) =>
      whoAmI(http, `${api.github}/user`, { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'Circle', 'x-github-api-version': '2022-11-28' }, 'GitHub', body => body?.login),
  },
  {
    id: 'notion',
    name: 'Notion',
    description: '搜索和阅读你的 Notion 页面和数据库；经你同意可以新建页面、追加或修改内容',
    provider: 'notion',
    auth: 'token',
    tokenHelp: {
      url: 'https://www.notion.so/profile/integrations',
      steps: [
        '在 Notion 打开 设置 → 集成（Integrations），新建一个「内部集成」（Internal integration），名字随意，比如 Circle',
        '能力里勾选「读取内容」；想让 Circle 帮你记笔记，再勾选「插入内容」和「更新内容」',
        '在「访问权限」里选要让 Circle 看的页面（或在页面右上角 ··· → 连接 里加上这个集成）',
        '复制「内部集成密钥」（Internal Integration Secret），粘贴到这里',
      ],
      placeholder: 'ntn_… 或 secret_…',
    },
    scopes: [],
    tools: [
      { name: 'notion_search', title: '搜索', description: '按标题找页面和数据库', access: 'read', defaultPolicy: 'allow' },
      { name: 'notion_read_page', title: '读页面', description: '读一个页面的内容', access: 'read', defaultPolicy: 'allow' },
      { name: 'notion_query_database', title: '查数据库', description: '列出数据库里的条目，可以筛选和排序', access: 'read', defaultPolicy: 'allow' },
      { name: 'notion_create_page', title: '新建页面', description: '在一个页面或数据库下新建页面', access: 'write', defaultPolicy: 'ask' },
      { name: 'notion_append', title: '追加内容', description: '在页面末尾追加内容', access: 'write', defaultPolicy: 'ask' },
      { name: 'notion_edit_page', title: '修改页面', description: '把页面里的某段内容改成新的', access: 'write', defaultPolicy: 'ask' },
    ],
    account: (token, http, api) =>
      whoAmI(http, `${api.notion}/v1/users/me`, { authorization: `Bearer ${token}`, 'notion-version': NOTION_VERSION }, 'Notion', body => body?.bot?.workspace_name ?? body?.name),
  },
  {
    id: 'huggingface',
    name: 'Hugging Face',
    description: '搜模型、数据集和 Space，看你自己的仓库，读模型卡和文件',
    provider: 'huggingface',
    auth: 'token',
    tokenHelp: {
      url: 'https://huggingface.co/settings/tokens',
      steps: ['在 Hugging Face 打开 Settings → Access Tokens，新建一个 token，类型选 Read', '复制 token，粘贴到这里'],
      placeholder: 'hf_…',
    },
    scopes: [],
    tools: [
      { name: 'hf_search', title: '搜索', description: '搜模型、数据集和 Space', access: 'read', defaultPolicy: 'allow' },
      { name: 'hf_repo', title: '查看仓库', description: '模型、数据集或 Space 的概况和文件列表', access: 'read', defaultPolicy: 'allow' },
      { name: 'hf_read_file', title: '读文件', description: '读仓库里的文件，比如模型卡 README.md、config.json', access: 'read', defaultPolicy: 'allow' },
      { name: 'hf_my_repos', title: '我的仓库', description: '你（和你的组织）的模型、数据集和 Space，最近更新的在前', access: 'read', defaultPolicy: 'allow' },
    ],
    account: (token, http, api) => whoAmI(http, `${api.huggingface}/api/whoami-v2`, { authorization: `Bearer ${token}` }, 'Hugging Face', body => body?.name),
  },
]

/** Longest token accepted from the paste box. */
const TOKEN_MAX = 500
/** How long the agent may keep a personal token in memory before asking again. */
const PERSONAL_TOKEN_TTL_MS = 60 * 60_000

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
  /** Token providers' API origins (tests). */
  apis?: Partial<ProviderApis>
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
  private readonly apis: ProviderApis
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
    this.apis = { ...PROVIDER_APIS, ...options.apis }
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
    const oauth = entry.auth === 'oauth'
    const outdated = oauth && row?.status === 'connected' && entry.scopes.some(scope => !row.scopes.includes(scope))
    return {
      id: entry.id,
      name: entry.name,
      description: entry.description,
      provider: entry.provider,
      auth: entry.auth,
      ...(entry.tokenHelp ? { tokenHelp: entry.tokenHelp } : {}),
      available: oauth ? this.google !== undefined : true,
      ...(oauth && this.google ? { oauthClient: this.clientInfo() } : {}),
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

  /**
   * Connects a `token` connector with a personal token the user made at the provider: asks the
   * provider whose it is, then keeps it sealed like a refresh token. Answers the connector's info.
   */
  async setToken(id: string, body: unknown): Promise<ConnectorInfo> {
    const entry = this.entry(id)
    if (entry.auth !== 'token') throw new ConnectorError('invalid', `${entry.name} 不用 token 连接，请走授权页面。`)
    const raw = body && typeof body === 'object' ? (body as { token?: unknown }).token : undefined
    const token = typeof raw === 'string' ? raw.trim() : ''
    if (!token || token.length > TOKEN_MAX || /\s/.test(token)) throw new ConnectorError('invalid', '把完整的 token 粘贴进来（不含空格和换行）。')
    const account = await entry.account(token, this.http, this.apis)
    const now = this.now()
    this.store.putConnector({ id, account, scopes: ['token'], secret: seal(this.key, token, id), status: 'connected', connectedAt: now })
    this.cache.delete(id)
    this.log(`connector ${id} connected with a personal token`)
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
    if (connector.auth !== 'oauth') throw new ConnectorError('invalid', `${connector.name} 用 token 连接：在设置里粘贴你在 ${connector.name} 生成的 token。`)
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
      account = await grant.connector.account(token.access_token, this.http, this.apis)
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
    // A personal token is the user's to revoke at the provider; Google grants are revoked here.
    if (refreshToken && this.entry(id).auth === 'oauth') await this.revoke(id, refreshToken)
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
    if (this.entry(id).auth === 'token') {
      let token: string
      try {
        token = unseal(this.key, row.secret, id)
      } catch {
        throw new ConnectorError('reauth_required', `${id} needs to be connected again`)
      }
      return Promise.resolve({ accessToken: token, expiresAt: this.now() + PERSONAL_TOKEN_TTL_MS, account: row.account ?? '', scopes: row.scopes })
    }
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
  const triage = a.triage === 'action' ? a.triage : undefined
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
