// Limits for a relay anyone may use: counts per address or agent over a window, and bandwidth.

export class WindowLimit {
  private readonly hits = new Map<string, number[]>()

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  allow(key: string, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter(t => t > now - this.windowMs)
    const ok = recent.length < this.max
    if (ok) recent.push(now)
    this.hits.set(key, recent)
    return ok
  }

  /** Forgets keys with nothing recent, so addresses seen once do not pile up. */
  prune(now = Date.now()): void {
    for (const [key, times] of this.hits) if (!times.some(t => t > now - this.windowMs)) this.hits.delete(key)
  }
}

/** Bytes per second with a burst. `take` says how long the sender has to wait before its next frame. */
export class Bandwidth {
  private level: number
  private at = Date.now()

  constructor(
    private readonly rate: number,
    private readonly burst: number,
  ) {
    this.level = burst
  }

  take(bytes: number, now = Date.now()): number {
    this.level = Math.min(this.burst, this.level + ((now - this.at) / 1000) * this.rate) - bytes
    this.at = now
    return this.level >= 0 ? 0 : Math.ceil((-this.level / this.rate) * 1000)
  }
}

/** An address as one client: IPv6 users hold a whole /64, so that counts as one. */
export function clientKey(address: string): string {
  const a = address.replace(/^::ffff:/i, '')
  if (!a.includes(':')) return a
  const [head = '', tail] = a.split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
  return `${groups.slice(0, 4).map(g => parseInt(g || '0', 16).toString(16)).join(':')}::/64`
}
