// The gateway's side of one agent connection. The agent container dials in, but on the
// JSON-RPC level the gateway is the client: it sends `initialize`, `session/*` and answers
// the runtime's requests (`user-question/ask`, `approval/request`). Speaks dsh's SDK
// protocol plus agent-host's `circle/*` additions, unchanged.
import type { WebSocket } from 'ws'

export type JsonRpcId = string | number

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message)
  }
}

/** Error codes agent-host produces (see circle-agent docs/architecture.md). */
export const AgentHostErrors = {
  runtimeUnavailable: -32001,
  alreadyInitialized: -32002,
} as const

/** Close codes shared with agent-host. */
export const AgentCloseCodes = {
  replaced: 4000,
  unauthorized: 4001,
} as const

export interface AgentLinkHandlers {
  connected(): void
  disconnected(): void
  notification(method: string, params: any): void
  request(id: JsonRpcId, method: string, params: any): void
}

interface Pending {
  resolve: (value: any) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout | undefined
}

export class AgentLink {
  private ws: WebSocket | undefined
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private keepalive: NodeJS.Timeout | undefined

  constructor(
    private readonly handlers: AgentLinkHandlers,
    private readonly options: { keepaliveMs: number; log: (line: string) => void },
  ) {}

  get connected(): boolean {
    return this.ws !== undefined && this.ws.readyState === this.ws.OPEN
  }

  /** Takes over a new agent connection; an older one for the same agent is closed with 4000. */
  attach(ws: WebSocket): void {
    const previous = this.ws
    if (previous) {
      this.detach(previous)
      previous.close(AgentCloseCodes.replaced, 'replaced by a newer agent connection')
    }
    this.ws = ws
    let alive = true
    ws.on('pong', () => {
      alive = true
    })
    if (this.options.keepaliveMs > 0) {
      this.keepalive = setInterval(() => {
        if (!alive) return ws.terminate()
        alive = false
        ws.ping()
      }, this.options.keepaliveMs)
      this.keepalive.unref()
    }
    ws.on('message', (data, isBinary) => {
      if (isBinary || this.ws !== ws) return
      this.onFrame(data.toString())
    })
    ws.on('close', () => {
      if (this.ws !== ws) return
      this.detach(ws)
      this.handlers.disconnected()
    })
    ws.on('error', error => this.options.log(`agent connection error: ${error.message}`))
    this.handlers.connected()
  }

  close(code: number, reason: string): void {
    const ws = this.ws
    if (!ws) return
    this.detach(ws)
    ws.close(code, reason)
  }

  /** Sends a request to the runtime. Rejects with RpcError on an error response or a lost connection. */
  request<T = any>(method: string, params?: unknown, timeoutMs = 0): Promise<T> {
    const ws = this.ws
    if (!ws || ws.readyState !== ws.OPEN) return Promise.reject(new RpcError(AgentHostErrors.runtimeUnavailable, 'agent is not connected'))
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id)
        reject(new RpcError(-32000, `${method} timed out after ${timeoutMs} ms`))
      }, timeoutMs) : undefined
      this.pending.set(id, { resolve, reject, timer })
      ws.send(JSON.stringify(params === undefined ? { jsonrpc: '2.0', id, method } : { jsonrpc: '2.0', id, method, params }))
    })
  }

  /** Answers a request the runtime sent. Returns false when there is no connection to send it on. */
  respond(id: JsonRpcId, result: unknown): boolean {
    const ws = this.ws
    if (!ws || ws.readyState !== ws.OPEN) return false
    ws.send(JSON.stringify({ jsonrpc: '2.0', id, result }))
    return true
  }

  respondError(id: JsonRpcId, code: number, message: string): boolean {
    const ws = this.ws
    if (!ws || ws.readyState !== ws.OPEN) return false
    ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }))
    return true
  }

  private detach(ws: WebSocket): void {
    if (this.ws !== ws) return
    this.ws = undefined
    if (this.keepalive) clearInterval(this.keepalive)
    this.keepalive = undefined
    for (const [id, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer)
      pending.reject(new RpcError(AgentHostErrors.runtimeUnavailable, 'agent disconnected'))
      this.pending.delete(id)
    }
  }

  private onFrame(text: string): void {
    let frame: any
    try {
      frame = JSON.parse(text)
    } catch {
      this.options.log('agent sent a non-JSON frame, dropped')
      return
    }
    if (typeof frame !== 'object' || frame === null) return
    const hasId = typeof frame.id === 'string' || typeof frame.id === 'number'
    if (typeof frame.method === 'string') {
      if (hasId) this.handlers.request(frame.id, frame.method, frame.params)
      else this.handlers.notification(frame.method, frame.params)
      return
    }
    if (typeof frame.id !== 'number') return
    const pending = this.pending.get(frame.id)
    if (!pending) return
    this.pending.delete(frame.id)
    if (pending.timer) clearTimeout(pending.timer)
    if (frame.error) pending.reject(new RpcError(frame.error.code ?? -32603, frame.error.message ?? 'error', frame.error.data))
    else pending.resolve(frame.result)
  }
}
