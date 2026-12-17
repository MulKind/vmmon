import { app, safeStorage } from 'electron'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'fs'
import { join } from 'path'
import type {
  CloudBillingAccount,
  CloudBillingSummary,
  GcpBillingConfig,
  GcpBillingSummary,
  Settings,
  VmConfig
} from '@shared/types'
import {
  DEFAULT_VM_ALERT_RULES,
  mergeBillingSecrets,
  mergeVmSecrets,
  redactBilling,
  redactVm,
  sanitizeVmHost
} from './coreLogic'
import { CLOUD_SECRET_FIELDS, mergeCloudBillingSecrets, redactCloudBillingAccount } from './cloudSigners'

export {
  mergeBillingSecrets,
  mergeCloudBillingSecrets,
  mergeVmSecrets,
  redactBilling,
  redactCloudBillingAccount,
  redactVm,
  sanitizeVmHost
}

interface StoreData {
  version: 1
  settings: Settings
  vms: VmConfig[]
  /** stable local tunnel ports per service key so browser origins (and logins) persist */
  tunnelPorts: Record<string, number>
  billing: GcpBillingConfig
  billingSummary?: GcpBillingSummary | null
  cloudBillingAccounts?: CloudBillingAccount[]
  cloudBillingSummaries?: Record<string, CloudBillingSummary>
}

const SECRET_FIELDS = ['password', 'passphrase', 'agentToken'] as const

function defaultProxy(): Settings['proxy'] {
  const env = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy
  if (env) {
    try {
      const u = new URL(env)
      const type = u.protocol.startsWith('socks') ? 'socks5' : 'http'
      return { type, host: u.hostname, port: Number(u.port) || 10808 }
    } catch {
      /* ignore */
    }
  }
  return { type: 'http', host: '127.0.0.1', port: 10808 }
}

function defaults(): StoreData {
  return {
    version: 1,
    settings: {
      proxy: defaultProxy(),
      allowDirectFallback: false,
      browserUseProxy: true,
      closeToTray: true,
      launchAtLogin: false,
      startMinimized: false,
      metricsIntervalMs: 1000,
      servicesIntervalMs: 5000,
      historyPoints: 300,
      notificationsEnabled: true,
      alertCooldownMinutes: 30,
      vmAlertRules: { ...DEFAULT_VM_ALERT_RULES }
    },
    vms: [],
    tunnelPorts: {},
    billing: {
      mode: 'unconfigured',
      projectId: '',
      datasetId: 'billing_export',
      currency: 'USD',
      creditGrants: [],
      autoRefreshMinutes: 30
    },
    billingSummary: null,
    cloudBillingAccounts: [],
    cloudBillingSummaries: {}
  }
}

export function isEncryptionSecure(): boolean {
  if (!safeStorage.isEncryptionAvailable()) return false
  const getBackend = (safeStorage as unknown as { getSelectedStorageBackend?: () => string }).getSelectedStorageBackend
  if (typeof getBackend === 'function' && getBackend.call(safeStorage) === 'basic_text') {
    return false
  }
  return true
}

export function getStorageBackendName(): string {
  if (!safeStorage.isEncryptionAvailable()) return '不可用 (unavailable)'
  const getBackend = (safeStorage as unknown as { getSelectedStorageBackend?: () => string }).getSelectedStorageBackend
  if (typeof getBackend === 'function') {
    const b = getBackend.call(safeStorage)
    if (b) return b
  }
  if (process.platform === 'win32') return 'Windows DPAPI'
  if (process.platform === 'darwin') return 'macOS Keychain'
  return 'OS Keyring'
}

function encrypt(v: string): string {
  if (!v) return v
  if (!isEncryptionSecure()) {
    throw new Error('当前系统未启用安全凭据加密后端（DPAPI / Keychain / libsecret），拒绝明文保存敏感凭据')
  }
  return 'enc:' + safeStorage.encryptString(v).toString('base64')
}

function decrypt(v: string | undefined, onFail?: () => void): string | undefined {
  if (!v || !v.startsWith('enc:')) return v
  try {
    return safeStorage.decryptString(Buffer.from(v.slice(4), 'base64'))
  } catch {
    onFail?.()
    return undefined
  }
}

class Store {
  private file = ''
  private data: StoreData = defaults()
  configWarnings: string[] = []

  load(): void {
    this.configWarnings = []
    const dir = app.getPath('userData')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.file = join(dir, 'vmmon-config.json')
    if (existsSync(this.file)) {
      try {
        const raw = JSON.parse(readFileSync(this.file, 'utf8')) as StoreData
        const d = defaults()
        let failedVmSecrets = 0
        let failedBillingSecret = false
        this.data = {
          ...d,
          ...raw,
          settings: {
            ...d.settings,
            ...raw.settings,
            proxy: { ...d.settings.proxy, ...raw.settings?.proxy },
            vmAlertRules: { ...DEFAULT_VM_ALERT_RULES, ...raw.settings?.vmAlertRules }
          },
          vms: (raw.vms || []).map((vm) => {
            const out: VmConfig = sanitizeVmHost({ ...vm })
            for (const f of SECRET_FIELDS) {
              out[f] = decrypt(vm[f], () => {
                failedVmSecrets++
              })
            }
            return out
          }),
          tunnelPorts: raw.tunnelPorts || {},
          billing: {
            ...d.billing,
            ...(raw.billing || {}),
            serviceAccountJson: decrypt(raw.billing?.serviceAccountJson, () => {
              failedBillingSecret = true
            }),
            creditGrants: (raw.billing?.creditGrants || []).filter((g) => g.id !== 'default-trial')
          },
          billingSummary: raw.billingSummary || null,
          cloudBillingAccounts: Array.isArray(raw.cloudBillingAccounts)
            ? raw.cloudBillingAccounts.map((acc) => {
                const out: CloudBillingAccount = { ...acc, creditGrants: acc.creditGrants || [] }
                for (const f of CLOUD_SECRET_FIELDS) {
                  out[f] = decrypt(acc[f], () => {
                    failedBillingSecret = true
                  })
                }
                return out
              })
            : [],
          cloudBillingSummaries: raw.cloudBillingSummaries || {}
        }

        // Seamless one-time migration from legacy single-GCP config to multi-cloud account list
        if (!Array.isArray(raw.cloudBillingAccounts)) {
          const b = this.data.billing
          const hasLegacyGcp =
            b.mode !== 'unconfigured' ||
            Boolean(b.serviceAccountJson) ||
            Boolean(b.projectId) ||
            (b.creditGrants && b.creditGrants.length > 0)
          if (hasLegacyGcp) {
            const migratedId = 'gcp-primary'
            const migratedAcc: CloudBillingAccount = {
              id: migratedId,
              name: b.projectId ? `GCP (${b.projectId})` : 'Google Cloud',
              provider: 'gcp',
              mode: b.mode === 'bigquery' ? 'api' : b.mode,
              currency: b.currency || 'USD',
              monthlyBudget: b.monthlyBudget,
              budgetAlertPct: 80,
              autoRefreshMinutes: b.autoRefreshMinutes ?? 30,
              creditGrants: b.creditGrants || [],
              consoleSyncedAt: b.consoleSyncedAt,
              gcpProjectId: b.projectId,
              gcpDatasetId: b.datasetId || 'billing_export',
              gcpTableId: b.tableId,
              gcpBillingAccountId: b.billingAccountId,
              gcpServiceAccountJson: b.serviceAccountJson,
              gcpServiceAccountEmail: b.serviceAccountEmail
            }
            this.data.cloudBillingAccounts = [migratedAcc]
            if (this.data.billingSummary) {
              this.data.cloudBillingSummaries = {
                [migratedId]: {
                  ...this.data.billingSummary,
                  accountId: migratedId,
                  accountName: migratedAcc.name,
                  provider: 'gcp',
                  cashBalance: null,
                  budgetStatus: null
                }
              }
            }
          }
        }
        if (failedVmSecrets > 0) {
          const msg = `有 ${failedVmSecrets} 项已保存的虚拟机加密凭据无法被当前系统密钥链解密，对应虚拟机可能需要重新填写密码或重连 Agent。`
          console.warn('[store]', msg)
          this.configWarnings.push(msg)
        }
        if (failedBillingSecret) {
          const msg = '已保存的 GCP 服务账号密钥无法被当前系统密钥链解密，请在账单设置中重新导入 JSON 密钥。'
          console.warn('[store]', msg)
          this.configWarnings.push(msg)
        }
      } catch (e) {
        console.error('[store] failed to read config, using defaults', e)
        this.configWarnings.push('本地配置文件损坏或读取失败，已回退为默认配置。')
      }
    }
  }

  private save(): void {
    const out: StoreData = {
      ...this.data,
      vms: this.data.vms.map((vm) => {
        const c: VmConfig = { ...vm }
        for (const f of SECRET_FIELDS) if (c[f]) c[f] = encrypt(c[f] as string)
        return c
      }),
      billing: {
        ...this.data.billing,
        serviceAccountJson: this.data.billing.serviceAccountJson
          ? encrypt(this.data.billing.serviceAccountJson)
          : undefined
      },
      cloudBillingAccounts: (this.data.cloudBillingAccounts || []).map((acc) => {
        const c: CloudBillingAccount = { ...acc }
        for (const f of CLOUD_SECRET_FIELDS) if (c[f]) c[f] = encrypt(c[f] as string)
        return c
      })
    }
    const tmp = this.file + '.tmp'
    writeFileSync(tmp, JSON.stringify(out, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, this.file)
    try {
      chmodSync(this.file, 0o600)
    } catch {
      /* ignore on platforms without POSIX chmod */
    }
  }

  get configDir(): string {
    return app.getPath('userData')
  }

  get configFile(): string {
    return this.file || join(app.getPath('userData'), 'vmmon-config.json')
  }

  get settings(): Settings {
    return this.data.settings
  }

  setSettings(s: Settings): void {
    this.data.settings = s
    this.save()
  }

  get vms(): VmConfig[] {
    return this.data.vms
  }

  get redactedVms(): VmConfig[] {
    return this.data.vms.map(redactVm)
  }

  getVm(id: string): VmConfig | undefined {
    return this.data.vms.find((v) => v.id === id)
  }

  upsertVm(vm: VmConfig): VmConfig {
    const existing = this.getVm(vm.id)
    const merged = mergeVmSecrets(vm, existing)
    const i = this.data.vms.findIndex((v) => v.id === merged.id)
    if (i >= 0) this.data.vms[i] = merged
    else this.data.vms.push(merged)
    this.save()
    return merged
  }

  patchVm(id: string, patch: Partial<VmConfig>): VmConfig | undefined {
    const vm = this.getVm(id)
    if (!vm) return undefined
    Object.assign(vm, patch)
    this.save()
    return vm
  }

  tunnelPortsForVm(id: string): number[] {
    const ports: number[] = []
    for (const [k, p] of Object.entries(this.data.tunnelPorts)) {
      if (k.startsWith(id + '|')) ports.push(p)
    }
    return ports
  }

  deleteVm(id: string): void {
    this.data.vms = this.data.vms.filter((v) => v.id !== id)
    for (const k of Object.keys(this.data.tunnelPorts)) if (k.startsWith(id + '|')) delete this.data.tunnelPorts[k]
    this.save()
  }

  getTunnelPort(key: string): number | undefined {
    return this.data.tunnelPorts[key]
  }

  setTunnelPort(key: string, port: number): void {
    this.data.tunnelPorts[key] = port
    this.save()
  }

  usedTunnelPorts(): Set<number> {
    return new Set(Object.values(this.data.tunnelPorts))
  }

  get billing(): GcpBillingConfig {
    return this.data.billing
  }

  get redactedBilling(): GcpBillingConfig {
    return redactBilling(this.data.billing)
  }

  setBilling(cfg: GcpBillingConfig): GcpBillingConfig {
    const merged = mergeBillingSecrets(cfg, this.data.billing)
    this.data.billing = merged
    this.save()
    return merged
  }

  get billingSummary(): GcpBillingSummary | null {
    return this.data.billingSummary || null
  }

  setBillingSummary(summary: GcpBillingSummary | null): void {
    this.data.billingSummary = summary
    this.save()
  }

  get cloudBillingAccounts(): CloudBillingAccount[] {
    return this.data.cloudBillingAccounts || []
  }

  get redactedCloudBillingAccounts(): CloudBillingAccount[] {
    return this.cloudBillingAccounts.map(redactCloudBillingAccount)
  }

  getCloudBillingAccount(id: string): CloudBillingAccount | undefined {
    return this.cloudBillingAccounts.find((a) => a.id === id)
  }

  upsertCloudBillingAccount(acc: CloudBillingAccount): CloudBillingAccount {
    if (!this.data.cloudBillingAccounts) this.data.cloudBillingAccounts = []
    const existing = this.getCloudBillingAccount(acc.id)
    const merged = mergeCloudBillingSecrets(acc, existing)
    const idx = this.data.cloudBillingAccounts.findIndex((a) => a.id === merged.id)
    if (idx >= 0) this.data.cloudBillingAccounts[idx] = merged
    else this.data.cloudBillingAccounts.push(merged)
    this.save()
    return merged
  }

  deleteCloudBillingAccount(id: string): void {
    this.data.cloudBillingAccounts = this.cloudBillingAccounts.filter((a) => a.id !== id)
    if (this.data.cloudBillingSummaries) delete this.data.cloudBillingSummaries[id]
    this.save()
  }

  get cloudBillingSummaries(): Record<string, CloudBillingSummary> {
    return this.data.cloudBillingSummaries || {}
  }

  setCloudBillingSummary(id: string, summary: CloudBillingSummary): void {
    if (!this.data.cloudBillingSummaries) this.data.cloudBillingSummaries = {}
    this.data.cloudBillingSummaries[id] = summary
    this.save()
  }

  deleteCloudBillingSummary(id: string): void {
    if (this.data.cloudBillingSummaries) {
      delete this.data.cloudBillingSummaries[id]
      this.save()
    }
  }
}

export const store = new Store()
