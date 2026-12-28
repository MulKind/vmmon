import http from 'http'
import type net from 'net'
import type { Duplex } from 'stream'

export class AgentHttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export type AgentStreamOpener = (opts: {
  timeoutMs: number
  signal: AbortSignal
}) => Promise<{ stream: Duplex; release?: () => void }>

const MAX_AGENT_RESPONSE_BYTES = 16 * 1024 * 1024

function isRecycledSocketError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: string; message?: string }
  const code = String(e.code || '')
  const msg = String(e.message || '').toLowerCase()
  return (
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    msg.includes('socket hang up') ||
    msg.includes('econnreset')
  )
}

/**
 * Minimal JSON client for the VMMon agent.
 * B1: Supports connecting directly over SSH/exec-relay Duplex streams via custom `createConnection`,
 * preserving structured error codes (such as `RELAY_SLOT_EXHAUSTED`) end-to-end without losing them
 * across a local loopback TCP listener, while keeping HTTP/1.1 Keep-Alive pooling (`maxSockets: 2`).
 */
export class AgentClient {
  private agent: http.Agent
  private actionAgent: http.Agent
  private port: number
  private token: string
  private streamOpener: AgentStreamOpener | null
  private destroyed = false
  private activeReleases = new Set<() => void>()

  constructor(target: number | AgentStreamOpener, token: string, portHint = 9527) {
    this.token = token
    if (typeof target === 'function') {
      this.streamOpener = target
      this.port = portHint
    } else {
      this.streamOpener = null
      this.port = target
    }

    this.agent = new http.Agent({
      keepAlive: true,
      maxSockets: 2,
      keepAliveMsecs: 15_000
    })

    // D3: Keep POST actions off the GET polling pool; maxSockets=1 preserves exec-relay slots
    this.actionAgent = new http.Agent({
      keepAlive: false,
      maxSockets: 1
    })

    if (this.streamOpener) {
      this.attachStreamOpener(this.agent, this.streamOpener)
      this.attachStreamOpener(this.actionAgent, this.streamOpener)
    }
  }

  private attachStreamOpener(targetAgent: http.Agent, opener: AgentStreamOpener): void {
    ;(targetAgent as unknown as { createConnection: unknown }).createConnection = (
      options: { _deadlineMs?: number; _abortSignal?: AbortSignal },
      cb: (err: Error | null, sock?: net.Socket) => void
    ): void => {
      if (this.destroyed) {
        cb(new Error('AgentClient 已销毁'))
        return
      }
      const remaining = options._deadlineMs ? Math.max(250, options._deadlineMs - Date.now()) : 8000
      const controller = new AbortController()
      const externalSignal = options._abortSignal
      const onExternalAbort = (): void => controller.abort()
      if (externalSignal) {
        if (externalSignal.aborted) {
          cb(Object.assign(new Error('请求已取消'), { code: 'RELAY_SLOT_EXHAUSTED' }))
          return
        }
        externalSignal.addEventListener('abort', onExternalAbort, { once: true })
      }

      opener({ timeoutMs: remaining, signal: controller.signal })
        .then(({ stream, release }) => {
          externalSignal?.removeEventListener('abort', onExternalAbort)
          let released = false
          const done = (): void => {
            if (released) return
            released = true
            this.activeReleases.delete(done)
            release?.()
          }
          if (this.destroyed || controller.signal.aborted) {
            try {
              stream.destroy()
            } catch {
              /* ignore */
            }
            done()
            cb(new Error('AgentClient 在连接就绪前已取消'))
            return
          }
          this.activeReleases.add(done)
          stream.once('close', done)
          stream.once('error', done)
          // ssh2 ClientChannel is a Duplex stream compatible with Node http.ClientRequest;
          // provide harmless socket-like shims if absent so http.Agent keep-alive manages it cleanly.
          const sock = stream as unknown as net.Socket & {
            setTimeout?: (ms: number, listener?: () => void) => unknown
            setNoDelay?: (noDelay?: boolean) => unknown
            setKeepAlive?: (enable?: boolean, initialDelay?: number) => unknown
            ref?: () => unknown
            unref?: () => unknown
          }
          if (typeof sock.setNoDelay !== 'function') sock.setNoDelay = () => sock
          if (typeof sock.setKeepAlive !== 'function') sock.setKeepAlive = () => sock
          if (typeof sock.ref !== 'function') sock.ref = () => sock
          if (typeof sock.unref !== 'function') sock.unref = () => sock
          if (typeof sock.setTimeout !== 'function') sock.setTimeout = () => sock
          cb(null, sock)
        })
        .catch((err) => {
          externalSignal?.removeEventListener('abort', onExternalAbort)
          cb(err as Error)
        })
    }
  }

  private requestOnce<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    timeoutMs = 8000
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      if (this.destroyed) {
        reject(new Error('AgentClient 已销毁'))
        return
      }
      const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
      let gotResponse = false
      let settled = false
      let hardTimer: NodeJS.Timeout | null = null
      const controller = new AbortController()
      const deadlineMs = Date.now() + timeoutMs

      const finishReject = (err: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(overallTimer)
        if (hardTimer) clearTimeout(hardTimer)
        controller.abort()
        reject(err)
      }
      const finishResolve = (val: T): void => {
        if (settled) return
        settled = true
        clearTimeout(overallTimer)
        if (hardTimer) clearTimeout(hardTimer)
        resolve(val)
      }

      const reqOpts = {
        host: '127.0.0.1',
        port: this.port,
        method,
        path,
        agent: method === 'POST' ? this.actionAgent : this.agent,
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: 'application/json',
          ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {})
        },
        timeout: timeoutMs,
        _deadlineMs: deadlineMs,
        _abortSignal: controller.signal
      } as http.RequestOptions

      const req = http.request(reqOpts, (res) => {
        gotResponse = true
        const chunks: Buffer[] = []
        let totalBytes = 0
        res.on('data', (c: Buffer) => {
          totalBytes += c.length
          if (totalBytes > MAX_AGENT_RESPONSE_BYTES) {
            req.destroy(new Error(`Agent 响应体超出 16MB 安全上限 (${path})`))
            return
          }
          chunks.push(c)
        })
        res.on('error', (e) => finishReject(e))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          const status = res.statusCode || 0
          let json: unknown = undefined
          let parsedOk = false
          if (text.trim()) {
            try {
              json = JSON.parse(text)
              parsedOk = true
            } catch {
              parsedOk = false
            }
          }
          // M-06: Only accept 2xx responses with valid JSON payloads
          if (status < 200 || status >= 300) {
            const msg = (json as { error?: string } | undefined)?.error || text.slice(0, 200) || `HTTP ${status}`
            finishReject(new AgentHttpError(status, msg))
            return
          }
          if (!parsedOk || json === null || typeof json !== 'object') {
            finishReject(new Error(`Agent 返回了无效的 JSON 响应 (${path})`))
            return
          }
          finishResolve(json as T)
        })
      })

      // Overall request deadline covers both relay-slot queue wait and HTTP response time
      const overallTimer = setTimeout(() => {
        const err = new Error(`Agent 请求超时: ${path}`)
        controller.abort()
        req.destroy(err)
        // An ssh2 Channel only emits 'close' after the peer confirms, so on a dead link req 'error' never
        // fires. Settle here ourselves. The short grace keeps RELAY_SLOT_EXHAUSTED winning when it applies.
        hardTimer = setTimeout(() => finishReject(err), 250)
      }, timeoutMs)

      req.on('timeout', () => {
        controller.abort()
        req.destroy(new Error(`Agent 请求超时: ${path}`))
      })
      req.on('error', (err) => {
        const annotated = err as Error & { _beforeResponse?: boolean; _reusedSocket?: boolean }
        annotated._beforeResponse = !gotResponse
        annotated._reusedSocket = Boolean(req.reusedSocket)
        finishReject(err)
      })
      if (data) req.write(data)
      req.end()
    })
  }

  async request<T>(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = 8000): Promise<T> {
    try {
      return await this.requestOnce<T>(method, path, body, timeoutMs)
    } catch (err) {
      const e = err as { _beforeResponse?: boolean; _reusedSocket?: boolean; code?: string }
      // M-06: Only retry idempotent GET when an already-pooled Keep-Alive socket was recycled before headers
      if (
        method === 'GET' &&
        e._beforeResponse &&
        e._reusedSocket &&
        e.code !== 'RELAY_SLOT_EXHAUSTED' &&
        isRecycledSocketError(err)
      ) {
        return this.requestOnce<T>(method, path, body, timeoutMs)
      }
      throw err
    }
  }

  get<T>(path: string, timeoutMs?: number): Promise<T> {
    return this.request<T>('GET', path, undefined, timeoutMs)
  }

  post<T>(path: string, body: unknown, timeoutMs?: number): Promise<T> {
    return this.request<T>('POST', path, body, timeoutMs)
  }

  destroy(): void {
    this.destroyed = true
    try {
      this.agent.destroy()
    } catch {
      /* ignore */
    }
    try {
      this.actionAgent.destroy()
    } catch {
      /* ignore */
    }
    for (const rel of [...this.activeReleases]) {
      try {
        rel()
      } catch {
        /* ignore */
      }
    }
    this.activeReleases.clear()
  }
}
