import http from 'http'

export class AgentHttpError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
  }
}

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
 * Minimal JSON client for the VMMon agent, reached through a local SSH tunnel port.
 * Uses a dedicated Keep-Alive pool (maxSockets: 2) so exec-relay mode stays on 1 persistent
 * remote Python relay channel in steady state, and automatically heals once if a reused idle
 * keep-alive socket is recycled by a restricted SSH gateway.
 */
export class AgentClient {
  private agent: http.Agent

  constructor(
    public port: number,
    public token: string
  ) {
    this.agent = new http.Agent({
      keepAlive: true,
      maxSockets: 2,
      keepAliveMsecs: 15_000
    })
  }

  private requestOnce<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    timeoutMs = 8000
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
      let gotResponse = false
      const req = http.request(
        {
          host: '127.0.0.1',
          port: this.port,
          method,
          path,
          agent: this.agent,
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: 'application/json',
            ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {})
          },
          timeout: timeoutMs
        },
        (res) => {
          gotResponse = true
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('error', reject)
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
              reject(new AgentHttpError(status, msg))
              return
            }
            if (!parsedOk || json === null || typeof json !== 'object') {
              reject(new Error(`Agent 返回了无效的 JSON 响应 (${path})`))
              return
            }
            resolve(json as T)
          })
        }
      )
      req.on('timeout', () => req.destroy(new Error(`Agent 请求超时: ${path}`)))
      req.on('error', (err) => {
        const annotated = err as Error & { _beforeResponse?: boolean; _reusedSocket?: boolean }
        annotated._beforeResponse = !gotResponse
        annotated._reusedSocket = Boolean(req.reusedSocket)
        reject(err)
      })
      if (data) req.write(data)
      req.end()
    })
  }

  async request<T>(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = 8000): Promise<T> {
    try {
      return await this.requestOnce<T>(method, path, body, timeoutMs)
    } catch (err) {
      const e = err as { _beforeResponse?: boolean; _reusedSocket?: boolean }
      // M-06: Only retry idempotent GET when an already-pooled Keep-Alive socket was recycled before headers
      if (method === 'GET' && e._beforeResponse && e._reusedSocket && isRecycledSocketError(err)) {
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
    try {
      this.agent.destroy()
    } catch {
      /* ignore */
    }
  }
}
