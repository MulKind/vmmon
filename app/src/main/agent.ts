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
 * remote Python relay channel in steady state, and automatically heals once if an idle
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
            let json: unknown = undefined
            try {
              json = text ? JSON.parse(text) : undefined
            } catch {
              /* not json */
            }
            const status = res.statusCode || 0
            if (status >= 400) {
              const msg = (json as { error?: string } | undefined)?.error || text.slice(0, 200) || `HTTP ${status}`
              reject(new AgentHttpError(status, msg))
            } else resolve(json as T)
          })
        }
      )
      req.on('timeout', () => req.destroy(new Error(`Agent 请求超时: ${path}`)))
      req.on('error', (err) => {
        ;(err as Error & { _beforeResponse?: boolean })._beforeResponse = !gotResponse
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
      const beforeRes = Boolean((err as { _beforeResponse?: boolean })?._beforeResponse)
      if (method === 'GET' && beforeRes && isRecycledSocketError(err)) {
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
