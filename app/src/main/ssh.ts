import net from 'net'
import type { Duplex } from 'stream'
import { EventEmitter } from 'events'
import { readFileSync } from 'fs'
import { Client, type ConnectConfig, type ClientChannel } from 'ssh2'
import type { ProxySettings, VmConfig } from '@shared/types'
import {
  buildExecRelayCommand,
  computeHostFingerprint,
  isLoopbackHost,
  sanitizeVmHost,
  shouldFallbackToExecRelay,
  validateExecRelayTarget,
  verifyOrPinHostKey
} from './coreLogic.ts'

export { computeHostFingerprint, shouldFallbackToExecRelay, validateExecRelayTarget, verifyOrPinHostKey }

const MAX_EXEC_RELAY_CHANNELS = 4
/** Reserve 1 slot for Agent control/polling so 4 long-lived browser connections cannot starve metrics. */
const MAX_EXEC_RELAY_SERVICE_CHANNELS = 3
const MAX_RELAY_WAITERS = 32
const RELAY_WAIT_TIMEOUT_MS = 10_000
const MAX_RELAY_STDERR_BYTES = 2048
const END_GRACE_MS = 2000

/** Open a raw TCP socket to host:port through an HTTP CONNECT or SOCKS5 proxy (or directly). */
export function proxySocket(proxy: ProxySettings, host: string, port: number, timeoutMs = 15000): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    let settled = false

    if (proxy.type === 'none') {
      const s = net.connect({ host, port })
      const t = setTimeout(() => {
        if (settled) return
        settled = true
        s.destroy()
        reject(new Error(`连接 ${host}:${port} 超时`))
      }, timeoutMs)
      s.once('connect', () => {
        if (settled) return
        settled = true
        clearTimeout(t)
        resolve(s)
      })
      // Keep a persistent error listener so post-connect / post-destroy socket errors never become uncaughtException
      s.on('error', (e) => {
        if (settled) return
        settled = true
        clearTimeout(t)
        reject(e)
      })
      s.once('close', () => {
        if (settled) return
        settled = true
        clearTimeout(t)
        reject(new Error(`连接 ${host}:${port} 已关闭`))
      })
      return
    }

    const sock = net.connect({ host: proxy.host, port: proxy.port })
    let buf = Buffer.alloc(0)
    let stage = 0
    const fail = (e: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sock.removeListener('data', onData)
      sock.destroy()
      reject(e)
    }
    const timer = setTimeout(() => fail(new Error(`通过代理 ${proxy.host}:${proxy.port} 连接 ${host}:${port} 超时`)), timeoutMs)
    const done = (rest: Buffer): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sock.removeListener('data', onData)
      if (rest.length) sock.unshift(rest)
      resolve(sock)
    }

    const MAX_PROXY_HANDSHAKE_BYTES = 64 * 1024
    const onData = (chunk: Buffer): void => {
      if (buf.length + chunk.length > MAX_PROXY_HANDSHAKE_BYTES) {
        return fail(new Error('代理握手响应超出 64KB 安全上限'))
      }
      buf = Buffer.concat([buf, chunk])
      if (proxy.type === 'http') {
        const idx = buf.indexOf('\r\n\r\n')
        if (idx < 0) return
        const head = buf.subarray(0, idx).toString('latin1')
        const status = /^HTTP\/1\.[01] (\d{3})/.exec(head)
        if (!status || status[1] !== '200') return fail(new Error(`代理拒绝 CONNECT: ${head.split('\r\n')[0]}`))
        return done(buf.subarray(idx + 4))
      }
      // SOCKS5
      if (stage === 0) {
        if (buf.length < 2) return
        if (buf[0] !== 5 || buf[1] !== 0) return fail(new Error('SOCKS5 代理握手失败（需要无认证模式）'))
        buf = buf.subarray(2)
        stage = 1
        const hostBuf = Buffer.from(host)
        const req = Buffer.concat([
          Buffer.from([5, 1, 0, 3, hostBuf.length]),
          hostBuf,
          Buffer.from([(port >> 8) & 0xff, port & 0xff])
        ])
        sock.write(req)
      }
      if (stage === 1) {
        if (buf.length < 5) return
        if (buf[1] !== 0) return fail(new Error(`SOCKS5 连接失败，错误码 ${buf[1]}`))
        const atyp = buf[3]
        const len = atyp === 1 ? 10 : atyp === 4 ? 22 : 7 + buf[4]
        if (buf.length < len) return
        return done(buf.subarray(len))
      }
    }

    sock.on('data', onData)
    // Persistent error listener prevents ECONNRESET/EPIPE during or after handshake from throwing uncaughtException
    sock.on('error', (e) => fail(new Error(`无法连接代理 ${proxy.host}:${proxy.port}: ${e.message}`)))
    sock.once('close', () => fail(new Error(`代理 ${proxy.host}:${proxy.port} 提前关闭连接`)))
    sock.once('connect', () => {
      if (proxy.type === 'http') {
        sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\nProxy-Connection: keep-alive\r\n\r\n`)
      } else {
        sock.write(Buffer.from([5, 1, 0]))
      }
    })
  })
}

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
}

export interface Tunnel {
  key: string
  localPort: number
  remoteHost: string
  remotePort: number
  server: net.Server
  sockets: Set<net.Socket>
  onClose?: (localPort: number) => void
}

/** One SSH connection to a VM, with exec/sftp/port-forward helpers. Emits 'close' and 'forward-mode'. */
export class SshSession extends EventEmitter {
  vm: VmConfig
  client = new Client()
  connected = false
  forwardMode: 'unknown' | 'direct-tcpip' | 'exec-relay'
  private closed = false
  /** Transport below ssh2; needed because Client.destroy() is a no-op once Client.end() was called. */
  private rawSock: net.Socket | null = null
  private tunnels = new Map<string, Tunnel>()
  private pendingTunnels = new Map<string, { remoteHost: string; remotePort: number; promise: Promise<Tunnel> }>()
  private activeRelays = 0
  private activeServiceRelays = 0
  private relayWaiters: Array<{ priority: 'agent' | 'service'; grant: () => void; cancel: (reason: string) => void }> = []

  constructor(vm: VmConfig) {
    super()
    // R03: Work on a copy so internal updates (e.g. hostFingerprint) never mutate shared store objects
    this.vm = { ...vm }
    this.forwardMode =
      vm.forwardMode === 'direct' ? 'direct-tcpip' : vm.forwardMode === 'exec-relay' ? 'exec-relay' : 'unknown'
  }

  getResolvedForwardMode(): 'direct-tcpip' | 'exec-relay' | undefined {
    return this.forwardMode === 'unknown' ? undefined : this.forwardMode
  }

  private setForwardMode(mode: 'direct-tcpip' | 'exec-relay'): void {
    // M-04: Once exec-relay is confirmed, never let a late concurrent direct-tcpip probe overwrite it
    if (this.forwardMode === mode) return
    if (this.forwardMode === 'exec-relay' && mode === 'direct-tcpip') return
    this.forwardMode = mode
    this.emit('forward-mode', mode)
  }

  private canGrantRelaySlot(priority: 'agent' | 'service'): boolean {
    if (this.activeRelays >= MAX_EXEC_RELAY_CHANNELS) return false
    if (priority === 'service' && this.activeServiceRelays >= MAX_EXEC_RELAY_SERVICE_CHANNELS) return false
    return true
  }

  private wakeNextRelayWaiter(): void {
    // Always prefer waiting Agent requests before service tunnels
    const agentIdx = this.relayWaiters.findIndex((w) => w.priority === 'agent')
    if (agentIdx >= 0 && this.canGrantRelaySlot('agent')) {
      const [w] = this.relayWaiters.splice(agentIdx, 1)
      w.grant()
      return
    }
    const svcIdx = this.relayWaiters.findIndex((w) => w.priority === 'service')
    if (svcIdx >= 0 && this.canGrantRelaySlot('service')) {
      const [w] = this.relayWaiters.splice(svcIdx, 1)
      w.grant()
    }
  }

  private acquireRelaySlot(
    local?: net.Socket,
    priority: 'agent' | 'service' = 'service',
    opts: { timeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<() => void> {
    if (this.closed) return Promise.reject(new Error('SSH 会话已关闭'))
    if (opts.signal?.aborted) return Promise.reject(new Error('请求已取消'))

    const makeRelease = (): (() => void) => {
      let released = false
      return (): void => {
        if (released) return
        released = true
        this.activeRelays = Math.max(0, this.activeRelays - 1)
        if (priority === 'service') {
          this.activeServiceRelays = Math.max(0, this.activeServiceRelays - 1)
        }
        this.wakeNextRelayWaiter()
      }
    }

    if (this.canGrantRelaySlot(priority)) {
      this.activeRelays++
      if (priority === 'service') this.activeServiceRelays++
      return Promise.resolve(makeRelease())
    }

    if (this.relayWaiters.length >= MAX_RELAY_WAITERS) {
      const err = new Error('exec-relay 等待队列已满，请稍后重试') as Error & { code?: string }
      err.code = 'RELAY_SLOT_EXHAUSTED'
      return Promise.reject(err)
    }

    const waitMs = Math.max(250, Math.min(RELAY_WAIT_TIMEOUT_MS, opts.timeoutMs ?? RELAY_WAIT_TIMEOUT_MS))

    return new Promise((resolve, reject) => {
      let settled = false
      const cleanup = (): void => {
        clearTimeout(waitTimer)
        local?.removeListener('close', onAbort)
        local?.removeListener('error', onAbort)
        opts.signal?.removeEventListener('abort', onSignalAbort)
        const idx = this.relayWaiters.indexOf(entry)
        if (idx >= 0) this.relayWaiters.splice(idx, 1)
      }
      const failWith = (message: string, code?: string): void => {
        if (settled) return
        settled = true
        cleanup()
        const err = new Error(message) as Error & { code?: string }
        if (code) err.code = code
        reject(err)
      }
      const onAbort = (): void => failWith('本地连接在等待 exec-relay 通道配额时已关闭')
      const onSignalAbort = (): void => failWith('等待 exec-relay 通道配额时请求已取消', 'RELAY_SLOT_EXHAUSTED')
      const waitTimer = setTimeout(
        () => failWith(`等待 exec-relay 通道配额超时 (${waitMs}ms)`, 'RELAY_SLOT_EXHAUSTED'),
        waitMs
      )

      const entry = {
        priority,
        grant: () => {
          if (settled) return
          settled = true
          cleanup()
          if (local?.destroyed || this.closed || opts.signal?.aborted) {
            this.wakeNextRelayWaiter()
            reject(new Error('连接在获批通道配额前已取消'))
            return
          }
          this.activeRelays++
          if (priority === 'service') this.activeServiceRelays++
          resolve(makeRelease())
        },
        cancel: (reason: string) => failWith(reason)
      }
      local?.once('close', onAbort)
      local?.once('error', onAbort)
      opts.signal?.addEventListener('abort', onSignalAbort, { once: true })
      this.relayWaiters.push(entry)
    })
  }

  private drainRelayWaiters(): void {
    const list = this.relayWaiters.splice(0)
    for (const w of list) w.cancel('SSH 会话已关闭')
  }

  async connect(
    proxy: ProxySettings,
    opts: { allowDirectFallback?: boolean; onPinFingerprint?: (fp: string) => void } = {}
  ): Promise<void> {
    const vm = sanitizeVmHost(this.vm)
    const useProxy: ProxySettings = isLoopbackHost(vm.host) ? { ...proxy, type: 'none' } : proxy
    const attempts: ProxySettings[] =
      useProxy.type !== 'none' && opts.allowDirectFallback ? [useProxy, { ...useProxy, type: 'none' }] : [useProxy]

    let lastErr: Error | null = null
    for (const p of attempts) {
      try {
        await this.connectWithProxy(vm, p, opts.onPinFingerprint)
        return
      } catch (e) {
        lastErr = e as Error
        // Never retry direct vs proxy on authentication failure or SSH host key mismatch
        if (
          (lastErr as { level?: string })?.level === 'client-authentication' ||
          /authentication methods failed|主机公钥指纹不匹配|二次验证/i.test(lastErr.message)
        ) {
          break
        }
        this.client = new Client()
      }
    }
    throw lastErr || new Error('SSH 连接失败')
  }

  private async connectWithProxy(
    vm: VmConfig,
    useProxy: ProxySettings,
    onPinFingerprint?: (fp: string) => void
  ): Promise<void> {
    const sock = await proxySocket(useProxy, vm.host, vm.port || 22)
    if (this.closed) {
      sock.destroy()
      throw new Error('SSH 会话已关闭')
    }
    this.rawSock = sock
    let mismatchError: Error | null = null
    let secondFactorError: Error | null = null
    let pendingPin: string | null = null

    const mark2faUnsupported = (): void => {
      secondFactorError = Object.assign(new Error('该服务器要求二次验证，暂不支持'), {
        level: 'client-authentication',
        code: 'SSH_2FA_UNSUPPORTED'
      })
    }

    const cfg: ConnectConfig = {
      sock,
      username: vm.username,
      readyTimeout: 20000,
      keepaliveInterval: 15000,
      keepaliveCountMax: 3,
      hostVerifier: ((key: Buffer | string) => {
        const keyBuf = Buffer.isBuffer(key) ? key : Buffer.from(key, 'hex')
        const check = verifyOrPinHostKey(vm.hostFingerprint, keyBuf)
        if (!check.ok) {
          mismatchError = new Error(
            `SSH 主机公钥指纹不匹配（服务器可能已重装或存在中间人风险）！预期 ${vm.hostFingerprint}，实际 ${check.fingerprint}。若确认重装，请在编辑虚拟机→高级选项中重置指纹`
          )
          return false
        }
        if (check.shouldPin) {
          pendingPin = check.fingerprint
        }
        return true
      }) as ConnectConfig['hostVerifier']
    }
    try {
      if (vm.authType === 'key') {
        if (!vm.privateKeyPath) throw new Error('未设置私钥文件')
        cfg.privateKey = readFileSync(vm.privateKeyPath)
        if (vm.passphrase) cfg.passphrase = vm.passphrase
        let queriedNone = false
        let keyTried = false
        cfg.authHandler = (_authsLeft, partialSuccess, next) => {
          if (partialSuccess) {
            mark2faUnsupported()
            next(false as never)
            return
          }
          if (!queriedNone) {
            queriedNone = true
            next('none')
            return
          }
          if (keyTried) {
            next(false as never)
            return
          }
          keyTried = true
          next('publickey')
        }
      } else if (vm.authType === 'password') {
        cfg.password = vm.password
        cfg.tryKeyboard = true
        // Query server auth methods via 'none', then attempt at most ONE password-bearing method
        // (prefer 'password', else 'keyboard-interactive') so a wrong password is never sent twice.
        let queriedNone = false
        let passwordMethodTried = false
        cfg.authHandler = (authsLeft, partialSuccess, next) => {
          if (partialSuccess) {
            mark2faUnsupported()
            next(false as never)
            return
          }
          if (!queriedNone) {
            queriedNone = true
            next('none')
            return
          }
          if (passwordMethodTried) {
            next(false as never)
            return
          }
          passwordMethodTried = true
          if (Array.isArray(authsLeft) && authsLeft.length > 0) {
            if (authsLeft.includes('password')) {
              next('password')
              return
            }
            if (authsLeft.includes('keyboard-interactive')) {
              next('keyboard-interactive')
              return
            }
            next(false as never)
            return
          }
          next('password')
        }
      } else {
        cfg.agent = process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : process.env.SSH_AUTH_SOCK
        let queriedNone = false
        let agentTried = false
        cfg.authHandler = (_authsLeft, partialSuccess, next) => {
          if (partialSuccess) {
            mark2faUnsupported()
            next(false as never)
            return
          }
          if (!queriedNone) {
            queriedNone = true
            next('none')
            return
          }
          if (agentTried) {
            next(false as never)
            return
          }
          agentTried = true
          next('agent')
        }
      }
    } catch (e) {
      sock.destroy()
      throw e
    }

    const client = this.client
    await new Promise<void>((resolve, reject) => {
      let settled = false
      // Persistent error handler: ssh2 often emits multiple 'error' events when a host is unreachable
      client.on('error', (e: Error) => {
        if (!settled) {
          settled = true
          sock.destroy()
          reject(mismatchError || secondFactorError || e)
        } else {
          console.warn(`[ssh ${vm.name}]`, e.message)
        }
      })
      client.once('close', () => {
        if (!settled) {
          settled = true
          sock.destroy()
          reject(mismatchError || secondFactorError || new Error('SSH 连接在握手完成前已关闭'))
        }
      })
      client.once('ready', () => {
        if (settled) return
        settled = true
        this.connected = true
        if (pendingPin) {
          vm.hostFingerprint = pendingPin
          onPinFingerprint?.(pendingPin)
        }
        resolve()
      })
      if (vm.authType === 'password') {
        let passwordSent = false
        client.on('keyboard-interactive', (_n, _i, _l, prompts, finish) => {
          if (passwordSent || !prompts.length || !prompts.some((p) => p.echo === false)) {
            finish([])
            return
          }
          passwordSent = true
          finish(prompts.map((p) => (p.echo === false ? vm.password || '' : '')))
        })
      }
      client.connect(cfg)
    })

    client.on('close', () => {
      this.connected = false
      this.closed = true
      this.closeTunnels()
      this.emit('close')
    })
  }

  exec(cmd: string, opts: { timeoutMs?: number; onLine?: (l: string) => void } = {}): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
      let settled = false
      let activeStream: ClientChannel | null = null
      // B10: Start overall deadline BEFORE calling client.exec() so hung channel-open never waits forever
      const timer = opts.timeoutMs
        ? setTimeout(() => {
            if (settled) return
            settled = true
            try {
              activeStream?.close()
            } catch {
              /* ignore */
            }
            reject(new Error(`命令超时: ${cmd}`))
          }, opts.timeoutMs)
        : null
      const clear = (): void => {
        if (timer) clearTimeout(timer)
      }

      this.client.exec(cmd, (err, stream: ClientChannel) => {
        if (err) {
          if (!settled) {
            settled = true
            clear()
            reject(err)
          }
          return
        }
        if (settled) {
          try {
            stream.close()
          } catch {
            /* ignore */
          }
          return
        }
        activeStream = stream
        let stdout = ''
        let stderr = ''
        let partial = ''
        const feed = (s: string): void => {
          if (!opts.onLine) return
          partial += s
          const lines = partial.split(/\r?\n/)
          partial = lines.pop() || ''
          lines.forEach((l) => opts.onLine!(l))
        }
        stream.on('data', (d: Buffer) => {
          stdout += d.toString()
          feed(d.toString())
        })
        stream.stderr.on('data', (d: Buffer) => {
          stderr += d.toString()
          feed(d.toString())
        })
        stream.on('error', (e: Error) => {
          if (!settled) {
            settled = true
            clear()
            reject(e)
          }
        })
        stream.on('close', (code: number | null) => {
          if (!settled) {
            settled = true
            clear()
            if (partial && opts.onLine) opts.onLine(partial)
            resolve({ code: code ?? -1, stdout, stderr })
          }
        })
      })
    })
  }

  upload(localPath: string, remotePath: string, timeoutMs = 60000): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false
      let activeSftp: { end(): void } | null = null
      const fail = (err: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          activeSftp?.end()
        } catch {
          /* ignore */
        }
        reject(err)
      }
      // B10: Idle/stall timeout covers both SFTP subsystem open and upload progress
      let timer = setTimeout(() => fail(new Error(`SFTP 上传超时: ${remotePath}`)), timeoutMs)
      const resetTimer = (): void => {
        clearTimeout(timer)
        timer = setTimeout(() => fail(new Error(`SFTP 上传超时: ${remotePath}`)), timeoutMs)
      }

      this.client.sftp((err, sftp) => {
        if (err) return fail(err)
        if (settled) {
          try {
            sftp.end()
          } catch {
            /* ignore */
          }
          return
        }
        activeSftp = sftp
        resetTimer()
        sftp.fastPut(
          localPath,
          remotePath,
          {
            step: () => {
              if (!settled) resetTimer()
            }
          },
          (e) => {
            try {
              sftp.end()
            } catch {
              /* ignore */
            }
            if (settled) return
            settled = true
            clearTimeout(timer)
            if (e) reject(e)
            else resolve()
          }
        )
      })
    })
  }

  openShell(cols: number, rows: number, timeoutMs = 15000): Promise<ClientChannel> {
    return new Promise((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        reject(new Error(`打开远端 Shell 超时 (${timeoutMs}ms)`))
      }, timeoutMs)
      this.client.shell({ term: 'xterm-256color', cols, rows }, (err, stream) => {
        clearTimeout(timer)
        if (err) {
          if (!settled) {
            settled = true
            reject(err)
          }
          return
        }
        if (settled) {
          try {
            stream.close()
          } catch {
            /* ignore */
          }
          return
        }
        settled = true
        resolve(stream)
      })
    })
  }

  execPty(cmd: string, cols: number, rows: number, timeoutMs = 15000): Promise<ClientChannel> {
    return new Promise((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        reject(new Error(`打开远端 PTY 超时 (${timeoutMs}ms)`))
      }, timeoutMs)
      this.client.exec(cmd, { pty: { term: 'xterm-256color', cols, rows } }, (err, stream) => {
        clearTimeout(timer)
        if (err) {
          if (!settled) {
            settled = true
            reject(err)
          }
          return
        }
        if (settled) {
          try {
            stream.close()
          } catch {
            /* ignore */
          }
          return
        }
        settled = true
        resolve(stream)
      })
    })
  }

  /**
   * Open a bidirectional TCP relay to remote loopback:remotePort via SSH `exec` (Scheme B),
   * for gateways that disable or do not implement `direct-tcpip`.
   */
  openExecRelayStream(
    remoteHost: string,
    remotePort: number,
    timeoutMs = 8000,
    onLateCleanup?: () => void
  ): Promise<Duplex> {
    let cmd: string
    try {
      const target = validateExecRelayTarget(remoteHost, remotePort)
      cmd = buildExecRelayCommand(target.port, target.host)
    } catch (e) {
      return Promise.reject(e as Error)
    }

    return new Promise((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          reject(new Error(`exec-relay 打开超时 (${timeoutMs}ms)`))
        }
      }, timeoutMs)

      this.client.exec(cmd, { pty: false }, (err, channel: ClientChannel) => {
        clearTimeout(timer)
        if (err) {
          if (!settled) {
            settled = true
            reject(err)
          } else {
            onLateCleanup?.()
          }
          return
        }
        if (settled) {
          try {
            channel.close()
          } catch {
            /* ignore */
          }
          onLateCleanup?.()
          return
        }
        // L-02: Strictly cap captured stderr at MAX_RELAY_STDERR_BYTES UTF-8 bytes while continuing to drain
        const stderrChunks: Buffer[] = []
        let stderrBytes = 0
        channel.stderr.on('data', (chunk: Buffer) => {
          if (stderrBytes < MAX_RELAY_STDERR_BYTES) {
            const rem = MAX_RELAY_STDERR_BYTES - stderrBytes
            const slice = chunk.length > rem ? chunk.subarray(0, rem) : chunk
            stderrChunks.push(slice)
            stderrBytes += slice.length
          }
        })
        channel.on('close', (code: number | null) => {
          if (code && code !== 0 && stderrChunks.length) {
            const text = Buffer.concat(stderrChunks).toString('utf8').trim()
            if (text) console.warn(`[exec-relay ${this.vm.name}:${remotePort}] exited code=${code}: ${text}`)
          }
        })
        settled = true
        resolve(channel)
      })
    })
  }

  private openDirectTcpipStream(remoteHost: string, remotePort: number, srcPort: number, timeoutMs = 8000): Promise<Duplex> {
    return new Promise((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          reject(new Error(`direct-tcpip 打开超时 (${timeoutMs}ms)`))
        }
      }, timeoutMs)

      this.client.forwardOut('127.0.0.1', srcPort, remoteHost, remotePort, (err, stream) => {
        clearTimeout(timer)
        if (err) {
          if (!settled) {
            settled = true
            reject(err)
          }
          return
        }
        if (settled) {
          try {
            stream.destroy()
          } catch {
            /* ignore */
          }
          return
        }
        settled = true
        resolve(stream)
      })
    })
  }

  /**
   * Unified stream opener: tries direct-tcpip first unless forced/cached as exec-relay,
   * and falls back strictly on RFC 4254 reason 1/3 (prohibited / unsupported channel type).
   * B1: Accepts caller timeout budget & AbortSignal so queue waits never exceed request deadlines.
   */
  async openStream(
    remoteHost: string,
    remotePort: number,
    localSocket?: net.Socket,
    priority: 'agent' | 'service' = 'service',
    opts: { timeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<{ stream: Duplex; release?: () => void }> {
    const deadline = opts.timeoutMs ? Date.now() + opts.timeoutMs : null
    const remainingMs = (fallback: number): number => {
      if (deadline === null) return fallback
      return Math.max(250, Math.min(fallback, deadline - Date.now()))
    }

    const openViaRelay = async (confirmMode: boolean): Promise<{ stream: Duplex; release: () => void }> => {
      const release = await this.acquireRelaySlot(localSocket, priority, {
        timeoutMs: remainingMs(RELAY_WAIT_TIMEOUT_MS),
        signal: opts.signal
      })
      if (opts.signal?.aborted) {
        release()
        throw new Error('请求已取消')
      }
      // M-03: If exec times out before the ssh2 callback arrives, hold the slot until the late callback closes
      // the channel (with a hard safety ceiling so slots can never leak permanently).
      let lateReleaseArmed = false
      const onLateCleanup = (): void => {
        if (lateReleaseArmed) release()
      }
      try {
        const stream = await this.openExecRelayStream(remoteHost, remotePort, remainingMs(8000), onLateCleanup)
        if (opts.signal?.aborted) {
          try {
            stream.destroy()
          } catch {
            /* ignore */
          }
          release()
          throw new Error('请求已取消')
        }
        if (confirmMode) this.setForwardMode('exec-relay')
        return { stream, release }
      } catch (e) {
        const isTimeout = /打开超时/.test((e as Error)?.message || '')
        if (isTimeout) {
          lateReleaseArmed = true
          setTimeout(release, 15_000)
        } else {
          release()
        }
        throw e
      }
    }

    if (this.forwardMode === 'exec-relay') {
      return openViaRelay(false)
    }

    const srcPort = localSocket?.remotePort || 0
    try {
      const stream = await this.openDirectTcpipStream(remoteHost, remotePort, srcPort, remainingMs(8000))
      this.setForwardMode('direct-tcpip')
      return { stream }
    } catch (err) {
      if (this.vm.forwardMode !== 'direct' && shouldFallbackToExecRelay(err)) {
        const msg = (err as Error)?.message || String(err)
        console.info(`[ssh ${this.vm.name}] direct-tcpip 不可用 (${msg})，自动切换为 exec-relay 中继模式`)
        // M-04: Confirm exec-relay mode only after the relay channel opens cleanly
        return openViaRelay(true)
      }
      throw err
    }
  }

  /**
   * Listen on 127.0.0.1:<localPort> and forward every connection to remoteHost:remotePort as seen from the VM.
   * Automatically falls back to SSH `exec` Python socket relay when `direct-tcpip` is unsupported/prohibited.
   * If preferredPort is busy a random free port is used.
   */
  async openTunnel(
    key: string,
    remoteHost: string,
    remotePort: number,
    preferredPort?: number,
    onClose?: (localPort: number) => void,
    priority: 'agent' | 'service' = 'service'
  ): Promise<Tunnel> {
    // H-03: Serialize concurrent openTunnel calls per key via a loop so target switches
    // can never race to bind two net.Server instances or leak an orphaned listener.
    while (true) {
      if (this.closed) throw new Error('SSH 会话已关闭')

      const existing = this.tunnels.get(key)
      if (existing && existing.remotePort === remotePort && existing.remoteHost === remoteHost) {
        if (onClose) existing.onClose = onClose
        return existing
      }

      const pending = this.pendingTunnels.get(key)
      if (pending) {
        if (pending.remoteHost === remoteHost && pending.remotePort === remotePort) {
          const t = await pending.promise
          if (!this.closed && this.tunnels.get(key) === t) {
            if (onClose) t.onClose = onClose
            return t
          }
          continue
        }
        await pending.promise.catch(() => {})
        continue
      }

      if (this.tunnels.has(key)) this.closeTunnel(key)

      let createPromise!: Promise<Tunnel>
      createPromise = (async (): Promise<Tunnel> => {
        const sockets = new Set<net.Socket>()
        const server = net.createServer({ allowHalfOpen: true }, (local) => {
          sockets.add(local)
          local.on('error', () => local.destroy())
          local.on('close', () => sockets.delete(local))
          local.setNoDelay(true)
          // Pause until the remote channel is ready so early request bytes are not lost before piping
          local.pause()

          this.openStream(remoteHost, remotePort, local, priority)
            .then(({ stream: remote, release }) => {
              let released = false
              let graceTimer: NodeJS.Timeout | null = null
              const clearGrace = (): void => {
                if (graceTimer) {
                  clearTimeout(graceTimer)
                  graceTimer = null
                }
              }
              const done = (): void => {
                clearGrace()
                if (released) return
                released = true
                release?.()
              }
              if (local.destroyed) {
                remote.destroy()
                done()
                return
              }

              // Bidirectional pipe with proper TCP/SSH half-open EOF semantics (do not destroy while flushing)
              local.pipe(remote, { end: true })
              remote.pipe(local, { end: true })
              local.resume()

              const killBoth = (): void => {
                local.destroy()
                remote.destroy()
                done()
              }
              const armGraceClose = (): void => {
                if (graceTimer) return
                graceTimer = setTimeout(() => {
                  if (!local.destroyed) local.destroy()
                  if (!remote.destroyed) remote.destroy()
                  done()
                }, 5000)
              }

              local.on('error', killBoth)
              remote.on('error', killBoth)
              local.on('close', (hadError) => {
                if (hadError) {
                  remote.destroy()
                  done()
                  return
                }
                if (!remote.writableEnded) remote.end()
                armGraceClose()
              })
              remote.on('close', () => {
                if (!local.writableEnded) local.end()
                done()
                if (!local.destroyed) armGraceClose()
              })
            })
            .catch((err) => {
              if (!local.destroyed) {
                console.warn(`[ssh tunnel ${this.vm.name}:${remotePort}] openStream failed:`, (err as Error).message)
                local.destroy()
              }
            })
        })

        const destroyServer = (): void => {
          for (const s of [...sockets]) {
            try {
              s.destroy()
            } catch {
              /* ignore */
            }
          }
          sockets.clear()
          try {
            server.close()
          } catch {
            /* ignore */
          }
        }

        const listen = (p: number): Promise<number> =>
          new Promise((resolve, reject) => {
            server.once('error', reject)
            server.listen(p, '127.0.0.1', () => {
              server.removeListener('error', reject)
              resolve((server.address() as net.AddressInfo).port)
            })
          })

        let localPort: number
        try {
          localPort = await listen(preferredPort || 0)
        } catch {
          localPort = await listen(0)
        }
        if (this.closed || this.pendingTunnels.get(key)?.promise !== createPromise) {
          destroyServer()
          throw new Error(this.closed ? 'SSH 会话在隧道监听完成前已关闭' : '隧道创建所有权已变更')
        }
        if (this.tunnels.has(key)) this.closeTunnel(key)
        server.on('error', (e) => console.warn(`[ssh tunnel ${key}]`, e.message))
        const t: Tunnel = { key, localPort, remoteHost, remotePort, server, sockets, onClose }
        this.tunnels.set(key, t)
        return t
      })()

      this.pendingTunnels.set(key, { remoteHost, remotePort, promise: createPromise })
      try {
        return await createPromise
      } finally {
        if (this.pendingTunnels.get(key)?.promise === createPromise) {
          this.pendingTunnels.delete(key)
        }
      }
    }
  }

  closeTunnel(key: string): void {
    const t = this.tunnels.get(key)
    if (t) {
      this.tunnels.delete(key)
      for (const s of [...t.sockets]) {
        try {
          s.destroy()
        } catch {
          /* ignore */
        }
      }
      t.sockets.clear()
      try {
        t.server.close()
      } catch {
        /* ignore */
      }
      t.onClose?.(t.localPort)
    }
  }

  closeTunnels(): void {
    this.drainRelayWaiters()
    this.pendingTunnels.clear()
    for (const k of [...this.tunnels.keys()]) this.closeTunnel(k)
  }

  end(): void {
    this.closed = true
    this.closeTunnels()
    try {
      this.client.end()
    } catch {
      /* ignore */
    }
    this.connected = false
    // Client.end() also stops ssh2 keepalive. If the peer never answers the FIN, 'close' would never fire
    // and VmRuntime would never reconnect, so force the transport down after a short grace period.
    const sock = this.rawSock
    if (sock && !sock.destroyed) {
      const t = setTimeout(() => sock.destroy(), END_GRACE_MS)
      t.unref?.()
      sock.once('close', () => clearTimeout(t))
    }
  }
}
