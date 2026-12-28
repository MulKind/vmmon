// Types shared between main, preload and renderer.

export type ProxyType = 'none' | 'http' | 'socks5'

export interface ProxySettings {
  type: ProxyType
  host: string
  port: number
}

export interface VmAlertRules {
  enabled: boolean
  cpuThreshold: number
  memThreshold: number
  diskThreshold: number
  alertOnOffline: boolean
  alertOnServiceDown: boolean
}

export interface Settings {
  proxy: ProxySettings
  /** Allow falling back to direct connection when the configured proxy fails */
  allowDirectFallback: boolean
  /** Use the proxy for embedded browser when opening services via public URL/domain */
  browserUseProxy: boolean
  /** Minimize to system tray instead of quitting when clicking the window close button */
  closeToTray: boolean
  /** Launch VMMon automatically on OS login */
  launchAtLogin?: boolean
  /** Start minimized to system tray on launch */
  startMinimized?: boolean
  metricsIntervalMs: number
  servicesIntervalMs: number
  /** Number of metric samples retained per VM in memory for charts (default 300) */
  historyPoints?: number
  /** Master switch for OS desktop notifications (default true) */
  notificationsEnabled?: boolean
  /** Cooldown in minutes before repeating the same desktop alert (default 30) */
  alertCooldownMinutes?: number
  /** Host & service anomaly desktop alert rules */
  vmAlertRules?: VmAlertRules
}

export interface SecurityStatusInfo {
  encryptionSecure: boolean
  storageBackend: string
  configDir: string
  configFile: string
  appVersion: string
  agentVersion: string
  electronVersion: string
  nodeVersion: string
}

export interface UpdateCheckResult {
  currentVersion: string
  latestVersion: string
  hasUpdate: boolean
  releaseUrl: string
  publishedAt?: string
  notes?: string
}

export interface ExportImportResult {
  ok: boolean
  canceled?: boolean
  path?: string
  vmCount?: number
  billingCount?: number
  message?: string
}

export type AuthType = 'key' | 'password' | 'agent'

export type ForwardMode = 'auto' | 'direct' | 'exec-relay'

export interface VmConfig {
  id: string
  name: string
  kind: 'ssh' | 'demo'
  host: string
  port: number
  username: string
  authType: AuthType
  privateKeyPath?: string
  passphrase?: string
  password?: string
  /** Agent bearer token (filled after install, main-process only; redacted in IPC) */
  agentToken?: string
  /** Redacted DTO indicators sent to renderer instead of raw secrets */
  hasPassword?: boolean
  hasPassphrase?: boolean
  hasAgentToken?: boolean
  clearPassword?: boolean
  clearPassphrase?: boolean
  clearAgentToken?: boolean
  /** Pinned SSH host public key fingerprint (SHA256:base64); empty string resets pin */
  hostFingerprint?: string
  /** Tunnel forwarding strategy: auto (default, falls back to exec-relay), direct, or exec-relay */
  forwardMode?: ForwardMode
  agentPort: number
  /** GCP meta (optional, informational for now) */
  gcpProject?: string
  gcpZone?: string
  tags?: string[]
  /** Per-service overrides keyed by service id */
  serviceOverrides?: Record<string, ServiceOverride>
}

export interface ServiceOverride {
  displayName?: string
  hidden?: boolean
  /** 'tunnel' = via SSH tunnel to 127.0.0.1:port on the VM; 'url' = open externalUrl directly */
  openMode?: 'tunnel' | 'url'
  scheme?: 'http' | 'https'
  port?: number
  path?: string
  externalUrl?: string
}

export type ConnState = 'disconnected' | 'connecting' | 'connected' | 'no-agent' | 'error'

export interface VmStatus {
  vmId: string
  state: ConnState
  message?: string
  since: number
  /** Active tunnel forwarding transport resolved at runtime */
  resolvedForwardMode?: 'direct-tcpip' | 'exec-relay'
}

// ---------- Agent API v1 (see docs/agent-api.md) ----------

export interface AgentInfo {
  agent_version: string
  hostname: string
  os: string
  kernel: string
  arch: string
  cpu_model: string
  cpu_count: number
  mem_total: number
  boot_time: number
  docker: boolean
  systemd: boolean
}

export interface DiskInfo {
  mount: string
  device: string
  fs: string
  total: number
  used: number
  free: number
  percent: number
}

export interface Metrics {
  ts: number
  uptime: number
  cpu: { percent: number; per_core: number[]; iowait: number; steal: number }
  load: [number, number, number]
  mem: {
    total: number
    used: number
    available: number
    percent: number
    buffers: number
    cached: number
    swap_total: number
    swap_used: number
  }
  disks: DiskInfo[]
  disk_io: { read_bps: number; write_bps: number; read_iops: number; write_iops: number }
  net: {
    rx_bps: number
    tx_bps: number
    rx_total: number
    tx_total: number
    interfaces: { name: string; rx_bps: number; tx_bps: number; rx_total: number; tx_total: number }[]
  }
  procs: number
  tcp: { established: number; listen: number; time_wait: number }
}

export type ServiceStatus = 'running' | 'stopped' | 'failed' | 'restarting' | 'unknown'
export type ServiceHealth = 'healthy' | 'degraded' | 'down' | 'stopped' | 'unknown'

export interface ServicePort {
  port: number
  proto: string
  bind: string
  host_port?: number
}

export interface Service {
  id: string
  name: string
  display_name: string
  kind: string
  category: string
  source: 'docker' | 'systemd' | 'process' | 'manual'
  status: ServiceStatus
  health: ServiceHealth
  ports: ServicePort[]
  web: { port: number; scheme: 'http' | 'https'; path: string } | null
  check: { ok: boolean; code: number | null; latency_ms: number | null; ts: number; error: string | null } | null
  uptime: number | null
  container?: {
    id: string
    image: string
    state: string
    health: string | null
    restarts: number
    cpu_percent: number | null
    mem_bytes: number | null
    mem_limit: number | null
    compose_project: string | null
  } | null
  systemd?: { unit: string; active: string; sub: string; pid: number | null } | null
  process?: { pid: number; name: string; cmdline: string; cpu_percent: number | null; mem_bytes: number | null } | null
}

export interface TopProc {
  pid: number
  name: string
  user: string
  cpu_percent: number
  mem_bytes: number
  cmdline: string
}

// ---------- IPC payloads ----------

export interface AppSnapshot {
  vms: VmConfig[]
  settings: Settings
  statuses: VmStatus[]
  infos: Record<string, AgentInfo>
  services: Record<string, Service[]>
  cloudBillingAccounts: CloudBillingAccount[]
  cloudBillingSummaries: Record<string, CloudBillingSummary>
  budgetAlerts: BudgetAlertItem[]
  configWarnings?: string[]
}

export interface PickedServiceAccountInfo {
  path: string
  stagedToken: string
  clientEmail: string
  projectId?: string
}

export interface OpenServiceResult {
  url: string
  partition: string
  title: string
}

export interface InstallLog {
  vmId: string
  line: string
  done?: boolean
  ok?: boolean
}

export interface GeneratedKey {
  privateKeyPath: string
  publicKey: string
}

// ---------- GCP Billing & Credits ----------

export interface CreditGrant {
  id: string
  name: string
  /** Initial total grant amount (or baseline remaining amount if baselineDate is set) */
  totalAmount: number
  /** Optional ISO date YYYY-MM-DD when this credit expires */
  expiresAt?: string
  /** Optional YYYY-MM-DD: only count BigQuery promo deductions on/after this date (for calibrating mid-trial) */
  baselineDate?: string
  /** Optional substring filter matching BigQuery credit name or ID */
  creditFilter?: string
}

export interface GcpBillingConfig {
  mode: 'unconfigured' | 'bigquery' | 'demo'
  /** Service Account JSON key content (encrypted at rest in main process; redacted over IPC) */
  serviceAccountJson?: string
  hasServiceAccountKey?: boolean
  clearServiceAccountKey?: boolean
  serviceAccountEmail?: string
  /** GCP Project ID where the BigQuery dataset resides */
  projectId: string
  /** BigQuery Dataset ID containing gcp_billing_export_* table */
  datasetId: string
  /** Optional explicit BigQuery Table ID; auto-discovered when empty */
  tableId?: string
  /** Optional Billing Account ID (e.g. 01ABCD-234567-89EF01) */
  billingAccountId?: string
  /** Fallback currency code before first query (auto-updated from BigQuery) */
  currency: string
  /** Configured promotional / free trial credit grants (empty = $0 / no active grants) */
  creditGrants: CreditGrant[]
  /** Timestamp when creditGrants were synced from GCP Console Credits page */
  consoleSyncedAt?: number
  /** Optional monthly gross/net budget alert threshold */
  monthlyBudget?: number
  /** Auto-refresh interval in minutes (0 = manual only) */
  autoRefreshMinutes: number
}

export interface GcpBillingAccountInfo {
  name: string
  displayName: string
  open: boolean
  billingAccountId: string
}

export interface GcpBillingSummary {
  fetchedAt: number
  mode: 'bigquery' | 'demo' | 'console'
  currency: string
  invoiceMonth: string
  account: GcpBillingAccountInfo | null
  accounts: GcpBillingAccountInfo[]
  tableUsed?: string
  /** True when the BigQuery export table exists but GCP has not written any rows yet */
  tableEmpty?: boolean
  consoleSyncedAt?: number

  // Current month totals
  monthGrossCost: number
  monthPromoDeduction: number
  monthOtherDiscounts: number
  monthNetCost: number

  // Previous month totals
  prevMonthGrossCost: number
  prevMonthNetCost: number

  // Credits & balance (including free trial / promo credits)
  totalCreditGranted: number
  totalCreditUsed: number
  totalCreditRemaining: number
  earliestExpiry: string | null
  dailyBurnRate7d: number
  estimatedRunwayDays: number | null
  grantsBreakdown: {
    id: string
    name: string
    total: number
    used: number
    remaining: number
    expiresAt?: string
    expired?: boolean
  }[]
  discoveredCredits: {
    name: string
    type: string
    allTimeApplied: number
    monthApplied: number
  }[]

  // Breakdowns & charts
  dailyTrend: { date: string; gross: number; promo: number; net: number }[]
  byService: { service: string; gross: number; credits: number; net: number }[]
  byProject: { project: string; gross: number; credits: number; net: number }[]
  topSkus: {
    service: string
    sku: string
    usageAmount: number
    usageUnit: string
    gross: number
    net: number
  }[]
  warnings: string[]
}

// ---------- Multi-Cloud Billing Center & Budget Alerts ----------

export type CloudProvider = 'gcp' | 'aws' | 'azure' | 'aliyun' | 'tencent' | 'huawei' | 'custom'

export type CustomFetchMode = 'api' | 'manual'
export type CustomAuthType = 'none' | 'bearer' | 'header' | 'basic'

/** Dot paths (e.g. `data.items.0.amount`) into the custom billing API's JSON response */
export interface CustomBillingFieldMap {
  monthGrossPath?: string
  monthNetPath?: string
  cashBalancePath?: string
  creditRemainingPath?: string
  currencyPath?: string
}

export interface CloudBillingAccount {
  id: string
  name: string
  provider: CloudProvider
  mode: 'api' | 'demo' | 'unconfigured'
  currency: string
  /** Optional monthly gross/net budget threshold (in account currency) */
  monthlyBudget?: number
  /** Warning threshold percentage of monthlyBudget (default 80) */
  budgetAlertPct?: number
  /** Optional low remaining credit/balance alert threshold */
  creditLowThreshold?: number
  /** Auto-refresh interval in minutes (0 = manual only; AWS defaults to 720 due to $0.01/call) */
  autoRefreshMinutes: number
  /** Configured manual/synced promotional credits */
  creditGrants: CreditGrant[]
  consoleSyncedAt?: number

  // GCP (BigQuery Export + Service Account)
  gcpProjectId?: string
  gcpDatasetId?: string
  gcpTableId?: string
  gcpBillingAccountId?: string
  gcpServiceAccountJson?: string
  gcpServiceAccountEmail?: string
  hasGcpKey?: boolean
  clearGcpKey?: boolean

  // AWS (Cost Explorer SigV4)
  awsAccessKeyId?: string
  awsSecretAccessKey?: string
  awsSessionToken?: string
  awsRegion?: string
  hasAwsSecret?: boolean
  clearAwsSecret?: boolean

  // Azure (Cost Management OAuth2 Client Credentials)
  azureTenantId?: string
  azureClientId?: string
  azureClientSecret?: string
  azureSubscriptionId?: string
  hasAzureSecret?: boolean
  clearAzureSecret?: boolean

  // Aliyun (BSSOpenApi ACS3)
  aliyunAccessKeyId?: string
  aliyunAccessKeySecret?: string
  hasAliyunSecret?: boolean
  clearAliyunSecret?: boolean

  // Tencent Cloud (Billing v3 TC3)
  tencentSecretId?: string
  tencentSecretKey?: string
  hasTencentSecret?: boolean
  clearTencentSecret?: boolean

  // Huawei Cloud (BSS v2 SDK-HMAC-SHA256)
  huaweiAccessKey?: string
  huaweiSecretKey?: string
  /** 'cn' = bss.myhuaweicloud.com (default), 'intl' = bss-intl.myhuaweicloud.com */
  huaweiSite?: 'cn' | 'intl'
  hasHuaweiSecret?: boolean
  clearHuaweiSecret?: boolean

  // Custom provider: metadata
  customProviderName?: string
  /** Hex color, e.g. #6366f1 */
  customProviderColor?: string
  customConsoleUrl?: string
  /** Data source when mode === 'api': generic JSON API or manual bookkeeping (default 'manual') */
  customFetchMode?: CustomFetchMode

  // Custom provider: generic JSON API
  customApiUrl?: string
  customApiMethod?: 'GET' | 'POST'
  /** JSON request body, only sent with POST */
  customApiBody?: string
  customAuthType?: CustomAuthType
  /** Header carrying the secret when customAuthType === 'header' (default X-API-Key) */
  customAuthHeaderName?: string
  /** Bearer token / header value / `user:password` for basic auth (encrypted at rest; redacted over IPC) */
  customApiSecret?: string
  hasCustomSecret?: boolean
  clearCustomSecret?: boolean
  /** Multiplier applied to every amount returned by the API (default 1; use 0.01 for cents) */
  customValueScale?: number
  customFieldMap?: CustomBillingFieldMap

  // Custom provider: manual bookkeeping / fixed monthly fee
  customManualGross?: number
  customManualNet?: number
  customManualCashBalance?: number
  customManualNote?: string
}

export interface BudgetStatus {
  budget: number
  used: number
  pct: number
  level: 'ok' | 'warn' | 'over'
}

export interface CloudBillingSummary extends GcpBillingSummary {
  accountId: string
  accountName: string
  provider: CloudProvider
  /** Available cash / prepaid account balance (natively reported by Aliyun & Tencent) */
  cashBalance?: number | null
  /** True when the provider explicitly reported credit balance data (including an explicit 0) */
  hasCreditBalanceData?: boolean
  /** Budget progress status when monthlyBudget is configured */
  budgetStatus?: BudgetStatus | null
}

export interface CloudBillingRefreshAllResult {
  summaries: Record<string, CloudBillingSummary>
  attempted: number
  failures: { accountId: string; accountName: string; message: string }[]
}

export interface CloudBillingSaveResult {
  account: CloudBillingAccount
  summary: CloudBillingSummary | null
  refreshed: boolean
}

export interface BudgetAlertItem {
  id: string
  accountId: string
  accountName: string
  provider: CloudProvider
  level: 'warn' | 'critical'
  kind: 'budget-warn' | 'budget-over' | 'credit-low' | 'credit-expiring'
  title: string
  message: string
  ts: number
}

// ---------- Interactive SSH Terminal ----------

export interface TermOpenOptions {
  cols?: number
  rows?: number
  /** Hex Docker container ID to exec into directly via PTY */
  containerId?: string
  /** Optional container display name for tab title */
  containerName?: string
}

export interface TermOpenResult {
  termId: string
  title: string
}

export interface TermExitEvent {
  termId: string
  code?: number | null
  signal?: string | null
  reason?: string
}
