import { EventEmitter } from 'events'
import { createHash, randomUUID } from 'crypto'
import { store } from './store'
import {
  buildDemoBillingSummary,
  fetchBigQueryBillingSummary,
  httpsWithFallback,
  parseServiceAccount
} from './gcpBilling'
import {
  allocateCreditsWaterfall,
  assertCustomApiReady,
  buildCustomAuthHeaders,
  clampBillingRefreshMinutes,
  computeEarliestActiveExpiry,
  normalizeCustomProvider,
  parseMoneyValue,
  readJsonPath,
  scaleMoneyValue,
  summarizeCreditGrants,
  validateBqIdentifier,
  validateBqProjectId,
  type PromoUsageSlice
} from './coreLogic'
import {
  billingCalendar,
  computeBudgetStatus,
  evaluateBillingAlerts,
  mergeCloudBillingSecrets,
  signAliyunAcs3,
  signAwsV4,
  signHuaweiSdkHmac,
  signTencentTc3,
  type BillingCalendar
} from './cloudSigners'
import { notificationHub } from './notifier'
import type {
  BudgetAlertItem,
  CloudBillingAccount,
  CloudBillingRefreshAllResult,
  CloudBillingSaveResult,
  CloudBillingSummary,
  CloudProvider,
  CreditGrant,
  GcpBillingConfig
} from '@shared/types'

function num(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/** Billing time zones as UTC offsets in minutes */
const UTC_BILLING = 0
const CHINA_BILLING = 480

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10)
}

function currentYearMonth(d = new Date()): string {
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`
}

function toGcpConfig(acc: CloudBillingAccount): GcpBillingConfig {
  return {
    mode: acc.mode === 'api' ? 'bigquery' : acc.mode,
    serviceAccountJson: acc.gcpServiceAccountJson,
    serviceAccountEmail: acc.gcpServiceAccountEmail,
    projectId: acc.gcpProjectId || '',
    datasetId: acc.gcpDatasetId || 'billing_export',
    tableId: acc.gcpTableId,
    billingAccountId: acc.gcpBillingAccountId,
    currency: acc.currency || 'USD',
    creditGrants: acc.creditGrants || [],
    consoleSyncedAt: acc.consoleSyncedAt,
    monthlyBudget: acc.monthlyBudget,
    autoRefreshMinutes: acc.autoRefreshMinutes
  }
}

function finalizeSummary(acc: CloudBillingAccount, base: Omit<CloudBillingSummary, 'accountId' | 'accountName' | 'provider' | 'budgetStatus'>): CloudBillingSummary {
  const budgetStatus = computeBudgetStatus(acc, base.monthGrossCost)
  return {
    ...base,
    accountId: acc.id,
    accountName: acc.name,
    provider: acc.provider,
    budgetStatus
  }
}

export function computeManualGrants(
  acc: Pick<CloudBillingAccount, 'creditGrants'>,
  slices: PromoUsageSlice[],
  todayIso = isoDate(new Date())
): {
  grantsBreakdown: CloudBillingSummary['grantsBreakdown']
  totalCreditGranted: number
  totalCreditUsed: number
  totalCreditRemaining: number
  earliestExpiry: string | null
} {
  const grantsBreakdown = allocateCreditsWaterfall(acc.creditGrants || [], slices, todayIso)
  const { totalCreditGranted, totalCreditUsed, totalCreditRemaining } = summarizeCreditGrants(grantsBreakdown, slices)
  return {
    grantsBreakdown,
    totalCreditGranted,
    totalCreditUsed,
    totalCreditRemaining,
    earliestExpiry: computeEarliestActiveExpiry(grantsBreakdown, todayIso)
  }
}

// ---------- 1. GCP Provider ----------

async function fetchGcpAccountSummary(acc: CloudBillingAccount): Promise<CloudBillingSummary> {
  const gcpSummary = await fetchBigQueryBillingSummary(toGcpConfig(acc))
  return finalizeSummary(acc, { ...gcpSummary, cashBalance: null })
}

// ---------- 2. AWS Cost Explorer Provider (SigV4) ----------

async function awsCeRequest(
  acc: CloudBillingAccount,
  target: string,
  payloadObj: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const accessKeyId = (acc.awsAccessKeyId || '').trim()
  const secretAccessKey = (acc.awsSecretAccessKey || '').trim()
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('请填写 AWS Access Key ID 与 Secret Access Key')
  }
  const host = 'ce.us-east-1.amazonaws.com'
  const body = JSON.stringify(payloadObj)
  const headers = signAwsV4({
    method: 'POST',
    host,
    path: '/',
    service: 'ce',
    region: 'us-east-1',
    accessKeyId,
    secretAccessKey,
    sessionToken: acc.awsSessionToken?.trim() || undefined,
    body,
    extraHeaders: {
      'Content-Type': 'application/x-amz-json-1.1',
      'X-Amz-Target': `AWSInsightsIndexService.${target}`
    }
  })

  const res = await httpsWithFallback(`https://${host}/`, {
    method: 'POST',
    headers,
    body,
    timeoutMs: 25000
  })
  const json = (res.json || {}) as Record<string, unknown>
  if (res.status >= 400) {
    const msg = String(json.message || json.Message || json.__type || res.text.slice(0, 220) || `HTTP ${res.status}`)
    throw new Error(`AWS Cost Explorer 请求失败 (${res.status}): ${msg}`)
  }
  return json
}

export interface AwsCeResultItem {
  TimePeriod?: { Start?: string }
  Total?: Record<string, { Amount?: string; Unit?: string }>
  Groups?: { Keys?: string[]; Metrics?: Record<string, { Amount?: string; Unit?: string }> }[]
}

const AWS_CE_MAX_PAGES = 5

function utcMonthsBeforeMonthStart(monthStartIso: string, monthsBack: number): string {
  const [y, m] = monthStartIso.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1 - monthsBack, 1)).toISOString().slice(0, 10)
}

/**
 * Determine the daily query start date for AWS Cost Explorer (14-month retention = current month + 13 prior months).
 */
export function computeAwsDailyQueryStart(
  acc: Pick<CloudBillingAccount, 'creditGrants'>,
  cal: BillingCalendar
): string {
  const baseStart = cal.thirtyDaysAgo < cal.prevMonthStart ? cal.thirtyDaysAgo : cal.prevMonthStart
  const grants = acc.creditGrants || []
  if (!grants.length) return baseStart

  const thirteenMonthsAgo = utcMonthsBeforeMonthStart(cal.monthStart, 13)
  let creditStart = baseStart
  const hasUnanchored = grants.some((g) => !g.baselineDate?.trim())
  if (hasUnanchored) {
    creditStart = thirteenMonthsAgo
  } else {
    let earliest = ''
    for (const g of grants) {
      const b = (g.baselineDate || '').trim()
      if (b && (!earliest || b < earliest)) earliest = b
    }
    if (earliest) {
      creditStart = earliest < thirteenMonthsAgo ? thirteenMonthsAgo : earliest
    }
  }
  return creditStart < baseStart ? creditStart : baseStart
}

/**
 * Paginate AWS Cost Explorer `GetCostAndUsage` via `NextPageToken`, capped at 5 pages ($0.01/page).
 * Throws if more pages remain after the cap rather than returning a partial total.
 */
export async function fetchAwsCeAllPages(
  requestPage: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>,
  payload: Record<string, unknown>,
  maxPages = AWS_CE_MAX_PAGES
): Promise<AwsCeResultItem[]> {
  const results: AwsCeResultItem[] = []
  let nextToken: string | undefined
  for (let page = 1; page <= maxPages; page++) {
    const reqPayload = nextToken ? { ...payload, NextPageToken: nextToken } : payload
    const res = await requestPage(reqPayload)
    const items = Array.isArray(res.ResultsByTime) ? (res.ResultsByTime as AwsCeResultItem[]) : []
    results.push(...items)
    nextToken = typeof res.NextPageToken === 'string' && res.NextPageToken ? res.NextPageToken : undefined
    if (!nextToken) return results
  }
  throw new Error(`AWS Cost Explorer 分页超过 ${maxPages} 页上限（仍有 NextPageToken），已中止以避免显示不完整账单`)
}

export function buildAwsSummaryFromCeResponses(
  acc: CloudBillingAccount,
  cal: BillingCalendar,
  dailyResults: AwsCeResultItem[],
  svcResults: AwsCeResultItem[]
): CloudBillingSummary {
  const curMonthPrefix = cal.month
  const prevMonthPrefix = cal.prevMonth
  let currency = (acc.currency || 'USD').toUpperCase()

  const dayMap = new Map<string, { rawGross: number; rawCredit: number; rawRefund: number; rawNet: number }>()
  for (const item of dailyResults) {
    const dt = item.TimePeriod?.Start || ''
    if (!dt) continue
    const entry = dayMap.get(dt) || { rawGross: 0, rawCredit: 0, rawRefund: 0, rawNet: 0 }
    for (const g of item.Groups || []) {
      const recordType = g.Keys?.[0] || ''
      const u = g.Metrics?.UnblendedCost
      if (u?.Unit) currency = u.Unit.toUpperCase()
      const amt = num(u?.Amount)
      entry.rawNet += amt
      if (recordType === 'Credit') entry.rawCredit += amt
      else if (recordType === 'Refund') entry.rawRefund += amt
      else entry.rawGross += amt
    }
    dayMap.set(dt, entry)
  }

  let monthGross = 0
  let monthPromo = 0
  let monthRefund = 0
  let monthNet = 0
  let prevMonthGross = 0
  let prevMonthNet = 0
  let allTimeCreditApplied = 0
  const creditSlices: PromoUsageSlice[] = []
  const dailyTrend: CloudBillingSummary['dailyTrend'] = []
  const trendStartIso = cal.thirtyDaysAgo

  for (const dt of [...dayMap.keys()].sort()) {
    const d = dayMap.get(dt)!
    // Clamp only daily sums so negative Savings Plans rows cancel positive usage rows first
    const gross = Math.max(0, d.rawGross)
    const credit = Math.max(0, -d.rawCredit)
    const refund = Math.max(0, -d.rawRefund)
    const net = d.rawNet

    if (credit > 0) {
      allTimeCreditApplied += credit
      creditSlices.push({ creditName: 'AWS Credit', usageDate: dt, appliedAmount: credit })
    }
    if (dt.startsWith(curMonthPrefix)) {
      monthGross += gross
      monthPromo += credit
      monthRefund += refund
      monthNet += net
    } else if (dt.startsWith(prevMonthPrefix)) {
      prevMonthGross += gross
      prevMonthNet += net
    }
    if (dt >= trendStartIso) {
      dailyTrend.push({
        date: dt,
        gross: Number(gross.toFixed(4)),
        promo: Number(credit.toFixed(4)),
        net: Number(net.toFixed(4))
      })
    }
  }

  const svcMap = new Map<string, { rawGross: number; rawCredit: number; rawRefund: number; rawNet: number }>()
  for (const item of svcResults) {
    for (const g of item.Groups || []) {
      const svcName = g.Keys?.[0] || 'Other'
      const recordType = g.Keys?.[1] || ''
      const u = g.Metrics?.UnblendedCost
      if (u?.Unit) currency = u.Unit.toUpperCase()
      const amt = num(u?.Amount)
      const entry = svcMap.get(svcName) || { rawGross: 0, rawCredit: 0, rawRefund: 0, rawNet: 0 }
      entry.rawNet += amt
      if (recordType === 'Credit') entry.rawCredit += amt
      else if (recordType === 'Refund') entry.rawRefund += amt
      else entry.rawGross += amt
      svcMap.set(svcName, entry)
    }
  }

  const byService = [...svcMap.entries()]
    .map(([service, s]) => {
      const gross = Math.max(0, s.rawGross)
      const credits = Math.max(0, -s.rawCredit) + Math.max(0, -s.rawRefund)
      const net = s.rawNet
      return {
        service,
        gross: Number(gross.toFixed(4)),
        credits: Number(credits.toFixed(4)),
        net: Number(net.toFixed(4))
      }
    })
    .filter((s) => s.gross > 0 || Math.abs(s.net) > 0)
    .sort((a, b) => b.gross - a.gross)

  const last7 = dailyTrend.slice(-7)
  const dailyBurnRate7d = last7.length > 0 ? last7.reduce((s, d) => s + d.gross, 0) / last7.length : 0
  const cred = computeManualGrants(acc, creditSlices, cal.today)
  const estimatedRunwayDays =
    dailyBurnRate7d > 0.005 && cred.totalCreditRemaining > 0
      ? Math.floor(cred.totalCreditRemaining / dailyBurnRate7d)
      : null

  return finalizeSummary(acc, {
    fetchedAt: Date.now(),
    mode: 'bigquery',
    currency,
    invoiceMonth: cal.invoiceMonth,
    account: {
      name: `aws/${acc.name}`,
      displayName: `AWS Cost Explorer (${acc.awsRegion || 'us-east-1'})`,
      open: true,
      billingAccountId: acc.awsAccessKeyId ? `${acc.awsAccessKeyId.slice(0, 6)}***` : 'AWS'
    },
    accounts: [],
    cashBalance: null,
    monthGrossCost: Number(monthGross.toFixed(2)),
    monthPromoDeduction: Number(monthPromo.toFixed(2)),
    monthOtherDiscounts: Number(monthRefund.toFixed(2)),
    monthNetCost: Number(monthNet.toFixed(2)),
    prevMonthGrossCost: Number(prevMonthGross.toFixed(2)),
    prevMonthNetCost: Number(prevMonthNet.toFixed(2)),
    ...cred,
    dailyBurnRate7d,
    estimatedRunwayDays,
    discoveredCredits:
      allTimeCreditApplied > 0 || monthPromo > 0
        ? [{ name: 'AWS Credits / Discounts', type: 'PROMOTION', allTimeApplied: allTimeCreditApplied, monthApplied: monthPromo }]
        : [],
    dailyTrend,
    byService,
    byProject: [],
    topSkus: [],
    warnings: ['AWS Cost Explorer API 每次调用约收费 $0.01，建议将自动刷新间隔保持在 720 分钟（12 小时）以上或手动按需刷新。']
  })
}

async function fetchAwsAccountSummary(acc: CloudBillingAccount): Promise<CloudBillingSummary> {
  const cal = billingCalendar(new Date(), UTC_BILLING)
  const queryStart = computeAwsDailyQueryStart(acc, cal)

  // Minimize Cost Explorer API calls ($0.01/request): 2 query types (daily by RECORD_TYPE + monthly by SERVICE & RECORD_TYPE)
  const [dailyResults, svcResults] = await Promise.all([
    fetchAwsCeAllPages((p) => awsCeRequest(acc, 'GetCostAndUsage', p), {
      TimePeriod: { Start: queryStart, End: cal.tomorrow },
      Granularity: 'DAILY',
      Metrics: ['UnblendedCost'],
      GroupBy: [{ Type: 'DIMENSION', Key: 'RECORD_TYPE' }]
    }),
    fetchAwsCeAllPages((p) => awsCeRequest(acc, 'GetCostAndUsage', p), {
      TimePeriod: { Start: cal.monthStart, End: cal.tomorrow },
      Granularity: 'MONTHLY',
      Metrics: ['UnblendedCost'],
      GroupBy: [
        { Type: 'DIMENSION', Key: 'SERVICE' },
        { Type: 'DIMENSION', Key: 'RECORD_TYPE' }
      ]
    })
  ])

  return buildAwsSummaryFromCeResponses(acc, cal, dailyResults, svcResults)
}

// ---------- 3. Azure Cost Management Provider (OAuth2 Client Credentials) ----------

const azureTokenCache = new Map<string, { token: string; expiresAt: number }>()

export function azureTokenCacheKey(tenantId: string, clientId: string, clientSecret: string): string {
  const secretHash = createHash('sha256').update(clientSecret).digest('hex').slice(0, 16)
  return `${tenantId}:${clientId}:${secretHash}`
}

async function getAzureAccessToken(acc: CloudBillingAccount): Promise<string> {
  const tenantId = (acc.azureTenantId || '').trim()
  const clientId = (acc.azureClientId || '').trim()
  const clientSecret = (acc.azureClientSecret || '').trim()
  if (!tenantId || !clientId || !clientSecret) {
    throw new Error('请填写 Azure Tenant ID、Client ID 与 Client Secret')
  }
  const cacheKey = azureTokenCacheKey(tenantId, clientId, clientSecret)
  const cached = azureTokenCache.get(cacheKey)
  if (cached && Date.now() < cached.expiresAt - 120_000) return cached.token

  const body =
    `grant_type=client_credentials` +
    `&client_id=${encodeURIComponent(clientId)}` +
    `&client_secret=${encodeURIComponent(clientSecret)}` +
    `&scope=${encodeURIComponent('https://management.azure.com/.default')}`

  const res = await httpsWithFallback(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    timeoutMs: 20000
  })
  const json = (res.json || {}) as { access_token?: string; expires_in?: number; error_description?: string }
  if (res.status >= 400 || !json.access_token) {
    throw new Error(`Azure OAuth2 鉴权失败 (${res.status}): ${json.error_description || res.text.slice(0, 220)}`)
  }
  azureTokenCache.set(cacheKey, {
    token: json.access_token,
    expiresAt: Date.now() + (json.expires_in || 3600) * 1000
  })
  return json.access_token
}

function addUtcDaysIso(dateIso: string, days: number): string {
  const [y, m, d] = dateIso.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10)
}

function addUtcMonthsIso(dateIso: string, months: number): string {
  const [y, m, d] = dateIso.split('-').map(Number)
  const targetFirst = new Date(Date.UTC(y, m - 1 + months, 1))
  const lastDayOfTargetMonth = new Date(Date.UTC(targetFirst.getUTCFullYear(), targetFirst.getUTCMonth() + 1, 0)).getUTCDate()
  return new Date(Date.UTC(targetFirst.getUTCFullYear(), targetFirst.getUTCMonth(), Math.min(d, lastDayOfTargetMonth)))
    .toISOString()
    .slice(0, 10)
}

/**
 * Split `[startIso, endIso]` into contiguous inclusive windows of at most `maxMonths` months each.
 */
export function splitDateRangeMonths(startIso: string, endIso: string, maxMonths = 12): { from: string; to: string }[] {
  if (startIso > endIso) return [{ from: endIso, to: endIso }]
  const chunks: { from: string; to: string }[] = []
  let cur = startIso
  while (cur <= endIso) {
    const nextStart = addUtcMonthsIso(cur, maxMonths)
    const chunkEnd = addUtcDaysIso(nextStart, -1)
    if (chunkEnd >= endIso) {
      chunks.push({ from: cur, to: endIso })
      break
    }
    chunks.push({ from: cur, to: chunkEnd })
    cur = nextStart
  }
  return chunks
}

const AZURE_MAX_PAGES = 20

function assertAzureNextLink(rawUrl: string): string {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('Azure Cost Management nextLink URL 格式无效，已拒绝继续请求')
  }
  if (parsed.origin !== 'https://management.azure.com' || parsed.username || parsed.password) {
    throw new Error(`Azure Cost Management nextLink 指向非授权主机 (${parsed.origin})，已拒绝发送访问令牌`)
  }
  return rawUrl
}

/**
 * Execute an Azure Cost Management query and follow `properties.nextLink` across all pages.
 */
export async function fetchAzurePagedQuery(
  runPage: (url: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>>,
  firstUrl: string,
  payload: Record<string, unknown>,
  maxPages = AZURE_MAX_PAGES
): Promise<{ columns: { name: string }[]; rows: unknown[][] }> {
  let columns: { name: string }[] = []
  const rows: unknown[][] = []
  let nextUrl: string | undefined = firstUrl

  for (let page = 1; page <= maxPages && nextUrl; page++) {
    const json = await runPage(nextUrl, payload)
    const props = (json.properties || {}) as {
      columns?: { name: string }[]
      rows?: unknown[][]
      nextLink?: string
    }
    if (columns.length === 0 && Array.isArray(props.columns)) columns = props.columns
    if (Array.isArray(props.rows)) rows.push(...props.rows)
    nextUrl = typeof props.nextLink === 'string' && props.nextLink ? assertAzureNextLink(props.nextLink) : undefined
    if (!nextUrl) return { columns, rows }
  }
  throw new Error(`Azure Cost Management 分页超过 ${maxPages} 页上限（仍有 nextLink），已中止以避免显示不完整账单`)
}

export function buildAzureSummaryFromRows(
  acc: CloudBillingAccount,
  cal: BillingCalendar,
  dailyColumns: { name: string }[],
  dailyRows: unknown[][],
  svcColumns: { name: string }[],
  svcRows: unknown[][]
): CloudBillingSummary {
  const subId = (acc.azureSubscriptionId || '').trim()
  let currency = (acc.currency || 'USD').toUpperCase()
  const curMonthPrefix = cal.month
  const prevMonthPrefix = cal.prevMonth
  const warnings: string[] = []

  const dCostIdx = dailyColumns.findIndex((c) => /cost/i.test(c.name))
  const dDateIdx = dailyColumns.findIndex((c) => /date/i.test(c.name))
  const dCurIdx = dailyColumns.findIndex((c) => /currency/i.test(c.name))

  const dayCostMap = new Map<string, number>()
  for (const row of dailyRows) {
    const cost = Math.max(0, num(row[dCostIdx >= 0 ? dCostIdx : 0]))
    const rawDate = String(row[dDateIdx >= 0 ? dDateIdx : 1] || '')
    const date = /^\d{8}$/.test(rawDate) ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}` : rawDate.slice(0, 10)
    if (dCurIdx >= 0 && row[dCurIdx]) currency = String(row[dCurIdx]).toUpperCase()
    if (date) dayCostMap.set(date, (dayCostMap.get(date) || 0) + cost)
  }

  let monthGross = 0
  let prevMonthGross = 0
  const dailyTrend: CloudBillingSummary['dailyTrend'] = []
  const dailyCostSlices: PromoUsageSlice[] = []

  for (const date of [...dayCostMap.keys()].sort()) {
    const cost = dayCostMap.get(date)!
    if (date.startsWith(curMonthPrefix)) monthGross += cost
    else if (date.startsWith(prevMonthPrefix)) prevMonthGross += cost
    if (cost > 0) {
      dailyCostSlices.push({ creditName: 'Azure Estimated Credit', usageDate: date, appliedAmount: cost })
    }
    if (date >= cal.thirtyDaysAgo) {
      dailyTrend.push({ date, gross: Number(cost.toFixed(4)), promo: 0, net: Number(cost.toFixed(4)) })
    }
  }

  const sCostIdx = svcColumns.findIndex((c) => /cost/i.test(c.name))
  const sNameIdx = svcColumns.findIndex((c) => /service/i.test(c.name))
  const byService = svcRows
    .map((r) => {
      const cost = Math.max(0, num(r[sCostIdx >= 0 ? sCostIdx : 0]))
      return {
        service: String(r[sNameIdx >= 0 ? sNameIdx : 1] || 'Other'),
        gross: Number(cost.toFixed(4)),
        credits: 0,
        net: Number(cost.toFixed(4))
      }
    })
    .filter((s) => s.gross > 0)
    .sort((a, b) => b.gross - a.gross)

  // Azure Cost Management does not expose credit deductions directly:
  // estimate deductions from daily spend for grants with baselineDate; do not deduct grants without baselineDate.
  const allGrants = acc.creditGrants || []
  const withBaseline = allGrants.filter((g) => Boolean(g.baselineDate?.trim()))
  const withoutBaseline = allGrants.filter((g) => !g.baselineDate?.trim())
  if (withBaseline.length > 0) {
    warnings.push('Azure 赠金剩余额为估算值：按校准起始日以来的每日实际消费估算抵扣。')
  }
  if (withoutBaseline.length > 0) {
    warnings.push('Azure 账单接口不返回赠金抵扣明细：请为赠金设置「校准起始日」，未设置起始日的赠金暂不自动扣减。')
  }

  const allocatedAnchored = allocateCreditsWaterfall(withBaseline, dailyCostSlices, cal.today)
  const anchoredById = new Map(allocatedAnchored.map((g) => [g.id, g]))
  const grantsBreakdown: CloudBillingSummary['grantsBreakdown'] = allGrants.map((g) => {
    const anchored = anchoredById.get(g.id)
    if (anchored) return anchored
    const total = Math.max(0, Number(g.totalAmount) || 0)
    const expired = Boolean(g.expiresAt && g.expiresAt < cal.today)
    return {
      id: g.id,
      name: g.name || '赠金',
      total,
      used: 0,
      remaining: expired ? 0 : total,
      expiresAt: g.expiresAt || undefined,
      expired
    }
  })
  const totalCreditGranted = Number(grantsBreakdown.reduce((s, g) => s + g.total, 0).toFixed(2))
  const totalCreditUsed = Number(grantsBreakdown.reduce((s, g) => s + g.used, 0).toFixed(2))
  const totalCreditRemaining = Number(grantsBreakdown.reduce((s, g) => s + g.remaining, 0).toFixed(2))
  const earliestExpiry = computeEarliestActiveExpiry(grantsBreakdown, cal.today)

  const last7 = dailyTrend.slice(-7)
  const dailyBurnRate7d = last7.length > 0 ? last7.reduce((s, d) => s + d.gross, 0) / last7.length : 0
  const estimatedRunwayDays =
    dailyBurnRate7d > 0.005 && totalCreditRemaining > 0
      ? Math.floor(totalCreditRemaining / dailyBurnRate7d)
      : null

  return finalizeSummary(acc, {
    fetchedAt: Date.now(),
    mode: 'bigquery',
    currency,
    invoiceMonth: cal.invoiceMonth,
    account: {
      name: `subscriptions/${subId}`,
      displayName: `Azure 订阅 (${subId.slice(0, 8)}…)`,
      open: true,
      billingAccountId: subId
    },
    accounts: [],
    cashBalance: null,
    monthGrossCost: Number(monthGross.toFixed(2)),
    monthPromoDeduction: 0,
    monthOtherDiscounts: 0,
    monthNetCost: Number(monthGross.toFixed(2)),
    prevMonthGrossCost: Number(prevMonthGross.toFixed(2)),
    prevMonthNetCost: Number(prevMonthGross.toFixed(2)),
    grantsBreakdown,
    totalCreditGranted,
    totalCreditUsed,
    totalCreditRemaining,
    earliestExpiry,
    dailyBurnRate7d,
    estimatedRunwayDays,
    discoveredCredits: [],
    dailyTrend,
    byService,
    byProject: [],
    topSkus: [],
    warnings
  })
}

export function computeAzureDailyQueryStart(cal: BillingCalendar, grants: CreditGrant[] = []): string {
  let dailyStart = cal.prevMonthStart < cal.thirtyDaysAgo ? cal.prevMonthStart : cal.thirtyDaysAgo
  for (const g of grants) {
    const b = (g.baselineDate || '').trim()
    if (b && b <= cal.today && b < dailyStart) dailyStart = b
  }
  return dailyStart
}

async function fetchAzureAccountSummary(acc: CloudBillingAccount): Promise<CloudBillingSummary> {
  const subId = (acc.azureSubscriptionId || '').trim()
  if (!subId) throw new Error('请填写 Azure Subscription ID')
  const token = await getAzureAccessToken(acc)

  const cal = billingCalendar(new Date(), UTC_BILLING)
  const queryUrl = `https://management.azure.com/subscriptions/${encodeURIComponent(subId)}/providers/Microsoft.CostManagement/query?api-version=2023-11-01`

  const runPage = async (url: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const res = await httpsWithFallback(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      timeoutMs: 25000
    })
    const json = (res.json || {}) as { properties?: unknown; error?: { message?: string } }
    if (res.status >= 400 || !json.properties) {
      throw new Error(`Azure Cost Management 查询失败 (${res.status}): ${json.error?.message || res.text.slice(0, 220)}`)
    }
    return json as Record<string, unknown>
  }

  const dailyStart = computeAzureDailyQueryStart(cal, acc.creditGrants || [])
  const chunks = splitDateRangeMonths(dailyStart, cal.today, 12)

  const [dailyChunks, svcData] = await Promise.all([
    Promise.all(
      chunks.map((c) =>
        fetchAzurePagedQuery(runPage, queryUrl, {
          type: 'ActualCost',
          timeframe: 'Custom',
          timePeriod: { from: `${c.from}T00:00:00Z`, to: `${c.to}T23:59:59Z` },
          dataset: {
            granularity: 'Daily',
            aggregation: { totalCost: { name: 'PreTaxCost', function: 'Sum' } }
          }
        })
      )
    ),
    fetchAzurePagedQuery(runPage, queryUrl, {
      type: 'ActualCost',
      timeframe: 'Custom',
      timePeriod: { from: `${cal.monthStart}T00:00:00Z`, to: `${cal.today}T23:59:59Z` },
      dataset: {
        granularity: 'None',
        aggregation: { totalCost: { name: 'PreTaxCost', function: 'Sum' } },
        grouping: [{ type: 'Dimension', name: 'ServiceName' }]
      }
    })
  ])

  const dailyColumns = dailyChunks.find((c) => c.columns.length > 0)?.columns || []
  const dailyRows = dailyChunks.flatMap((c) => c.rows)

  return buildAzureSummaryFromRows(acc, cal, dailyColumns, dailyRows, svcData.columns, svcData.rows)
}

// ---------- 4. Aliyun BSSOpenApi Provider (ACS3-HMAC-SHA256) ----------

async function aliyunBssCall(
  acc: CloudBillingAccount,
  action: string,
  query: Record<string, string> = {}
): Promise<Record<string, unknown>> {
  const accessKeyId = (acc.aliyunAccessKeyId || '').trim()
  const accessKeySecret = (acc.aliyunAccessKeySecret || '').trim()
  if (!accessKeyId || !accessKeySecret) {
    throw new Error('请填写阿里云 AccessKey ID 与 AccessKey Secret')
  }
  const host = 'business.aliyuncs.com'
  const signed = signAliyunAcs3({
    method: 'POST',
    host,
    action,
    version: '2017-12-14',
    accessKeyId,
    accessKeySecret,
    query
  })
  const url = `https://${host}/${signed.queryString ? '?' + signed.queryString : ''}`
  const res = await httpsWithFallback(url, {
    method: 'POST',
    headers: signed.headers,
    timeoutMs: 20000
  })
  const json = (res.json || {}) as Record<string, unknown>
  if (res.status >= 400 || json.Success === false) {
    const msg = String(json.Message || json.Code || res.text.slice(0, 220) || `HTTP ${res.status}`)
    throw new Error(`阿里云 ${action} 调用失败: ${msg}`)
  }
  return json
}

async function fetchAliyunAccountSummary(acc: CloudBillingAccount): Promise<CloudBillingSummary> {
  const cal = billingCalendar(new Date(), CHINA_BILLING)
  const curCycle = cal.month
  const prevCycle = cal.prevMonth
  const warnings: string[] = []

  const [balRes, curBillRes, prevBillRes, couponRes] = await Promise.all([
    aliyunBssCall(acc, 'QueryAccountBalance'),
    aliyunBssCall(acc, 'QueryBillOverview', { BillingCycle: curCycle }),
    aliyunBssCall(acc, 'QueryBillOverview', { BillingCycle: prevCycle }).catch(() => null),
    aliyunBssCall(acc, 'QueryCashCoupons', { EffectiveOrNot: 'true' }).catch((e) => {
      warnings.push(`未能拉取代金券明细（${(e as Error).message}），可检查 RAM 是否授予 AliyunBSSReadOnlyAccess 权限。`)
      return null
    })
  ])

  const balData = (balRes.Data || {}) as { AvailableCashAmount?: string; AvailableAmount?: string; Currency?: string }
  const parseMoneyStr = (v?: string): number => num(String(v || '0').replace(/,/g, ''))
  const cashBalance = parseMoneyStr(balData.AvailableCashAmount || balData.AvailableAmount)
  const currency = (balData.Currency || acc.currency || 'CNY').toUpperCase()

  type AliItem = {
    ProductName?: string
    ProductCode?: string
    PretaxGrossAmount?: number
    DeductedByCashCoupons?: number
    InvoiceDiscount?: number
    PretaxAmount?: number
  }
  const curItems = (((curBillRes.Data as { Items?: { Item?: AliItem[] } })?.Items?.Item) || []) as AliItem[]
  const prevItems = (((prevBillRes?.Data as { Items?: { Item?: AliItem[] } })?.Items?.Item) || []) as AliItem[]

  let monthGross = 0
  let monthCoupon = 0
  let monthDiscount = 0
  let monthNet = 0
  const svcMap = new Map<string, { gross: number; credits: number; net: number }>()

  for (const it of curItems) {
    const gross = Math.max(0, num(it.PretaxGrossAmount))
    const coupon = Math.max(0, num(it.DeductedByCashCoupons))
    const disc = Math.max(0, num(it.InvoiceDiscount))
    const net = num(it.PretaxAmount)
    monthGross += gross
    monthCoupon += coupon
    monthDiscount += disc
    monthNet += net
    const name = it.ProductName || it.ProductCode || '其他产品'
    const entry = svcMap.get(name) || { gross: 0, credits: 0, net: 0 }
    entry.gross += gross
    entry.credits += coupon + disc
    entry.net += net
    svcMap.set(name, entry)
  }

  let prevMonthGross = 0
  let prevMonthNet = 0
  for (const it of prevItems) {
    prevMonthGross += Math.max(0, num(it.PretaxGrossAmount))
    prevMonthNet += num(it.PretaxAmount)
  }

  type AliCoupon = {
    CashCouponId?: number
    ApplicableProducts?: string
    NominalValue?: string
    Balance?: string
    ExpiryTime?: string
  }
  const rawCoupons = (((couponRes?.Data as { CashCoupon?: AliCoupon[] })?.CashCoupon) || []) as AliCoupon[]
  const todayIso = cal.today
  const grantsBreakdown: CloudBillingSummary['grantsBreakdown'] = rawCoupons.map((c, idx) => {
    const total = parseMoneyStr(c.NominalValue)
    const remaining = parseMoneyStr(c.Balance)
    const used = Math.max(0, total - remaining)
    const expiresAt = c.ExpiryTime ? c.ExpiryTime.slice(0, 10) : undefined
    const expired = Boolean(expiresAt && expiresAt < todayIso)
    return {
      id: String(c.CashCouponId || `ali-coupon-${idx}`),
      name: c.ApplicableProducts ? `代金券 (${c.ApplicableProducts.slice(0, 24)})` : `阿里云代金券 #${idx + 1}`,
      total,
      used,
      remaining: expired ? 0 : remaining,
      expiresAt,
      expired
    }
  })

  const totalCreditGranted = grantsBreakdown.reduce((s, g) => s + g.total, 0)
  const totalCreditUsed = grantsBreakdown.reduce((s, g) => s + g.used, 0)
  const totalCreditRemaining = grantsBreakdown.reduce((s, g) => s + g.remaining, 0)
  const earliestExpiry = computeEarliestActiveExpiry(grantsBreakdown, todayIso)

  const dayOfMonth = cal.dayOfMonth
  const dailyBurnRate7d = monthGross / dayOfMonth
  const availablePool = totalCreditRemaining + cashBalance
  const estimatedRunwayDays = dailyBurnRate7d > 0.01 && availablePool > 0 ? Math.floor(availablePool / dailyBurnRate7d) : null

  const byService = [...svcMap.entries()]
    .map(([service, v]) => ({
      service,
      gross: Number(v.gross.toFixed(2)),
      credits: Number(v.credits.toFixed(2)),
      net: Number(v.net.toFixed(2))
    }))
    .sort((a, b) => b.gross - a.gross)

  return finalizeSummary(acc, {
    fetchedAt: Date.now(),
    mode: 'bigquery',
    currency,
    invoiceMonth: cal.invoiceMonth,
    account: {
      name: `aliyun/${acc.name}`,
      displayName: `阿里云账户 (${acc.aliyunAccessKeyId?.slice(0, 8)}***)`,
      open: true,
      billingAccountId: acc.aliyunAccessKeyId ? `${acc.aliyunAccessKeyId.slice(0, 8)}***` : 'Aliyun'
    },
    accounts: [],
    cashBalance: Number(cashBalance.toFixed(2)),
    monthGrossCost: Number(monthGross.toFixed(2)),
    monthPromoDeduction: Number(monthCoupon.toFixed(2)),
    monthOtherDiscounts: Number(monthDiscount.toFixed(2)),
    monthNetCost: Number(monthNet.toFixed(2)),
    prevMonthGrossCost: Number(prevMonthGross.toFixed(2)),
    prevMonthNetCost: Number(prevMonthNet.toFixed(2)),
    totalCreditGranted: Number(totalCreditGranted.toFixed(2)),
    totalCreditUsed: Number(totalCreditUsed.toFixed(2)),
    totalCreditRemaining: Number(totalCreditRemaining.toFixed(2)),
    earliestExpiry,
    dailyBurnRate7d,
    estimatedRunwayDays,
    grantsBreakdown,
    discoveredCredits: monthCoupon > 0 ? [{ name: '阿里云代金券抵扣', type: 'PROMOTION', allTimeApplied: monthCoupon, monthApplied: monthCoupon }] : [],
    dailyTrend: [],
    byService,
    byProject: [],
    topSkus: [],
    warnings
  })
}

// ---------- 5. Tencent Cloud Billing v3 Provider (TC3-HMAC-SHA256) ----------

async function tencentBillingCall(
  acc: CloudBillingAccount,
  action: string,
  payloadObj: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  const secretId = (acc.tencentSecretId || '').trim()
  const secretKey = (acc.tencentSecretKey || '').trim()
  if (!secretId || !secretKey) {
    throw new Error('请填写腾讯云 SecretId 与 SecretKey')
  }
  const host = 'billing.tencentcloudapi.com'
  const payload = JSON.stringify(payloadObj)
  const headers = signTencentTc3({
    host,
    service: 'billing',
    action,
    version: '2018-07-09',
    secretId,
    secretKey,
    payload
  })
  const res = await httpsWithFallback(`https://${host}/`, {
    method: 'POST',
    headers,
    body: payload,
    timeoutMs: 20000
  })
  const json = (res.json || {}) as { Response?: Record<string, unknown> & { Error?: { Code?: string; Message?: string } } }
  if (res.status >= 400 || !json.Response || json.Response.Error) {
    const msg = json.Response?.Error?.Message || json.Response?.Error?.Code || res.text.slice(0, 220) || `HTTP ${res.status}`
    throw new Error(`腾讯云 ${action} 调用失败: ${msg}`)
  }
  return json.Response
}

const TENCENT_VOUCHER_UNIT = 100_000_000
const TENCENT_VOUCHER_PAGE_LIMIT = 100
const TENCENT_VOUCHER_MAX_PAGES = 10

export interface TencentVoucherRow {
  VoucherId?: string
  PolicyRemark?: string
  ApplicableProducts?: { GoodsName?: string } | null
  NominalValue?: number
  Balance?: number
  EndTime?: string
}

/**
 * Pure mapper for Tencent Billing `DescribeVoucherInfo` rows (`billing/v20180709`).
 * `NominalValue` and `Balance` are in micro-units (10^-8 CNY or 10^-8 USD).
 */
export function mapTencentVouchers(
  rawVouchers: TencentVoucherRow[],
  todayIso: string
): CloudBillingSummary['grantsBreakdown'] {
  return rawVouchers.map((v, idx) => {
    const total = Math.max(0, num(v.NominalValue) / TENCENT_VOUCHER_UNIT)
    const remaining = Math.max(0, num(v.Balance) / TENCENT_VOUCHER_UNIT)
    const expiresAt = v.EndTime ? v.EndTime.slice(0, 10) : undefined
    const expired = Boolean(expiresAt && expiresAt < todayIso)
    const name =
      (v.PolicyRemark && v.PolicyRemark.trim()) ||
      (v.ApplicableProducts?.GoodsName && v.ApplicableProducts.GoodsName.trim()) ||
      `腾讯云代金券 #${idx + 1}`
    return {
      id: v.VoucherId || `tc-v-${idx}`,
      name,
      total,
      used: Math.max(0, total - remaining),
      remaining: expired ? 0 : remaining,
      expiresAt,
      expired
    }
  })
}

/**
 * Fetch all pages of Tencent `DescribeVoucherInfo`.
 * `Offset` is a 1-based page number. Stops after 10 pages with a warning; throws if any page fails
 * so partial results are never treated as complete.
 */
export async function fetchAllTencentVouchers(
  fetchPage: (offset: number, limit: number) => Promise<{ TotalCount?: number; VoucherInfos?: TencentVoucherRow[] }>
): Promise<{ vouchers: TencentVoucherRow[]; warnings: string[] }> {
  const vouchers: TencentVoucherRow[] = []
  const seenIds = new Set<string>()
  const warnings: string[] = []
  let totalCount = 0

  for (let page = 1; page <= TENCENT_VOUCHER_MAX_PAGES; page++) {
    const res = await fetchPage(page, TENCENT_VOUCHER_PAGE_LIMIT)
    if (res.TotalCount != null) totalCount = Math.max(totalCount, Math.floor(num(res.TotalCount)))
    const rows = Array.isArray(res.VoucherInfos) ? res.VoucherInfos : []
    for (const row of rows) {
      if (row.VoucherId) {
        if (seenIds.has(row.VoucherId)) continue
        seenIds.add(row.VoucherId)
      }
      vouchers.push(row)
    }
    if (rows.length === 0) {
      if (totalCount > vouchers.length) {
        warnings.push(
          `腾讯云代金券分页提前返回空页（已拉取 ${vouchers.length}/${totalCount} 张），剩余代金券未计入。`
        )
      }
      break
    }
    if (totalCount > 0 && vouchers.length >= totalCount) break
    if (totalCount === 0 && rows.length < TENCENT_VOUCHER_PAGE_LIMIT) break
    if (page === TENCENT_VOUCHER_MAX_PAGES && (totalCount > vouchers.length || rows.length >= TENCENT_VOUCHER_PAGE_LIMIT)) {
      warnings.push(
        `腾讯云代金券超过 ${TENCENT_VOUCHER_MAX_PAGES} 页（已拉取 ${vouchers.length}${totalCount > 0 ? `/${totalCount}` : ''} 张），剩余代金券未计入。`
      )
    }
  }
  return { vouchers, warnings }
}

async function fetchTencentAccountSummary(acc: CloudBillingAccount): Promise<CloudBillingSummary> {
  const cal = billingCalendar(new Date(), CHINA_BILLING)
  const monthStart = `${cal.monthStart} 00:00:00`
  const monthEnd = `${cal.today} 23:59:59`
  const prevStart = `${cal.prevMonthStart} 00:00:00`
  const prevEnd = `${cal.prevMonthEnd} 23:59:59`
  const warnings: string[] = []

  const [balRes, curBillRes, prevBillRes, voucherPageRes] = await Promise.all([
    tencentBillingCall(acc, 'DescribeAccountBalance', {}),
    tencentBillingCall(acc, 'DescribeBillSummaryByProduct', { BeginTime: monthStart, EndTime: monthEnd }),
    tencentBillingCall(acc, 'DescribeBillSummaryByProduct', { BeginTime: prevStart, EndTime: prevEnd }).catch(() => null),
    fetchAllTencentVouchers((offset, limit) =>
      tencentBillingCall(acc, 'DescribeVoucherInfo', { Limit: limit, Offset: offset, Status: 'unUsed' }) as Promise<{
        TotalCount?: number
        VoucherInfos?: TencentVoucherRow[]
      }>
    ).catch((e) => {
      warnings.push(`未能完整拉取代金券明细（${(e as Error).message}），本次不计入部分代金券余额。`)
      return null
    })
  ])

  // Tencent DescribeAccountBalance returns amounts in fen (cents)
  const cashBalance = num(balRes.CashAccountBalance ?? balRes.RealBalance ?? balRes.Balance) / 100
  const presentBalance = num(balRes.PresentAccountBalance) / 100
  const currency = (acc.currency || 'CNY').toUpperCase()

  const curOverview = (curBillRes.SummaryOverview || []) as {
    BusinessCodeName?: string
    TotalCost?: string
    RealTotalCost?: string
    VoucherPayAmount?: string
    IncentivePayAmount?: string
    CashPayAmount?: string
  }[]
  const prevTotal = (prevBillRes?.SummaryTotal as { RealTotalCost?: string } | undefined) || {}

  let monthGross = 0
  let monthPromo = 0
  let monthNet = 0
  const byService: CloudBillingSummary['byService'] = []

  for (const row of curOverview) {
    const gross = Math.max(0, num(row.TotalCost ?? row.RealTotalCost))
    const promo = Math.max(0, num(row.VoucherPayAmount) + num(row.IncentivePayAmount))
    const net = num(row.CashPayAmount ?? row.RealTotalCost)
    monthGross += gross
    monthPromo += promo
    monthNet += net
    if (gross > 0 || net > 0) {
      byService.push({
        service: row.BusinessCodeName || '其他产品',
        gross: Number(gross.toFixed(2)),
        credits: Number(promo.toFixed(2)),
        net: Number(net.toFixed(2))
      })
    }
  }
  byService.sort((a, b) => b.gross - a.gross)

  if (voucherPageRes?.warnings.length) warnings.push(...voucherPageRes.warnings)
  const rawVouchers = voucherPageRes?.vouchers || []
  const todayIso = cal.today
  const grantsBreakdown: CloudBillingSummary['grantsBreakdown'] = mapTencentVouchers(rawVouchers, todayIso)
  if (presentBalance > 0) {
    grantsBreakdown.unshift({
      id: 'tc-present',
      name: '腾讯云赠送金余额',
      total: presentBalance,
      used: 0,
      remaining: presentBalance,
      expired: false
    })
  }

  const totalCreditGranted = grantsBreakdown.reduce((s, g) => s + g.total, 0)
  const totalCreditUsed = grantsBreakdown.reduce((s, g) => s + g.used, 0)
  const totalCreditRemaining = grantsBreakdown.reduce((s, g) => s + g.remaining, 0)
  const earliestExpiry = computeEarliestActiveExpiry(grantsBreakdown, todayIso)

  const dayOfMonth = cal.dayOfMonth
  const dailyBurnRate7d = monthGross / dayOfMonth
  const availablePool = totalCreditRemaining + cashBalance
  const estimatedRunwayDays = dailyBurnRate7d > 0.01 && availablePool > 0 ? Math.floor(availablePool / dailyBurnRate7d) : null

  return finalizeSummary(acc, {
    fetchedAt: Date.now(),
    mode: 'bigquery',
    currency,
    invoiceMonth: cal.invoiceMonth,
    account: {
      name: `tencent/${acc.name}`,
      displayName: `腾讯云账户 (${acc.tencentSecretId?.slice(0, 8)}***)`,
      open: true,
      billingAccountId: acc.tencentSecretId ? `${acc.tencentSecretId.slice(0, 8)}***` : 'Tencent'
    },
    accounts: [],
    cashBalance: Number(cashBalance.toFixed(2)),
    monthGrossCost: Number(monthGross.toFixed(2)),
    monthPromoDeduction: Number(monthPromo.toFixed(2)),
    monthOtherDiscounts: 0,
    monthNetCost: Number(monthNet.toFixed(2)),
    prevMonthGrossCost: Number(num(prevTotal.RealTotalCost).toFixed(2)),
    prevMonthNetCost: Number(num(prevTotal.RealTotalCost).toFixed(2)),
    totalCreditGranted: Number(totalCreditGranted.toFixed(2)),
    totalCreditUsed: Number(totalCreditUsed.toFixed(2)),
    totalCreditRemaining: Number(totalCreditRemaining.toFixed(2)),
    earliestExpiry,
    dailyBurnRate7d,
    estimatedRunwayDays,
    grantsBreakdown,
    discoveredCredits: monthPromo > 0 ? [{ name: '腾讯云代金券/赠送金抵扣', type: 'PROMOTION', allTimeApplied: monthPromo, monthApplied: monthPromo }] : [],
    dailyTrend: [],
    byService,
    byProject: [],
    topSkus: [],
    warnings
  })
}

// ---------- 6. Huawei Cloud BSS v2 Provider (SDK-HMAC-SHA256) ----------

async function huaweiBssCall(
  acc: CloudBillingAccount,
  method: 'GET' | 'POST',
  apiPath: string,
  opts: { query?: Record<string, string>; body?: Record<string, unknown> } = {}
): Promise<Record<string, unknown>> {
  const accessKey = (acc.huaweiAccessKey || '').trim()
  const secretKey = (acc.huaweiSecretKey || '').trim()
  if (!accessKey || !secretKey) {
    throw new Error('请填写华为云 Access Key (AK) 与 Secret Key (SK)')
  }
  const host = acc.huaweiSite === 'intl' ? 'bss-intl.myhuaweicloud.com' : 'bss.myhuaweicloud.com'
  const bodyStr = opts.body ? JSON.stringify(opts.body) : ''
  const signed = signHuaweiSdkHmac({
    method,
    host,
    path: apiPath,
    query: opts.query,
    accessKey,
    secretKey,
    body: bodyStr
  })
  const url = `https://${host}${apiPath}${signed.queryString ? '?' + signed.queryString : ''}`
  const res = await httpsWithFallback(url, {
    method,
    headers: signed.headers,
    body: bodyStr || undefined,
    timeoutMs: 20000
  })
  const json = (res.json || {}) as Record<string, unknown>
  if (res.status >= 400 || json.error_code) {
    const msg = String(json.error_msg || json.error_code || res.text.slice(0, 220) || `HTTP ${res.status}`)
    throw new Error(`华为云 ${apiPath} 调用失败 (${res.status}): ${msg}`)
  }
  return json
}

function huaweiMeasureScale(measureId: unknown): number {
  return Number(measureId) === 3 ? 0.01 : 1
}

export interface HuaweiBillItem {
  cloud_service_type_name?: string
  service_type_name?: string
  cloud_service_type_code?: string
  official_amount?: number
  discount_amount?: number
  coupon_amount?: number
  flexipurchase_coupon_amount?: number
  cash_amount?: number
  credit_amount?: number
  consume_amount?: number
  measure_id?: number
}

/**
 * Shared monthly bill aggregator for Huawei Cloud `/v2/bills/customer-bills/monthly-sum`.
 * Explicitly distinguishes missing fields from numeric `0` so current and previous cycles
 * produce identical results for identical inputs.
 */
export function summarizeHuaweiMonthlyBill(
  billRes: Record<string, unknown> | null | undefined,
  overrideItems?: HuaweiBillItem[]
): {
  gross: number
  coupon: number
  discount: number
  net: number
  byService: { service: string; gross: number; credits: number; net: number }[]
} {
  if (!billRes) return { gross: 0, coupon: 0, discount: 0, net: 0, byService: [] }
  const rootScale = huaweiMeasureScale(billRes.measure_id)
  const items = overrideItems ?? ((billRes.bill_sums as HuaweiBillItem[]) || [])

  let gross = 0
  let coupon = 0
  let discount = 0
  let net = 0
  const svcMap = new Map<string, { gross: number; credits: number; net: number }>()

  if (items.length > 0) {
    for (const it of items) {
      const scale = it.measure_id != null ? huaweiMeasureScale(it.measure_id) : rootScale
      const consume = Math.max(0, num(it.consume_amount ?? it.official_amount) * scale)
      const official = Math.max(consume, num(it.official_amount ?? it.consume_amount) * scale)
      const itemCoupon = Math.max(0, (num(it.coupon_amount) + num(it.flexipurchase_coupon_amount)) * scale)
      const itemDiscount = Math.max(0, num(it.discount_amount) * scale)
      const hasExplicitNet = it.cash_amount != null || it.credit_amount != null
      const itemNet = hasExplicitNet
        ? (num(it.cash_amount) + num(it.credit_amount)) * scale
        : Math.max(0, consume - itemCoupon)
      gross += official
      coupon += itemCoupon
      discount += itemDiscount
      net += itemNet
      const name = it.cloud_service_type_name || it.service_type_name || it.cloud_service_type_code || '其他云服务'
      const entry = svcMap.get(name) || { gross: 0, credits: 0, net: 0 }
      entry.gross += official
      entry.credits += itemCoupon + itemDiscount
      entry.net += itemNet
      svcMap.set(name, entry)
    }
  } else if (billRes.total_amount != null && num(billRes.total_amount) > 0) {
    gross = Math.max(0, num(billRes.total_amount) * rootScale)
    coupon = Math.max(0, (num(billRes.coupon_amount) + num(billRes.cashcoupon_amount)) * rootScale)
    discount = Math.max(0, num(billRes.discount_amount) * rootScale)
    const hasExplicitRootNet = billRes.debit_amount != null || billRes.credit_amount != null
    net = hasExplicitRootNet
      ? (num(billRes.debit_amount) + num(billRes.credit_amount)) * rootScale
      : Math.max(0, gross - coupon)
  }

  const byService = [...svcMap.entries()]
    .map(([service, v]) => ({
      service,
      gross: Number(v.gross.toFixed(2)),
      credits: Number(v.credits.toFixed(2)),
      net: Number(v.net.toFixed(2))
    }))
    .sort((a, b) => b.gross - a.gross)

  return { gross, coupon, discount, net, byService }
}

export async function fetchHuaweiOffsetPages<T>(
  fetchPage: (offset: number, limit: number) => Promise<Record<string, unknown>>,
  extractRows: (res: Record<string, unknown>) => T[],
  opts: {
    limit?: number
    maxPages?: number
    getKey?: (row: T) => string | undefined
    throwOnTruncated?: boolean
    label?: string
  } = {}
): Promise<{ firstRes: Record<string, unknown>; items: T[]; warnings: string[] }> {
  const limit = opts.limit ?? 100
  const maxPages = opts.maxPages ?? 20
  const label = opts.label || '华为云分页数据'
  const items: T[] = []
  const seenKeys = new Set<string>()
  const warnings: string[] = []
  let firstRes: Record<string, unknown> = {}
  let offset = 0
  let totalCount: number | null = null

  for (let page = 0; page < maxPages; page++) {
    const res = await fetchPage(offset, limit)
    if (page === 0) firstRes = res
    const rawTotal = res.total_count ?? res.count
    if (rawTotal !== undefined && rawTotal !== null && Number.isFinite(Number(rawTotal))) {
      totalCount = Math.max(totalCount ?? 0, Math.floor(Number(rawTotal)))
    }
    const rows = extractRows(res)
    for (const row of rows) {
      const k = opts.getKey?.(row)
      if (k) {
        if (seenKeys.has(k)) continue
        seenKeys.add(k)
      }
      items.push(row)
    }
    offset += rows.length
    if (rows.length === 0) {
      if (totalCount !== null && offset < totalCount) {
        const msg = `${label}分页提前返回空页（已拉取 ${offset}/${totalCount} 条），数据不完整。`
        if (opts.throwOnTruncated) throw new Error(msg)
        warnings.push(msg)
      }
      break
    }
    if (totalCount !== null && offset >= totalCount) break
    if (totalCount === null && rows.length < limit) break

    if (page === maxPages - 1) {
      const hasMore = (totalCount !== null && offset < totalCount) || (totalCount === null && rows.length >= limit)
      if (hasMore) {
        const msg = `${label}超过 ${maxPages} 页上限（已拉取 ${offset}${totalCount !== null ? `/${totalCount}` : ''} 条），数据不完整。`
        if (opts.throwOnTruncated) throw new Error(msg)
        warnings.push(msg)
      }
    }
  }
  return { firstRes, items, warnings }
}

async function fetchHuaweiAccountSummary(acc: CloudBillingAccount): Promise<CloudBillingSummary> {
  const cal = billingCalendar(new Date(), CHINA_BILLING)
  const curCycle = cal.month
  const prevCycle = cal.prevMonth
  const warnings: string[] = []

  type HwCoupon = {
    coupon_id?: string
    coupon_name?: string
    face_value?: number
    balance?: number
    expire_time?: string
    expired_time?: string
    measure_id?: number
  }

  const [balRes, curBillPaged, prevBillPaged, couponPaged] = await Promise.all([
    huaweiBssCall(acc, 'GET', '/v2/accounts/customer-accounts/balances'),
    fetchHuaweiOffsetPages<HuaweiBillItem>(
      (offset, limit) =>
        huaweiBssCall(acc, 'GET', '/v2/bills/customer-bills/monthly-sum', {
          query: { bill_cycle: curCycle, offset: String(offset), limit: String(limit) }
        }),
      (r) => (Array.isArray(r.bill_sums) ? (r.bill_sums as HuaweiBillItem[]) : []),
      { limit: 100, maxPages: 20, throwOnTruncated: true, label: '华为云本月账单汇总' }
    ),
    fetchHuaweiOffsetPages<HuaweiBillItem>(
      (offset, limit) =>
        huaweiBssCall(acc, 'GET', '/v2/bills/customer-bills/monthly-sum', {
          query: { bill_cycle: prevCycle, offset: String(offset), limit: String(limit) }
        }),
      (r) => (Array.isArray(r.bill_sums) ? (r.bill_sums as HuaweiBillItem[]) : []),
      { limit: 100, maxPages: 20, throwOnTruncated: true, label: '华为云上月账单汇总' }
    ).catch((e) => {
      warnings.push(`未能完整拉取上月华为云账单（${(e as Error).message}），上月消费暂不计入部分页数据。`)
      return null
    }),
    fetchHuaweiOffsetPages<HwCoupon>(
      (offset, limit) =>
        huaweiBssCall(acc, 'GET', '/v2/promotions/benefits/coupons', {
          query: { status: '2', offset: String(offset), limit: String(limit) }
        }),
      (r) => (Array.isArray(r.user_coupons) ? (r.user_coupons as HwCoupon[]) : []),
      { limit: 100, maxPages: 10, getKey: (c) => c.coupon_id, label: '华为云优惠券' }
    ).catch((e) => {
      warnings.push(`未能完整拉取华为云优惠券明细（${(e as Error).message}），本次不计入部分优惠券余额。`)
      return null
    })
  ])
  const curBillRes = curBillPaged.firstRes
  const prevBillRes = prevBillPaged?.firstRes ?? null
  if (couponPaged?.warnings.length) warnings.push(...couponPaged.warnings)

  type HwBalance = { account_type?: number; amount?: number; currency?: string; measure_id?: number }
  const balances = (balRes.account_balances as HwBalance[]) || []
  const balRootScale = huaweiMeasureScale(balRes.measure_id)
  let cashBalance = 0
  let bonusBalance = 0
  let currency = (String(balRes.currency || curBillRes.currency || acc.currency || (acc.huaweiSite === 'intl' ? 'USD' : 'CNY'))).toUpperCase()

  for (const b of balances) {
    if (b.currency) currency = String(b.currency).toUpperCase()
    const scale = b.measure_id != null ? huaweiMeasureScale(b.measure_id) : balRootScale
    const amt = num(b.amount) * scale
    // account_type: 1 = cash, 5 = bonus/incentive (3 = legacy bonus)
    if (b.account_type === 1) cashBalance += amt
    else if (b.account_type === 5 || b.account_type === 3) bonusBalance += amt
  }

  const curSum = summarizeHuaweiMonthlyBill(curBillRes, curBillPaged.items)
  const prevSum = summarizeHuaweiMonthlyBill(prevBillRes, prevBillPaged?.items)
  const monthGross = curSum.gross
  const monthCoupon = curSum.coupon
  const monthDiscount = curSum.discount
  const monthNet = curSum.net
  const prevMonthGross = prevSum.gross
  const prevMonthNet = prevSum.net
  const byService = curSum.byService

  const rawCoupons = couponPaged?.items || []
  const todayIso = cal.today
  const grantsBreakdown: CloudBillingSummary['grantsBreakdown'] = rawCoupons.map((c, idx) => {
    const scale = huaweiMeasureScale(c.measure_id)
    const total = Math.max(0, num(c.face_value) * scale)
    const remaining = Math.max(0, num(c.balance ?? c.face_value) * scale)
    const exp = c.expired_time || c.expire_time
    const expiresAt = exp ? exp.slice(0, 10) : undefined
    const expired = Boolean(expiresAt && expiresAt < todayIso)
    return {
      id: c.coupon_id || `hw-c-${idx}`,
      name: c.coupon_name || `华为云代金券 #${idx + 1}`,
      total,
      used: Math.max(0, total - remaining),
      remaining: expired ? 0 : remaining,
      expiresAt,
      expired
    }
  })
  if (bonusBalance > 0) {
    grantsBreakdown.unshift({
      id: 'hw-bonus',
      name: '华为云奖励金/赠送余额',
      total: bonusBalance,
      used: 0,
      remaining: bonusBalance,
      expired: false
    })
  }

  const totalCreditGranted = grantsBreakdown.reduce((s, g) => s + g.total, 0)
  const totalCreditUsed = grantsBreakdown.reduce((s, g) => s + g.used, 0)
  const totalCreditRemaining = grantsBreakdown.reduce((s, g) => s + g.remaining, 0)
  const earliestExpiry = computeEarliestActiveExpiry(grantsBreakdown, todayIso)

  const dayOfMonth = cal.dayOfMonth
  const dailyBurnRate7d = monthGross / dayOfMonth
  const availablePool = totalCreditRemaining + cashBalance
  const estimatedRunwayDays = dailyBurnRate7d > 0.01 && availablePool > 0 ? Math.floor(availablePool / dailyBurnRate7d) : null

  return finalizeSummary(acc, {
    fetchedAt: Date.now(),
    mode: 'bigquery',
    currency,
    invoiceMonth: cal.invoiceMonth,
    account: {
      name: `huawei/${acc.name}`,
      displayName: `华为云 (${acc.huaweiSite === 'intl' ? '国际站' : '中国站'} · ${acc.huaweiAccessKey?.slice(0, 8)}***)`,
      open: true,
      billingAccountId: acc.huaweiAccessKey ? `${acc.huaweiAccessKey.slice(0, 8)}***` : 'HuaweiCloud'
    },
    accounts: [],
    cashBalance: Number(cashBalance.toFixed(2)),
    monthGrossCost: Number(monthGross.toFixed(2)),
    monthPromoDeduction: Number(monthCoupon.toFixed(2)),
    monthOtherDiscounts: Number(monthDiscount.toFixed(2)),
    monthNetCost: Number(monthNet.toFixed(2)),
    prevMonthGrossCost: Number(prevMonthGross.toFixed(2)),
    prevMonthNetCost: Number(prevMonthNet.toFixed(2)),
    totalCreditGranted: Number(totalCreditGranted.toFixed(2)),
    totalCreditUsed: Number(totalCreditUsed.toFixed(2)),
    totalCreditRemaining: Number(totalCreditRemaining.toFixed(2)),
    earliestExpiry,
    dailyBurnRate7d,
    estimatedRunwayDays,
    grantsBreakdown,
    discoveredCredits: monthCoupon > 0 ? [{ name: '华为云代金券抵扣', type: 'PROMOTION', allTimeApplied: monthCoupon, monthApplied: monthCoupon }] : [],
    dailyTrend: [],
    byService,
    byProject: [],
    topSkus: [],
    warnings
  })
}

// ---------- 7. Custom Provider (generic JSON API / manual bookkeeping) ----------

interface CustomFigures {
  gross: number
  net: number
  cashBalance: number | null
  /** Credit balance reported by the API; null = fall back to manually configured creditGrants */
  creditRemaining: number | null
  currency: string
  dailyBurn: number
  warnings: string[]
}

function customVendorName(acc: CloudBillingAccount): string {
  return acc.customProviderName?.trim() || acc.name
}

function readManualFigures(acc: CloudBillingAccount, now: Date): CustomFigures {
  const gross = acc.customManualGross ?? acc.customManualNet ?? 0
  const net = acc.customManualNet ?? gross
  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate()
  const warnings = ['手动记账模式：金额来自本地填写的固定月费/账单，不会自动与厂商同步。']
  if (acc.customManualNote) warnings.push(`备注：${acc.customManualNote}`)
  return {
    gross,
    net,
    cashBalance: acc.customManualCashBalance ?? null,
    creditRemaining: null,
    currency: (acc.currency || 'USD').toUpperCase(),
    // The manual figure covers the whole month, so spread it over every day of the month
    dailyBurn: gross / daysInMonth,
    warnings
  }
}

async function fetchCustomApiFigures(acc: CloudBillingAccount, now: Date): Promise<CustomFigures> {
  assertCustomApiReady(acc)
  const url = acc.customApiUrl!
  const vendor = customVendorName(acc)
  const warnings: string[] = []
  if (acc.customAuthType !== 'none' && new URL(url).protocol === 'http:') {
    warnings.push('当前 API 使用明文 HTTP，鉴权密钥会以未加密方式传输，建议改用 HTTPS 地址。')
  }

  const body = acc.customApiMethod === 'POST' ? acc.customApiBody : undefined
  const res = await httpsWithFallback(url, {
    method: acc.customApiMethod,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...buildCustomAuthHeaders(acc)
    },
    body,
    timeoutMs: 20000
  })
  // Redirects are never followed, so the secret cannot be forwarded to another host
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`${vendor} API 请求失败 (${res.status}): ${res.text.slice(0, 220) || '无响应内容'}`)
  }
  if (res.json === null || typeof res.json !== 'object') {
    throw new Error(`${vendor} API 返回的内容不是 JSON 对象或数组`)
  }

  const map = acc.customFieldMap || {}
  const scale = acc.customValueScale ?? 1
  const readAmount = (path: string | undefined, label: string): number | null => {
    if (!path) return null
    const v = parseMoneyValue(readJsonPath(res.json, path))
    if (v === null) {
      warnings.push(`未能从路径 "${path}" 读取到有效的${label}，请检查点路径映射。`)
      return null
    }
    const scaled = scaleMoneyValue(v, scale)
    if (scaled === null) {
      warnings.push(`路径 "${path}" 的${label}经缩放后超出有效数值范围，已忽略。`)
      return null
    }
    return scaled
  }
  const rawGross = readAmount(map.monthGrossPath, '本月消费')
  const rawNet = readAmount(map.monthNetPath, '本月净支出')
  const cashBalance = readAmount(map.cashBalancePath, '现金余额')
  const creditRemaining = readAmount(map.creditRemainingPath, '赠金余额')
  if (rawGross === null && rawNet === null && cashBalance === null && creditRemaining === null) {
    throw new Error(`${vendor} API 响应中未找到任何已映射的金额字段，请检查点路径映射`)
  }
  // M-09: If the user mapped spend paths and BOTH failed to parse, do not silently overwrite spend with 0
  if ((map.monthGrossPath || map.monthNetPath) && rawGross === null && rawNet === null) {
    throw new Error(`${vendor} API 已配置本月消费/净支出映射路径，但本次响应未能解析出有效消费金额，已中止覆盖`)
  }
  if (!map.monthGrossPath && !map.monthNetPath) {
    warnings.push('未映射本月消费字段，本月消费显示为 0，预算进度不可用作参考。')
  }

  let currency = (acc.currency || 'USD').toUpperCase()
  if (map.currencyPath) {
    const c = readJsonPath(res.json, map.currencyPath)
    if (typeof c === 'string' && /^[A-Za-z]{3}$/.test(c.trim())) currency = c.trim().toUpperCase()
    else warnings.push(`未能从路径 "${map.currencyPath}" 读取到三位币种代码，已使用账户币种 ${currency}。`)
  }

  const gross = Math.max(0, rawGross ?? rawNet ?? 0)
  return {
    gross,
    net: rawNet ?? gross,
    cashBalance,
    creditRemaining: creditRemaining === null ? null : Math.max(0, creditRemaining),
    currency,
    dailyBurn: gross / Math.max(1, now.getDate()),
    warnings
  }
}

async function fetchCustomBilling(rawAcc: CloudBillingAccount): Promise<CloudBillingSummary> {
  // Imported accounts bypass saveAccount(), so normalize and validate here as well
  const acc = normalizeCustomProvider(rawAcc)
  const now = new Date()
  const vendor = customVendorName(acc)
  const isApi = acc.customFetchMode === 'api'
  const fig = isApi ? await fetchCustomApiFigures(acc, now) : readManualFigures(acc, now)
  const warnings = [...fig.warnings]

  const monthGross = Number(fig.gross.toFixed(2))
  const monthNet = Number(fig.net.toFixed(2))
  const monthPromo = Number(Math.max(0, monthGross - monthNet).toFixed(2))
  const todayIso = isoDate(now)
  const customSlices = monthPromo > 0 ? [{ creditName: 'Promo Credit', usageDate: todayIso, appliedAmount: monthPromo }] : []
  let cred = computeManualGrants(acc, customSlices, todayIso)
  if (fig.creditRemaining !== null) {
    // The API balance is authoritative; adding manual grants on top would double count
    if (acc.creditGrants?.length) warnings.push('赠金余额以 API 返回值为准，手动配置的赠金未计入。')
    const remaining = Number(fig.creditRemaining.toFixed(2))
    cred = {
      grantsBreakdown:
        remaining > 0
          ? [{ id: 'custom-credit', name: `${vendor} 赠金余额`, total: remaining, used: 0, remaining, expired: false }]
          : [],
      totalCreditGranted: remaining,
      totalCreditUsed: 0,
      totalCreditRemaining: remaining,
      earliestExpiry: null
    }
  } else if ((acc.creditGrants?.length || 0) > 0 && monthPromo > 0) {
    // M-07: Clarify that manual grant deductions without historical ledger reflect current-month estimate only
    warnings.push('手动赠金余额仅基于本月推断抵扣估算，跨月使用时请在账户设置中校准余额。')
  }

  const availablePool = cred.totalCreditRemaining + Math.max(0, fig.cashBalance ?? 0)
  const estimatedRunwayDays =
    fig.dailyBurn > 0.005 && availablePool > 0 ? Math.floor(availablePool / fig.dailyBurn) : null

  const hasCreditBalanceData = fig.creditRemaining !== null || (acc.creditGrants?.length || 0) > 0

  return finalizeSummary(acc, {
    fetchedAt: Date.now(),
    mode: 'bigquery',
    currency: fig.currency,
    invoiceMonth: currentYearMonth(now),
    account: {
      name: `custom/${acc.name}`,
      displayName: `${vendor} (${isApi ? '自定义 API' : '手动记账'})`,
      open: true,
      billingAccountId: isApi ? new URL(acc.customApiUrl!).host : 'MANUAL'
    },
    accounts: [],
    cashBalance: fig.cashBalance === null ? null : Number(fig.cashBalance.toFixed(2)),
    hasCreditBalanceData,
    monthGrossCost: monthGross,
    monthPromoDeduction: monthPromo,
    monthOtherDiscounts: 0,
    monthNetCost: monthNet,
    prevMonthGrossCost: 0,
    prevMonthNetCost: 0,
    ...cred,
    dailyBurnRate7d: fig.dailyBurn,
    estimatedRunwayDays,
    discoveredCredits:
      monthPromo > 0
        ? [{ name: `${vendor} 抵扣/优惠`, type: 'PROMOTION', allTimeApplied: monthPromo, monthApplied: monthPromo }]
        : [],
    dailyTrend: [],
    byService: monthGross > 0 ? [{ service: vendor, gross: monthGross, credits: monthPromo, net: monthNet }] : [],
    byProject: [],
    topSkus: [],
    warnings
  })
}

// ---------- Multi-Cloud Demo Summary Generator ----------

export function buildDemoCloudSummary(acc: CloudBillingAccount): CloudBillingSummary {
  if (acc.provider === 'gcp') {
    const gcp = buildDemoBillingSummary(toGcpConfig(acc))
    return finalizeSummary(acc, { ...gcp, cashBalance: null })
  }

  const now = new Date()
  const ym = currentYearMonth(now)
  const isCny =
    acc.provider === 'aliyun' ||
    acc.provider === 'tencent' ||
    (acc.provider === 'huawei' && acc.huaweiSite !== 'intl') ||
    (acc.provider === 'custom' && acc.currency?.toUpperCase() === 'CNY')
  const currency = (acc.currency || (isCny ? 'CNY' : 'USD')).toUpperCase()
  const scale = isCny ? 7.2 : 1

  const presets: Record<Exclude<CloudProvider, 'gcp'>, { title: string; services: [string, number][]; grantName: string; grantTotal: number; cash: number | null }> = {
    aws: {
      title: 'AWS 演示账户 (us-east-1)',
      services: [['Amazon Elastic Compute Cloud', 0.54], ['Amazon Lightsail', 0.24], ['AWS Data Transfer', 0.16], ['Amazon S3', 0.06]],
      grantName: 'AWS Activate Credits',
      grantTotal: 100,
      cash: null
    },
    azure: {
      title: 'Azure 演示订阅',
      services: [['Virtual Machines', 0.58], ['Bandwidth', 0.25], ['Storage', 0.12], ['Azure Monitor', 0.05]],
      grantName: 'Azure Free Credit',
      grantTotal: 200,
      cash: null
    },
    aliyun: {
      title: '阿里云演示账户',
      services: [['云服务器 ECS', 0.52], ['轻量应用服务器', 0.26], ['公网流量/带宽', 0.15], ['对象存储 OSS', 0.07]],
      grantName: '阿里云无门槛代金券',
      grantTotal: 300,
      cash: 256.8
    },
    tencent: {
      title: '腾讯云演示账户',
      services: [['轻量应用服务器 Lighthouse', 0.55], ['云服务器 CVM', 0.25], ['对象存储 COS', 0.12], ['云监控/流量包', 0.08]],
      grantName: '腾讯云赠送金与代金券',
      grantTotal: 200,
      cash: 188.5
    },
    huawei: {
      title: '华为云演示账户',
      services: [['弹性云服务器 ECS', 0.50], ['云耀云服务器 HECS', 0.28], ['弹性公网 IP / 带宽', 0.14], ['对象存储服务 OBS', 0.08]],
      grantName: '华为云优惠券与代金券',
      grantTotal: 250,
      cash: 210.0
    },
    custom: {
      title: `${customVendorName(acc)} 演示账户`,
      services: [['云服务器 VPS', 0.62], ['流量/带宽', 0.2], ['快照与备份', 0.12], ['附加 IP', 0.06]],
      grantName: `${customVendorName(acc)} 新用户赠金`,
      grantTotal: 100,
      cash: 50
    }
  }

  const p = presets[acc.provider]
  const dailyTrend: CloudBillingSummary['dailyTrend'] = []
  let monthGross = 0
  for (let i = 29; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 86400_000)
    const gross = Number(((0.85 + Math.sin(i * 0.45) * 0.25 + (i % 4 === 0 ? 0.2 : 0)) * scale).toFixed(2))
    const promo = Number((gross * 0.6).toFixed(2))
    dailyTrend.push({ date: isoDate(d), gross, promo, net: Number((gross - promo).toFixed(2)) })
    if (d.getMonth() === now.getMonth()) monthGross += gross
  }
  const monthPromo = Number((monthGross * 0.6).toFixed(2))
  const monthNet = Number((monthGross - monthPromo).toFixed(2))
  const byService = p.services.map(([service, ratio]) => {
    const g = Number((monthGross * ratio).toFixed(2))
    const c = Number((monthPromo * ratio).toFixed(2))
    return { service, gross: g, credits: c, net: Number((g - c).toFixed(2)) }
  })

  const grants = acc.creditGrants?.length
    ? acc.creditGrants
    : [{ id: `demo-${acc.provider}`, name: p.grantName, totalAmount: p.grantTotal, expiresAt: '2027-06-30' }]
  const grantsBreakdown = grants.map((g, idx) => {
    const total = Math.max(0, Number(g.totalAmount) || p.grantTotal)
    const used = idx === 0 ? Math.min(total, Number((monthPromo * 1.4).toFixed(2))) : 0
    return {
      id: g.id,
      name: g.name || p.grantName,
      total,
      used,
      remaining: Number(Math.max(0, total - used).toFixed(2)),
      expiresAt: g.expiresAt || '2027-06-30',
      expired: false
    }
  })

  const totalCreditGranted = grantsBreakdown.reduce((s, g) => s + g.total, 0)
  const totalCreditUsed = grantsBreakdown.reduce((s, g) => s + g.used, 0)
  const totalCreditRemaining = grantsBreakdown.reduce((s, g) => s + g.remaining, 0)
  const last7 = dailyTrend.slice(-7)
  const dailyBurnRate7d = last7.reduce((s, d) => s + d.gross, 0) / last7.length
  const pool = totalCreditRemaining + (p.cash || 0)

  return finalizeSummary(acc, {
    fetchedAt: Date.now(),
    mode: 'demo',
    currency,
    invoiceMonth: ym,
    account: { name: `${acc.provider}/demo`, displayName: p.title, open: true, billingAccountId: `${acc.provider.toUpperCase()}-DEMO` },
    accounts: [],
    cashBalance: p.cash,
    monthGrossCost: Number(monthGross.toFixed(2)),
    monthPromoDeduction: monthPromo,
    monthOtherDiscounts: 0,
    monthNetCost: monthNet,
    prevMonthGrossCost: Number((monthGross * 0.92).toFixed(2)),
    prevMonthNetCost: Number((monthNet * 0.9).toFixed(2)),
    totalCreditGranted,
    totalCreditUsed,
    totalCreditRemaining,
    earliestExpiry: computeEarliestActiveExpiry(grantsBreakdown),
    dailyBurnRate7d,
    estimatedRunwayDays: dailyBurnRate7d > 0.01 ? Math.floor(pool / dailyBurnRate7d) : null,
    grantsBreakdown,
    discoveredCredits: [{ name: p.grantName, type: 'PROMOTION', allTimeApplied: totalCreditUsed, monthApplied: monthPromo }],
    dailyTrend,
    byService,
    byProject: [],
    topSkus: [],
    warnings: ['当前为多云演示数据模式。配置对应云厂商只读 API 凭据后即可自动拉取真实账单与余额。']
  })
}

// ---------- Unified Multi-Cloud Billing Manager ----------

const NON_FETCH_ACCOUNT_FIELDS = new Set<string>([
  'name',
  'monthlyBudget',
  'budgetAlertPct',
  'creditLowThreshold',
  'autoRefreshMinutes',
  'customProviderColor',
  'customConsoleUrl'
])

function hasBillingCredentials(acc: CloudBillingAccount): boolean {
  if (acc.provider === 'gcp') return Boolean(acc.gcpServiceAccountJson)
  if (acc.provider === 'aws') return Boolean(acc.awsAccessKeyId && acc.awsSecretAccessKey)
  if (acc.provider === 'azure') {
    return Boolean(acc.azureTenantId && acc.azureClientId && acc.azureClientSecret && acc.azureSubscriptionId)
  }
  if (acc.provider === 'aliyun') return Boolean(acc.aliyunAccessKeyId && acc.aliyunAccessKeySecret)
  if (acc.provider === 'tencent') return Boolean(acc.tencentSecretId && acc.tencentSecretKey)
  if (acc.provider === 'huawei') return Boolean(acc.huaweiAccessKey && acc.huaweiSecretKey)
  if (acc.provider === 'custom') {
    if (acc.customFetchMode !== 'api') return true
    return Boolean(acc.customApiUrl && ((acc.customAuthType ?? 'none') === 'none' || acc.customApiSecret))
  }
  return false
}

function expectedBillingInvoiceMonth(provider: CloudProvider, nowMs: number): string {
  const now = new Date(nowMs)
  if (provider === 'gcp' || provider === 'aws' || provider === 'azure') {
    return billingCalendar(now, UTC_BILLING).invoiceMonth
  }
  if (provider === 'aliyun' || provider === 'tencent' || provider === 'huawei') {
    return billingCalendar(now, CHINA_BILLING).invoiceMonth
  }
  return currentYearMonth(now)
}

function canonicalizeValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalizeValue)
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(v as Record<string, unknown>).sort()) {
      const val = (v as Record<string, unknown>)[key]
      if (val !== undefined) out[key] = canonicalizeValue(val)
    }
    return out
  }
  return v
}

function canonicalBillingFetchKey(acc: CloudBillingAccount): string {
  let norm = acc
  if (acc.provider === 'custom') {
    try {
      norm = normalizeCustomProvider(acc)
    } catch {
      norm = acc
    }
  }
  const filtered: Record<string, unknown> = {}
  for (const key of Object.keys(norm).sort()) {
    if (NON_FETCH_ACCOUNT_FIELDS.has(key) || /^has[A-Z]/.test(key)) continue
    const val = (norm as unknown as Record<string, unknown>)[key]
    if (val !== undefined) filtered[key] = canonicalizeValue(val)
  }
  if (typeof filtered.currency === 'string') filtered.currency = filtered.currency.toUpperCase()
  filtered.creditGrants = canonicalizeValue(Array.isArray(norm.creditGrants) ? norm.creditGrants : [])
  return JSON.stringify(filtered)
}

export function shouldRefreshBillingOnInit(
  acc: CloudBillingAccount,
  summary?: CloudBillingSummary | null,
  nowMs = Date.now()
): boolean {
  if (acc.mode !== 'api' || !hasBillingCredentials(acc)) return false
  if (!summary) return true
  const minMinutes = acc.provider === 'aws' ? 60 : 5
  const intervalMin = clampBillingRefreshMinutes(acc.autoRefreshMinutes, minMinutes)
  if (intervalMin <= 0) return false
  if (summary.invoiceMonth !== expectedBillingInvoiceMonth(acc.provider, nowMs)) return true
  const fetchedAt = Number.isFinite(summary.fetchedAt) ? summary.fetchedAt : 0
  const ageMs = Math.max(0, nowMs - fetchedAt)
  return ageMs >= intervalMin * 60_000
}

const STALE_OFFLINE_REFRESH_DELAY_MS = 60_000

export function computeInitialRefreshDelayMs(
  acc: CloudBillingAccount,
  summary?: CloudBillingSummary | null,
  nowMs = Date.now(),
  staleDelayMs?: number
): number | null {
  if (acc.mode !== 'api' || !hasBillingCredentials(acc)) return null
  const minMinutes = acc.provider === 'aws' ? 60 : 5
  const intervalMin = clampBillingRefreshMinutes(acc.autoRefreshMinutes, minMinutes)
  if (intervalMin <= 0) return null
  const intervalMs = intervalMin * 60_000
  if (summary && Number.isFinite(summary.fetchedAt) && summary.fetchedAt > 0) {
    const isPrevMonth = Boolean(
      summary.invoiceMonth && summary.invoiceMonth !== expectedBillingInvoiceMonth(acc.provider, nowMs)
    )
    const ageMs = Math.max(0, nowMs - summary.fetchedAt)
    if (isPrevMonth || ageMs >= intervalMs) {
      if (staleDelayMs != null && staleDelayMs > 0) {
        return Math.min(intervalMs, staleDelayMs)
      }
      return intervalMs
    }
    return Math.max(1000, intervalMs - ageMs)
  }
  return intervalMs
}

interface AccountTimerHandle {
  timeout?: NodeJS.Timeout
  interval?: NodeJS.Timeout
}

export class CloudBillingManager extends EventEmitter {
  private timers = new Map<string, AccountTimerHandle>()
  private inflight = new Map<string, Promise<CloudBillingSummary | null>>()
  /** M-01: Committed store config version (bumped only on persisted commit/delete/import/sync). */
  private commitVersions = new Map<string, number>()
  /** M-01: Monotonic sequence for in-flight saveAccount calls so concurrent saves never overwrite each other. */
  private saveSeqs = new Map<string, number>()
  private alertsByAccount = new Map<string, BudgetAlertItem[]>()

  init(): void {
    const nowMs = Date.now()
    for (const acc of store.cloudBillingAccounts) {
      const cached = store.cloudBillingSummaries[acc.id]
      const refreshNow = shouldRefreshBillingOnInit(acc, cached, nowMs)
      this.scheduleAccountTimer(acc, refreshNow ? null : cached, nowMs)
      if (cached) {
        this.updateAccountAlerts(acc, cached, false)
      }
      if (acc.mode === 'demo') {
        const s = buildDemoCloudSummary(acc)
        store.setCloudBillingSummary(acc.id, s)
        this.updateAccountAlerts(acc, s, false)
      } else if (refreshNow) {
        void this.refreshAccount(acc.id).catch((e) =>
          console.warn(`[cloud-billing:${acc.provider}:${acc.name}] background refresh failed:`, (e as Error).message)
        )
      }
    }
  }

  getAlerts(): BudgetAlertItem[] {
    const out: BudgetAlertItem[] = []
    for (const list of this.alertsByAccount.values()) out.push(...list)
    return out.sort((a, b) => (a.level === b.level ? b.ts - a.ts : a.level === 'critical' ? -1 : 1))
  }

  private hasCredentials(acc: CloudBillingAccount): boolean {
    return hasBillingCredentials(acc)
  }

  private clearAccountTimer(id: string): void {
    const old = this.timers.get(id)
    if (!old) return
    if (old.timeout) clearTimeout(old.timeout)
    if (old.interval) clearInterval(old.interval)
    this.timers.delete(id)
  }

  private scheduleAccountTimer(
    acc: CloudBillingAccount,
    summary: CloudBillingSummary | null | undefined = store.cloudBillingSummaries[acc.id],
    nowMs = Date.now(),
    staleDelayMs?: number
  ): void {
    this.clearAccountTimer(acc.id)
    const firstDelayMs = computeInitialRefreshDelayMs(acc, summary, nowMs, staleDelayMs)
    if (firstDelayMs === null) return
    const minMinutes = acc.provider === 'aws' ? 60 : 5
    // M-12: Clamp to [minMinutes, 10080] so 32-bit Node timer delay can never overflow
    const clampedMinutes = clampBillingRefreshMinutes(acc.autoRefreshMinutes, minMinutes)
    if (clampedMinutes <= 0) return
    const intervalMs = clampedMinutes * 60_000
    const handle: AccountTimerHandle = {}
    const triggerRefresh = (): void => {
      void this.refreshAccount(acc.id).catch((e) =>
        console.warn(`[cloud-billing:${acc.name}] auto refresh failed:`, (e as Error).message)
      )
    }
    if (firstDelayMs < intervalMs) {
      handle.timeout = setTimeout(() => {
        if (this.timers.get(acc.id) !== handle) return
        handle.timeout = undefined
        triggerRefresh()
        handle.interval = setInterval(triggerRefresh, intervalMs)
      }, firstDelayMs)
    } else {
      handle.interval = setInterval(triggerRefresh, intervalMs)
    }
    this.timers.set(acc.id, handle)
  }

  private updateAccountAlerts(acc: CloudBillingAccount, summary: CloudBillingSummary, dispatchOsNotification: boolean): void {
    const alerts = evaluateBillingAlerts(acc, summary)
    this.alertsByAccount.set(acc.id, alerts)
    if (dispatchOsNotification) {
      for (const a of alerts) {
        notificationHub.notify({
          key: a.id,
          level: a.level,
          source: 'billing',
          title: a.title,
          body: a.message,
          cooldownMs: 24 * 3600_000
        })
      }
    }
    this.emit('alerts', this.getAlerts())
  }

  async saveAccount(incoming: CloudBillingAccount): Promise<CloudBillingSaveResult> {
    const id = incoming.id || randomUUID()
    const existing = store.getCloudBillingAccount(id)
    const merged = mergeCloudBillingSecrets({ ...incoming, id }, existing)
    const candidate = merged.provider === 'custom' ? normalizeCustomProvider(merged) : merged
    const defaultName =
      candidate.provider === 'custom'
        ? candidate.customProviderName || '自定义云账户'
        : `${candidate.provider.toUpperCase()} 账户`
    candidate.name = (candidate.name || defaultName).trim()
    const defaultCny =
      candidate.provider === 'aliyun' ||
      candidate.provider === 'tencent' ||
      (candidate.provider === 'huawei' && candidate.huaweiSite !== 'intl')
    candidate.currency = (candidate.currency || (defaultCny ? 'CNY' : 'USD')).toUpperCase()
    candidate.autoRefreshMinutes = clampBillingRefreshMinutes(
      candidate.autoRefreshMinutes,
      candidate.provider === 'aws' ? 60 : 5
    )
    if (!Array.isArray(candidate.creditGrants)) candidate.creditGrants = []

    // Strict in-memory validation BEFORE writing to disk
    if (candidate.provider === 'gcp' && candidate.gcpServiceAccountJson) {
      const sa = parseServiceAccount(candidate.gcpServiceAccountJson)
      candidate.gcpServiceAccountEmail = sa.client_email
      if (!candidate.gcpProjectId && sa.project_id) candidate.gcpProjectId = sa.project_id
    } else if (candidate.provider === 'gcp') {
      candidate.gcpServiceAccountEmail = undefined
    }

    if (candidate.mode === 'api') {
      if (candidate.provider === 'gcp') {
        if (!candidate.gcpServiceAccountJson) throw new Error('请先选择或粘贴 GCP 服务账号密钥 JSON')
        candidate.gcpProjectId = validateBqProjectId(candidate.gcpProjectId || '')
        candidate.gcpDatasetId = validateBqIdentifier(candidate.gcpDatasetId || '', 'BigQuery Dataset 名称')
        if (candidate.gcpTableId?.trim()) {
          candidate.gcpTableId = validateBqIdentifier(candidate.gcpTableId, 'BigQuery 表名')
        }
      } else if (candidate.provider === 'custom') {
        if (candidate.customFetchMode === 'api') assertCustomApiReady(candidate)
      } else if (!this.hasCredentials(candidate)) {
        throw new Error('请完整填写该云厂商的只读 API 访问密钥')
      }
    }

    if (candidate.mode === 'unconfigured') {
      this.saveSeqs.set(id, (this.saveSeqs.get(id) || 0) + 1)
      this.commitVersions.set(id, (this.commitVersions.get(id) || 0) + 1)
      this.inflight.delete(id)
      // H-01 & M-02: Commit pre-merged candidate and delete stale summary atomically in one disk write
      const committed = store.commitCloudBillingAccount(candidate, null)
      this.scheduleAccountTimer(committed)
      notificationHub.clearCooldown(`billing:${id}:`)
      this.alertsByAccount.delete(id)
      this.emit('alerts', this.getAlerts())
      this.emit('updated', id, null)
      return { account: committed, summary: null, refreshed: false }
    }

    // D5: If only non-fetch metadata/budget/timer fields changed and a summary already exists,
    // save offline without making a network/paid API call.
    const existingSummary = store.cloudBillingSummaries[id]
    if (
      existing &&
      existingSummary &&
      candidate.mode === existing.mode &&
      canonicalBillingFetchKey(existing) === canonicalBillingFetchKey(candidate)
    ) {
      this.saveSeqs.set(id, (this.saveSeqs.get(id) || 0) + 1)
      this.commitVersions.set(id, (this.commitVersions.get(id) || 0) + 1)
      this.inflight.delete(id)
      const reusedSummary: CloudBillingSummary = {
        ...existingSummary,
        accountName: candidate.name,
        budgetStatus: computeBudgetStatus(candidate, existingSummary.monthGrossCost)
      }
      const committed = store.commitCloudBillingAccount(candidate, reusedSummary)
      this.scheduleAccountTimer(committed, reusedSummary, Date.now(), STALE_OFFLINE_REFRESH_DELAY_MS)
      notificationHub.clearCooldown(`billing:${id}:`)
      this.updateAccountAlerts(committed, reusedSummary, true)
      this.emit('updated', id, reusedSummary)
      return { account: committed, summary: reusedSummary, refreshed: false }
    }

    // H-06 & M-01: Fetch summary with the in-memory candidate BEFORE persisting; track save sequence
    // separately from commitVersions so any refresh started against the old store config is invalidated
    // at commit time.
    const mySaveSeq = (this.saveSeqs.get(id) || 0) + 1
    this.saveSeqs.set(id, mySaveSeq)
    const baseCommitVer = this.commitVersions.get(id) || 0
    const summary = await this.fetchSummaryForAccount(candidate)
    if (
      this.saveSeqs.get(id) !== mySaveSeq ||
      (this.commitVersions.get(id) || 0) !== baseCommitVer
    ) {
      throw new Error('保存期间该账户配置已被更新，请重试')
    }
    if (summary.currency && summary.currency !== candidate.currency) {
      candidate.currency = summary.currency
    }

    this.commitVersions.set(id, baseCommitVer + 1)
    this.inflight.delete(id)
    // H-01 & M-02: Single atomic disk write for pre-merged account + new summary
    const committed = store.commitCloudBillingAccount(candidate, summary)
    this.scheduleAccountTimer(committed, summary)
    notificationHub.clearCooldown(`billing:${id}:`)
    this.updateAccountAlerts(committed, summary, true)
    this.emit('updated', id, summary)
    return { account: committed, summary, refreshed: true }
  }

  /**
   * H-07: Import accounts through the manager lifecycle so versions, inflight promises,
   * timers, stale summaries, and alerts stay consistent with persisted storage.
   */
  importAccounts(accounts: CloudBillingAccount[]): void {
    for (const raw of accounts) {
      const id = raw.id || randomUUID()
      const existing = store.getCloudBillingAccount(id)
      const merged = mergeCloudBillingSecrets({ ...raw, id }, existing)
      let candidate = merged
      if (candidate.provider === 'custom') {
        try {
          candidate = normalizeCustomProvider(candidate)
        } catch {
          /* Keep sanitized imported account even if optional custom fields need editing */
        }
      }
      if (!Array.isArray(candidate.creditGrants)) candidate.creditGrants = []
      this.saveSeqs.set(id, (this.saveSeqs.get(id) || 0) + 1)
      this.commitVersions.set(id, (this.commitVersions.get(id) || 0) + 1)
      this.inflight.delete(id)
      const committed = store.commitCloudBillingAccount(candidate, null)
      this.alertsByAccount.delete(id)
      notificationHub.clearCooldown(`billing:${id}:`)
      this.scheduleAccountTimer(committed)
      this.emit('updated', id, null)
    }
    this.emit('alerts', this.getAlerts())
  }

  deleteAccount(id: string): void {
    // R03: Persist deletion first; if disk write fails, keep timers, alerts, and inflight state intact
    store.deleteCloudBillingAccount(id)
    this.clearAccountTimer(id)
    this.inflight.delete(id)
    this.saveSeqs.set(id, (this.saveSeqs.get(id) || 0) + 1)
    this.commitVersions.set(id, (this.commitVersions.get(id) || 0) + 1)
    this.alertsByAccount.delete(id)
    notificationHub.clearCooldown(`billing:${id}:`)
    this.emit('alerts', this.getAlerts())
    this.emit('deleted', id)
  }

  async refreshAccount(id: string): Promise<CloudBillingSummary | null> {
    const existing = this.inflight.get(id)
    if (existing) return existing
    const p = this.doRefreshAccount(id).finally(() => {
      if (this.inflight.get(id) === p) this.inflight.delete(id)
    })
    this.inflight.set(id, p)
    return p
  }

  async refreshAll(): Promise<CloudBillingRefreshAllResult> {
    const targets = store.cloudBillingAccounts.filter((a) => a.mode === 'demo' || (a.mode === 'api' && this.hasCredentials(a)))
    const settled = await Promise.allSettled(targets.map((a) => this.refreshAccount(a.id)))
    const failures: CloudBillingRefreshAllResult['failures'] = []
    settled.forEach((r, i) => {
      if (r.status === 'rejected') {
        failures.push({
          accountId: targets[i].id,
          accountName: targets[i].name,
          message: (r.reason as Error)?.message || String(r.reason)
        })
      }
    })
    return { summaries: store.cloudBillingSummaries, attempted: targets.length, failures }
  }

  private async fetchSummaryForAccount(acc: CloudBillingAccount): Promise<CloudBillingSummary> {
    if (acc.mode === 'demo') {
      return buildDemoCloudSummary(acc)
    }
    if (acc.mode === 'api') {
      if (acc.provider === 'gcp') return fetchGcpAccountSummary(acc)
      if (acc.provider === 'aws') return fetchAwsAccountSummary(acc)
      if (acc.provider === 'azure') return fetchAzureAccountSummary(acc)
      if (acc.provider === 'aliyun') return fetchAliyunAccountSummary(acc)
      if (acc.provider === 'tencent') return fetchTencentAccountSummary(acc)
      if (acc.provider === 'huawei') return fetchHuaweiAccountSummary(acc)
      if (acc.provider === 'custom') return fetchCustomBilling(acc)
      throw new Error(`不支持的云厂商: ${acc.provider}`)
    }
    throw new Error('该云账户尚未配置数据源')
  }

  private async doRefreshAccount(id: string): Promise<CloudBillingSummary | null> {
    const snapVer = this.commitVersions.get(id) || 0
    const acc = store.getCloudBillingAccount(id)
    if (!acc) throw new Error('云账单账户不存在')

    const summary = await this.fetchSummaryForAccount(acc)

    // B2: Never return a stale summary when account was deleted or mutated during refresh
    if ((this.commitVersions.get(id) || 0) !== snapVer) {
      return null
    }

    const latest = store.getCloudBillingAccount(id)
    if (!latest) return null
    let activeAcc = latest
    if (summary.currency && summary.currency !== latest.currency) {
      activeAcc = store.commitCloudBillingAccount({ ...latest, currency: summary.currency }, summary)
    } else {
      store.setCloudBillingSummary(id, summary)
    }
    this.updateAccountAlerts(activeAcc, summary, true)
    this.emit('updated', id, summary)
    return summary
  }

  /**
   * #7 & B2: Sync GCP Console credits into the matching GCP cloud account.
   * Matches by explicit accountId, then by billingAccountId from Console URL; refuses to overwrite
   * an unrelated account when multiple GCP accounts exist and none match.
   */
  async syncGcpConsoleCredits(payload: {
    accountId?: string
    billingAccountId?: string
    grants: CreditGrant[]
    currency?: string
  }): Promise<{ account: CloudBillingAccount; summary: CloudBillingSummary | null }> {
    const now = Date.now()
    const gcpAccounts = store.cloudBillingAccounts.filter((a) => a.provider === 'gcp')
    const normBillingId = payload.billingAccountId?.trim().toUpperCase() || ''

    let target: CloudBillingAccount | undefined
    if (payload.accountId) {
      target = store.getCloudBillingAccount(payload.accountId)
    } else if (normBillingId) {
      target = gcpAccounts.find((a) => {
        if (a.gcpBillingAccountId?.trim().toUpperCase() === normBillingId) return true
        const cached = store.cloudBillingSummaries[a.id]
        return cached?.account?.billingAccountId?.trim().toUpperCase() === normBillingId
      })
      if (!target && gcpAccounts.length > 1) {
        throw new Error(
          `当前页面属于 GCP 结算账户 ${normBillingId}，但本地存在多个 GCP 账户且均未绑定该结算 ID，请先在账单账户配置中填写对应结算账户 ID`
        )
      }
      if (!target && gcpAccounts.length === 1) {
        target = gcpAccounts[0]
      }
    } else if (gcpAccounts.length === 1) {
      target = gcpAccounts[0]
    } else if (gcpAccounts.length > 1) {
      throw new Error('本地存在多个 GCP 账单账户，无法自动确定目标账户，请进入具体结算账户的「赠金 (Credits)」页面再点同步')
    }

    if (!target) {
      target = {
        id: randomUUID(),
        name: normBillingId ? `Google Cloud (${normBillingId.slice(0, 6)})` : 'Google Cloud',
        provider: 'gcp',
        mode: 'unconfigured',
        currency: (payload.currency || 'USD').toUpperCase(),
        creditGrants: [],
        autoRefreshMinutes: 30,
        gcpDatasetId: 'billing_export',
        gcpBillingAccountId: normBillingId || undefined
      }
    }

    const updated: CloudBillingAccount = {
      ...target,
      currency: (payload.currency || target.currency || 'USD').toUpperCase(),
      creditGrants: payload.grants,
      gcpBillingAccountId: target.gcpBillingAccountId || normBillingId || undefined,
      consoleSyncedAt: now
    }
    this.saveSeqs.set(updated.id, (this.saveSeqs.get(updated.id) || 0) + 1)
    this.commitVersions.set(updated.id, (this.commitVersions.get(updated.id) || 0) + 1)
    this.inflight.delete(updated.id)

    if (updated.mode === 'api' && updated.gcpServiceAccountJson) {
      const committed = store.commitCloudBillingAccount(updated, undefined)
      const summary = await this.refreshAccount(committed.id)
      const current = store.getCloudBillingAccount(committed.id)
      if (!current) throw new Error('同步期间该云账单账户已被移除')
      return { account: current, summary }
    }

    const todayIso = isoDate(new Date())
    const grantsBreakdown = payload.grants.map((g) => {
      const total = Math.max(0, Number(g.totalAmount) || 0)
      const expired = Boolean(g.expiresAt && g.expiresAt < todayIso)
      return { id: g.id, name: g.name, total, used: 0, remaining: expired ? 0 : total, expiresAt: g.expiresAt, expired }
    })
    const totalGranted = grantsBreakdown.reduce((s, g) => s + g.total, 0)
    const totalRemaining = grantsBreakdown.reduce((s, g) => s + g.remaining, 0)
    const summary = finalizeSummary(updated, {
      fetchedAt: now,
      mode: updated.mode === 'demo' ? 'demo' : 'console',
      currency: updated.currency,
      invoiceMonth: currentYearMonth(),
      account: updated.gcpBillingAccountId
        ? {
            name: `billingAccounts/${updated.gcpBillingAccountId}`,
            displayName: `结算账户 (${updated.gcpBillingAccountId})`,
            open: true,
            billingAccountId: updated.gcpBillingAccountId
          }
        : null,
      accounts: [],
      tableEmpty: true,
      consoleSyncedAt: now,
      cashBalance: null,
      hasCreditBalanceData: true,
      monthGrossCost: 0,
      monthPromoDeduction: 0,
      monthOtherDiscounts: 0,
      monthNetCost: 0,
      prevMonthGrossCost: 0,
      prevMonthNetCost: 0,
      totalCreditGranted: totalGranted,
      totalCreditUsed: 0,
      totalCreditRemaining: totalRemaining,
      earliestExpiry: computeEarliestActiveExpiry(grantsBreakdown, todayIso),
      dailyBurnRate7d: 0,
      estimatedRunwayDays: null,
      grantsBreakdown,
      discoveredCredits: [],
      dailyTrend: [],
      byService: [],
      byProject: [],
      topSkus: [],
      warnings: ['赠金余额已从 GCP 控制台页面同步。配置 BigQuery 导出后可进一步查看每日账单与 SKU 明细。']
    })
    const committed = store.commitCloudBillingAccount(updated, summary)
    this.updateAccountAlerts(committed, summary, true)
    this.emit('updated', committed.id, summary)
    return { account: committed, summary }
  }
}

export const cloudBillingManager = new CloudBillingManager()
