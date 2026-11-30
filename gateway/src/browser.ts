// The home server's side of browserd (circle-agent/browserd): its admin socket, which only the
// home server's system user can open. Credentials are managed and the browser watched through
// it; the values pass through here on their way in and are never logged or kept.
import { connect, type Socket } from 'node:net'

export class BrowserdError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message)
    this.name = 'BrowserdError'
  }
}

export class BrowserdAdmin {
  constructor(private readonly socketPath: string) {}

  call<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    return new Promise((resolve, reject) => {
      const socket = connect(this.socketPath)
      let buffer = ''
      const timer = setTimeout(() => finish(new BrowserdError('browserd did not answer', 'timeout')), timeoutMs)
      const finish = (error?: Error, value?: T) => {
        clearTimeout(timer)
        socket.destroy()
        if (error) reject(error)
        else resolve(value as T)
      }
      socket.setEncoding('utf8')
      socket.on('error', error => finish(new BrowserdError(`browserd is not available (${(error as NodeJS.ErrnoException).code ?? error.message})`, 'unavailable')))
      socket.on('data', chunk => {
        buffer += chunk
        const newline = buffer.indexOf('\n')
        if (newline < 0) return
        const message = JSON.parse(buffer.slice(0, newline)) as { result?: T; error?: { code: string; message: string } }
        if (message.error) finish(new BrowserdError(message.error.message, message.error.code))
        else finish(undefined, message.result)
      })
      socket.on('connect', () => socket.write(`${JSON.stringify({ id: 1, method, params })}\n`))
    })
  }

  /** Streams the live view's events ({ event: 'frame' | 'idle', ... }) until the returned function is called. */
  subscribe(onEvent: (event: Record<string, unknown>) => void, onEnd: () => void): () => void {
    const socket: Socket = connect(this.socketPath)
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('error', () => {})
    socket.on('close', onEnd)
    socket.on('connect', () => socket.write(`${JSON.stringify({ id: 1, method: 'view.subscribe' })}\n`))
    socket.on('data', chunk => {
      buffer += chunk
      let newline
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        try {
          const message = JSON.parse(line) as Record<string, unknown>
          if (typeof message.event === 'string') onEvent(message)
        } catch {
          // ignore a broken line
        }
      }
    })
    return () => socket.destroy()
  }
}
