import { app, safeStorage } from 'electron'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync } from 'fs'
import { basename, dirname, join } from 'path'
import { pruneAlertCooldowns } from './notifier'
import type {
  CloudBillingAccount,
  CloudBillingSummary,
  GcpBillingConfig,
  GcpBillingSummary,
  Settings,
  VmConfig
} from '@shared/types'
import {
  normalizeSettings,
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
  /** Preserve the prior backup until a clean load and subsequent save. */
  recoveredLists?: boolean
  /** Local notification state, deliberately outside exported settings. */
  alertCooldowns?: Record<string, number>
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

function cleanAlertCooldowns(entries: StoreData['alertCooldowns']): Record<string, number> {
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return {}
  const now = Date.now()
  const valid = pruneAlertCooldowns(entries, now)
  // A corrupt future timestamp could otherwise suppress an alert indefinitely.
  for (const key of Object.keys(valid)) if (valid[key] > now) delete valid[key]
  return valid
}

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
    settings: normalizeSettings({}, defaultProxy()),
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

/** Identity a VM secret belongs to. A preserved ciphertext is never written back for a different endpoint. */
function vmBinding(vm: VmConfig): string {
  return JSON.stringify([vm.host, vm.port || 22, vm.username || ''])
}

function cloudBinding(acc: CloudBillingAccount): string {
  let origin = ''
  try {
    origin = new URL((acc.customApiUrl || '').trim()).origin
  } catch {
    /* not a custom API account */
  }
  return JSON.stringify([
    acc.provider,
    acc.gcpProjectId,
    acc.gcpBillingAccountId,
    acc.gcpServiceAccountEmail,
    acc.awsAccessKeyId,
    acc.azureTenantId,
    acc.azureClientId,
    acc.aliyunAccessKeyId,
    acc.tencentSecretId,
    acc.huaweiAccessKey,
    origin
  ])
}

class Store {
  /** Ciphertext that could not be decrypted this session, keyed `vm|cloud:<id>:<field>`; written back unchanged. */
  private undecrypted = new Map<string, { raw: string; binding: string }>()
  /** Set when the on-disk config is unreadable AND could not be preserved; every save then throws. */
  private saveBlockedReason: string | null = null
  private file = ''
  private data: StoreData = defaults()
  configWarnings: string[] = []

  private parseConfigFile(path: string): StoreData {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as StoreData
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('config root is not an object')
    if (parsed.vms !== undefined && !Array.isArray(parsed.vms)) throw new Error('config.vms is not an array')
    if (parsed.cloudBillingAccounts !== undefined && !Array.isArray(parsed.cloudBillingAccounts)) {
      throw new Error('config.cloudBillingAccounts is not an array')
    }
    return parsed
  }

  /** Keep a copy of an unreadable config before anything can overwrite it; block saving if that fails. */
  private preserveDamagedConfig(): void {
    if (!existsSync(this.file)) return
    try {
      const prefix = basename(this.file) + '.corrupt-'
      const copies = readdirSync(dirname(this.file))
        .filter((name) => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
        .map((name) => Number(name.slice(prefix.length)))
      const newest = copies.reduce((a, b) => Math.max(a, b), 0)
      if (newest && readFileSync(this.file).equals(readFileSync(this.file + '.corrupt-' + newest))) return
      const keep = `${this.file}.corrupt-${Math.max(Date.now(), newest + 1)}`
      copyFileSync(this.file, keep)
      try {
        chmodSync(keep, 0o600)
      } catch {
        /* ignore on platforms without POSIX chmod */
      }
      this.configWarnings.push(`本地配置文件损坏或读取失败，原文件已保留为 ${keep}`)
    } catch {
      this.saveBlockedReason = '本地配置文件无法读取且无法备份。为避免覆盖原有数据，本次运行不会保存任何更改。'
      this.configWarnings.push(this.saveBlockedReason)
    }
  }

  private buildConfig(raw: StoreData): StoreData {
    const d = defaults()
    let failedVmSecrets = 0
    let failedBillingSecret = false
    const data: StoreData = {
      ...d,
      ...raw,
      settings: normalizeSettings(raw.settings ?? {}, d.settings.proxy),
      vms: (raw.vms || []).map((vm) => {
        const out: VmConfig = sanitizeVmHost({ ...vm })
        for (const f of SECRET_FIELDS) {
          out[f] = decrypt(vm[f], () => {
            failedVmSecrets++
            this.undecrypted.set(`vm:${out.id}:${f}`, { raw: vm[f] as string, binding: vmBinding(out) })
          })
        }
        return out
      }),
      alertCooldowns: cleanAlertCooldowns(raw.alertCooldowns),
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
                this.undecrypted.set(`cloud:${out.id}:${f}`, { raw: acc[f] as string, binding: cloudBinding(out) })
              })
            }
            return out
          })
        : [],
      cloudBillingSummaries: raw.cloudBillingSummaries || {}
    }

    // Seamless one-time migration from legacy single-GCP config to multi-cloud account list
    if (!Array.isArray(raw.cloudBillingAccounts)) {
      const b = data.billing
      const hasLegacyGcp =
        b.mode !== 'unconfigured' ||
        Boolean(raw.billing?.serviceAccountJson) ||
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
        if (failedBillingSecret && raw.billing?.serviceAccountJson) {
          // Move the locked ciphertext to the same account as a successful migration.
          this.undecrypted.set(`cloud:${migratedId}:gcpServiceAccountJson`, {
            raw: raw.billing.serviceAccountJson,
            binding: cloudBinding(migratedAcc)
          })
        }
        data.cloudBillingAccounts = [migratedAcc]
        if (data.billingSummary) {
          data.cloudBillingSummaries = {
            [migratedId]: {
              ...data.billingSummary,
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
      const msg = '已保存的云账单密钥无法被当前系统密钥链解密，请在账单设置中为对应账户重新填写或导入密钥。'
      console.warn('[store]', msg)
      this.configWarnings.push(msg)
    }
    return data
  }

  load(): void {
    this.configWarnings = []
    this.saveBlockedReason = null
    this.undecrypted.clear()
    this.data = defaults()
    const dir = app.getPath('userData')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.file = join(dir, 'vmmon-config.json')
    const bak = this.file + '.bak'
    if (!existsSync(this.file) && !existsSync(bak)) return

    for (const path of [this.file, bak]) {
      const primary = path === this.file
      this.undecrypted.clear()
      try {
        const raw = this.parseConfigFile(path)
        const valid = (item: unknown): boolean =>
          !!item && typeof item === 'object' && 'id' in item && typeof item.id === 'string'
        const count = (raw.vms?.length ?? 0) + (raw.cloudBillingAccounts?.length ?? 0)
        raw.vms = (raw.vms ?? []).filter(valid)
        // Absence is the legacy migration signal. Never turn it into an empty list.
        if (raw.cloudBillingAccounts) raw.cloudBillingAccounts = raw.cloudBillingAccounts.filter(valid)
        const dropped = count - raw.vms.length - (raw.cloudBillingAccounts?.length ?? 0)
        const recovered = raw.recoveredLists === true
        delete raw.recoveredLists
        this.data = this.buildConfig(raw)
        if (dropped) {
          if (primary) this.preserveDamagedConfig()
          this.data.recoveredLists = true
          this.configWarnings.push(`已跳过 ${dropped} 条无效的虚拟机或云账单账户记录，其他记录已保留。`)
        }
        if (!primary) {
          this.configWarnings.push('已从上一次的有效备份恢复配置，最近一次启动后的更改可能丢失。')
        } else if (!dropped && !recovered) {
          try {
            copyFileSync(this.file, bak)
            chmodSync(bak, 0o600)
          } catch (e) {
            console.warn('[store] could not update config backup', (e as Error).message)
          }
        }
        return
      } catch (e) {
        console.error('[store] failed to load config', e)
        if (primary) this.preserveDamagedConfig()
      }
    }
    this.undecrypted.clear()
    this.configWarnings.push('没有可用的配置备份，已使用默认配置。')
  }

  /** Encrypt a live secret, or write the preserved ciphertext back if it still belongs to the same endpoint. */
  private secretForDisk(retained: typeof this.undecrypted, plain: string | undefined, key: string, binding: string): string | undefined {
    if (plain) return encrypt(plain)
    const kept = this.undecrypted.get(key)
    if (!kept || kept.binding !== binding) return undefined
    retained.set(key, kept)
    return kept.raw
  }

  private save(data: StoreData, clearGcpKeyFor?: string): void {
    if (this.saveBlockedReason) throw new Error(this.saveBlockedReason)
    const retained: typeof this.undecrypted = new Map()
    const out: StoreData = {
      ...data,
      vms: data.vms.map((vm) => {
        const c: VmConfig = { ...vm }
        for (const f of SECRET_FIELDS) c[f] = this.secretForDisk(retained, c[f], `vm:${vm.id}:${f}`, vmBinding(vm))
        return c
      }),
      billing: {
        ...data.billing,
        serviceAccountJson: data.billing.serviceAccountJson
          ? encrypt(data.billing.serviceAccountJson)
          : undefined
      },
      cloudBillingAccounts: (data.cloudBillingAccounts || []).map((acc) => {
        const c: CloudBillingAccount = { ...acc }
        for (const f of CLOUD_SECRET_FIELDS) {
          if (f === 'gcpServiceAccountJson' && acc.id === clearGcpKeyFor && !c[f]) continue
          c[f] = this.secretForDisk(retained, c[f], `cloud:${acc.id}:${f}`, cloudBinding(acc))
        }
        return c
      })
    }
    const tmp = this.file + '.tmp'
    writeFileSync(tmp, JSON.stringify(out, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, this.file)
    this.data = data
    this.undecrypted = retained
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

  get alertCooldowns(): Record<string, number> {
    return { ...this.data.alertCooldowns }
  }

  setAlertCooldowns(entries: Record<string, number>): void {
    this.save({ ...this.data, alertCooldowns: { ...entries } })
  }

  get settings(): Settings {
    return this.data.settings
  }

  setSettings(s: Partial<Settings>): Settings {
    const old = this.data.settings
    const settings = normalizeSettings({
      ...old,
      ...s,
      proxy: { ...old.proxy, ...s.proxy },
      vmAlertRules: { ...old.vmAlertRules!, ...s.vmAlertRules }
    }, defaultProxy())
    this.save({ ...this.data, settings })
    return settings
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
    const vms = [...this.data.vms]
    if (i >= 0) vms[i] = merged
    else vms.push(merged)
    this.save({ ...this.data, vms })
    return merged
  }

  patchVm(id: string, patch: Partial<VmConfig>): VmConfig | undefined {
    const vm = this.getVm(id)
    if (!vm) return undefined
    const updated = { ...vm, ...patch }
    this.save({ ...this.data, vms: this.data.vms.map((v) => v === vm ? updated : v) })
    return updated
  }

  tunnelPortsForVm(id: string): number[] {
    const ports: number[] = []
    for (const [k, p] of Object.entries(this.data.tunnelPorts)) {
      if (k.startsWith(id + '|')) ports.push(p)
    }
    return ports
  }

  deleteVm(id: string): void {
    const tunnelPorts = { ...this.data.tunnelPorts }
    for (const k of Object.keys(tunnelPorts)) if (k.startsWith(id + '|')) delete tunnelPorts[k]
    this.save({ ...this.data, vms: this.data.vms.filter((v) => v.id !== id), tunnelPorts })
  }

  getTunnelPort(key: string): number | undefined {
    return this.data.tunnelPorts[key]
  }

  setTunnelPort(key: string, port: number): void {
    this.save({ ...this.data, tunnelPorts: { ...this.data.tunnelPorts, [key]: port } })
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
    this.save({ ...this.data, billing: merged })
    return merged
  }

  get billingSummary(): GcpBillingSummary | null {
    return this.data.billingSummary || null
  }

  setBillingSummary(summary: GcpBillingSummary | null): void {
    this.save({ ...this.data, billingSummary: summary })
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

  private stripCloudDtoFlags(acc: CloudBillingAccount): CloudBillingAccount {
    const cleaned: CloudBillingAccount = { ...acc }
    delete cleaned.hasGcpKey
    delete cleaned.clearGcpKey
    delete cleaned.hasAwsSecret
    delete cleaned.clearAwsSecret
    delete cleaned.hasAzureSecret
    delete cleaned.clearAzureSecret
    delete cleaned.hasAliyunSecret
    delete cleaned.clearAliyunSecret
    delete cleaned.hasTencentSecret
    delete cleaned.clearTencentSecret
    delete cleaned.hasHuaweiSecret
    delete cleaned.clearHuaweiSecret
    delete cleaned.hasCustomSecret
    delete cleaned.clearCustomSecret
    return cleaned
  }

  /**
   * H-01 & M-02: Atomically persist a pre-merged cloud billing account together with its summary update
   * in a single disk write without re-merging secrets (so explicit clear* removals stay cleared),
   * and only swap in-memory state after the disk write succeeds.
   * summary: CloudBillingSummary -> set; null -> delete; undefined -> keep existing.
   */
  commitCloudBillingAccount(
    preMergedAcc: CloudBillingAccount,
    summary?: CloudBillingSummary | null
  ): CloudBillingAccount {
    const cleaned = this.stripCloudDtoFlags(preMergedAcc)
    const nextAccounts = [...(this.data.cloudBillingAccounts || [])]
    const idx = nextAccounts.findIndex((a) => a.id === cleaned.id)
    if (idx >= 0) nextAccounts[idx] = cleaned
    else nextAccounts.push(cleaned)

    const nextSummaries: Record<string, CloudBillingSummary> = { ...(this.data.cloudBillingSummaries || {}) }
    if (summary === null) {
      delete nextSummaries[cleaned.id]
    } else if (summary !== undefined) {
      nextSummaries[cleaned.id] = summary
    }

    const nextData: StoreData = {
      ...this.data,
      cloudBillingAccounts: nextAccounts,
      cloudBillingSummaries: nextSummaries
    }
    this.save(nextData, preMergedAcc.clearGcpKey ? cleaned.id : undefined)
    return cleaned
  }

  upsertCloudBillingAccount(acc: CloudBillingAccount): CloudBillingAccount {
    const existing = this.getCloudBillingAccount(acc.id)
    const merged = mergeCloudBillingSecrets(acc, existing)
    return this.commitCloudBillingAccount({ ...merged, clearGcpKey: acc.clearGcpKey }, undefined)
  }

  deleteCloudBillingAccount(id: string): void {
    const nextAccounts = this.cloudBillingAccounts.filter((a) => a.id !== id)
    const nextSummaries: Record<string, CloudBillingSummary> = { ...(this.data.cloudBillingSummaries || {}) }
    delete nextSummaries[id]
    const nextData: StoreData = {
      ...this.data,
      cloudBillingAccounts: nextAccounts,
      cloudBillingSummaries: nextSummaries
    }
    this.save(nextData)
  }

  get cloudBillingSummaries(): Record<string, CloudBillingSummary> {
    return this.data.cloudBillingSummaries || {}
  }

  setCloudBillingSummary(id: string, summary: CloudBillingSummary): void {
    const nextSummaries: Record<string, CloudBillingSummary> = {
      ...(this.data.cloudBillingSummaries || {}),
      [id]: summary
    }
    const nextData: StoreData = { ...this.data, cloudBillingSummaries: nextSummaries }
    this.save(nextData)
  }

  deleteCloudBillingSummary(id: string): void {
    if (!this.data.cloudBillingSummaries || !(id in this.data.cloudBillingSummaries)) return
    const nextSummaries: Record<string, CloudBillingSummary> = { ...this.data.cloudBillingSummaries }
    delete nextSummaries[id]
    const nextData: StoreData = { ...this.data, cloudBillingSummaries: nextSummaries }
    this.save(nextData)
  }
}

export const store = new Store()
