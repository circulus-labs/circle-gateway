// The 动态 feed: items the agent picked for the user (circle-plugins' @circle/dsh-feeds), kept here
// so every device can browse, like and hide them while the agent is away. The agent posts items
// through the agent entry, on its own timer or whenever it comes across something worth showing,
// and reports how its feed work is going (refreshing, last error, when it last updated the user's
// profile). A device's "refresh" is only a request: the plugin polls the state and picks it up.
import {
  FEED_POST_LIMIT,
  parseFeedItemInput,
  type AgentFeedState,
  type FeedItem,
  type FeedItemInput,
  type FeedPatch,
  type FeedState,
  type FeedStatePatch,
} from '@circle/protocol'
import type { Store } from './store.js'

/** Items kept; older ones go (liked ones stay). */
export const FEED_KEEP = 500
/** A refresh the agent started this long ago without finishing is over (the agent restarted mid-way). */
const REFRESH_STALE_MS = 10 * 60_000
const STATE_KEY = 'feeds.state'
/** Set once the welcome notes were offered (they are not offered again, even if the user hides them all). */
const WELCOMED_KEY = 'feeds.welcomed'

/**
 * What a new feed starts with, before the agent knows the user well enough to pick news: a few
 * notes on Circle and on 动态, newest (shown first) at the top.
 */
export const WELCOME_ITEMS: FeedItemInput[] = [
  {
    kind: 'note',
    title: '你好，这里是 Circle',
    summary:
      'Circle 是只属于你的 agent，跑在你自己的服务器上：能聊天、上网查资料、读写文件，连上邮箱和日历后还能替你留意重要的事。电脑和手机上是同一个它，接着同一段对话。',
    source: 'Circle',
    topic: '认识 Circle',
  },
  {
    kind: 'note',
    title: '动态里会有什么',
    summary:
      'Circle 会从你们的对话里了解你关注的话题，每隔几个小时挑几条值得看的新闻放在这里，附上摘要和推荐理由。定时任务的结果、邮件里的重要日期，也会出现在这里。',
    source: 'Circle',
    topic: '动态',
  },
  {
    kind: 'note',
    title: '让动态更懂你',
    summary:
      '喜欢的点 ♥，以后多推类似的；不想看的点 ×，以后少推；点「讨论」把这条带进对话。想换关注点就直接告诉 Circle，比如「我最近关注新加坡租房」，或者改工作区里的 USER.md。',
    source: 'Circle',
    topic: '动态',
  },
  {
    kind: 'note',
    title: '把事情交给 Circle',
    summary:
      '说「每天早上 8 点帮我看看新邮件」，Circle 会把它设成定时任务，到点在后台自己去做，做完回来告诉你。你自己要做的事记在「目标」里，到时间它会提醒你。',
    source: 'Circle',
    topic: '定时任务和目标',
  },
]

interface StoredState {
  refreshingSince?: number
  lastRefreshAt?: number
  refreshRequestedAt?: number
  lastError?: { code: string; message: string; at: number }
  profiledAt?: number
}

export class FeedError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

export class Feeds {
  constructor(
    private readonly store: Store,
    /** Devices refetch on this. */
    private readonly changed: () => void,
    private readonly now: () => number = Date.now,
  ) {}

  /** Puts the welcome notes in a feed that never had anything; once per server. */
  welcome(items: FeedItemInput[] = WELCOME_ITEMS): void {
    if (this.store.getMeta(WELCOMED_KEY) !== undefined) return
    this.store.setMeta(WELCOMED_KEY, String(this.now()))
    if (this.store.recentFeedItems(1).length > 0) return
    const base = this.now()
    for (const [i, input] of items.entries()) this.store.addFeedItem(input, base - i)
  }

  state(): FeedState {
    const s = this.read()
    const refreshing = s.refreshingSince !== undefined && this.now() - s.refreshingSince < REFRESH_STALE_MS
    return {
      refreshing,
      ...(s.lastRefreshAt !== undefined ? { lastRefreshAt: s.lastRefreshAt } : {}),
      ...(s.refreshRequestedAt !== undefined ? { refreshRequestedAt: s.refreshRequestedAt } : {}),
      ...(s.lastError ? { lastError: s.lastError } : {}),
      ...(s.profiledAt !== undefined ? { profiledAt: s.profiledAt } : {}),
    }
  }

  /** The state for the agent, with the route of the model the user picked. */
  agentState(model: AgentFeedState['model']): AgentFeedState {
    return { ...this.state(), model }
  }

  list(limit: number, before?: number): { items: FeedItem[]; more: boolean } {
    return this.store.listFeedItems(limit, before)
  }

  patch(id: string, patch: FeedPatch): FeedItem {
    const item = this.store.patchFeedItem(id, patch)
    if (!item) throw new FeedError(404, 'not_found', `no feed item ${id}`)
    // Opening is a signal for the agent, not something other devices need to redraw for.
    if (patch.liked !== undefined || patch.hidden !== undefined) this.changed()
    return item
  }

  /** A device asks for new items. */
  requestRefresh(): FeedState {
    const s = this.read()
    s.refreshRequestedAt = this.now()
    this.write(s)
    this.changed()
    return this.state()
  }

  /** The agent's items; existing links are answered, not repeated. */
  post(body: unknown): { items: FeedItem[]; created: number } {
    const raw = (body as { items?: unknown } | null)?.items
    if (!Array.isArray(raw) || raw.length === 0) throw new FeedError(400, 'invalid', 'items must be a non-empty list')
    if (raw.length > FEED_POST_LIMIT) throw new FeedError(400, 'invalid', `post up to ${FEED_POST_LIMIT} items at a time`)
    const inputs: FeedItemInput[] = []
    for (const [i, value] of raw.entries()) {
      const input = parseFeedItemInput(value)
      if ('error' in input) throw new FeedError(400, 'invalid', `item ${i + 1}: ${input.error}`)
      inputs.push(input)
    }
    const items: FeedItem[] = []
    let created = 0
    // Later items in a batch get older times, so the first one the agent posts shows first.
    const base = this.now()
    for (const [i, input] of inputs.entries()) {
      const result = this.store.addFeedItem(input, base - i)
      items.push(result.item)
      if (result.created) created += 1
    }
    if (created > 0) {
      this.store.pruneFeed(FEED_KEEP)
      this.changed()
    }
    return { items, created }
  }

  putImage(id: string, data: Uint8Array, mimeType: string, size?: { width: number; height: number }): FeedItem {
    if (!this.store.putFeedImage(id, data, mimeType, size)) throw new FeedError(404, 'not_found', `no feed item ${id}`)
    this.changed()
    return this.store.getFeedItem(id)!
  }

  image(id: string): { data: Uint8Array; mimeType: string } | undefined {
    return this.store.feedImage(id)
  }

  /** The agent reports its feed work. A finished refresh answers the requests made before it started. */
  report(patch: FeedStatePatch): FeedState {
    const s = this.read()
    const now = this.now()
    if (patch.refreshing === true) s.refreshingSince = now
    if (patch.refreshing === false) {
      // Requests made while it ran are still open; earlier ones are answered.
      if (s.refreshRequestedAt !== undefined && s.refreshingSince !== undefined && s.refreshRequestedAt <= s.refreshingSince) delete s.refreshRequestedAt
      delete s.refreshingSince
    }
    if (patch.lastRefreshAt !== undefined) s.lastRefreshAt = patch.lastRefreshAt
    if (patch.lastError === null) delete s.lastError
    else if (patch.lastError) s.lastError = { code: patch.lastError.code.slice(0, 40), message: patch.lastError.message.slice(0, 500), at: now }
    if (patch.profiledAt !== undefined) s.profiledAt = patch.profiledAt
    this.write(s)
    this.changed()
    return this.state()
  }

  private read(): StoredState {
    try {
      return JSON.parse(this.store.getMeta(STATE_KEY) ?? '{}') as StoredState
    } catch {
      return {}
    }
  }

  private write(state: StoredState): void {
    this.store.setMeta(STATE_KEY, JSON.stringify(state))
  }
}

/** Validates the agent's state report. */
export function parseFeedStatePatch(value: unknown): FeedStatePatch | { error: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { error: 'send a JSON object' }
  const v = value as Record<string, unknown>
  const patch: FeedStatePatch = {}
  if (v.refreshing !== undefined) {
    if (typeof v.refreshing !== 'boolean') return { error: 'refreshing must be true or false' }
    patch.refreshing = v.refreshing
  }
  for (const key of ['lastRefreshAt', 'profiledAt'] as const) {
    if (v[key] === undefined) continue
    if (!Number.isSafeInteger(v[key]) || (v[key] as number) <= 0) return { error: `${key} must be epoch milliseconds` }
    patch[key] = v[key] as number
  }
  if (v.lastError !== undefined) {
    const e = v.lastError as { code?: unknown; message?: unknown } | null
    if (e !== null && (typeof e?.code !== 'string' || typeof e.message !== 'string')) return { error: 'lastError must be { code, message } or null' }
    patch.lastError = e === null ? null : { code: e.code as string, message: e.message as string }
  }
  return patch
}
