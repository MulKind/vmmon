import { EventEmitter } from 'events'
import { app, session as electronSession } from 'electron'
import { existsSync } from 'fs'
import { join } from 'path'
import { SshSession } from './ssh'
import { AgentClient, AgentHttpError } from './agent'
import { redactVm, store } from './store'
import { evaluateServiceAlerts, evaluateVmMetricAlerts } from './coreLogic'
import { notificationHub } from './notifier'
import * as demo from './demo'
import type {
  AgentInfo,
  ConnState,
  Metrics,
  OpenServiceResult,
  Service,
  TopProc,
  VmConfig,
  VmStatus
} from '@shared/types'

const AGENT_FILES = ['vmmon_agent.py', 'install.sh', 'uninstall.sh', 'vmmon-agent.service']
const METRIC_SUSTAIN_MS = 60_000
const METRIC_STALL_MS = 15_000
const SERVICE_DOWN_SUSTAIN_MS = 20_000
const RECOVERY_CLEAR_COOLDOWN_MS = 5 * 60_000
const AUTH_RETRY_DELAY_MS = 60_000
const MAX_KEY_AUTH_RETRIES = 5

export function buildAgentInstallCommand(tmpDir: string, agentPort?: number): string {
  const port = agentPort === undefined ? 9527 : Math.floor(Number(agentPort))
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`无效的 Agent 端口: ${agentPort}`)
  }
  return `if [ "$(id -u)" -eq 0 ]; then sh '${tmpDir}/install.sh' '${tmpDir}/vmmon_agent.py' '${port}'; else sudo -n sh '${tmpDir}/install.sh' '${tmpDir}/vmmon_agent.py' '${port}'; fi 2>&1`
}

export function agentDir(): string {
  const candidates = [
    join(process.resourcesPath || '', 'agent'),
    join(app.getAppPath(), '..', 'agent'),
    join(app.getAppPath(), '..', '..', 'agent')
  ]
  return candidates.find((d) => existsSync(join(d, 'vmmon_agent.py'))) || candidates[1]
}

function partitionFor(vmId: string, svcId: string): string {
  return 'persist:svc-' + (vmId + '-' + svcId).replace(/[^a-zA-Z0-9_-]/g, '_')
}

/** Live runtime for one VM. */
class VmRuntime {
  session: SshSession | null = null
  private pendingSession: SshSession | null = null
  private gen = 0
  agent: AgentClient | null = null
  status: VmStatus
  info: AgentInfo | null = null
  services: Service[] = []
  private stopped = true
  private timers: NodeJS.Timeout[] = []
  private retry: NodeJS.Timeout | null = null
  private agentProbeTimer: NodeJS.Timeout | null = null
  private backoff = 3000
  private authFailCount = 0
  private metricFails = 0
  private busyMetricsToken: object | null = null
  private busyServicesToken: object | null = null
  private attachSeq = 0
  private activeAttach: { gen: number; seq: number } | null = null
  private wasConnected = false
  private connectedSince: number | null = null
  private vmOfflineRecoveryCleared = false
  private lastMetricTs: number | null = null
  private lastMetricChangedAt: number | null = null
  private metricAlertSince = new Map<string, number>()
  private serviceDownSince = new Map<string, number>()
  private serviceHealthySince = new Map<string, number>()
  private serviceRecoveryCleared = new Set<string>()

  constructor(
    public vm: VmConfig,
    private mgr: VmManager
  ) {
    this.status = { vmId: vm.id, state: 'disconnected', since: Date.now() }
  }

  currentGen(): number {
    return this.gen
  }

  setStatus(state: ConnState, message?: string, now = Date.now()): void {
    const resolvedForwardMode = this.session?.getResolvedForwardMode()
    if (
      this.status.state === state &&
      this.status.message === message &&
      this.status.resolvedForwardMode === resolvedForwardMode
    ) {
      return
    }
    const prevState = this.status.state
    this.status = { vmId: this.vm.id, state, message, since: now, resolvedForwardMode }
    this.mgr.emit('status', this.status)
    if (state === 'connected') {
      this.wasConnected = true
      if (this.connectedSince === null) {
        this.connectedSince = now
        this.vmOfflineRecoveryCleared = false
      }
    } else {
      this.connectedSince = null
      this.vmOfflineRecoveryCleared = false
      if (
        state === 'error' &&
        this.wasConnected &&
        prevState !== 'error' &&
        this.vm.kind !== 'demo' &&
        store.settings.vmAlertRules?.enabled &&
        store.settings.vmAlertRules?.alertOnOffline
      ) {
        notificationHub.notify(
          {
            key: `vm:${this.vm.id}:offline`,
            level: 'critical',
            source: 'vm',
            title: `虚拟机连接断开 · ${this.vm.name}`,
            body: message || 'SSH 连接意外断开，正在尝试自动重连'
          },
          { now }
        )
      }
    }
  }

  start(): void {
    this.stopped = false
    void this.connect()
  }

  stop(): void {
    this.stopped = true
    this.gen++
    this.clearTimers()
    if (this.retry) clearTimeout(this.retry)
    this.retry = null
    this.agent?.destroy()
    this.agent = null
    this.pendingSession?.end()
    this.pendingSession = null
    this.session?.end()
    this.session = null
    this.activeAttach = null
    this.authFailCount = 0
    this.backoff = 3000
    this.clearAlertTimers()
    this.setStatus('disconnected')
  }

  private clearAlertTimers(): void {
    this.lastMetricTs = null
    this.lastMetricChangedAt = null
    this.metricAlertSince.clear()
    this.serviceDownSince.clear()
    this.serviceHealthySince.clear()
    this.serviceRecoveryCleared.clear()
  }

  private maybeClearVmOfflineCooldown(now: number): void {
    if (
      this.status.state === 'connected' &&
      this.connectedSince !== null &&
      !this.vmOfflineRecoveryCleared &&
      now - this.connectedSince >= RECOVERY_CLEAR_COOLDOWN_MS
    ) {
      notificationHub.clearCooldownKey(`vm:${this.vm.id}:offline`)
      this.vmOfflineRecoveryCleared = true
    }
  }

  resetTargetData(): void {
    this.info = null
    this.services = []
    this.wasConnected = false
    this.clearAlertTimers()
  }

  private clearTimers(): void {
    this.timers.forEach((t) => clearInterval(t))
    this.timers = []
    if (this.agentProbeTimer) {
      clearInterval(this.agentProbeTimer)
      this.agentProbeTimer = null
    }
  }

  private scheduleAgentProbe(expectedGen: number): void {
    if (this.stopped || this.gen !== expectedGen || this.agentProbeTimer) return
    this.agentProbeTimer = setInterval(() => {
      if (this.stopped || this.gen !== expectedGen || !this.session?.connected || this.status.state === 'connected') return
      void this.attachAgent(expectedGen)
    }, 15000)
  }

  private scheduleReconnect(expectedGen: number, delayMs?: number): void {
    if (this.stopped || this.gen !== expectedGen || this.retry) return
    const wait = delayMs ?? this.backoff
    if (delayMs === undefined) this.backoff = Math.min(this.backoff * 2, 60000)
    this.retry = setTimeout(() => {
      this.retry = null
      if (this.stopped || this.gen !== expectedGen) return
      void this.connect()
    }, wait)
  }

  async connect(): Promise<void> {
    if (this.stopped) return
    // N4: Always reload latest VM config from store before connecting (e.g. hostFingerprint pinned by TerminalManager)
    const freshVm = store.getVm(this.vm.id)
    if (freshVm) this.vm = freshVm
    const myGen = ++this.gen
    this.clearTimers()
    if (this.retry) {
      clearTimeout(this.retry)
      this.retry = null
    }
    this.agent?.destroy()
    this.agent = null
    this.busyMetricsToken = null
    this.busyServicesToken = null
    this.pendingSession?.end()
    this.pendingSession = null
    this.session?.end()
    this.session = null
    this.activeAttach = null
    this.clearAlertTimers()

    if (this.vm.kind === 'demo') {
      this.setStatus('connecting')
      await new Promise((r) => setTimeout(r, 400))
      if (this.stopped || this.gen !== myGen) return
      this.info = demo.demoInfo(this.vm.id, this.vm.name)
      this.mgr.emit('info', this.vm.id, this.info)
      this.setStatus('connected')
      this.startPolling()
      return
    }

    this.setStatus('connecting')
    const session = new SshSession(this.vm)
    this.pendingSession = session
    try {
      await session.connect(store.settings.proxy, {
        allowDirectFallback: store.settings.allowDirectFallback,
        onPinFingerprint: (fp) => {
          if (this.gen !== myGen) return
          const updated = store.patchVm(this.vm.id, { hostFingerprint: fp })
          if (updated) {
            this.vm = updated
            this.mgr.emit('vm-updated', redactVm(updated))
          }
        }
      })
    } catch (e) {
      if (this.pendingSession === session) this.pendingSession = null
      session.end()
      if (this.stopped || this.gen !== myGen) return
      const err = e as Error & { level?: string }
      const msg = err.message || String(e)
      const isAuthErr = err.level === 'client-authentication' || /authentication methods failed/i.test(msg)
      if (/主机公钥指纹不匹配/i.test(msg)) {
        this.setStatus('error', 'SSH 连接失败: ' + msg)
        return
      }
      if ((err as { code?: string }).code === 'SSH_2FA_UNSUPPORTED' || /二次验证/i.test(msg)) {
        this.setStatus('error', '该服务器要求二次验证，暂不支持')
        return
      }
      if (isAuthErr) {
        if (this.vm.authType === 'password') {
          this.setStatus('error', 'SSH 密码认证失败，已停止自动重连，请编辑虚拟机修改凭据后重试')
          return
        }
        this.authFailCount++
        if (this.authFailCount > MAX_KEY_AUTH_RETRIES) {
          this.setStatus(
            'error',
            `SSH 密钥/Agent 认证连续失败 ${MAX_KEY_AUTH_RETRIES} 次，已停止自动重连，请检查凭据或编辑虚拟机后重试`
          )
          return
        }
        this.setStatus('error', `SSH 认证失败（${this.authFailCount}/${MAX_KEY_AUTH_RETRIES}），60 秒后重试…`)
        this.scheduleReconnect(myGen, AUTH_RETRY_DELAY_MS)
        return
      }
      this.authFailCount = 0
      this.setStatus('error', 'SSH 连接失败: ' + msg)
      this.scheduleReconnect(myGen)
      return
    }
    this.authFailCount = 0
    if (this.pendingSession === session) this.pendingSession = null
    if (this.stopped || this.gen !== myGen) {
      session.end()
      return
    }
    this.session = session
    session.on('forward-mode', (mode: 'direct-tcpip' | 'exec-relay') => {
      if (this.gen !== myGen || this.session !== session) return
      if (this.status.resolvedForwardMode !== mode) {
        this.status = { ...this.status, resolvedForwardMode: mode }
        this.mgr.emit('status', this.status)
      }
    })
    session.on('close', () => {
      if (this.gen !== myGen || this.session !== session) return
      // M-03: Increment generation on SSH close so any in-flight attach/poll/install from this session aborts cleanly
      const closeGen = ++this.gen
      this.clearTimers()
      this.agent?.destroy()
      this.agent = null
      this.session = null
      this.activeAttach = null
      this.clearAlertTimers()
      if (!this.stopped) {
        this.setStatus('error', 'SSH 连接已断开，正在重连…')
        this.scheduleReconnect(closeGen)
      }
    })
    await this.attachAgent(myGen)
  }

  /** Open tunnel to the agent and verify it; sets no-agent state when missing. */
  async attachAgent(expectedGen = this.gen, force = false): Promise<{ ok: boolean; message?: string }> {
    const session = this.session
    if (!session || this.stopped || this.gen !== expectedGen) {
      return { ok: false, message: 'SSH 会话未就绪' }
    }
    if (!force && this.activeAttach && this.activeAttach.gen === expectedGen) {
      return { ok: this.status.state === 'connected', message: this.status.message }
    }
    // M-03: Assign a unique sequence so a forced attach supersedes any earlier probe of the same generation
    const mySeq = ++this.attachSeq
    this.activeAttach = { gen: expectedGen, seq: mySeq }
    const isCurrent = (): boolean =>
      !this.stopped && this.gen === expectedGen && this.session === session && this.attachSeq === mySeq
    let candidateAgent: AgentClient | null = null
    try {
      if (!this.vm.agentToken) {
        const tok = await this.readRemoteToken(session)
        if (!isCurrent()) return { ok: false, message: '连接已切换' }
        if (tok) this.vm = store.patchVm(this.vm.id, { agentToken: tok }) || this.vm
      }
      if (!this.vm.agentToken) {
        const msg = 'VM 上未检测到 VMMon Agent，请点击“安装 Agent”'
        this.setStatus('no-agent', msg)
        this.scheduleAgentProbe(expectedGen)
        return { ok: false, message: msg }
      }
      // B1: Connect AgentClient directly over SshSession.openStream('agent') so structured errors
      // like RELAY_SLOT_EXHAUSTED propagate verbatim without getting swallowed by a local TCP listener.
      const agentPort = this.vm.agentPort || 9527
      const streamOpener = (opts: { timeoutMs: number; signal: AbortSignal }) =>
        session.openStream('127.0.0.1', agentPort, undefined, 'agent', opts)
      candidateAgent = new AgentClient(streamOpener, this.vm.agentToken, agentPort)
      let nextInfo: AgentInfo
      try {
        nextInfo = await candidateAgent.get<AgentInfo>('/api/v1/info')
      } catch (e) {
        if (!isCurrent()) {
          candidateAgent.destroy()
          return { ok: false, message: '连接已切换' }
        }
        if (e instanceof AgentHttpError && e.status === 401) {
          const tok = await this.readRemoteToken(session)
          if (!isCurrent()) {
            candidateAgent.destroy()
            return { ok: false, message: '连接已切换' }
          }
          if (tok && tok !== this.vm.agentToken) {
            this.vm = store.patchVm(this.vm.id, { agentToken: tok }) || this.vm
            candidateAgent.destroy()
            candidateAgent = new AgentClient(streamOpener, tok, agentPort)
            nextInfo = await candidateAgent.get<AgentInfo>('/api/v1/info')
          } else {
            candidateAgent.destroy()
            throw new Error('Agent Token 无效')
          }
        } else {
          candidateAgent.destroy()
          throw e
        }
      }
      if (!isCurrent()) {
        candidateAgent.destroy()
        return { ok: false, message: '连接已切换' }
      }
      this.agent?.destroy()
      this.agent = candidateAgent
      this.busyMetricsToken = null
      this.busyServicesToken = null
      candidateAgent = null
      this.info = nextInfo
      this.mgr.emit('info', this.vm.id, this.info)
      this.backoff = 3000
      this.metricFails = 0
      this.setStatus('connected')
      this.startPolling()
      return { ok: true }
    } catch (e) {
      candidateAgent?.destroy()
      if (!isCurrent()) return { ok: false, message: '连接已切换' }
      const msg = (e as Error).message || String(e)
      const missing = /ECONNRESET|socket hang up|Connection refused|ECONNREFUSED|Channel open failure/i.test(msg)
      const statusMsg = missing ? 'Agent 未运行（端口无响应），请安装或重启 Agent' : 'Agent 错误: ' + msg
      this.setStatus('no-agent', statusMsg)
      this.scheduleAgentProbe(expectedGen)
      return { ok: false, message: statusMsg }
    } finally {
      if (this.activeAttach?.seq === mySeq) this.activeAttach = null
    }
  }

  private async readRemoteToken(session: SshSession): Promise<string | undefined> {
    try {
      const r = await session.exec('sudo -n cat /etc/vmmon-agent/config.json 2>/dev/null || cat /etc/vmmon-agent/config.json 2>/dev/null', { timeoutMs: 10000 })
      const j = JSON.parse(r.stdout || '{}') as { token?: string }
      return j.token || undefined
    } catch {
      return undefined
    }
  }

  private startPolling(): void {
    this.clearTimers()
    const s = store.settings
    const mtick = (): void => void this.pollMetrics()
    const stick = (): void => void this.pollServices()
    mtick()
    stick()
    this.timers.push(setInterval(mtick, Math.max(500, s.metricsIntervalMs)))
    this.timers.push(setInterval(stick, Math.max(2000, s.servicesIntervalMs)))
  }

  reschedulePolling(): void {
    if (this.stopped || this.status.state !== 'connected') return
    if (this.vm.kind !== 'demo' && !this.agent) return
    this.startPolling()
  }

  private async pollMetrics(now = Date.now()): Promise<void> {
    // B3: Bind poll in-flight guard and write-back check to both generation AND current AgentClient identity
    const agent = this.vm.kind === 'demo' ? null : this.agent
    if (this.vm.kind !== 'demo' && !agent) return
    const token = agent || this
    if (this.busyMetricsToken === token) return
    this.busyMetricsToken = token
    const myGen = this.gen
    const isSameOwner = (): boolean =>
      !this.stopped && this.gen === myGen && (this.vm.kind === 'demo' || this.agent === agent)
    try {
      let m: Metrics
      if (this.vm.kind === 'demo') m = demo.demoMetrics(this.vm.id)
      else m = await agent!.get<Metrics>('/api/v1/metrics', 5000)
      if (!isSameOwner()) return
      this.metricFails = 0
      if (this.status.state !== 'connected') this.setStatus('connected', undefined, now)
      this.maybeClearVmOfflineCooldown(now)
      // R05: Ignore duplicate metric samples (same ts from the same connection) so they never
      // advance sustained alert timers or pollute history; never compare server vs PC clocks.
      const sampleTs = typeof m.ts === 'number' && Number.isFinite(m.ts) ? m.ts : null
      if (this.vm.kind !== 'demo' && sampleTs !== null && this.lastMetricTs !== null && sampleTs === this.lastMetricTs) {
        if (this.lastMetricChangedAt !== null && now - this.lastMetricChangedAt >= METRIC_STALL_MS) {
          this.metricAlertSince.clear()
        }
        return
      }
      this.lastMetricTs = sampleTs
      this.lastMetricChangedAt = now
      this.mgr.emit('metrics', this.vm.id, m)
      if (this.vm.kind !== 'demo' && store.settings.vmAlertRules?.enabled) {
        const alerts = evaluateVmMetricAlerts(this.vm.id, this.vm.name, m, store.settings.vmAlertRules)
        const activeSustained = new Set<string>()
        for (const a of alerts) {
          if (a.key.endsWith(':cpu-high') || a.key.endsWith(':mem-high')) {
            activeSustained.add(a.key)
            const since = this.metricAlertSince.get(a.key)
            if (since === undefined) {
              this.metricAlertSince.set(a.key, now)
            } else if (now - since >= METRIC_SUSTAIN_MS) {
              notificationHub.notify(a, { now })
            }
          } else {
            notificationHub.notify(a, { now })
          }
        }
        for (const k of [...this.metricAlertSince.keys()]) {
          if (!activeSustained.has(k)) this.metricAlertSince.delete(k)
        }
      } else {
        this.metricAlertSince.clear()
      }
    } catch (e) {
      if (!isSameOwner()) return
      // B1 / M-02: Local exec-relay slot saturation should not force a full SSH reconnect
      if ((e as { code?: string })?.code === 'RELAY_SLOT_EXHAUSTED') {
        console.warn(`[${this.vm.name}] metrics poll delayed: ${(e as Error).message}`)
        return
      }
      this.metricFails++
      if (this.metricFails === 3) this.setStatus('error', '获取指标失败: ' + (e as Error).message)
      if (this.metricFails >= 6) {
        this.metricFails = 0
        this.session?.end() // triggers reconnect
      }
    } finally {
      if (this.busyMetricsToken === token) this.busyMetricsToken = null
    }
  }

  async pollServices(now = Date.now()): Promise<void> {
    const agent = this.vm.kind === 'demo' ? null : this.agent
    if (this.vm.kind !== 'demo' && !agent) return
    const token = agent || this
    if (this.busyServicesToken === token) return
    this.busyServicesToken = token
    const myGen = this.gen
    const isSameOwner = (): boolean =>
      !this.stopped && this.gen === myGen && (this.vm.kind === 'demo' || this.agent === agent)
    try {
      let list: Service[]
      if (this.vm.kind === 'demo') list = demo.demoServices(this.vm.id).map((x) => ({ ...x }))
      else list = (await agent!.get<{ services: Service[] }>('/api/v1/services', 8000)).services || []
      if (!isSameOwner()) return
      this.services = list
      this.maybeClearVmOfflineCooldown(now)
      this.mgr.emit('services', this.vm.id, list)
      if (this.vm.kind !== 'demo' && store.settings.vmAlertRules?.enabled) {
        const overrides = this.vm.serviceOverrides || {}
        const visible = list.filter((s) => !overrides[s.id]?.hidden)
        const alerts = evaluateServiceAlerts(this.vm.id, this.vm.name, visible, store.settings.vmAlertRules)
        const activeDown = new Set(alerts.map((a) => a.key))
        const visibleKeys = new Set<string>()
        for (const s of visible) {
          const key = `svc:${this.vm.id}:${s.id}:down`
          visibleKeys.add(key)
          if (activeDown.has(key)) {
            this.serviceHealthySince.delete(key)
            this.serviceRecoveryCleared.delete(key)
          } else if (!this.serviceRecoveryCleared.has(key)) {
            const healthySince = this.serviceHealthySince.get(key)
            if (healthySince === undefined) {
              this.serviceHealthySince.set(key, now)
            } else if (now - healthySince >= RECOVERY_CLEAR_COOLDOWN_MS) {
              notificationHub.clearCooldownKey(key)
              this.serviceRecoveryCleared.add(key)
            }
          }
        }
        for (const k of [...this.serviceHealthySince.keys()]) {
          if (!visibleKeys.has(k)) this.serviceHealthySince.delete(k)
        }
        for (const k of [...this.serviceRecoveryCleared]) {
          if (!visibleKeys.has(k)) this.serviceRecoveryCleared.delete(k)
        }
        for (const k of [...this.serviceDownSince.keys()]) {
          if (!activeDown.has(k)) this.serviceDownSince.delete(k)
        }
        for (const a of alerts) {
          const since = this.serviceDownSince.get(a.key)
          if (since === undefined) {
            this.serviceDownSince.set(a.key, now)
          } else if (now - since >= SERVICE_DOWN_SUSTAIN_MS) {
            notificationHub.notify(a, { now })
          }
        }
      } else {
        this.serviceDownSince.clear()
        this.serviceHealthySince.clear()
        this.serviceRecoveryCleared.clear()
      }
    } catch (e) {
      if (!isSameOwner()) return
      console.warn(`[${this.vm.name}] services poll failed`, (e as Error).message)
    } finally {
      if (this.busyServicesToken === token) this.busyServicesToken = null
    }
  }
}

export class VmManager extends EventEmitter {
  private rts = new Map<string, VmRuntime>()
  private actionQueues = new Map<string, Promise<unknown>>()
  /** origins (host:port) for which TLS errors are accepted (our own tunnels to self-signed panels) */
  trustedOrigins = new Set<string>()

  init(): void {
    for (const vm of store.vms) this.ensure(vm).start()
  }

  private ensure(vm: VmConfig): VmRuntime {
    let rt = this.rts.get(vm.id)
    if (!rt) {
      rt = new VmRuntime(vm, this)
      this.rts.set(vm.id, rt)
    }
    return rt
  }

  rt(id: string): VmRuntime {
    const r = this.rts.get(id)
    if (!r) throw new Error('VM 不存在')
    return r
  }

  statuses(): VmStatus[] {
    return [...this.rts.values()].map((r) => r.status)
  }

  infos(): Record<string, AgentInfo> {
    const o: Record<string, AgentInfo> = {}
    for (const [id, r] of this.rts) if (r.info) o[id] = r.info
    return o
  }

  servicesAll(): Record<string, Service[]> {
    const o: Record<string, Service[]> = {}
    for (const [id, r] of this.rts) o[id] = r.services
    return o
  }

  saveVm(vm: VmConfig): VmConfig {
    const old = store.getVm(vm.id) ? { ...store.getVm(vm.id)! } : undefined
    const saved = store.upsertVm(vm)
    const rt = this.rts.get(saved.id)
    const connChanged =
      !old ||
      [
        'host',
        'port',
        'username',
        'authType',
        'privateKeyPath',
        'passphrase',
        'password',
        'hostFingerprint',
        'forwardMode',
        'agentPort',
        'agentToken',
        'kind'
      ].some((k) => (old as unknown as Record<string, unknown>)[k] !== (saved as unknown as Record<string, unknown>)[k])
    const targetChanged = Boolean(
      old && (old.host !== saved.host || old.port !== saved.port || old.kind !== saved.kind)
    )
    if (rt) {
      rt.vm = saved
      if (connChanged) {
        rt.stop()
        if (targetChanged) {
          rt.resetTargetData()
          this.emit('reset', saved.id)
        }
        rt.start()
      }
    } else this.ensure(saved).start()
    return redactVm(saved)
  }

  deleteVm(id: string): void {
    const rt = this.rts.get(id)
    const svcIds = new Set<string>([
      ...(rt?.services.map((s) => s.id) || []),
      ...Object.keys(rt?.vm.serviceOverrides || {})
    ])
    const tunnelPorts = store.tunnelPortsForVm(id)
    // R03: Persist deletion first; if disk write fails, keep active runtime and tunnels intact
    store.deleteVm(id)
    for (const p of tunnelPorts) {
      this.trustedOrigins.delete(`127.0.0.1:${p}`)
    }
    for (const svcId of svcIds) {
      const part = partitionFor(id, svcId)
      void electronSession.fromPartition(part).clearStorageData().catch(() => {})
    }
    rt?.stop()
    this.rts.delete(id)
  }

  reconnect(id: string): void {
    const rt = this.rt(id)
    rt.vm = store.getVm(id) || rt.vm
    rt.stop()
    rt.start()
  }

  restartAll(): void {
    for (const rt of this.rts.values()) {
      rt.stop()
      rt.start()
    }
  }

  rescheduleAllPolling(): void {
    for (const rt of this.rts.values()) {
      rt.reschedulePolling()
    }
  }

  async logs(vmId: string, svcId: string, lines = 200): Promise<string[]> {
    const rt = this.rt(vmId)
    if (rt.vm.kind === 'demo') return demo.demoLogs(svcId)
    if (!rt.agent) throw new Error('Agent 未连接')
    const r = await rt.agent.get<{ lines: string[] }>(`/api/v1/services/${encodeURIComponent(svcId)}/logs?lines=${lines}`, 15000)
    return r.lines || []
  }

  async action(vmId: string, svcId: string, action: 'start' | 'stop' | 'restart'): Promise<{ ok: boolean; output: string }> {
    const snapRt = this.rt(vmId)
    const target = { host: snapRt.vm.host, port: snapRt.vm.port, kind: snapRt.vm.kind }
    const prev = this.actionQueues.get(vmId) || Promise.resolve()
    const run = async (): Promise<{ ok: boolean; output: string }> => {
      const rt = this.rts.get(vmId)
      if (!rt) throw new Error('虚拟机已删除，已取消排队中的服务操作')
      if (rt.vm.host !== target.host || rt.vm.port !== target.port || rt.vm.kind !== target.kind) {
        throw new Error('虚拟机目标地址已变更，已取消排队中的服务操作')
      }
      let res: { ok: boolean; output: string }
      if (rt.vm.kind === 'demo') {
        demo.demoAction(vmId, svcId, action)
        res = { ok: true, output: '' }
      } else {
        if (!rt.agent) throw new Error('Agent 未连接')
        res = await rt.agent.post(`/api/v1/services/${encodeURIComponent(svcId)}/action`, { action }, 60000)
      }
      setTimeout(() => void rt.pollServices(), 800)
      return res
    }
    const next = prev.then(run)
    // G3: Store a swallowed tail so failed actions never trigger unhandledRejection while callers still receive the error
    const tail = next
      .catch(() => {})
      .finally(() => {
        if (this.actionQueues.get(vmId) === tail) this.actionQueues.delete(vmId)
      })
    this.actionQueues.set(vmId, tail)
    return next
  }

  async top(vmId: string): Promise<TopProc[]> {
    const rt = this.rt(vmId)
    if (rt.vm.kind === 'demo') return demo.demoTop()
    if (!rt.agent) throw new Error('Agent 未连接')
    return (await rt.agent.get<{ procs: TopProc[] }>('/api/v1/top?n=15')).procs || []
  }

  private allocPort(key: string): number {
    const known = store.getTunnelPort(key)
    if (known) return known
    const used = store.usedTunnelPorts()
    let p = 21000
    while (used.has(p)) p++
    store.setTunnelPort(key, p)
    return p
  }

  async openService(vmId: string, svcId: string): Promise<OpenServiceResult> {
    const rt = this.rt(vmId)
    const svc = rt.services.find((s) => s.id === svcId)
    if (!svc) throw new Error('服务不存在或已消失')
    const ov = rt.vm.serviceOverrides?.[svcId] || {}
    const title = ov.displayName || svc.display_name || svc.name
    const partition = partitionFor(vmId, svcId)

    if (ov.openMode === 'url' && ov.externalUrl) {
      let parsed: URL
      try {
        parsed = new URL(ov.externalUrl)
      } catch {
        throw new Error('外部 URL 格式不合法')
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('外部 URL 仅允许 http:// 或 https:// 协议')
      }
      return { url: parsed.toString(), partition, title }
    }

    const scheme = ov.scheme || svc.web?.scheme || 'http'
    const port = ov.port || svc.web?.port || svc.ports[0]?.host_port || svc.ports[0]?.port
    const path = ov.path ?? svc.web?.path ?? '/'
    if (!port) throw new Error('该服务没有可访问的 Web 端口，可在“服务设置”中手动指定')

    if (rt.vm.kind === 'demo') {
      const dp = await demo.ensureDemoServer()
      return { url: `http://127.0.0.1:${dp}/svc/${encodeURIComponent(title)}${path}`, partition, title }
    }

    if (!rt.session) throw new Error('SSH 未连接')
    const bind = svc.ports.find((p) => (p.host_port || p.port) === port)?.bind || '127.0.0.1'
    // B9: Preserve explicit IPv6 loopback `::1`; only map wildcard/IPv4 loopback binds to `127.0.0.1`
    const normBind = bind.trim().toLowerCase().replace(/^\[|\]$/g, '')
    const remoteHost =
      normBind === '::1'
        ? '::1'
        : ['0.0.0.0', '::', '*', '', '127.0.0.1', 'localhost'].includes(normBind)
          ? '127.0.0.1'
          : bind
    const key = `${vmId}|${svcId}`
    const t = await rt.session.openTunnel(key, remoteHost, port, this.allocPort(key), (closedPort) => {
      this.trustedOrigins.delete(`127.0.0.1:${closedPort}`)
    })
    if (t.localPort !== store.getTunnelPort(key)) store.setTunnelPort(key, t.localPort)
    this.trustedOrigins.add(`127.0.0.1:${t.localPort}`)
    const p = path.startsWith('/') ? path : '/' + path
    return { url: `${scheme}://127.0.0.1:${t.localPort}${p}`, partition, title }
  }

  async installAgent(vmId: string, log: (line: string) => void): Promise<void> {
    const rt = this.rt(vmId)
    if (rt.vm.kind === 'demo') {
      for (const l of ['[demo] 上传 agent…', '[demo] 安装 systemd 服务…', '[demo] 完成']) {
        log(l)
        await new Promise((r) => setTimeout(r, 400))
      }
      return
    }
    const s = rt.session
    const startGen = rt.currentGen()
    if (!s?.connected) throw new Error('SSH 未连接，无法安装')
    const dir = agentDir()
    for (const f of AGENT_FILES) if (!existsSync(join(dir, f))) throw new Error(`缺少 Agent 文件: ${join(dir, f)}`)
    log(`本地 Agent 目录: ${dir}`)
    const mk = await s.exec('umask 077 && mktemp -d /tmp/vmmon.XXXXXXXXXX', { timeoutMs: 15000 })
    const tmpDir = mk.stdout.trim().split(/\r?\n/).pop()?.trim() || ''
    if (mk.code !== 0 || !/^\/tmp\/vmmon\.[A-Za-z0-9_-]{6,}$/.test(tmpDir)) {
      throw new Error(`无法在远端创建安全临时目录: ${mk.stderr || mk.stdout}`)
    }
    try {
      for (const f of AGENT_FILES) {
        log(`上传 ${f} …`)
        await s.upload(join(dir, f), `${tmpDir}/${f}`)
      }
      log('执行安装脚本…')
      let token = ''
      const installCmd = buildAgentInstallCommand(tmpDir, rt.vm.agentPort)
      const r = await s.exec(installCmd, {
        timeoutMs: 180000,
        onLine: (l) => {
          const m = /^VMMON_TOKEN=([0-9a-fA-F]+)\s*$/.exec(l.trim())
          if (m) token = m[1]
          else if (l.trim()) log(l)
        }
      })
      if (r.code !== 0 || !token) {
        if (/password is required|a terminal is required/i.test(r.stdout + r.stderr))
          throw new Error('当前用户需要 sudo 密码。请使用有免密 sudo 的账号（GCP 默认账号均有），或手动执行 agent/install.sh')
        throw new Error(`安装失败（退出码 ${r.code}）`)
      }
      // M-04: Verify the VM did not reconnect or change endpoint during installation before persisting token
      if (rt.session !== s || rt.currentGen() !== startGen) {
        throw new Error('安装期间虚拟机连接已切换或重连，已取消写入 Token 以避免跨会话污染')
      }
      log('安装成功，Token 已保存，正在验证客户端隧道连通性…')
      const updated = store.patchVm(vmId, { agentToken: token })
      if (updated) {
        rt.vm = updated
        this.emit('vm-updated', redactVm(updated))
      }
      const verify = await rt.attachAgent(startGen, true)
      if (!verify.ok) {
        throw new Error(`远端 Agent 已安装，但客户端隧道连通验证失败：${verify.message || '请检查 Agent 端口与 SSH 转发模式'}`)
      }
      log('客户端隧道验证通过，监控已启动')
    } finally {
      await s.exec(`rm -rf '${tmpDir}'`, { timeoutMs: 10000 }).catch(() => {})
    }
  }
}

export const manager = new VmManager()
