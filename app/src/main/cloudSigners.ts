import { createHash, createHmac, randomUUID } from 'crypto'
import type {
  BudgetAlertItem,
  BudgetStatus,
  CloudBillingAccount,
  CloudBillingSummary,
  CloudProvider
} from '../shared/types'

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function hmacBuf(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest()
}

function hmacHex(key: string | Buffer, data: string): string {
  return createHmac('sha256', key).update(data, 'utf8').digest('hex')
}

export function rfc3986Encode(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}

// ---------- Provider billing calendar ----------

export interface BillingCalendar {
  today: string
  tomorrow: string
  thirtyDaysAgo: string
  monthStart: string
  prevMonthStart: string
  prevMonthEnd: string
  /** YYYY-MM */
  month: string
  prevMonth: string
  /** YYYYMM */
  invoiceMonth: string
  dayOfMonth: number
}

/**
 * Calendar dates in the provider's billing time zone, independent of the PC's time zone.
 * AWS and Azure bill in UTC (0); Aliyun, Tencent and Huawei (including International site) bill in UTC+8 (480).
 */
export function billingCalendar(now: Date, utcOffsetMinutes: number): BillingCalendar {
  const DAY = 86400_000
  // Shift once, then only ever use UTC getters / toISOString on the shifted value
  const s = new Date(now.getTime() + utcOffsetMinutes * 60_000)
  const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 10)
  const y = s.getUTCFullYear()
  const m = s.getUTCMonth()
  const monthStartMs = Date.UTC(y, m, 1)
  const prevStart = iso(Date.UTC(y, m - 1, 1))
  const today = iso(s.getTime())
  return {
    today,
    tomorrow: iso(s.getTime() + DAY),
    thirtyDaysAgo: iso(s.getTime() - 29 * DAY),
    monthStart: iso(monthStartMs),
    prevMonthStart: prevStart,
    prevMonthEnd: iso(monthStartMs - DAY),
    month: today.slice(0, 7),
    prevMonth: prevStart.slice(0, 7),
    invoiceMonth: today.slice(0, 7).replace('-', ''),
    dayOfMonth: s.getUTCDate()
  }
}

// ---------- AWS Signature Version 4 ----------

export interface AwsV4SignInput {
  method: 'GET' | 'POST'
  host: string
  path?: string
  query?: Record<string, string>
  service: string
  region: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  body?: string
  extraHeaders?: Record<string, string>
  now?: Date
}

export function signAwsV4(input: AwsV4SignInput): Record<string, string> {
  const now = input.now || new Date()
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, '') // YYYYMMDDTHHMMSSZ
  const dateStamp = iso.slice(0, 8)
  const body = input.body || ''
  const payloadHash = sha256Hex(body)
  const canonicalUri = input.path || '/'

  const queryPairs = Object.entries(input.query || {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${rfc3986Encode(k)}=${rfc3986Encode(v)}`)
    .join('&')

  const rawHeaders: Record<string, string> = {
    host: input.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': iso
  }
  if (input.sessionToken) rawHeaders['x-amz-security-token'] = input.sessionToken
  for (const [k, v] of Object.entries(input.extraHeaders || {})) {
    rawHeaders[k.toLowerCase()] = v.trim()
  }

  const sortedKeys = Object.keys(rawHeaders).sort()
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${rawHeaders[k]}\n`).join('')
  const signedHeaders = sortedKeys.join(';')

  const canonicalRequest = [
    input.method,
    canonicalUri,
    queryPairs,
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join('\n')

  const credentialScope = `${dateStamp}/${input.region}/${input.service}/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', iso, credentialScope, sha256Hex(canonicalRequest)].join('\n')

  const kDate = hmacBuf('AWS4' + input.secretAccessKey, dateStamp)
  const kRegion = hmacBuf(kDate, input.region)
  const kService = hmacBuf(kRegion, input.service)
  const kSigning = hmacBuf(kService, 'aws4_request')
  const signature = hmacHex(kSigning, stringToSign)

  const out: Record<string, string> = {
    'X-Amz-Date': iso,
    'X-Amz-Content-Sha256': payloadHash,
    Authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  }
  if (input.sessionToken) out['X-Amz-Security-Token'] = input.sessionToken
  for (const [k, v] of Object.entries(input.extraHeaders || {})) {
    out[k] = v
  }
  return out
}

// ---------- Aliyun ACS3-HMAC-SHA256 ----------

export interface AliyunAcs3SignInput {
  method?: 'GET' | 'POST'
  host: string
  action: string
  version: string
  accessKeyId: string
  accessKeySecret: string
  query?: Record<string, string>
  body?: string
  now?: Date
  nonce?: string
}

export function signAliyunAcs3(input: AliyunAcs3SignInput): { queryString: string; headers: Record<string, string> } {
  const method = input.method || 'POST'
  const now = input.now || new Date()
  const acsDate = now.toISOString().replace(/\.\d{3}Z$/, 'Z')
  const nonce = input.nonce || randomUUID()
  const body = input.body || ''
  const payloadHash = sha256Hex(body)

  const queryString = Object.entries(input.query || {})
    .filter(([, v]) => v !== undefined && v !== '')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${rfc3986Encode(k)}=${rfc3986Encode(v)}`)
    .join('&')

  const signMap: Record<string, string> = {
    host: input.host,
    'x-acs-action': input.action,
    'x-acs-content-sha256': payloadHash,
    'x-acs-date': acsDate,
    'x-acs-signature-nonce': nonce,
    'x-acs-version': input.version
  }

  const sortedKeys = Object.keys(signMap).sort()
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${signMap[k]}\n`).join('')
  const signedHeaders = sortedKeys.join(';')

  const canonicalRequest = [method, '/', queryString, canonicalHeaders, signedHeaders, payloadHash].join('\n')
  const stringToSign = `ACS3-HMAC-SHA256\n${sha256Hex(canonicalRequest)}`
  const signature = hmacHex(input.accessKeySecret, stringToSign)

  const headers: Record<string, string> = {
    Host: input.host,
    'x-acs-action': input.action,
    'x-acs-version': input.version,
    'x-acs-date': acsDate,
    'x-acs-signature-nonce': nonce,
    'x-acs-content-sha256': payloadHash,
    Authorization: `ACS3-HMAC-SHA256 Credential=${input.accessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`
  }
  return { queryString, headers }
}

// ---------- Tencent Cloud TC3-HMAC-SHA256 ----------

export interface TencentTc3SignInput {
  host: string
  service: string
  action: string
  version: string
  secretId: string
  secretKey: string
  payload: string
  region?: string
  timestampSec?: number
}

export function signTencentTc3(input: TencentTc3SignInput): Record<string, string> {
  const timestamp = input.timestampSec ?? Math.floor(Date.now() / 1000)
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10)
  const contentType = 'application/json; charset=utf-8'
  const canonicalHeaders = `content-type:${contentType}\nhost:${input.host}\nx-tc-action:${input.action.toLowerCase()}\n`
  const signedHeaders = 'content-type;host;x-tc-action'
  const hashedPayload = sha256Hex(input.payload)

  const canonicalRequest = ['POST', '/', '', canonicalHeaders, signedHeaders, hashedPayload].join('\n')
  const credentialScope = `${date}/${input.service}/tc3_request`
  const stringToSign = ['TC3-HMAC-SHA256', String(timestamp), credentialScope, sha256Hex(canonicalRequest)].join('\n')

  const secretDate = hmacBuf('TC3' + input.secretKey, date)
  const secretService = hmacBuf(secretDate, input.service)
  const secretSigning = hmacBuf(secretService, 'tc3_request')
  const signature = hmacHex(secretSigning, stringToSign)

  const headers: Record<string, string> = {
    Host: input.host,
    'Content-Type': contentType,
    'X-TC-Action': input.action,
    'X-TC-Version': input.version,
    'X-TC-Timestamp': String(timestamp),
    Authorization: `TC3-HMAC-SHA256 Credential=${input.secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  }
  if (input.region) headers['X-TC-Region'] = input.region
  return headers
}

// ---------- Huawei Cloud SDK-HMAC-SHA256 ----------

export interface HuaweiSdkSignInput {
  method: 'GET' | 'POST'
  host: string
  path: string
  query?: Record<string, string>
  accessKey: string
  secretKey: string
  body?: string
  now?: Date
}

export function signHuaweiSdkHmac(input: HuaweiSdkSignInput): { queryString: string; headers: Record<string, string> } {
  const now = input.now || new Date()
  const xSdkDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '') // YYYYMMDDTHHMMSSZ
  const body = input.body || ''
  const hashedPayload = sha256Hex(body)
  const contentType = 'application/json;charset=UTF-8'

  // Huawei Cloud SDK-HMAC-SHA256 requires canonicalUri to start and end with '/'
  const normalizedPath = input.path.startsWith('/') ? input.path : '/' + input.path
  const canonicalUri = normalizedPath.endsWith('/') ? normalizedPath : normalizedPath + '/'

  const queryString = Object.entries(input.query || {})
    .filter(([, v]) => v !== undefined && v !== '')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${rfc3986Encode(k)}=${rfc3986Encode(v)}`)
    .join('&')

  const canonicalHeaders = `content-type:${contentType}\nhost:${input.host}\nx-sdk-date:${xSdkDate}\n`
  const signedHeaders = 'content-type;host;x-sdk-date'
  const canonicalRequest = [
    input.method,
    canonicalUri,
    queryString,
    canonicalHeaders,
    signedHeaders,
    hashedPayload
  ].join('\n')

  const stringToSign = ['SDK-HMAC-SHA256', xSdkDate, sha256Hex(canonicalRequest)].join('\n')
  const signature = hmacHex(input.secretKey, stringToSign)

  const headers: Record<string, string> = {
    Host: input.host,
    'Content-Type': contentType,
    'X-Sdk-Date': xSdkDate,
    Authorization: `SDK-HMAC-SHA256 Access=${input.accessKey}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  }
  return { queryString, headers }
}

// ---------- Multi-Cloud Credential Redaction & Merging ----------

export const CLOUD_SECRET_FIELDS = [
  'gcpServiceAccountJson',
  'awsSecretAccessKey',
  'awsSessionToken',
  'azureClientSecret',
  'aliyunAccessKeySecret',
  'tencentSecretKey',
  'huaweiSecretKey',
  'customApiSecret'
] as const

function urlOrigin(url?: string): string {
  try {
    return new URL((url || '').trim()).origin
  } catch {
    return ''
  }
}

/**
 * Unlike built-in providers, a custom API's host is user/import controlled. Only carry the stored secret over
 * while the origin is unchanged (or blank), so an edited or imported URL can never receive the old credential.
 */
function canKeepCustomSecret(incoming: CloudBillingAccount, existing: CloudBillingAccount): boolean {
  if (!incoming.customApiUrl?.trim()) return true
  const origin = urlOrigin(incoming.customApiUrl)
  return origin !== '' && origin === urlOrigin(existing.customApiUrl)
}

export function redactCloudBillingAccount(acc: CloudBillingAccount): CloudBillingAccount {
  return {
    ...acc,
    gcpServiceAccountJson: undefined,
    awsSecretAccessKey: undefined,
    awsSessionToken: undefined,
    azureClientSecret: undefined,
    aliyunAccessKeySecret: undefined,
    tencentSecretKey: undefined,
    huaweiSecretKey: undefined,
    customApiSecret: undefined,
    hasGcpKey: Boolean(acc.gcpServiceAccountJson),
    hasAwsSecret: Boolean(acc.awsSecretAccessKey),
    hasAzureSecret: Boolean(acc.azureClientSecret),
    hasAliyunSecret: Boolean(acc.aliyunAccessKeySecret),
    hasTencentSecret: Boolean(acc.tencentSecretKey),
    hasHuaweiSecret: Boolean(acc.huaweiSecretKey),
    hasCustomSecret: Boolean(acc.customApiSecret)
  }
}

export function mergeCloudBillingSecrets(
  incoming: CloudBillingAccount,
  existing?: CloudBillingAccount
): CloudBillingAccount {
  const merged: CloudBillingAccount = { ...incoming }
  if (existing) {
    if (!merged.gcpServiceAccountJson && !merged.clearGcpKey && existing.gcpServiceAccountJson) {
      merged.gcpServiceAccountJson = existing.gcpServiceAccountJson
      if (!merged.gcpServiceAccountEmail) merged.gcpServiceAccountEmail = existing.gcpServiceAccountEmail
    }
    if (!merged.awsSecretAccessKey && !merged.clearAwsSecret && existing.awsSecretAccessKey) {
      merged.awsSecretAccessKey = existing.awsSecretAccessKey
    }
    if (!merged.awsSessionToken && !merged.clearAwsSecret && existing.awsSessionToken) {
      merged.awsSessionToken = existing.awsSessionToken
    }
    if (!merged.azureClientSecret && !merged.clearAzureSecret && existing.azureClientSecret) {
      merged.azureClientSecret = existing.azureClientSecret
    }
    if (!merged.aliyunAccessKeySecret && !merged.clearAliyunSecret && existing.aliyunAccessKeySecret) {
      merged.aliyunAccessKeySecret = existing.aliyunAccessKeySecret
    }
    if (!merged.tencentSecretKey && !merged.clearTencentSecret && existing.tencentSecretKey) {
      merged.tencentSecretKey = existing.tencentSecretKey
    }
    if (!merged.huaweiSecretKey && !merged.clearHuaweiSecret && existing.huaweiSecretKey) {
      merged.huaweiSecretKey = existing.huaweiSecretKey
    }
    if (
      !merged.customApiSecret &&
      !merged.clearCustomSecret &&
      existing.customApiSecret &&
      canKeepCustomSecret(merged, existing)
    ) {
      merged.customApiSecret = existing.customApiSecret
    }
  }
  delete merged.hasGcpKey
  delete merged.clearGcpKey
  delete merged.hasAwsSecret
  delete merged.clearAwsSecret
  delete merged.hasAzureSecret
  delete merged.clearAzureSecret
  delete merged.hasAliyunSecret
  delete merged.clearAliyunSecret
  delete merged.hasTencentSecret
  delete merged.clearTencentSecret
  delete merged.hasHuaweiSecret
  delete merged.clearHuaweiSecret
  delete merged.hasCustomSecret
  delete merged.clearCustomSecret
  return merged
}

// ---------- Budget Status, Alert Evaluation & Per-Currency Aggregation ----------

export function computeBudgetStatus(account: CloudBillingAccount, monthGrossCost: number): BudgetStatus | null {
  const budget = Number(account.monthlyBudget)
  if (!Number.isFinite(budget) || budget <= 0) return null
  const used = Math.max(0, Number(monthGrossCost) || 0)
  const pct = Number(((used / budget) * 100).toFixed(1))
  const warnPct = Math.min(100, Math.max(1, Number(account.budgetAlertPct) || 80))
  const level: BudgetStatus['level'] = used >= budget ? 'over' : pct >= warnPct ? 'warn' : 'ok'
  return { budget, used, pct, level }
}

const PROVIDER_LABELS: Record<Exclude<CloudProvider, 'custom'>, string> = {
  gcp: 'GCP',
  aws: 'AWS',
  azure: 'Azure',
  aliyun: '阿里云',
  tencent: '腾讯云',
  huawei: '华为云'
}

function alertLabel(account: CloudBillingAccount): string {
  if (account.provider !== 'custom') return `${PROVIDER_LABELS[account.provider]} · ${account.name}`
  const vendor = account.customProviderName?.trim() || account.name
  return vendor === account.name ? vendor : `${vendor} · ${account.name}`
}

export function evaluateBillingAlerts(
  account: CloudBillingAccount,
  summary: CloudBillingSummary,
  nowTs = Date.now()
): BudgetAlertItem[] {
  const alerts: BudgetAlertItem[] = []
  const label = alertLabel(account)
  const cur = summary.currency || account.currency || 'USD'

  const bs = computeBudgetStatus(account, summary.monthGrossCost)
  if (bs && bs.level === 'over') {
    alerts.push({
      id: `billing:${account.id}:${summary.invoiceMonth}:budget-over`,
      accountId: account.id,
      accountName: account.name,
      provider: account.provider,
      level: 'critical',
      kind: 'budget-over',
      title: `月度预算已超支 (${label})`,
      message: `本月消费 ${cur} ${bs.used.toFixed(2)}，已达月度预算 ${cur} ${bs.budget.toFixed(2)} 的 ${bs.pct}%。`,
      ts: nowTs
    })
  } else if (bs && bs.level === 'warn') {
    alerts.push({
      id: `billing:${account.id}:${summary.invoiceMonth}:budget-warn`,
      accountId: account.id,
      accountName: account.name,
      provider: account.provider,
      level: 'warn',
      kind: 'budget-warn',
      title: `月度预算预警 (${label})`,
      message: `本月消费 ${cur} ${bs.used.toFixed(2)}，已使用月度预算 ${cur} ${bs.budget.toFixed(2)} 的 ${bs.pct}%。`,
      ts: nowTs
    })
  }

  // M-09 & M-08: Trigger low-balance alert when the summary carries cash or explicit credit balance data (including 0)
  const hasBalanceData =
    summary.cashBalance != null ||
    Boolean(summary.hasCreditBalanceData) ||
    (summary.grantsBreakdown && summary.grantsBreakdown.length > 0) ||
    (summary.totalCreditGranted || 0) > 0 ||
    (summary.totalCreditRemaining || 0) > 0
  const lowThresh = Number(account.creditLowThreshold)
  const availablePool = Math.max(0, summary.totalCreditRemaining || 0) + Math.max(0, summary.cashBalance || 0)
  if (hasBalanceData && Number.isFinite(lowThresh) && lowThresh > 0 && availablePool <= lowThresh) {
    alerts.push({
      id: `billing:${account.id}:${summary.invoiceMonth}:credit-low`,
      accountId: account.id,
      accountName: account.name,
      provider: account.provider,
      level: 'warn',
      kind: 'credit-low',
      title: `可用赠金/余额偏低 (${label})`,
      message: `当前剩余可用赠金与余额合计 ${cur} ${availablePool.toFixed(2)}，已低于预设阈值 ${cur} ${lowThresh.toFixed(2)}。`,
      ts: nowTs
    })
  }

  // M-08: Compute expiring credit alert strictly from unexpired grants with remaining > 0 inside the 7-day window
  const grants = Array.isArray(summary.grantsBreakdown) ? summary.grantsBreakdown : []
  if (grants.length > 0) {
    const expiringGrants = grants
      .filter((g) => !g.expired && g.remaining > 0 && Boolean(g.expiresAt))
      .map((g) => {
        const expMs = Date.parse(g.expiresAt + 'T23:59:59Z')
        const daysLeft = Number.isFinite(expMs) ? Math.ceil((expMs - nowTs) / 86400_000) : NaN
        return { grant: g, daysLeft }
      })
      .filter((x) => Number.isFinite(x.daysLeft) && x.daysLeft >= 0 && x.daysLeft <= 7)
      .sort((a, b) => a.daysLeft - b.daysLeft)
    if (expiringGrants.length > 0) {
      const soonest = expiringGrants[0]
      const soonestDate = soonest.grant.expiresAt
      const soonestAmount = expiringGrants
        .filter((x) => x.grant.expiresAt === soonestDate)
        .reduce((sum, x) => sum + x.grant.remaining, 0)
      const totalExpiring7d = expiringGrants.reduce((sum, x) => sum + x.grant.remaining, 0)
      const allSameDate = expiringGrants.every((x) => x.grant.expiresAt === soonestDate)
      // L-02: Never conflate grants expiring on later dates onto the soonest expiry date
      const message = allSameDate
        ? `仍有 ${cur} ${soonestAmount.toFixed(2)} 赠金将在 ${soonest.daysLeft} 天内（${soonestDate}）到期。`
        : `7 天内共有 ${cur} ${totalExpiring7d.toFixed(2)} 赠金即将到期，其中最早一批 ${cur} ${soonestAmount.toFixed(2)} 将在 ${soonest.daysLeft} 天内（${soonestDate}）到期。`
      alerts.push({
        id: `billing:${account.id}:${soonestDate}:credit-expiring`,
        accountId: account.id,
        accountName: account.name,
        provider: account.provider,
        level: 'warn',
        kind: 'credit-expiring',
        title: `赠金即将到期 (${label})`,
        message,
        ts: nowTs
      })
    }
  } else if (summary.earliestExpiry && summary.totalCreditRemaining > 0) {
    const expMs = Date.parse(summary.earliestExpiry + 'T23:59:59Z')
    if (Number.isFinite(expMs)) {
      const daysLeft = Math.ceil((expMs - nowTs) / 86400_000)
      if (daysLeft >= 0 && daysLeft <= 7) {
        alerts.push({
          id: `billing:${account.id}:${summary.earliestExpiry}:credit-expiring`,
          accountId: account.id,
          accountName: account.name,
          provider: account.provider,
          level: 'warn',
          kind: 'credit-expiring',
          title: `赠金即将到期 (${label})`,
          message: `仍有 ${cur} ${summary.totalCreditRemaining.toFixed(2)} 赠金将在 ${daysLeft} 天内（${summary.earliestExpiry}）到期。`,
          ts: nowTs
        })
      }
    }
  }

  return alerts
}

export interface CurrencyGroupTotals {
  currency: string
  accountCount: number
  monthGrossCost: number
  monthNetCost: number
  totalCreditRemaining: number
  totalCashBalance: number
  overBudgetCount: number
}

/**
 * Aggregate multi-cloud summaries strictly grouped by currency (no cross-currency FX conversion).
 */
export function aggregateMultiCloudByCurrency(summaries: CloudBillingSummary[]): CurrencyGroupTotals[] {
  const map = new Map<string, CurrencyGroupTotals>()
  for (const s of summaries) {
    const cur = (s.currency || 'USD').toUpperCase()
    const g = map.get(cur) || {
      currency: cur,
      accountCount: 0,
      monthGrossCost: 0,
      monthNetCost: 0,
      totalCreditRemaining: 0,
      totalCashBalance: 0,
      overBudgetCount: 0
    }
    g.accountCount++
    g.monthGrossCost = Number((g.monthGrossCost + Math.max(0, s.monthGrossCost || 0)).toFixed(2))
    g.monthNetCost = Number((g.monthNetCost + (s.monthNetCost || 0)).toFixed(2))
    g.totalCreditRemaining = Number((g.totalCreditRemaining + Math.max(0, s.totalCreditRemaining || 0)).toFixed(2))
    g.totalCashBalance = Number((g.totalCashBalance + Math.max(0, s.cashBalance || 0)).toFixed(2))
    if (s.budgetStatus?.level === 'over') g.overBudgetCount++
    map.set(cur, g)
  }
  return [...map.values()].sort((a, b) => a.currency.localeCompare(b.currency))
}
