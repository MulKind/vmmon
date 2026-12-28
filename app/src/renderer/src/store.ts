import { reactive, computed, markRaw } from 'vue'
import type {
  AgentInfo,
  BudgetAlertItem,
  CloudBillingAccount,
  CloudBillingSummary,
  Metrics,
  Service,
  Settings,
  VmConfig,
  VmStatus
} from '@shared/types'

export const HISTORY = 900 // points kept per VM (~15 min at 1s)

export interface Sample {
  t: number
  cpu: number
  mem: number
  rx: number
  tx: number
  dr: number
  dw: number
  load: number
}

export interface Tab {
  id: string
  tabType: 'browser' | 'terminal'
  vmId: string
  svcId: string | null
  /** Service whose SSH tunnel serves this tab; unlike svcId it is kept on popup tabs */
  tunnelSvcId?: string
  title: string
  url: string
  partition: string
  kind: string
  wcId?: number
  /** Active SSH terminal session id when tabType === 'terminal' */
  termId?: string
  /** Optional hex Docker container ID for docker exec PTY tabs */
  containerId?: string
  containerName?: string
  /** Live status indicators shown in the top tab bar */
  loading?: boolean
  termStatus?: 'connecting' | 'connected' | 'closed' | 'error'
}

export const state = reactive({
  ready: false,
  vms: [] as VmConfig[],
  settings: null as Settings | null,
  statuses: {} as Record<string, VmStatus>,
  targetRevision: {} as Record<string, number>,
  infos: {} as Record<string, AgentInfo>,
  metrics: {} as Record<string, Metrics>,
  history: {} as Record<string, Sample[]>,
  services: {} as Record<string, Service[]>,
  cloudBillingAccounts: [] as CloudBillingAccount[],
  cloudBillingSummaries: {} as Record<string, CloudBillingSummary>,
  budgetAlerts: [] as BudgetAlertItem[],
  view: 'overview' as 'overview' | 'vm' | 'billing',
  selectedVm: null as string | null,
  tabs: [] as Tab[],
  activeTab: 'home' as string,
  toasts: [] as { id: number; text: string; type: 'info' | 'error' | 'ok' }[]
})

let toastId = 0
export function toast(text: string, type: 'info' | 'error' | 'ok' = 'info'): void {
  const id = ++toastId
  state.toasts.push({ id, text, type })
  setTimeout(() => {
    const i = state.toasts.findIndex((t) => t.id === id)
    if (i >= 0) state.toasts.splice(i, 1)
  }, type === 'error' ? 7500 : 3000)
}

// ---------- Global Styled Confirm Dialog ----------

export interface ConfirmOptions {
  title: string
  message: string
  confirmText?: string
  cancelText?: string
  danger?: boolean
}

export const confirmState = reactive({
  open: false,
  title: '',
  message: '',
  confirmText: '确定',
  cancelText: '取消',
  danger: false
})

let confirmResolver: ((ok: boolean) => void) | null = null

export function askConfirm(opts: ConfirmOptions): Promise<boolean> {
  if (confirmResolver) {
    confirmResolver(false)
    confirmResolver = null
  }
  confirmState.title = opts.title
  confirmState.message = opts.message
  confirmState.confirmText = opts.confirmText || '确定'
  confirmState.cancelText = opts.cancelText || '取消'
  confirmState.danger = Boolean(opts.danger)
  confirmState.open = true
  return new Promise<boolean>((resolve) => {
    confirmResolver = resolve
  })
}

export function resolveConfirm(ok: boolean): void {
  confirmState.open = false
  const r = confirmResolver
  confirmResolver = null
  r?.(ok)
}

export function vmById(id: string | null): VmConfig | undefined {
  return state.vms.find((v) => v.id === id)
}

// Keep demo accounts accessible in the table, but never mix them into real totals.
export const billingTotalAccounts = computed(() => {
  const real = state.cloudBillingAccounts.filter((account) => account.mode !== 'demo')
  return real.length ? real : state.cloudBillingAccounts
})

export const selectedVm = computed(() => vmById(state.selectedVm))

export function visibleServices(vmId: string): Service[] {
  const vm = vmById(vmId)
  const ov = vm?.serviceOverrides || {}
  return (state.services[vmId] || [])
    .filter((s) => !ov[s.id]?.hidden)
    .map((s) => (ov[s.id]?.displayName ? { ...s, display_name: ov[s.id]!.displayName! } : s))
}

export function healthCounts(vmId: string): Record<string, number> {
  const c: Record<string, number> = { healthy: 0, degraded: 0, down: 0, stopped: 0, unknown: 0 }
  for (const s of visibleServices(vmId)) c[s.health] = (c[s.health] || 0) + 1
  return c
}

function pushSample(vmId: string, m: Metrics): void {
  // keep history arrays non-reactive-deep for perf; replace array ref to trigger updates
  const prev = state.history[vmId] || []
  if (prev.at(-1)?.t === m.ts * 1000) return
  const maxPoints = Math.max(60, Math.min(3600, Number(state.settings?.historyPoints) || HISTORY))
  const s: Sample = {
    t: m.ts * 1000,
    cpu: m.cpu.percent,
    mem: m.mem.percent,
    rx: m.net.rx_bps,
    tx: m.net.tx_bps,
    dr: m.disk_io.read_bps,
    dw: m.disk_io.write_bps,
    load: m.load[0]
  }
  const next = prev.length >= maxPoints ? prev.slice(prev.length - maxPoints + 1) : prev.slice()
  next.push(s)
  state.history[vmId] = markRaw(next)
}

export function openVm(id: string): void {
  state.selectedVm = id
  state.view = 'vm'
  state.activeTab = 'home'
}

export function goHome(): void {
  state.view = 'overview'
  state.activeTab = 'home'
}

export function openBilling(): void {
  state.view = 'billing'
  state.activeTab = 'home'
}

const ALLOWED_GCP_SESSION_HOSTS = new Set([
  'console.cloud.google.com',
  'console.developers.google.com',
  'accounts.google.com',
  'accounts.youtube.com',
  'myaccount.google.com',
  'gds.google.com',
  'signin.google.com',
  'payments.google.com',
  'pay.google.com',
  'cloud.google.com'
])

export function isAllowedGcpSessionUrl(url: string): boolean {
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:') return false
    const host = u.hostname.toLowerCase()
    return (
      ALLOWED_GCP_SESSION_HOSTS.has(host) ||
      host.endsWith('.console.cloud.google.com') ||
      host.endsWith('.accounts.google.com')
    )
  } catch {
    return false
  }
}

export async function openGcpConsoleTab(url: string, title: string): Promise<void> {
  try {
    const u = new URL(url)
    if (
      u.protocol !== 'https:' ||
      (u.hostname !== 'console.cloud.google.com' && u.hostname !== 'console.developers.google.com')
    ) {
      toast('安全拦截：仅允许在 GCP 控制台专用会话中打开 console.cloud.google.com', 'error')
      return
    }
  } catch {
    return
  }
  const existing = state.tabs.find((t) => t.tabType === 'browser' && t.partition === 'persist:gcp-console' && t.url === url)
  if (existing) {
    state.activeTab = existing.id
    return
  }
  // N6: Pre-configure partition proxy and domain guard before mounting <webview>
  await window.api.prepareWebviewPartition('persist:gcp-console').catch(() => {})
  const tab: Tab = {
    id: `t${Date.now()}${Math.random().toString(16).slice(2, 6)}`,
    tabType: 'browser',
    vmId: '',
    svcId: null,
    title,
    url,
    partition: 'persist:gcp-console',
    kind: 'googlecloud'
  }
  state.tabs.push(tab)
  state.activeTab = tab.id
}

export function openTerminalTab(
  vmId: string,
  opts: { containerId?: string; containerName?: string } = {}
): void {
  const vm = vmById(vmId)
  if (!vm) return
  if (vm.kind === 'demo') {
    toast('演示虚拟机不支持 SSH 终端，请添加真实 SSH 虚拟机体验', 'info')
    return
  }
  const title = opts.containerId
    ? `${opts.containerName || opts.containerId.slice(0, 12)} · ${vm.name}`
    : `SSH · ${vm.name}`
  const tab: Tab = {
    id: `term-${Date.now()}${Math.random().toString(16).slice(2, 6)}`,
    tabType: 'terminal',
    vmId,
    svcId: null,
    title,
    url: '',
    partition: '',
    kind: 'sshd',
    containerId: opts.containerId,
    containerName: opts.containerName
  }
  state.tabs.push(tab)
  state.activeTab = tab.id
}

const pendingServiceTabs = new Set<string>()

export async function openServiceTab(vmId: string, svc: Service): Promise<void> {
  const existing = state.tabs.find((t) => t.tabType === 'browser' && t.vmId === vmId && t.svcId === svc.id)
  if (existing) {
    state.activeTab = existing.id
    return
  }
  const revision = state.targetRevision[vmId] ?? 0
  const key = JSON.stringify([vmId, revision, svc.id])
  if (pendingServiceTabs.has(key)) return
  pendingServiceTabs.add(key)
  try {
    const r = await window.api.openService(vmId, svc.id)
    if ((state.targetRevision[vmId] ?? 0) !== revision) return
    const dup = state.tabs.find((t) => t.tabType === 'browser' && t.vmId === vmId && t.svcId === svc.id)
    if (dup) {
      state.activeTab = dup.id
      return
    }
    const vm = vmById(vmId)
    const tab: Tab = {
      id: `t${Date.now()}${Math.random().toString(16).slice(2, 6)}`,
      tabType: 'browser',
      vmId,
      svcId: svc.id,
      tunnelSvcId: svc.id,
      title: `${r.title} · ${vm?.name ?? ''}`,
      url: r.url,
      partition: r.partition,
      kind: svc.kind
    }
    state.tabs.push(tab)
    state.activeTab = tab.id
  } catch (e) {
    if ((state.targetRevision[vmId] ?? 0) === revision) toast('打开失败: ' + errMsg(e), 'error')
  } finally {
    pendingServiceTabs.delete(key)
  }
}

function isLoopbackUrl(url: string): boolean {
  try {
    return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)
  } catch {
    return false
  }
}

/**
 * Reopen the SSH tunnel behind a tab (tunnels die with the SSH session) and return the URL to load.
 * The page the user is on is kept; only scheme and local port follow the new tunnel.
 */
export async function reviveTunnelUrl(tab: Tab, currentUrl: string): Promise<string> {
  if (!tab.tunnelSvcId || !isLoopbackUrl(currentUrl)) return currentUrl
  const r = await window.api.openService(tab.vmId, tab.tunnelSvcId)
  if (!isLoopbackUrl(r.url)) return r.url
  const next = new URL(currentUrl)
  const base = new URL(r.url)
  next.protocol = base.protocol
  next.host = base.host
  return next.toString()
}

const MAX_BROWSER_TABS = 24

export function openUrlTab(from: Tab, url: string): void {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return
  } catch {
    return
  }
  // #2: Never allow non-Google popups to inherit the authenticated persist:gcp-console partition
  if (from.partition === 'persist:gcp-console' && !isAllowedGcpSessionUrl(url)) {
    void window.api.openExternal(url)
    return
  }
  // N7: Cap total open browser tabs to defend against popup flooding
  const browserCount = state.tabs.filter((t) => t.tabType === 'browser').length
  if (browserCount >= MAX_BROWSER_TABS) {
    toast(`内置浏览器标签页已达上限 (${MAX_BROWSER_TABS})，请先关闭部分标签`, 'info')
    return
  }
  const tab: Tab = {
    ...from,
    id: `t${Date.now()}${Math.random().toString(16).slice(2, 6)}`,
    tabType: 'browser',
    // N8: Clear svcId so popup tabs never impersonate the parent service tab in dedupe checks
    svcId: null,
    url,
    title: url.replace(/^https?:\/\//, '').slice(0, 40),
    wcId: undefined
  }
  state.tabs.push(tab)
  state.activeTab = tab.id
}

export function closeTab(id: string): void {
  const i = state.tabs.findIndex((t) => t.id === id)
  if (i < 0) return
  const tab = state.tabs[i]
  if (tab.tabType === 'terminal' && tab.termId) {
    void window.api.closeTerminal(tab.termId)
  }
  state.tabs.splice(i, 1)
  if (state.activeTab === id) state.activeTab = state.tabs[Math.min(i, state.tabs.length - 1)]?.id || 'home'
}

export function errMsg(e: unknown): string {
  const m = (e as Error)?.message || String(e)
  return m.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

function resetVmTarget(id: string): void {
  // Invalidate pending browser opens and remount detail views with frozen charts or service drawers.
  state.targetRevision[id] = (state.targetRevision[id] ?? 0) + 1
  delete state.infos[id]
  delete state.metrics[id]
  delete state.history[id]
  delete state.services[id]
  for (const tab of [...state.tabs]) {
    if (tab.vmId === id) closeTab(tab.id)
  }
}

export async function initStore(): Promise<void> {
  // The reset bridge ships with the matching monitoring/preload changes.
  const api = window.api as typeof window.api & { onVmReset?: (cb: (id: string) => void) => void }
  const snap = await api.snapshot()
  state.vms = snap.vms
  state.settings = snap.settings
  state.cloudBillingAccounts = snap.cloudBillingAccounts || []
  state.cloudBillingSummaries = snap.cloudBillingSummaries || {}
  state.budgetAlerts = snap.budgetAlerts || []
  for (const s of snap.statuses) state.statuses[s.vmId] = s
  state.infos = snap.infos
  state.services = snap.services
  if (snap.configWarnings?.length) {
    for (const w of snap.configWarnings) toast(w, 'error')
  }
  api.onVmReset?.(resetVmTarget)
  api.onStatus((s) => (state.statuses[s.vmId] = s))
  api.onInfo((id, info) => (state.infos[id] = info))
  api.onMetrics((id, m) => {
    state.metrics[id] = m
    pushSample(id, m)
  })
  api.onServices((id, list) => (state.services[id] = list))
  api.onVmConfig((vm) => {
    const i = state.vms.findIndex((v) => v.id === vm.id)
    if (i >= 0) state.vms[i] = vm
  })
  api.onCloudBillingUpdated((accountId, s) => {
    // B2: Ignore stale update events for accounts that have already been deleted
    if (!s) {
      delete state.cloudBillingSummaries[accountId]
      return
    }
    if (state.cloudBillingAccounts.some((a) => a.id === accountId)) {
      state.cloudBillingSummaries[accountId] = s
    }
  })
  api.onCloudBillingDeleted((accountId) => {
    state.cloudBillingAccounts = state.cloudBillingAccounts.filter((a) => a.id !== accountId)
    delete state.cloudBillingSummaries[accountId]
  })
  api.onBudgetAlerts((alerts) => {
    state.budgetAlerts = alerts
  })
  api.onNavBilling(() => {
    openBilling()
  })
  api.onWebviewNewWindow(({ webContentsId, url }) => {
    const from = state.tabs.find((t) => t.wcId === webContentsId)
    // N7: Drop popups from unregistered/unready webContents instead of blindly launching OS browser
    if (from) openUrlTab(from, url)
  })
  state.ready = true
}

export async function refreshVms(): Promise<void> {
  const snap = await window.api.snapshot()
  const validIds = new Set(snap.vms.map((v) => v.id))
  state.vms = snap.vms
  state.settings = snap.settings
  state.cloudBillingAccounts = snap.cloudBillingAccounts || []
  state.cloudBillingSummaries = snap.cloudBillingSummaries || {}
  state.budgetAlerts = snap.budgetAlerts || []

  // Purge stale runtime metrics/history/tabs belonging to deleted VMs
  for (const dict of [state.statuses, state.infos, state.metrics, state.history, state.services] as Record<
    string,
    unknown
  >[]) {
    for (const k of Object.keys(dict)) {
      if (!validIds.has(k)) delete dict[k]
    }
  }
  for (let i = state.tabs.length - 1; i >= 0; i--) {
    const t = state.tabs[i]
    if (t.vmId && !validIds.has(t.vmId)) {
      closeTab(t.id)
    }
  }
  if (state.selectedVm && !validIds.has(state.selectedVm)) {
    state.selectedVm = null
    if (state.view === 'vm') state.view = 'overview'
  }
}
