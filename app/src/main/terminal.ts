import { EventEmitter } from 'events'
import { randomUUID } from 'crypto'
import type { ClientChannel } from 'ssh2'
import { SshSession } from './ssh'
import { redactVm, store } from './store'
import {
  buildDockerExecCommand,
  clampTerminalSize,
  MAX_TERMINALS_PER_VM,
  TerminalFlowController
} from './coreLogic'
import type { TermExitEvent, TermOpenOptions, TermOpenResult } from '@shared/types'

const IDLE_DISCONNECT_MS = 30_000
const FLUSH_INTERVAL_MS = 16

interface InteractiveVmPool {
  vmId: string
  /** Monotonic generation incremented whenever VM connection settings change or pool is torn down. */
  gen: number
  session: SshSession | null
  pendingSession: SshSession | null
  connecting: Promise<SshSession> | null
  /** Active terminals currently bound to this pool (may include draining terminals on a superseded session). */
  termIds: Set<string>
  /** In-flight open() reservations to enforce MAX_TERMINALS_PER_VM strictly across concurrent opens (N9). */
  pendingOpens: number
  idleTimer: NodeJS.Timeout | null
  /** Superseded sessions still hosting live user terminals until they naturally finish. */
  drainingSessions: Set<SshSession>
}

interface ActiveTerminal {
  termId: string
  vmId: string
  ownerWebContentsId: number
  session: SshSession
  channel: ClientChannel
  flow: TerminalFlowController
  pendingChunks: Buffer[]
  flushTimer: NodeJS.Timeout | null
  closed: boolean
  exitCode: number | null
  exitSignal: string | null
}

/**
 * Manages interactive SSH terminal sessions on a dedicated per-VM SSH connection,
 * completely isolated from the monitoring/tunnel SSH connection in VmManager.
 *
 * #1, N3, N9: Uses pool generation, pendingSession cancellation, per-terminal session ownership,
 * draining sessions on config edit, and upfront quota reservation.
 */
export class TerminalManager extends EventEmitter {
  private pools = new Map<string, InteractiveVmPool>()
  private terminals = new Map<string, ActiveTerminal>()

  private getPool(vmId: string): InteractiveVmPool {
    let pool = this.pools.get(vmId)
    if (!pool) {
      pool = {
        vmId,
        gen: 0,
        session: null,
        pendingSession: null,
        connecting: null,
        termIds: new Set(),
        pendingOpens: 0,
        idleTimer: null,
        drainingSessions: new Set()
      }
      this.pools.set(vmId, pool)
    }
    return pool
  }

  private clearIdleTimer(pool: InteractiveVmPool): void {
    if (pool.idleTimer) {
      clearTimeout(pool.idleTimer)
      pool.idleTimer = null
    }
  }

  private countTerminalsOnSession(session: SshSession): number {
    let n = 0
    for (const term of this.terminals.values()) {
      if (!term.closed && term.session === session) n++
    }
    return n
  }

  private scheduleIdleDisconnect(pool: InteractiveVmPool): void {
    this.clearIdleTimer(pool)
    if (!pool.session || pool.pendingOpens > 0) return
    if (this.countTerminalsOnSession(pool.session) > 0) return
    const targetSession = pool.session
    pool.idleTimer = setTimeout(() => {
      pool.idleTimer = null
      if (pool.session === targetSession && pool.pendingOpens === 0 && this.countTerminalsOnSession(targetSession) === 0) {
        pool.session = null
        targetSession.end()
      }
    }, IDLE_DISCONNECT_MS)
  }

  private async ensureInteractiveSession(vmId: string, pool: InteractiveVmPool, snapGen: number): Promise<SshSession> {
    const vm = store.getVm(vmId)
    if (!vm) throw new Error('虚拟机不存在')
    if (vm.kind !== 'ssh') throw new Error('演示虚拟机不支持 SSH 终端')

    this.clearIdleTimer(pool)

    if (pool.session?.connected) return pool.session
    if (pool.connecting) return pool.connecting

    const connectPromise = (async (): Promise<SshSession> => {
      const session = new SshSession({ ...vm })
      pool.pendingSession = session
      try {
        await session.connect(store.settings.proxy, {
          allowDirectFallback: store.settings.allowDirectFallback,
          onPinFingerprint: (fp) => {
            if (this.pools.get(vmId) !== pool || pool.gen !== snapGen) return
            const updated = store.patchVm(vmId, { hostFingerprint: fp })
            if (updated) this.emit('vm-updated', redactVm(updated))
          }
        })
      } catch (err) {
        if (pool.pendingSession === session) pool.pendingSession = null
        session.end()
        throw err
      }

      if (pool.pendingSession === session) pool.pendingSession = null

      // #1: Abort immediately if the VM was deleted or its connection settings changed mid-handshake
      if (this.pools.get(vmId) !== pool || pool.gen !== snapGen) {
        session.end()
        throw new Error('虚拟机配置已变更或已移除，请重新打开终端')
      }

      pool.session = session
      // N3: Only finalize terminals owned by THIS specific session instance and close their remote channels
      session.on('close', () => {
        if (pool.session === session) {
          pool.session = null
          this.clearIdleTimer(pool)
        }
        pool.drainingSessions.delete(session)
        for (const [tid, term] of [...this.terminals.entries()]) {
          if (term.session === session) {
            try {
              term.channel.close()
            } catch {
              /* ignore */
            }
            this.finalizeTerminal(tid, 'SSH 连接已断开')
          }
        }
      })
      return session
    })()

    pool.connecting = connectPromise
    try {
      return await connectPromise
    } finally {
      if (pool.connecting === connectPromise) pool.connecting = null
    }
  }

  async open(vmId: string, ownerWebContentsId: number, opts: TermOpenOptions = {}): Promise<TermOpenResult> {
    const vm = store.getVm(vmId)
    if (!vm) throw new Error('虚拟机不存在')
    if (vm.kind !== 'ssh') throw new Error('演示虚拟机不支持 SSH 终端')

    const pool = this.getPool(vmId)
    // N9: Reserve quota slot BEFORE any async await so concurrent open() calls cannot bypass MAX_TERMINALS_PER_VM
    if (pool.termIds.size + pool.pendingOpens >= MAX_TERMINALS_PER_VM) {
      throw new Error(`单台虚拟机最多同时打开 ${MAX_TERMINALS_PER_VM} 个终端，请先关闭部分终端标签`)
    }
    pool.pendingOpens++
    const snapGen = pool.gen

    const releaseReservation = (): void => {
      pool.pendingOpens = Math.max(0, pool.pendingOpens - 1)
    }

    let channel: ClientChannel | null = null
    try {
      const { cols, rows } = clampTerminalSize(opts.cols, opts.rows)
      const cmd = opts.containerId ? buildDockerExecCommand(opts.containerId) : null
      const session = await this.ensureInteractiveSession(vmId, pool, snapGen)

      if (this.pools.get(vmId) !== pool || pool.gen !== snapGen || !session.connected) {
        throw new Error('虚拟机连接已切换，请重试打开终端')
      }

      try {
        channel = cmd ? await session.execPty(cmd, cols, rows) : await session.openShell(cols, rows)
      } catch (e) {
        throw new Error(`打开远端终端失败: ${(e as Error).message}`)
      }

      // Re-verify pool ownership after async channel creation so deleted/edited VMs never gain an orphaned shell
      if (this.pools.get(vmId) !== pool || pool.gen !== snapGen || !session.connected) {
        try {
          channel.close()
        } catch {
          /* ignore */
        }
        channel = null
        throw new Error('虚拟机配置已变更或已移除，已取消打开终端')
      }

      const freshVm = store.getVm(vmId) || vm
      const termId = randomUUID()
      const term: ActiveTerminal = {
        termId,
        vmId,
        ownerWebContentsId,
        session,
        channel,
        flow: new TerminalFlowController(),
        pendingChunks: [],
        flushTimer: null,
        closed: false,
        exitCode: null,
        exitSignal: null
      }

      this.terminals.set(termId, term)
      pool.termIds.add(termId)
      releaseReservation()
      this.clearIdleTimer(pool)

      const pushChunk = (buf: Buffer): void => {
        if (term.closed || buf.length === 0) return
        term.pendingChunks.push(buf)
        if (!term.flushTimer) {
          term.flushTimer = setTimeout(() => this.flush(term), FLUSH_INTERVAL_MS)
        }
      }

      channel.on('data', (d: Buffer) => pushChunk(d))
      channel.stderr?.on('data', (d: Buffer) => pushChunk(d))
      channel.on('exit', (code: number | null, signal?: string | null) => {
        term.exitCode = code ?? null
        term.exitSignal = signal ?? null
      })
      channel.on('error', (err: Error) => {
        try {
          term.channel.close()
        } catch {
          /* ignore */
        }
        this.finalizeTerminal(termId, `终端通道错误: ${err.message}`)
      })
      channel.on('close', () => {
        this.finalizeTerminal(termId)
      })

      const title = opts.containerId
        ? `${opts.containerName || opts.containerId.slice(0, 12)} · ${freshVm.name}`
        : `${freshVm.name} (${freshVm.username}@${freshVm.host})`

      return { termId, title }
    } catch (e) {
      releaseReservation()
      if (channel) {
        try {
          channel.close()
        } catch {
          /* ignore */
        }
      }
      if (this.pools.get(vmId) === pool) this.scheduleIdleDisconnect(pool)
      throw e
    }
  }

  private flush(term: ActiveTerminal): void {
    term.flushTimer = null
    if (term.closed || term.pendingChunks.length === 0) return
    const merged =
      term.pendingChunks.length === 1 ? term.pendingChunks[0] : Buffer.concat(term.pendingChunks)
    term.pendingChunks = []

    const bytes = new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength)
    if (term.flow.onEmit(bytes.byteLength)) {
      try {
        term.channel.pause()
      } catch {
        /* ignore */
      }
    }
    this.emit('data', term.ownerWebContentsId, term.termId, bytes)
  }

  private finalizeTerminal(termId: string, reason?: string): void {
    const term = this.terminals.get(termId)
    if (!term || term.closed) return
    if (term.flushTimer) {
      clearTimeout(term.flushTimer)
      this.flush(term)
    }
    term.closed = true
    this.terminals.delete(termId)

    const pool = this.pools.get(term.vmId)
    if (pool) {
      pool.termIds.delete(termId)
      if (pool.drainingSessions.has(term.session) && this.countTerminalsOnSession(term.session) === 0) {
        pool.drainingSessions.delete(term.session)
        term.session.end()
      }
      this.scheduleIdleDisconnect(pool)
    } else if (this.countTerminalsOnSession(term.session) === 0) {
      term.session.end()
    }

    const payload: TermExitEvent = {
      termId,
      code: term.exitCode,
      signal: term.exitSignal,
      reason
    }
    this.emit('exit', term.ownerWebContentsId, payload)
  }

  write(termId: string, senderId: number, data: string): void {
    const term = this.terminals.get(termId)
    if (!term || term.closed || term.ownerWebContentsId !== senderId) return
    if (typeof data !== 'string' || data.length === 0) return
    try {
      term.channel.write(data)
    } catch {
      /* ignore write on closing channel */
    }
  }

  resize(termId: string, senderId: number, cols: number, rows: number): void {
    const term = this.terminals.get(termId)
    if (!term || term.closed || term.ownerWebContentsId !== senderId) return
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) return
    const clamped = clampTerminalSize(cols, rows)
    try {
      term.channel.setWindow(clamped.rows, clamped.cols, 0, 0)
    } catch {
      /* ignore */
    }
  }

  ack(termId: string, senderId: number, bytes: number): void {
    const term = this.terminals.get(termId)
    if (!term || term.closed || term.ownerWebContentsId !== senderId) return
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return
    if (term.flow.onAck(bytes)) {
      try {
        term.channel.resume()
      } catch {
        /* ignore */
      }
    }
  }

  close(termId: string, senderId: number): void {
    const term = this.terminals.get(termId)
    if (!term || term.ownerWebContentsId !== senderId) return
    try {
      term.channel.close()
    } catch {
      /* ignore */
    }
    this.finalizeTerminal(termId, '已关闭终端')
  }

  /**
   * #1: Mark a VM's interactive pool as stale after connection/credential/proxy/hostKey edits.
   * Aborts any in-flight handshake and ensures new terminals connect with updated config,
   * while allowing already-running user terminals on the previous session to drain cleanly.
   */
  invalidateVm(vmId: string): void {
    const pool = this.pools.get(vmId)
    if (!pool) return
    pool.gen++
    this.clearIdleTimer(pool)
    if (pool.pendingSession) {
      const p = pool.pendingSession
      pool.pendingSession = null
      p.end()
    }
    pool.connecting = null
    if (pool.session) {
      const old = pool.session
      pool.session = null
      if (this.countTerminalsOnSession(old) === 0) {
        old.end()
      } else {
        pool.drainingSessions.add(old)
      }
    }
  }

  invalidateAll(): void {
    for (const vmId of [...this.pools.keys()]) {
      this.invalidateVm(vmId)
    }
  }

  /** Close all active terminals owned by a destroyed/reloaded renderer WebContents. */
  closeAllForOwner(ownerWebContentsId: number): void {
    for (const [tid, term] of [...this.terminals.entries()]) {
      if (term.ownerWebContentsId === ownerWebContentsId) {
        try {
          term.channel.close()
        } catch {
          /* ignore */
        }
        this.finalizeTerminal(tid, '窗口已关闭或重载')
      }
    }
  }

  closeAllForVm(vmId: string): void {
    const pool = this.pools.get(vmId)
    if (!pool) return
    pool.gen++
    this.clearIdleTimer(pool)
    this.pools.delete(vmId)

    if (pool.pendingSession) {
      const p = pool.pendingSession
      pool.pendingSession = null
      p.end()
    }
    pool.connecting = null

    for (const tid of [...pool.termIds]) {
      const term = this.terminals.get(tid)
      if (term) {
        try {
          term.channel.close()
        } catch {
          /* ignore */
        }
        this.finalizeTerminal(tid, '虚拟机已移除')
      }
    }
    if (pool.session) {
      const s = pool.session
      pool.session = null
      s.end()
    }
    for (const ds of [...pool.drainingSessions]) {
      ds.end()
    }
    pool.drainingSessions.clear()
  }

  closeAll(): void {
    for (const vmId of [...this.pools.keys()]) {
      this.closeAllForVm(vmId)
    }
  }
}

export const terminalManager = new TerminalManager()
