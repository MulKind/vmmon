import { createHash, randomUUID } from 'crypto'
import type {
  CloudBillingAccount,
  CreditGrant,
  GcpBillingConfig,
  Metrics,
  Service,
  Settings,
  VmAlertRules,
  VmConfig
} from '../shared/types'
import { compareSemver, EXPECTED_AGENT_VERSION, isAgentOutdated, parseSemverTuple } from '../shared/agentVersion.ts'

export { compareSemver, EXPECTED_AGENT_VERSION, isAgentOutdated, parseSemverTuple }

// ---------- Host & URL Sanitization ----------

export function sanitizeVmHost(vm: VmConfig): VmConfig {
  if (!vm.host) return vm
  let h = vm.host.trim().replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '')
  const slash = h.indexOf('/')
  if (slash >= 0) h = h.slice(0, slash)
  const at = h.lastIndexOf('@')
  if (at >= 0) {
    if (!vm.username) vm.username = h.slice(0, at)
    h = h.slice(at + 1)
  }
  const colon = h.match(/^([^:]+):(\d+)$/)
  if (colon) {
    h = colon[1]
    if (!vm.port || vm.port === 22) vm.port = Number(colon[2])
  }
  vm.host = h.trim()
  return vm
}

export function isSafeHttpUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

export function isLocalTunnelUrl(url: string): boolean {
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]'
  } catch {
    return false
  }
}

const ALLOWED_GCP_CONSOLE_HOSTS = new Set(['console.cloud.google.com', 'console.developers.google.com'])

export function isAllowedGcpConsoleUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && ALLOWED_GCP_CONSOLE_HOSTS.has(u.hostname.toLowerCase())
  } catch {
    return false
  }
}

export function extractAllowedGcpConsoleUrl(text: string): string | null {
  const matches = text.match(/https:\/\/[^\s）)"'<>]+/g)
  if (!matches) return null
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?]+$/, '')
    if (isAllowedGcpConsoleUrl(cleaned)) return cleaned
  }
  return null
}

export function validateAllowedTokenUri(tokenUri?: string): string {
  const raw = (tokenUri || 'https://oauth2.googleapis.com/token').trim()
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new Error('服务账号 token_uri 不是合法的 URL')
  }
  if (
    u.protocol !== 'https:' ||
    (u.hostname !== 'oauth2.googleapis.com' && u.hostname !== 'www.googleapis.com') ||
    (u.port !== '' && u.port !== '443')
  ) {
    throw new Error(`拒绝不受信任的服务账号 token_uri 主机: "${u.hostname}"（仅允许 oauth2.googleapis.com）`)
  }
  return u.toString()
}

export function validateBqProjectId(projectId: string): string {
  const p = projectId.trim()
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,127}$/.test(p)) {
    throw new Error(`GCP Project ID 格式不合法: "${projectId}"`)
  }
  return p
}

export function validateBqIdentifier(value: string, label: string): string {
  const v = value.trim()
  if (!/^[a-zA-Z0-9_]{1,1024}$/.test(v)) {
    throw new Error(`${label} 格式不合法: "${value}"（仅允许字母、数字与下划线）`)
  }
  return v
}

export function formatValidatedBqTableRef(projectId: string, datasetId: string, tableId: string): string {
  const p = validateBqProjectId(projectId)
  const d = validateBqIdentifier(datasetId, 'BigQuery Dataset 名称')
  const t = validateBqIdentifier(tableId, 'BigQuery 表名')
  return `\`${p}.${d}.${t}\``
}

export function stripAnsiSequences(input: string): string {
  return input
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
}

export function buildSafeKeyFilename(username: string, uuid = randomUUID()): string {
  const safeSlug = (username || 'user').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24) || 'user'
  return `vmmon_ed25519_${safeSlug}_${uuid.slice(0, 8)}`
}

// ---------- SSH Host Key TOFU Verification ----------

export function computeHostFingerprint(key: Buffer): string {
  return 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
}

export function verifyOrPinHostKey(
  pinned: string | undefined,
  presentedKey: Buffer
): { ok: boolean; fingerprint: string; shouldPin: boolean } {
  const fingerprint = computeHostFingerprint(presentedKey)
  if (!pinned) return { ok: true, fingerprint, shouldPin: true }
  return { ok: pinned === fingerprint, fingerprint, shouldPin: false }
}

// ---------- Credential DTO Redaction & Merging ----------

export function redactVm(vm: VmConfig): VmConfig {
  return {
    ...vm,
    password: undefined,
    passphrase: undefined,
    agentToken: undefined,
    hasPassword: Boolean(vm.password),
    hasPassphrase: Boolean(vm.passphrase),
    hasAgentToken: Boolean(vm.agentToken)
  }
}

export function redactBilling(cfg: GcpBillingConfig): GcpBillingConfig {
  return {
    ...cfg,
    serviceAccountJson: undefined,
    hasServiceAccountKey: Boolean(cfg.serviceAccountJson)
  }
}

export function mergeVmSecrets(incoming: VmConfig, existing?: VmConfig): VmConfig {
  const merged: VmConfig = sanitizeVmHost({ ...incoming })
  if (existing) {
    if (!merged.password && !merged.clearPassword) merged.password = existing.password
    if (!merged.passphrase && !merged.clearPassphrase) merged.passphrase = existing.passphrase
    if (!merged.agentToken && !merged.clearAgentToken) merged.agentToken = existing.agentToken

    const endpointChanged = existing.host !== merged.host || (existing.port || 22) !== (merged.port || 22)
    if (merged.hostFingerprint === '') {
      merged.hostFingerprint = undefined
    } else if (endpointChanged && merged.hostFingerprint === existing.hostFingerprint) {
      merged.hostFingerprint = undefined
    } else if (merged.hostFingerprint === undefined) {
      merged.hostFingerprint = existing.hostFingerprint
    }
  } else if (merged.hostFingerprint === '') {
    merged.hostFingerprint = undefined
  }
  delete merged.hasPassword
  delete merged.hasPassphrase
  delete merged.hasAgentToken
  delete merged.clearPassword
  delete merged.clearPassphrase
  delete merged.clearAgentToken
  return merged
}

export function mergeBillingSecrets(incoming: GcpBillingConfig, existing?: GcpBillingConfig): GcpBillingConfig {
  const merged: GcpBillingConfig = { ...incoming }
  if (!merged.serviceAccountJson && !merged.clearServiceAccountKey && existing?.serviceAccountJson) {
    merged.serviceAccountJson = existing.serviceAccountJson
    if (!merged.serviceAccountEmail) merged.serviceAccountEmail = existing.serviceAccountEmail
  }
  delete merged.hasServiceAccountKey
  delete merged.clearServiceAccountKey
  return merged
}

// ---------- Strict Billing Account & Export Table Matching ----------

export function extractAccountIdFromTable(tableId: string): string | undefined {
  const m = /_([0-9A-F]{6}_[0-9A-F]{6}_[0-9A-F]{6})$/i.exec(tableId.trim())
  return m ? m[1].toUpperCase().replace(/_/g, '-') : undefined
}

export function selectBillingExportTable(
  tables: string[],
  explicitTableId?: string,
  preferredBillingId?: string
): string {
  const explicit = explicitTableId?.trim() || ''
  const preferred = preferredBillingId?.trim().toUpperCase() || ''

  if (explicit) {
    const inferred = extractAccountIdFromTable(explicit)
    if (preferred && inferred && inferred !== preferred) {
      throw new Error(
        `指定的账单表 "${explicit}" 属于结算账户 ${inferred}，与配置的结算账户 ID "${preferred}" 冲突`
      )
    }
    return explicit
  }

  const stdTables = tables.filter((t) => /^gcp_billing_export_v1_/i.test(t))
  const resTables = tables.filter((t) => /^gcp_billing_export_resource_v1_/i.test(t))
  const candidates = [...stdTables, ...resTables]

  if (candidates.length === 0) {
    throw new Error(
      '数据集中尚未生成 gcp_billing_export_v1_* 账单表（刚开启导出后通常需等待数小时由 Google 自动建表）'
    )
  }

  if (preferred) {
    const normPreferred = preferred.replace(/-/g, '_')
    const matched = candidates.find((t) => t.toUpperCase().endsWith(normPreferred))
    if (!matched) {
      throw new Error(
        `数据集中未找到与结算账户 "${preferred}" 匹配的账单导出表（现有表: ${candidates.join(', ')}）`
      )
    }
    return matched
  }

  // No preferredBillingId specified: ensure dataset doesn't have ambiguous tables from multiple accounts
  const distinctAccounts = new Set<string>()
  for (const t of candidates) {
    const acct = extractAccountIdFromTable(t)
    if (acct) distinctAccounts.add(acct)
  }
  if (distinctAccounts.size > 1) {
    throw new Error(
      `数据集中存在多个不同结算账户的导出表（${[...distinctAccounts].join(', ')}），请在设置中明确指定账单表名或结算账户 ID 以避免账单错配`
    )
  }

  return candidates[0]
}

// ---------- Waterfall Credit Allocation (No Double Counting) ----------

export interface PromoUsageSlice {
  creditName: string
  usageDate: string
  appliedAmount: number
}

export interface GrantBreakdownItem {
  id: string
  name: string
  total: number
  used: number
  remaining: number
  expiresAt?: string
  expired?: boolean
}

export function allocateCreditsWaterfall(
  grants: CreditGrant[],
  promoSlices: PromoUsageSlice[],
  todayIso: string
): GrantBreakdownItem[] {
  if (!grants.length) return []

  // Clone slices into a mutable chronological pool so each cent of promo deduction is consumed at most once
  const pool = promoSlices
    .filter((s) => s.appliedAmount > 0)
    .map((s) => ({ ...s, remainingPool: s.appliedAmount }))
    .sort((a, b) => a.usageDate.localeCompare(b.usageDate))

  // Process grants with specific creditFilter first, active grants before expired grants, then by earliest expiry date
  const indexed = grants.map((g, idx) => ({
    g,
    idx,
    expired: Boolean(g.expiresAt && g.expiresAt < todayIso)
  }))
  indexed.sort((a, b) => {
    const aHasFilter = Boolean(a.g.creditFilter?.trim()) ? 0 : 1
    const bHasFilter = Boolean(b.g.creditFilter?.trim()) ? 0 : 1
    if (aHasFilter !== bHasFilter) return aHasFilter - bHasFilter
    if (a.expired !== b.expired) return a.expired ? 1 : -1
    const aExp = a.g.expiresAt || '9999-12-31'
    const bExp = b.g.expiresAt || '9999-12-31'
    if (aExp !== bExp) return aExp.localeCompare(bExp)
    return a.idx - b.idx
  })

  const results = new Array<GrantBreakdownItem>(grants.length)

  for (const { g, idx, expired } of indexed) {
    const total = Math.max(0, Number(g.totalAmount) || 0)
    const filter = (g.creditFilter || '').trim().toLowerCase()
    const baseDate = (g.baselineDate || '').trim()

    let used = 0
    let capacity = total

    for (const slice of pool) {
      if (capacity <= 0) break
      if (slice.remainingPool <= 0) continue
      if (baseDate && slice.usageDate < baseDate) continue
      if (g.expiresAt && slice.usageDate > g.expiresAt) continue
      if (filter && !slice.creditName.toLowerCase().includes(filter)) continue

      const take = Math.min(capacity, slice.remainingPool)
      slice.remainingPool -= take
      used += take
      capacity -= take
    }

    const actualUsed = Number(Math.min(total, used).toFixed(6))
    results[idx] = {
      id: g.id,
      name: g.name || '赠金',
      total,
      used: actualUsed,
      remaining: expired ? 0 : Number(Math.max(0, total - actualUsed).toFixed(6)),
      expiresAt: g.expiresAt || undefined,
      expired
    }
  }

  return results
}

export function summarizeCreditGrants(
  grantsBreakdown: GrantBreakdownItem[],
  promoSlices: PromoUsageSlice[]
): { totalCreditGranted: number; totalCreditUsed: number; totalCreditRemaining: number } {
  const totalCreditGranted = Number(grantsBreakdown.reduce((s, g) => s + g.total, 0).toFixed(6))
  const totalCreditUsed =
    grantsBreakdown.length > 0
      ? Number(grantsBreakdown.reduce((s, g) => s + Math.min(g.total, g.used), 0).toFixed(6))
      : Number(promoSlices.reduce((s, r) => s + r.appliedAmount, 0).toFixed(6))
  const totalCreditRemaining = Number(
    grantsBreakdown.reduce((s, g) => s + Math.max(0, g.remaining), 0).toFixed(6)
  )
  return { totalCreditGranted, totalCreditUsed, totalCreditRemaining }
}

// ---------- Interactive SSH Terminal Helpers ----------

export const MAX_TERMINALS_PER_VM = 6
export const TERM_FLOW_HIGH_WATER = 100 * 1024
export const TERM_FLOW_LOW_WATER = 50 * 1024

export function clampTerminalSize(cols?: number, rows?: number): { cols: number; rows: number } {
  const c = typeof cols === 'number' && Number.isFinite(cols) && cols > 0 ? Math.round(cols) : 100
  const r = typeof rows === 'number' && Number.isFinite(rows) && rows > 0 ? Math.round(rows) : 30
  return {
    cols: Math.min(500, Math.max(20, c)),
    rows: Math.min(200, Math.max(5, r))
  }
}

export function isValidContainerId(id: string): boolean {
  return /^[0-9a-fA-F]{12,64}$/.test(id.trim())
}

export function buildDockerExecCommand(containerId: string): string {
  const clean = containerId.trim()
  if (!isValidContainerId(clean)) {
    throw new Error('无效的容器 ID（仅允许 12-64 位十六进制字符）')
  }
  return `if docker info >/dev/null 2>&1; then D=docker; else D="sudo -n docker"; fi; exec $D exec -it ${clean} sh -c 'command -v bash >/dev/null 2>&1 && exec bash || exec sh'`
}

/**
 * ACK-based byte flow controller for SSH terminal output.
 * Pauses reading from SSH channel once unacked bytes >= highWater,
 * and resumes once renderer ACKs bring unacked bytes <= lowWater.
 */
export class TerminalFlowController {
  unackedBytes = 0
  paused = false
  readonly highWater: number
  readonly lowWater: number

  constructor(highWater = TERM_FLOW_HIGH_WATER, lowWater = TERM_FLOW_LOW_WATER) {
    this.highWater = highWater
    this.lowWater = lowWater
  }

  onEmit(bytes: number): boolean {
    if (bytes > 0) this.unackedBytes += bytes
    if (!this.paused && this.unackedBytes >= this.highWater) {
      this.paused = true
      return true
    }
    return false
  }

  onAck(bytes: number): boolean {
    if (bytes > 0) this.unackedBytes = Math.max(0, this.unackedBytes - bytes)
    if (this.paused && this.unackedBytes <= this.lowWater) {
      this.paused = false
      return true
    }
    return false
  }
}

// ---------- Host & Service Anomaly Alert Evaluation ----------

export const DEFAULT_VM_ALERT_RULES: VmAlertRules = {
  enabled: false,
  cpuThreshold: 90,
  memThreshold: 90,
  diskThreshold: 85,
  alertOnOffline: true,
  alertOnServiceDown: true
}

export interface VmAlertPayload {
  key: string
  level: 'warn' | 'critical'
  source: 'vm' | 'service'
  title: string
  body: string
}

export function evaluateVmMetricAlerts(
  vmId: string,
  vmName: string,
  metrics: Metrics,
  rules: VmAlertRules = DEFAULT_VM_ALERT_RULES
): VmAlertPayload[] {
  if (!rules.enabled) return []
  const alerts: VmAlertPayload[] = []

  const cpuPct = Number(metrics.cpu?.percent ?? 0)
  if (rules.cpuThreshold > 0 && cpuPct >= rules.cpuThreshold) {
    alerts.push({
      key: `vm:${vmId}:cpu-high`,
      level: cpuPct >= 95 ? 'critical' : 'warn',
      source: 'vm',
      title: `CPU 负载过高 · ${vmName}`,
      body: `当前 CPU 使用率 ${cpuPct.toFixed(1)}%（阈值 ${rules.cpuThreshold}%）`
    })
  }

  const memPct = Number(metrics.mem?.percent ?? 0)
  if (rules.memThreshold > 0 && memPct >= rules.memThreshold) {
    alerts.push({
      key: `vm:${vmId}:mem-high`,
      level: memPct >= 95 ? 'critical' : 'warn',
      source: 'vm',
      title: `内存使用率过高 · ${vmName}`,
      body: `当前内存使用率 ${memPct.toFixed(1)}%（阈值 ${rules.memThreshold}%）`
    })
  }

  if (rules.diskThreshold > 0 && Array.isArray(metrics.disks) && metrics.disks.length > 0) {
    let worst = metrics.disks[0]
    for (const d of metrics.disks) {
      if ((d.percent ?? 0) > (worst.percent ?? 0)) worst = d
    }
    if ((worst.percent ?? 0) >= rules.diskThreshold) {
      alerts.push({
        key: `vm:${vmId}:disk-high:${worst.mount}`,
        level: worst.percent >= 95 ? 'critical' : 'warn',
        source: 'vm',
        title: `磁盘空间告警 · ${vmName}`,
        body: `挂载点 ${worst.mount} 已使用 ${worst.percent.toFixed(1)}%（阈值 ${rules.diskThreshold}%）`
      })
    }
  }

  return alerts
}

export function evaluateServiceAlerts(
  vmId: string,
  vmName: string,
  services: Service[],
  rules: VmAlertRules = DEFAULT_VM_ALERT_RULES
): VmAlertPayload[] {
  if (!rules.enabled || !rules.alertOnServiceDown) return []
  const alerts: VmAlertPayload[] = []
  for (const svc of services) {
    if (svc.health === 'down') {
      const label = svc.display_name || svc.name
      alerts.push({
        key: `svc:${vmId}:${svc.id}:down`,
        level: 'critical',
        source: 'service',
        title: `服务异常宕机 · ${vmName}`,
        body: `服务「${label}」当前状态为 ${svc.status}（health: down）`
      })
    }
  }
  return alerts
}

// ---------- Redacted Config Export / Import ----------

export interface RedactedExportBundle {
  schema: 'vmmon-export-v1'
  exportedAt: string
  appVersion: string
  note: string
  settings: Settings
  vms: VmConfig[]
  cloudBillingAccounts: CloudBillingAccount[]
}

const EXPORT_CLOUD_SECRET_KEYS = [
  'gcpServiceAccountJson',
  'awsSecretAccessKey',
  'awsSessionToken',
  'azureClientSecret',
  'aliyunAccessKeySecret',
  'tencentSecretKey',
  'huaweiSecretKey'
] as const

export function buildRedactedExportBundle(
  settings: Settings,
  vms: VmConfig[],
  cloudBillingAccounts: CloudBillingAccount[],
  appVersion: string
): RedactedExportBundle {
  const safeVms = vms.map((vm) => {
    const clean = redactVm(vm)
    delete clean.hasPassword
    delete clean.hasPassphrase
    delete clean.hasAgentToken
    return clean
  })
  const safeAccounts = cloudBillingAccounts.map((acc) => {
    const clean: CloudBillingAccount = { ...acc }
    for (const k of EXPORT_CLOUD_SECRET_KEYS) {
      delete clean[k]
    }
    delete clean.hasGcpKey
    delete clean.hasAwsSecret
    delete clean.hasAzureSecret
    delete clean.hasAliyunSecret
    delete clean.hasTencentSecret
    delete clean.hasHuaweiSecret
    return clean
  })
  return {
    schema: 'vmmon-export-v1',
    exportedAt: new Date().toISOString(),
    appVersion,
    note: '本文件已自动脱敏，不包含任何 SSH 密码、私钥、Agent Token 或云厂商 API 密钥。导入后请在对应主机或账单账号中补充凭据。',
    settings: JSON.parse(JSON.stringify(settings)) as Settings,
    vms: safeVms,
    cloudBillingAccounts: safeAccounts
  }
}

export function parseImportBundle(rawJson: string): {
  settings?: Partial<Settings>
  vms: VmConfig[]
  cloudBillingAccounts: CloudBillingAccount[]
} {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    throw new Error('配置文件不是合法的 JSON 格式')
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('配置文件内容无效')
  }
  const obj = parsed as Record<string, unknown>
  if (obj.schema !== 'vmmon-export-v1') {
    throw new Error(`不支持的配置导出格式（schema=${String(obj.schema || 'unknown')}）`)
  }
  const vms: VmConfig[] = []
  if (Array.isArray(obj.vms)) {
    for (const item of obj.vms) {
      if (!item || typeof item !== 'object') continue
      const v = item as Record<string, unknown>
      if (typeof v.id !== 'string' || typeof v.name !== 'string' || (v.kind !== 'ssh' && v.kind !== 'demo')) continue
      const clean: VmConfig = sanitizeVmHost({
        ...(v as unknown as VmConfig),
        password: undefined,
        passphrase: undefined,
        agentToken: undefined
      })
      vms.push(clean)
    }
  }
  const cloudBillingAccounts: CloudBillingAccount[] = []
  const validProviders = new Set(['gcp', 'aws', 'azure', 'aliyun', 'tencent', 'huawei'])
  if (Array.isArray(obj.cloudBillingAccounts)) {
    for (const item of obj.cloudBillingAccounts) {
      if (!item || typeof item !== 'object') continue
      const a = item as Record<string, unknown>
      if (typeof a.id !== 'string' || typeof a.name !== 'string' || !validProviders.has(String(a.provider))) continue
      const clean: CloudBillingAccount = {
        ...(a as unknown as CloudBillingAccount),
        creditGrants: Array.isArray(a.creditGrants) ? (a.creditGrants as CreditGrant[]) : []
      }
      for (const k of EXPORT_CLOUD_SECRET_KEYS) delete clean[k]
      cloudBillingAccounts.push(clean)
    }
  }
  const settings = obj.settings && typeof obj.settings === 'object' ? (obj.settings as Partial<Settings>) : undefined
  return { settings, vms, cloudBillingAccounts }
}
