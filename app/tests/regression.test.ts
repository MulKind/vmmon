import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ssh2 from 'ssh2'
import type { CloudBillingSummary } from '@shared/types'

const dir = mkdtempSync(join(tmpdir(), 'vmmon-'))
process.env.VMMON_TEST_USERDATA = dir
const cfgFile = join(dir, 'vmmon-config.json')
const { store } = await import('../src/main/store.ts')
const { manager } = await import('../src/main/manager.ts')
const { azureTokenCacheKey, cloudBillingManager } = await import('../src/main/cloudBilling.ts')
const { notificationHub } = await import('../src/main/notifier.ts')
const { syncWindowsStartupLoginItem } = await import('../src/main/coreLogic.ts')
const signers = await import('../src/main/cloudSigners.ts')

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const port = (s: net.Server): number => (s.address() as net.AddressInfo).port
const listen = (s: net.Server): Promise<void> => new Promise((r) => s.listen(0, '127.0.0.1', () => r()))
const vm = (over = {}): never =>
  ({ id: 'v', name: 'v', kind: 'demo', host: 'h', port: 22, username: 'u', authType: 'password', password: 'ok', agentPort: 9527, ...over }) as never
const disk = (): { vms: { password?: string }[] } => JSON.parse(readFileSync(cfgFile, 'utf8'))

after(() => setTimeout(() => process.exit(), 200).unref())

describe('billing calendar', () => {
  it('does not depend on the PC time zone and respects the provider offset', () => {
    const cal = (signers as never as { billingCalendar: (d: Date, o: number) => Record<string, unknown> }).billingCalendar
    const utc = cal(new Date('2026-12-27T15:00:00Z'), 0)
    assert.equal(utc.monthStart, '2026-12-01')
    assert.equal(utc.prevMonthStart, '2026-11-01')
    assert.equal(utc.prevMonthEnd, '2026-11-30')
    assert.equal(utc.tomorrow, '2026-12-28')
    // 06:00 on 1 December in Beijing is still 30 November in UTC
    const edge = new Date('2026-11-30T22:00:00Z')
    assert.equal(cal(edge, 480).monthStart, '2026-12-01')
    assert.equal(cal(edge, 480).today, '2026-12-01')
    assert.equal(cal(edge, 0).invoiceMonth, '202611')
    // January rolls back to the previous year
    assert.equal(cal(new Date('2027-01-05T00:00:00Z'), 0).prevMonth, '2026-12')
  })
})

describe('config file recovery', () => {
  it('keeps the damaged file and restores the last good backup', () => {
    store.load()
    store.upsertVm(vm())
    store.load() // a clean start refreshes the backup
    writeFileSync(cfgFile, readFileSync(cfgFile, 'utf8').slice(0, -5))
    store.load()
    assert.equal(store.vms.length, 1)
    store.setTunnelPort('k', 21000)
    assert.equal(disk().vms.length, 1)
    assert.ok(readdirSync(dir).some((f) => f.includes('.corrupt-')))
  })

  it('treats valid JSON with a wrong shape as damaged and does not poison the backup', () => {
    store.load()
    writeFileSync(cfgFile, '{"version":1,"vms":{}}')
    store.load()
    assert.equal(store.vms.length, 1)
    store.setTunnelPort('k', 21001)
  })

  it('writes ciphertext back unchanged when the keychain is unavailable', () => {
    const before = disk().vms[0].password
    const g = globalThis as { __decryptFails?: boolean }
    g.__decryptFails = true
    store.load()
    g.__decryptFails = false
    store.setTunnelPort('k', 21002)
    assert.ok(before?.startsWith('enc:'))
    assert.equal(disk().vms[0].password, before)
  })

  it('never carries preserved ciphertext over to a different host', () => {
    const g = globalThis as { __decryptFails?: boolean }
    g.__decryptFails = true
    store.load()
    g.__decryptFails = false
    store.upsertVm(vm({ host: 'other', password: undefined }))
    assert.equal(disk().vms[0].password, undefined)
  })
})

describe('refreshAll', () => {
  it('reports accounts that failed', async () => {
    store.commitCloudBillingAccount({
      id: 'c', name: 'c', provider: 'custom', mode: 'api', currency: 'USD', autoRefreshMinutes: 0, creditGrants: [],
      customFetchMode: 'api', customApiUrl: 'http://127.0.0.1:9/x', customAuthType: 'none', customFieldMap: { monthGrossPath: 'a' }
    } as never)
    const r = (await cloudBillingManager.refreshAll()) as never as { attempted: number; failures: { accountId: string }[] }
    assert.equal(r.attempted, 1)
    assert.equal(r.failures[0].accountId, 'c')
  })

  it('applies a 24h cooldown to billing alerts across repeated refreshes (B1)', async () => {
    const sent: { key: string; cooldownMs?: number }[] = []
    const onNotify = (ev: { key: string; cooldownMs?: number }): void => {
      sent.push(ev)
    }
    notificationHub.setConfigProvider(() => ({ enabled: true, defaultCooldownMs: 1 }))
    notificationHub.clearCooldown()
    notificationHub.on('notify', onNotify)
    try {
      await cloudBillingManager.saveAccount({
        id: 'b1-demo',
        name: 'B1 Demo',
        provider: 'aws',
        mode: 'demo',
        currency: 'USD',
        monthlyBudget: 1,
        alertThresholds: [80, 100],
        autoRefreshMinutes: 0,
        creditGrants: []
      } as never)
      const firstCount = sent.length
      assert.ok(firstCount >= 1, 'initial save should emit budget alert')
      assert.ok(sent.every((e) => e.cooldownMs === 24 * 3600_000), 'billing alerts must use 24h cooldown')
      await sleep(10)
      await cloudBillingManager.refreshAccount('b1-demo')
      assert.equal(sent.length, firstCount, 'subsequent refresh within 24h must not re-notify')
    } finally {
      notificationHub.off('notify', onNotify)
      cloudBillingManager.deleteAccount('b1-demo')
    }
  })

  it('includes a hash of clientSecret in Azure token cache keys without storing plaintext (B10)', () => {
    const k1 = azureTokenCacheKey('tenant-a', 'client-a', 'secret-old')
    const k2 = azureTokenCacheKey('tenant-a', 'client-a', 'secret-new')
    const k1Again = azureTokenCacheKey('tenant-a', 'client-a', 'secret-old')
    assert.equal(k1, k1Again)
    assert.notEqual(k1, k2)
    assert.ok(!k1.includes('secret-old'))
    assert.ok(!k2.includes('secret-new'))
  })

  it('maps Tencent voucher NominalValue/Balance in 1e-8 units with PolicyRemark/GoodsName fallback (C2)', async () => {
    const mod = (await import('../src/main/cloudBilling.ts')) as unknown as {
      mapTencentVouchers: (rows: unknown[], todayIso: string) => { id: string; name: string; total: number; used: number; remaining: number; expired?: boolean }[]
      fetchAllTencentVouchers: (
        fetchPage: (offset: number, limit: number) => Promise<{ TotalCount?: number; VoucherInfos?: unknown[] }>
      ) => Promise<{ vouchers: unknown[]; warnings: string[] }>
    }
    assert.equal(typeof mod.mapTencentVouchers, 'function')
    const mapped = mod.mapTencentVouchers(
      [
        {
          VoucherId: 'v1',
          PolicyRemark: '新客代金券',
          NominalValue: 10000000000,
          Balance: 2500000000,
          EndTime: '2027-06-30 23:59:59'
        },
        {
          VoucherId: 'v2',
          ApplicableProducts: { GoodsName: '云服务器 CVM' },
          NominalValue: 5000000000,
          Balance: 5000000000,
          EndTime: '2027-06-30 23:59:59'
        },
        {
          VoucherId: 'v3',
          NominalValue: 1000000000,
          Balance: 500000000,
          EndTime: '2025-01-01 00:00:00'
        }
      ],
      '2026-12-28'
    )
    assert.equal(mapped[0].name, '新客代金券')
    assert.equal(mapped[0].total, 100)
    assert.equal(mapped[0].remaining, 25)
    assert.equal(mapped[0].used, 75)
    assert.equal(mapped[1].name, '云服务器 CVM')
    assert.equal(mapped[1].total, 50)
    assert.equal(mapped[2].name, '腾讯云代金券 #3')
    assert.equal(mapped[2].expired, true)
    assert.equal(mapped[2].remaining, 0)

    // Pagination starts at Offset: 1, fetches subsequent pages, and warns after 10 pages
    const offsets: number[] = []
    const paged = await mod.fetchAllTencentVouchers(async (offset) => {
      offsets.push(offset)
      if (offset === 1) return { TotalCount: 101, VoucherInfos: Array.from({ length: 100 }, (_, i) => ({ VoucherId: `p1-${i}` })) }
      return { TotalCount: 101, VoucherInfos: [{ VoucherId: 'p2-0' }] }
    })
    assert.deepEqual(offsets, [1, 2])
    assert.equal(paged.vouchers.length, 101)
    assert.equal(paged.warnings.length, 0)

    const cappedOffsets: number[] = []
    const capped = await mod.fetchAllTencentVouchers(async (offset) => {
      cappedOffsets.push(offset)
      return { TotalCount: 1500, VoucherInfos: Array.from({ length: 100 }, (_, i) => ({ VoucherId: `c-${offset}-${i}` })) }
    })
    assert.equal(cappedOffsets.length, 10)
    assert.equal(cappedOffsets[0], 1)
    assert.equal(capped.vouchers.length, 1000)
    assert.ok(capped.warnings.length >= 1)
  })

  it('treats explicit zero debit/credit in Huawei monthly summary consistently across cycles (R06)', async () => {
    const mod = (await import('../src/main/cloudBilling.ts')) as unknown as {
      summarizeHuaweiMonthlyBill: (res: Record<string, unknown> | null | undefined, items?: unknown[]) => {
        gross: number
        coupon: number
        discount: number
        net: number
      }
    }
    assert.equal(typeof mod.summarizeHuaweiMonthlyBill, 'function')

    // Full credit deduction with explicit zero debit/credit (no bill_sums)
    const fullCredit = mod.summarizeHuaweiMonthlyBill({
      total_amount: 100,
      coupon_amount: 100,
      debit_amount: 0,
      credit_amount: 0
    })
    assert.equal(fullCredit.gross, 100)
    assert.equal(fullCredit.coupon, 100)
    assert.equal(fullCredit.net, 0)

    // Explicit zero net even when coupon_amount is omitted
    const explicitZeroNoCoupon = mod.summarizeHuaweiMonthlyBill({
      total_amount: 100,
      debit_amount: 0,
      credit_amount: 0
    })
    assert.equal(explicitZeroNoCoupon.net, 0)

    // Partial credit
    const partial = mod.summarizeHuaweiMonthlyBill({
      total_amount: 100,
      coupon_amount: 30,
      debit_amount: 70,
      credit_amount: 0
    })
    assert.equal(partial.gross, 100)
    assert.equal(partial.coupon, 30)
    assert.equal(partial.net, 70)

    // Missing debit/credit falls back to max(0, gross - coupon)
    const missingNet = mod.summarizeHuaweiMonthlyBill({
      total_amount: 100,
      coupon_amount: 40
    })
    assert.equal(missingNet.net, 60)

    // Different measure unit (measure_id = 3 => fen / 100)
    const inFen = mod.summarizeHuaweiMonthlyBill({
      measure_id: 3,
      total_amount: 10000,
      coupon_amount: 2500,
      debit_amount: 7500,
      credit_amount: 0
    })
    assert.equal(inFen.gross, 100)
    assert.equal(inFen.coupon, 25)
    assert.equal(inFen.net, 75)
  })

  it('fetches all Huawei offset-paginated pages (101 records crossing budget) and rejects partial totals on page 2 failure (R07)', async () => {
    const mod = (await import('../src/main/cloudBilling.ts')) as unknown as {
      fetchHuaweiOffsetPages: <T>(
        fetchPage: (offset: number, limit: number) => Promise<Record<string, unknown>>,
        extractRows: (res: Record<string, unknown>) => T[],
        opts?: { limit?: number; maxPages?: number; getKey?: (row: T) => string | undefined; label?: string }
      ) => Promise<{ firstRes: Record<string, unknown>; items: T[]; warnings: string[] }>
      summarizeHuaweiMonthlyBill: (res: Record<string, unknown> | null | undefined, items?: unknown[]) => {
        gross: number
        net: number
      }
      fetchAllTencentVouchers: (
        fetchPage: (offset: number, limit: number) => Promise<{ TotalCount?: number; VoucherInfos?: unknown[] }>
      ) => Promise<{ vouchers: unknown[]; warnings: string[] }>
    }
    const { computeBudgetStatus } = await import('../src/main/cloudSigners.ts')
    assert.equal(typeof mod.fetchHuaweiOffsetPages, 'function')

    // 1. 101 Huawei bill_sums records: page 1 has 100 items of $0.90 ($90), page 2 has 1 item of $20 => $110 > $100 budget
    const billOffsets: number[] = []
    const billRes = await mod.fetchHuaweiOffsetPages(
      async (offset, limit) => {
        billOffsets.push(offset)
        assert.equal(limit, 100)
        if (offset === 0) {
          return {
            total_count: 101,
            currency: 'USD',
            measure_id: 1,
            bill_sums: Array.from({ length: 100 }, (_, i) => ({
              cloud_service_type_name: `ECS-${i}`,
              official_amount: 0.9,
              consume_amount: 0.9,
              cash_amount: 0.9
            }))
          }
        }
        return {
          total_count: 101,
          currency: 'USD',
          measure_id: 1,
          bill_sums: [{ cloud_service_type_name: 'RDS-101', official_amount: 20, consume_amount: 20, cash_amount: 20 }]
        }
      },
      (r) => (r.bill_sums as unknown[]) || []
    )
    assert.deepEqual(billOffsets, [0, 100])
    assert.equal(billRes.items.length, 101)
    const sum = mod.summarizeHuaweiMonthlyBill(billRes.firstRes, billRes.items)
    assert.equal(Number(sum.gross.toFixed(2)), 110)
    const bStatus = computeBudgetStatus({ monthlyBudget: 100, budgetAlertPct: 80 } as never, sum.gross)
    assert.equal(bStatus?.level, 'over')

    // 2. Huawei coupons deduplicate across pages and advance offset by record count
    const couponOffsets: number[] = []
    const couponRes = await mod.fetchHuaweiOffsetPages(
      async (offset) => {
        couponOffsets.push(offset)
        if (offset === 0) {
          return {
            total_count: 101,
            user_coupons: Array.from({ length: 100 }, (_, i) => ({ coupon_id: `cp-${i}`, balance: 1 }))
          }
        }
        return {
          total_count: 101,
          user_coupons: [
            { coupon_id: 'cp-99', balance: 1 }, // overlapping duplicate
            { coupon_id: 'cp-100', balance: 5 }
          ]
        }
      },
      (r) => (r.user_coupons as { coupon_id?: string }[]) || [],
      { getKey: (c) => c.coupon_id }
    )
    assert.deepEqual(couponOffsets, [0, 100])
    assert.equal(couponRes.items.length, 101)

    // 3. Page 2 failure must reject rather than returning partial page 1 as complete (Huawei + Tencent)
    await assert.rejects(
      () =>
        mod.fetchHuaweiOffsetPages(
          async (offset) => {
            if (offset === 0) return { total_count: 150, bill_sums: Array.from({ length: 100 }, () => ({ official_amount: 1 })) }
            throw new Error('page 2 timeout')
          },
          (r) => (r.bill_sums as unknown[]) || []
        ),
      /page 2 timeout/
    )
    await assert.rejects(
      () =>
        mod.fetchAllTencentVouchers(async (offset) => {
          if (offset === 1) return { TotalCount: 150, VoucherInfos: Array.from({ length: 100 }, (_, i) => ({ VoucherId: `v-${i}` })) }
          throw new Error('tencent page 2 failed')
        }),
      /tencent page 2 failed/
    )
  })

  it('computes AWS RECORD_TYPE gross/credit/refund, multi-month credit waterfall, baselineDate, and NextPageToken cap (C3)', async () => {
    const mod = (await import('../src/main/cloudBilling.ts')) as unknown as {
      computeAwsDailyQueryStart: (acc: unknown, cal: unknown) => string
      fetchAwsCeAllPages: (
        req: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>,
        payload: Record<string, unknown>,
        maxPages?: number
      ) => Promise<unknown[]>
      buildAwsSummaryFromCeResponses: (
        acc: unknown,
        cal: unknown,
        dailyResults: unknown[],
        svcResults: unknown[]
      ) => CloudBillingSummary
    }
    assert.equal(typeof mod.buildAwsSummaryFromCeResponses, 'function')

    const cal = (signers as never as { billingCalendar: (d: Date, o: number) => Record<string, unknown> }).billingCalendar(
      new Date('2026-12-27T12:00:00Z'),
      0
    )

    // Query start: grant without baselineDate goes back 13 months (2025-11-01)
    assert.equal(
      mod.computeAwsDailyQueryStart({ creditGrants: [{ id: 'g1', name: 'Promo', totalAmount: 100 }] }, cal),
      '2025-11-01'
    )
    // Query start: grant with baselineDate uses earliest baselineDate
    assert.equal(
      mod.computeAwsDailyQueryStart(
        { creditGrants: [{ id: 'g1', name: 'Promo', totalAmount: 100, baselineDate: '2026-06-15' }] },
        cal
      ),
      '2026-06-15'
    )

    // Recorded-style CE response:
    // - Nov 10: Usage 40, Credit -40 (net 0)
    // - Dec 05: Usage 20, SavingsPlanNegation -5 (net gross 15), Credit -5, Refund -10 (net 0)
    // - Dec 10: Usage 10, Credit -10 (net 0)
    // - Dec 20: Usage 25, Credit -25 (net 0)
    const dailyResults = [
      {
        TimePeriod: { Start: '2026-11-10' },
        Groups: [
          { Keys: ['Usage'], Metrics: { UnblendedCost: { Amount: '40', Unit: 'USD' } } },
          { Keys: ['Credit'], Metrics: { UnblendedCost: { Amount: '-40', Unit: 'USD' } } }
        ]
      },
      {
        TimePeriod: { Start: '2026-12-05' },
        Groups: [
          { Keys: ['Usage'], Metrics: { UnblendedCost: { Amount: '20', Unit: 'USD' } } },
          { Keys: ['SavingsPlanNegation'], Metrics: { UnblendedCost: { Amount: '-5', Unit: 'USD' } } },
          { Keys: ['Credit'], Metrics: { UnblendedCost: { Amount: '-5', Unit: 'USD' } } },
          { Keys: ['Refund'], Metrics: { UnblendedCost: { Amount: '-10', Unit: 'USD' } } }
        ]
      },
      {
        TimePeriod: { Start: '2026-12-10' },
        Groups: [
          { Keys: ['Usage'], Metrics: { UnblendedCost: { Amount: '10', Unit: 'USD' } } },
          { Keys: ['Credit'], Metrics: { UnblendedCost: { Amount: '-10', Unit: 'USD' } } }
        ]
      },
      {
        TimePeriod: { Start: '2026-12-20' },
        Groups: [
          { Keys: ['Usage'], Metrics: { UnblendedCost: { Amount: '25', Unit: 'USD' } } },
          { Keys: ['Credit'], Metrics: { UnblendedCost: { Amount: '-25', Unit: 'USD' } } }
        ]
      }
    ]
    const svcResults = [
      {
        TimePeriod: { Start: '2026-12-01' },
        Groups: [
          { Keys: ['Amazon EC2', 'Usage'], Metrics: { UnblendedCost: { Amount: '55', Unit: 'USD' } } },
          { Keys: ['Amazon EC2', 'SavingsPlanNegation'], Metrics: { UnblendedCost: { Amount: '-5', Unit: 'USD' } } },
          { Keys: ['Amazon EC2', 'Credit'], Metrics: { UnblendedCost: { Amount: '-40', Unit: 'USD' } } },
          { Keys: ['Amazon EC2', 'Refund'], Metrics: { UnblendedCost: { Amount: '-10', Unit: 'USD' } } }
        ]
      }
    ]

    // 1. Month fully paid by credit + refund, SavingsPlanNegation netted before clamping
    const acc40plus5 = {
      id: 'aws-1',
      name: 'AWS Test',
      provider: 'aws',
      mode: 'api',
      currency: 'USD',
      awsAccessKeyId: 'AKIAEXAMPLE',
      autoRefreshMinutes: 720,
      creditGrants: [{ id: 'g1', name: 'AWS Credit', totalAmount: 100 }]
    }
    const summaryAll = mod.buildAwsSummaryFromCeResponses(acc40plus5, cal, dailyResults, svcResults)
    assert.equal(summaryAll.monthGrossCost, 50) // 15 + 10 + 25
    assert.equal(summaryAll.monthPromoDeduction, 40) // 5 + 10 + 25
    assert.equal(summaryAll.monthOtherDiscounts, 10) // Refund
    assert.equal(summaryAll.monthNetCost, 0)
    assert.equal(summaryAll.prevMonthGrossCost, 40)
    assert.equal(summaryAll.prevMonthNetCost, 0)
    // Total credits across Nov (40) + Dec (40) = 80 used, 20 remaining
    assert.equal(summaryAll.totalCreditUsed, 80)
    assert.equal(summaryAll.totalCreditRemaining, 20)
    // dailyTrend only contains dates within the 30-day window (not Nov 10)
    assert.equal(summaryAll.dailyTrend.some((d) => d.date === '2026-11-10'), false)
    assert.equal(summaryAll.byService[0].service, 'Amazon EC2')
    assert.equal(summaryAll.byService[0].gross, 50)
    assert.equal(summaryAll.byService[0].net, 0)

    // 2. Exact 40 + 5 example => 55 remaining
    const summary40and5 = mod.buildAwsSummaryFromCeResponses(acc40plus5, cal, dailyResults.slice(0, 2), svcResults)
    assert.equal(summary40and5.totalCreditUsed, 45)
    assert.equal(summary40and5.totalCreditRemaining, 55)

    // 3. Baseline in the middle of December (2026-12-15) only deducts Dec 20 (25), leaving 75
    const accMidMonth = {
      ...acc40plus5,
      creditGrants: [{ id: 'g1', name: 'Mid Dec', totalAmount: 100, baselineDate: '2026-12-15' }]
    }
    const summaryMid = mod.buildAwsSummaryFromCeResponses(accMidMonth, cal, dailyResults, svcResults)
    assert.equal(summaryMid.totalCreditUsed, 25)
    assert.equal(summaryMid.totalCreditRemaining, 75)

    // 4. NextPageToken capped at 5 pages: throws if a 6th page is still signalled
    let pageCalls = 0
    await assert.rejects(
      () =>
        mod.fetchAwsCeAllPages(async () => {
          pageCalls++
          return { ResultsByTime: [], NextPageToken: `tok-${pageCalls}` }
        }, {}),
      /分页|5 页|NextPageToken/
    )
    assert.equal(pageCalls, 5)
  })

  it('estimates Azure credit usage from baselineDate, splits >12m ranges, and follows nextLink (C3)', async () => {
    const mod = (await import('../src/main/cloudBilling.ts')) as unknown as {
      splitDateRangeMonths: (startIso: string, endIso: string, maxMonths?: number) => { from: string; to: string }[]
      fetchAzurePagedQuery: (
        runPage: (url: string, body?: Record<string, unknown>) => Promise<Record<string, unknown>>,
        firstUrl: string,
        payload: Record<string, unknown>
      ) => Promise<{ columns: { name: string }[]; rows: unknown[][] }>
      buildAzureSummaryFromRows: (
        acc: unknown,
        cal: unknown,
        dailyColumns: { name: string }[],
        dailyRows: unknown[][],
        svcColumns: { name: string }[],
        svcRows: unknown[][]
      ) => CloudBillingSummary
    }
    assert.equal(typeof mod.splitDateRangeMonths, 'function')

    // Split > 12-month period into <= 12-month chunks
    const chunks = mod.splitDateRangeMonths('2025-06-15', '2026-12-27', 12)
    assert.equal(chunks.length, 2)
    assert.deepEqual(chunks[0], { from: '2025-06-15', to: '2026-06-14' })
    assert.deepEqual(chunks[1], { from: '2026-06-15', to: '2026-12-27' })

    // Follow nextLink across pages
    const urls: string[] = []
    const paged = await mod.fetchAzurePagedQuery(
      async (url) => {
        urls.push(url)
        if (urls.length === 1) {
          return {
            properties: {
              columns: [{ name: 'PreTaxCost' }, { name: 'UsageDate' }],
              rows: [[10, 20261201]],
              nextLink: 'https://management.azure.com/next-page-2'
            }
          }
        }
        return {
          properties: {
            columns: [{ name: 'PreTaxCost' }, { name: 'UsageDate' }],
            rows: [[15, 20261202]]
          }
        }
      },
      'https://management.azure.com/query',
      {}
    )
    assert.deepEqual(urls, ['https://management.azure.com/query', 'https://management.azure.com/next-page-2'])
    assert.equal(paged.rows.length, 2)

    // Azure credit deduction with vs without baselineDate
    const cal = (signers as never as { billingCalendar: (d: Date, o: number) => Record<string, unknown> }).billingCalendar(
      new Date('2026-12-27T12:00:00Z'),
      0
    )
    const dailyCols = [{ name: 'PreTaxCost' }, { name: 'UsageDate' }, { name: 'Currency' }]
    const dailyRows = [
      [30, 20261110, 'USD'],
      [40, 20261120, 'USD'],
      [5, 20261205, 'USD']
    ]
    const accAzure = {
      id: 'az-1',
      name: 'Azure Test',
      provider: 'azure',
      mode: 'api',
      currency: 'USD',
      azureSubscriptionId: '00000000-0000-0000-0000-000000000000',
      autoRefreshMinutes: 360,
      creditGrants: [
        { id: 'g-base', name: 'Student Credit', totalAmount: 100, baselineDate: '2026-11-15' },
        { id: 'g-nobase', name: 'Unanchored Credit', totalAmount: 50 }
      ]
    }
    const azSum = mod.buildAzureSummaryFromRows(accAzure, cal, dailyCols, dailyRows, [], [])
    const gBase = azSum.grantsBreakdown.find((g) => g.id === 'g-base')!
    const gNoBase = azSum.grantsBreakdown.find((g) => g.id === 'g-nobase')!
    assert.equal(gBase.used, 45) // 40 (Nov 20) + 5 (Dec 05); Nov 10 ignored
    assert.equal(gBase.remaining, 55)
    assert.equal(gNoBase.used, 0) // no baselineDate -> no deduction
    assert.equal(gNoBase.remaining, 50)
    assert.ok(azSum.warnings.some((w) => w.includes('估算')))
    assert.ok(azSum.warnings.some((w) => w.includes('校准起始日')))
    // dailyTrend stays capped to 30-day window
    assert.equal(azSum.dailyTrend.some((d) => d.date === '2026-11-10'), false)
  })

  it('starts Azure daily query at earlier of prevMonthStart and thirtyDaysAgo so previous month is complete (F1)', async () => {
    const mod = (await import('../src/main/cloudBilling.ts')) as unknown as {
      computeAzureDailyQueryStart: (cal: unknown, grants?: unknown[]) => string
    }
    const signers = (await import('../src/main/cloudSigners.ts')) as unknown as {
      billingCalendar: (d: Date, o: number) => { prevMonthStart: string; thirtyDaysAgo: string; today: string }
    }
    // On Dec 28, thirtyDaysAgo is 2026-11-29 while prevMonthStart is 2026-11-01
    const dec28 = signers.billingCalendar(new Date('2026-12-28T12:00:00Z'), 0)
    assert.equal(dec28.thirtyDaysAgo, '2026-11-29')
    assert.equal(dec28.prevMonthStart, '2026-11-01')
    assert.equal(mod.computeAzureDailyQueryStart(dec28, []), '2026-11-01')

    // Earlier baselineDate still extends the range
    assert.equal(
      mod.computeAzureDailyQueryStart(dec28, [{ id: 'g1', name: 'G', totalAmount: 100, baselineDate: '2026-08-15' }]),
      '2026-08-15'
    )

    // On March 1 (non-leap year), thirtyDaysAgo is 2026-01-31 which is earlier than prevMonthStart 2026-02-01
    const mar1 = signers.billingCalendar(new Date('2026-03-01T12:00:00Z'), 0)
    assert.equal(mod.computeAzureDailyQueryStart(mar1, []), mar1.thirtyDaysAgo)
  })

  it('rejects empty later pages for Huawei bills and warns for Huawei coupons and Tencent vouchers when total says more exist (F2)', async () => {
    const mod = (await import('../src/main/cloudBilling.ts')) as unknown as {
      fetchHuaweiOffsetPages: <T>(
        fetchPage: (offset: number, limit: number) => Promise<Record<string, unknown>>,
        extractRows: (res: Record<string, unknown>) => T[],
        opts?: { limit?: number; maxPages?: number; getKey?: (r: T) => string | undefined; throwOnTruncated?: boolean; label?: string }
      ) => Promise<{ firstRes: Record<string, unknown>; items: T[]; warnings: string[] }>
      fetchAllTencentVouchers: (
        fetchPage: (offset: number, limit: number) => Promise<{ TotalCount?: number; VoucherInfos?: unknown[] }>
      ) => Promise<{ vouchers: unknown[]; warnings: string[] }>
    }

    // Huawei bills (throwOnTruncated: true): 100 of 101 then empty page => throws
    const make100 = () => Array.from({ length: 100 }, (_, i) => ({ id: `r-${i}` }))
    await assert.rejects(
      () =>
        mod.fetchHuaweiOffsetPages(
          async (offset) => (offset === 0 ? { total_count: 101, bill_sums: make100() } : { total_count: 101, bill_sums: [] }),
          (r) => (r.bill_sums as { id: string }[]) || [],
          { limit: 100, throwOnTruncated: true, label: '华为云本月账单汇总' }
        ),
      /100\/101/
    )

    // Huawei coupons (throwOnTruncated: false): 100 of 150 then empty page => returns partial with warning
    const hwCoupons = await mod.fetchHuaweiOffsetPages(
      async (offset) => (offset === 0 ? { total_count: 150, user_coupons: make100() } : { total_count: 150, user_coupons: [] }),
      (r) => (r.user_coupons as { id: string }[]) || [],
      { limit: 100, label: '华为云优惠券' }
    )
    assert.equal(hwCoupons.items.length, 100)
    assert.ok(hwCoupons.warnings.some((w) => w.includes('100/150')))

    // Tencent vouchers: 100 of 150 then empty page => returns partial with warning
    const tcVouchers = await mod.fetchAllTencentVouchers(async (offset) =>
      offset === 1
        ? { TotalCount: 150, VoucherInfos: Array.from({ length: 100 }, (_, i) => ({ VoucherId: `v-${i}` })) }
        : { TotalCount: 150, VoucherInfos: [] }
    )
    assert.equal(tcVouchers.vouchers.length, 100)
    assert.ok(tcVouchers.warnings.some((w) => w.includes('100/150')))
  })

  it('rejects Azure nextLink pointing outside https://management.azure.com without sending the token (F3)', async () => {
    const mod = (await import('../src/main/cloudBilling.ts')) as unknown as {
      fetchAzurePagedQuery: (
        runPage: (url: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>>,
        firstUrl: string,
        payload: Record<string, unknown>,
        maxPages?: number
      ) => Promise<{ columns: { name: string }[]; rows: unknown[][] }>
    }

    const badLinks = [
      'https://evil.example/steal-token',
      'http://management.azure.com/downgraded',
      'https://management.azure.com.evil.com/spoof',
      'https://management.azure.com:8443/alt-port',
      'not-a-valid-url'
    ]
    for (const bad of badLinks) {
      const visited: string[] = []
      await assert.rejects(
        () =>
          mod.fetchAzurePagedQuery(
            async (url) => {
              visited.push(url)
              return {
                properties: {
                  columns: [{ name: 'PreTaxCost' }],
                  rows: [[1]],
                  nextLink: bad
                }
              }
            },
            'https://management.azure.com/query',
            {}
          ),
        /nextLink/
      )
      assert.deepEqual(visited, ['https://management.azure.com/query'], `must never request untrusted nextLink: ${bad}`)
    }
  })

  it('schedules a refresh within a minute when saving offline with stale data (F4)', async () => {
    const mod = (await import('../src/main/cloudBilling.ts')) as unknown as {
      computeInitialRefreshDelayMs: (
        acc: unknown,
        summary: unknown,
        nowMs?: number,
        staleDelayMs?: number
      ) => number | null
    }

    const nowMs = Date.now()
    const now = new Date(nowMs)
    const currentYm = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`
    const awsAcc = {
      id: 'f4-aws-stale',
      name: 'AWS Prod',
      provider: 'aws',
      mode: 'api',
      currency: 'USD',
      autoRefreshMinutes: 720, // 12h
      creditGrants: [],
      awsAccessKeyId: 'AKIAEXAMPLE',
      awsSecretAccessKey: 'secret-example'
    }
    const staleSummary = {
      accountId: awsAcc.id,
      accountName: awsAcc.name,
      provider: 'aws',
      fetchedAt: nowMs - 13 * 3600_000, // 13h old (> 12h interval)
      mode: 'bigquery',
      currency: 'USD',
      invoiceMonth: currentYm,
      account: null,
      accounts: [],
      cashBalance: null,
      monthGrossCost: 10,
      monthPromoDeduction: 0,
      monthOtherDiscounts: 0,
      monthNetCost: 10,
      prevMonthGrossCost: 0,
      prevMonthNetCost: 0,
      totalCreditGranted: 0,
      totalCreditUsed: 0,
      totalCreditRemaining: 0,
      earliestExpiry: null,
      dailyBurnRate7d: 1,
      estimatedRunwayDays: null,
      grantsBreakdown: [],
      discoveredCredits: [],
      dailyTrend: [],
      byService: [],
      byProject: [],
      topSkus: [],
      warnings: []
    }

    // With staleDelayMs = 60_000, stale data schedules within 60s instead of waiting a full 12h
    const staleDelay = mod.computeInitialRefreshDelayMs(awsAcc, staleSummary, nowMs, 60_000)
    assert.ok(staleDelay !== null && staleDelay <= 60_000, `expected <= 60_000 ms, got ${staleDelay}`)

    // Previous month data also schedules within 60s even if fetched recently
    const prevMonthDelay = mod.computeInitialRefreshDelayMs(
      awsAcc,
      { ...staleSummary, fetchedAt: nowMs - 30 * 60_000, invoiceMonth: '202001' },
      nowMs,
      60_000
    )
    assert.ok(prevMonthDelay !== null && prevMonthDelay <= 60_000, `expected <= 60_000 ms, got ${prevMonthDelay}`)

    // Fresh data in current month still schedules at interval - age (10h)
    const freshDelay = mod.computeInitialRefreshDelayMs(
      awsAcc,
      { ...staleSummary, fetchedAt: nowMs - 2 * 3600_000 },
      nowMs,
      60_000
    )
    assert.equal(freshDelay, 10 * 3600_000)

    // Offline rename on stale account schedules a short one-shot timeout (not a full 12h interval)
    store.load()
    try {
      store.commitCloudBillingAccount(awsAcc as never, staleSummary as never)
      const saved = await cloudBillingManager.saveAccount({
        ...awsAcc,
        name: 'AWS Prod Renamed',
        awsSecretAccessKey: undefined
      } as never)
      assert.equal(saved.refreshed, false)
      const timers = (cloudBillingManager as unknown as { timers: Map<string, { timeout?: unknown; interval?: unknown }> }).timers
      const handle = timers.get(awsAcc.id)
      assert.ok(handle?.timeout, 'stale offline save must schedule a short one-shot timeout before the repeating interval')
      assert.equal(handle?.interval, undefined)
    } finally {
      cloudBillingManager.deleteAccount(awsAcc.id)
    }
  })

  it('allows offline rename without fetching, still fetches on secret change, and skips fresh startup refreshes (D5)', async () => {
    const mod = (await import('../src/main/cloudBilling.ts')) as unknown as {
      shouldRefreshBillingOnInit: (acc: unknown, summary: unknown, nowMs?: number) => boolean
      computeInitialRefreshDelayMs: (acc: unknown, summary: unknown, nowMs?: number) => number | null
    }
    assert.equal(typeof mod.shouldRefreshBillingOnInit, 'function')

    const accId = 'd5-offline-custom'
    const baseAcc = {
      id: accId,
      name: 'Old Name',
      provider: 'custom',
      mode: 'api',
      currency: 'USD',
      monthlyBudget: 100,
      budgetAlertPct: 80,
      autoRefreshMinutes: 720,
      creditGrants: [],
      customFetchMode: 'api',
      customApiUrl: 'http://127.0.0.1:9/unreachable',
      customAuthType: 'bearer',
      customApiSecret: 'secret-1',
      customFieldMap: { monthGrossPath: 'gross' }
    }
    const fixedFetchedAt = Date.now() - 2 * 3600_000 // 2h ago (fresh for 12h interval)
    const now = new Date()
    const currentYm = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`
    const cachedSummary = {
      accountId: accId,
      accountName: 'Old Name',
      provider: 'custom',
      fetchedAt: fixedFetchedAt,
      mode: 'bigquery',
      currency: 'USD',
      invoiceMonth: currentYm,
      account: { name: 'custom/Old Name', displayName: 'Old Name', open: true, billingAccountId: 'custom' },
      accounts: [],
      cashBalance: null,
      monthGrossCost: 90,
      monthPromoDeduction: 0,
      monthOtherDiscounts: 0,
      monthNetCost: 90,
      prevMonthGrossCost: 0,
      prevMonthNetCost: 0,
      totalCreditGranted: 0,
      totalCreditUsed: 0,
      totalCreditRemaining: 0,
      earliestExpiry: null,
      dailyBurnRate7d: 3,
      estimatedRunwayDays: null,
      grantsBreakdown: [],
      discoveredCredits: [],
      dailyTrend: [],
      byService: [],
      byProject: [],
      topSkus: [],
      warnings: []
    }

    try {
      store.commitCloudBillingAccount(baseAcc as never, cachedSummary as never)

      // 1. Offline rename + budget change succeeds without network, keeps fetchedAt, updates name & budgetStatus, returns refreshed: false
      const saved = (await cloudBillingManager.saveAccount({
        ...baseAcc,
        name: 'Renamed Offline',
        monthlyBudget: 80,
        customApiSecret: undefined // omitted on edit -> preserved by merge
      } as never)) as unknown as { account: { name: string }; summary: CloudBillingSummary | null; refreshed: boolean }
      assert.equal(saved.refreshed, false)
      assert.equal(saved.account.name, 'Renamed Offline')
      assert.equal(saved.summary?.accountName, 'Renamed Offline')
      assert.equal(saved.summary?.fetchedAt, fixedFetchedAt)
      assert.equal(saved.summary?.budgetStatus?.level, 'over') // 90 / 80 > 100%

      // 2. Changing secret, currency, or creditGrants with unreachable provider MUST still fetch and fail without saving
      await assert.rejects(() =>
        cloudBillingManager.saveAccount({
          ...baseAcc,
          name: 'Should Not Save',
          customApiSecret: 'secret-2-changed'
        } as never)
      )
      await assert.rejects(() =>
        cloudBillingManager.saveAccount({
          ...baseAcc,
          name: 'Should Not Save Currency',
          currency: 'EUR',
          customApiSecret: undefined
        } as never)
      )
      await assert.rejects(() =>
        cloudBillingManager.saveAccount({
          ...baseAcc,
          name: 'Should Not Save Grant',
          creditGrants: [{ id: 'g1', name: 'New Grant', totalAmount: 50 }],
          customApiSecret: undefined
        } as never)
      )
      assert.equal(store.getCloudBillingAccount(accId)?.name, 'Renamed Offline')
      assert.equal(store.getCloudBillingAccount(accId)?.customApiSecret, 'secret-1')
      assert.equal(store.getCloudBillingAccount(accId)?.currency, 'USD')
      assert.equal(store.getCloudBillingAccount(accId)?.creditGrants.length, 0)

      // 3. Startup check: fresh summary (< 12h) in current month => no fetch; initial timer delay is interval - age (~10h)
      const nowMs = fixedFetchedAt + 2 * 3600_000
      assert.equal(mod.shouldRefreshBillingOnInit(baseAcc, cachedSummary, nowMs), false)
      const delay = mod.computeInitialRefreshDelayMs(baseAcc, cachedSummary, nowMs)
      assert.equal(delay, 10 * 3600_000)

      // Stale summary (>= 12h) => fetch on init
      assert.equal(mod.shouldRefreshBillingOnInit(baseAcc, cachedSummary, fixedFetchedAt + 13 * 3600_000), true)

      // Previous month summary => fetch on init even if < 12h old
      assert.equal(
        mod.shouldRefreshBillingOnInit(baseAcc, { ...cachedSummary, invoiceMonth: '202001' }, nowMs),
        true
      )

      // Manual-only (autoRefreshMinutes: 0): fetch only if no summary exists
      const manualAcc = { ...baseAcc, autoRefreshMinutes: 0 }
      assert.equal(mod.shouldRefreshBillingOnInit(manualAcc, cachedSummary, fixedFetchedAt + 48 * 3600_000), false)
      assert.equal(mod.shouldRefreshBillingOnInit(manualAcc, undefined, nowMs), true)
      assert.equal(mod.computeInitialRefreshDelayMs(manualAcc, cachedSummary, nowMs), null)

      // Calling init() with fresh summary triggers zero network calls (would reject if it tried)
      let refreshCalled = false
      const origRefresh = cloudBillingManager.refreshAccount.bind(cloudBillingManager)
      ;(cloudBillingManager as unknown as { refreshAccount: (id: string) => Promise<unknown> }).refreshAccount = async (
        id: string
      ) => {
        if (id === accId) refreshCalled = true
        return origRefresh(id)
      }
      try {
        cloudBillingManager.init()
        assert.equal(refreshCalled, false)
      } finally {
        ;(cloudBillingManager as unknown as { refreshAccount: typeof origRefresh }).refreshAccount = origRefresh
      }
    } finally {
      cloudBillingManager.deleteAccount(accId)
    }
  })
})

describe('vm and service alerts', () => {
  it('skips hidden services when evaluating service-down alerts (B2)', async () => {
    const sent: { key: string }[] = []
    const onNotify = (ev: { key: string }): void => {
      sent.push(ev)
    }
    notificationHub.setConfigProvider(() => ({ enabled: true, defaultCooldownMs: 1 }))
    notificationHub.clearCooldown()
    notificationHub.on('notify', onNotify)
    const prevRules = store.settings.vmAlertRules
    store.settings.vmAlertRules = {
      enabled: true,
      cpuThreshold: 90,
      memThreshold: 90,
      diskThreshold: 90,
      alertOnOffline: false,
      alertOnServiceDown: true
    }
    try {
      manager.saveVm(
        vm({
          id: 'b2-vm',
          name: 'b2-vm',
          kind: 'ssh',
          serviceOverrides: { 'docker:hidden-svc': { hidden: true } }
        })
      )
      const rt = manager.rt('b2-vm') as unknown as {
        stop: () => void
        stopped: boolean
        agent: { get: () => Promise<unknown>; destroy: () => void } | null
        pollServices: (now?: number) => Promise<void>
      }
      rt.stop()
      rt.stopped = false
      rt.agent = {
        destroy: () => {},
        get: async () => ({
          services: [
            { id: 'docker:hidden-svc', name: 'hidden-svc', display_name: 'Hidden', health: 'down', status: 'stopped' },
            { id: 'docker:visible-svc', name: 'visible-svc', display_name: 'Visible', health: 'down', status: 'stopped' }
          ]
        })
      }
      await rt.pollServices(100_000)
      await rt.pollServices(120_000)
      assert.deepEqual(
        sent.map((s) => s.key),
        ['svc:b2-vm:docker:visible-svc:down']
      )
    } finally {
      notificationHub.off('notify', onNotify)
      store.settings.vmAlertRules = prevRules
      manager.deleteVm('b2-vm')
    }
  })

  it('requires sustained duration for CPU/memory (60s) and service-down (20s) and resets on recovery/disconnect (B3)', async () => {
    const sent: { key: string }[] = []
    const onNotify = (ev: { key: string }): void => {
      sent.push(ev)
    }
    notificationHub.setConfigProvider(() => ({ enabled: true, defaultCooldownMs: 1 }))
    notificationHub.clearCooldown()
    notificationHub.on('notify', onNotify)
    const prevRules = store.settings.vmAlertRules
    store.settings.vmAlertRules = {
      enabled: true,
      cpuThreshold: 90,
      memThreshold: 90,
      diskThreshold: 90,
      alertOnOffline: false,
      alertOnServiceDown: true
    }
    try {
      manager.saveVm(vm({ id: 'b3-vm', name: 'b3-vm', kind: 'ssh' }))
      const rt = manager.rt('b3-vm') as unknown as {
        stop: () => void
        stopped: boolean
        agent: { get: (path: string) => Promise<unknown>; destroy: () => void } | null
        pollMetrics: (now?: number) => Promise<void>
        pollServices: (now?: number) => Promise<void>
      }
      rt.stop()
      rt.stopped = false

      let cpuPct = 95
      let memPct = 95
      let svcHealth = 'down'
      let mockTs = 0
      const mockAgent = {
        destroy: () => {},
        get: async (path: string) => {
          if (path.includes('metrics')) {
            return { ts: ++mockTs, cpu: { percent: cpuPct }, mem: { percent: memPct }, disks: [], net: { rx_bps: 0, tx_bps: 0 }, disk_io: { read_bps: 0, write_bps: 0 }, load: [0, 0, 0] }
          }
          return {
            services: [{ id: 'docker:api', name: 'api', display_name: 'API', health: svcHealth, status: 'running' }]
          }
        }
      }
      rt.agent = mockAgent

      // Brief CPU/mem spike + recovery resets the 60s timer
      await rt.pollMetrics(10_000)
      await rt.pollMetrics(40_000)
      assert.equal(sent.length, 0)
      cpuPct = 20
      memPct = 20
      await rt.pollMetrics(45_000) // recovered -> clears start times
      cpuPct = 96
      memPct = 96
      await rt.pollMetrics(50_000) // fresh start at 50_000
      await rt.pollMetrics(109_000) // 59s -> still not sustained
      assert.equal(sent.length, 0)
      await rt.pollMetrics(110_000) // 60s -> triggers both CPU and memory alerts
      assert.deepEqual(
        sent.map((s) => s.key).sort(),
        ['vm:b3-vm:cpu-high', 'vm:b3-vm:mem-high']
      )

      // Service down must persist 20s and resets on disconnect (stop)
      sent.length = 0
      await rt.pollServices(200_000)
      await rt.pollServices(219_000)
      assert.equal(sent.length, 0)
      rt.stop() // disconnect clears timers
      rt.stopped = false
      rt.agent = mockAgent
      await rt.pollServices(225_000) // fresh start after disconnect
      await rt.pollServices(244_000) // only 19s since reconnect
      assert.equal(sent.length, 0)
      await rt.pollServices(245_000) // 20s sustained -> fires
      assert.deepEqual(
        sent.map((s) => s.key),
        ['svc:b3-vm:docker:api:down']
      )
    } finally {
      notificationHub.off('notify', onNotify)
      store.settings.vmAlertRules = prevRules
      manager.deleteVm('b3-vm')
    }
  })
})

describe('ssh auth failure handling (B5)', () => {
  it('tries a wrong password only once per connection and stops retrying', async () => {
    const hostKey = ssh2.utils.generateKeyPairSync('ed25519')
    const methodsAttempted: string[] = []
    const sshd = new ssh2.Server({ hostKeys: [hostKey.private] }, (c) => {
      c.on('error', () => {})
      c.on('authentication', (ctx) => {
        methodsAttempted.push(ctx.method)
        ctx.reject(['password', 'keyboard-interactive'])
      })
    })
    await new Promise<void>((r) => sshd.listen(0, '127.0.0.1', () => r()))
    const sshPort = (sshd.address() as net.AddressInfo).port
    store.settings.proxy = { type: 'none', host: '', port: 0 }
    try {
      manager.saveVm(
        vm({
          id: 'b5-pwd',
          name: 'b5-pwd',
          kind: 'ssh',
          host: '127.0.0.1',
          port: sshPort,
          authType: 'password',
          password: 'wrong-password'
        })
      )
      const rt = manager.rt('b5-pwd') as unknown as { status: { state: string; message?: string }; retry: unknown }
      const deadline = Date.now() + 5000
      while (Date.now() < deadline && rt.status.state !== 'error') await sleep(50)
      assert.equal(rt.status.state, 'error')
      assert.match(rt.status.message || '', /停止自动重连/)
      assert.equal(rt.retry, null, 'password auth failure must not schedule reconnect')
      const pwdAttempts = methodsAttempted.filter((m) => m === 'password' || m === 'keyboard-interactive')
      assert.deepEqual(pwdAttempts, ['password'], 'wrong password must be attempted only once')
    } finally {
      manager.deleteVm('b5-pwd')
      sshd.close()
    }
  })

  it('retries key auth at most 5 times before stopping', async () => {
    const hostKey = ssh2.utils.generateKeyPairSync('ed25519')
    const clientKey = ssh2.utils.generateKeyPairSync('ed25519')
    const keyPath = join(dir, 'b5-test-key')
    writeFileSync(keyPath, clientKey.private)
    const sshd = new ssh2.Server({ hostKeys: [hostKey.private] }, (c) => {
      c.on('error', () => {})
      c.on('authentication', (ctx) => {
        ctx.reject(['publickey'])
      })
    })
    await new Promise<void>((r) => sshd.listen(0, '127.0.0.1', () => r()))
    const sshPort = (sshd.address() as net.AddressInfo).port
    store.settings.proxy = { type: 'none', host: '', port: 0 }
    try {
      manager.saveVm(
        vm({
          id: 'b5-key',
          name: 'b5-key',
          kind: 'ssh',
          host: '127.0.0.1',
          port: sshPort,
          authType: 'key',
          privateKeyPath: keyPath,
          password: undefined
        })
      )
      const rt = manager.rt('b5-key') as unknown as {
        status: { state: string; message?: string }
        retry: NodeJS.Timeout | null
        connect: () => Promise<void>
      }
      // Wait for initial failure (retry 1/5 scheduled)
      const waitErr = async (): Promise<void> => {
        const deadline = Date.now() + 5000
        while (Date.now() < deadline && rt.status.state !== 'error') await sleep(30)
      }
      await waitErr()
      assert.ok(rt.retry !== null, 'first key auth failure should schedule retry 1/5')
      assert.match(rt.status.message || '', /1\/5/)

      // Trigger the remaining 5 retries immediately via connect()
      for (let i = 2; i <= 5; i++) {
        await rt.connect()
        assert.ok(rt.retry !== null, `key auth failure ${i}/5 should still schedule retry`)
        assert.match(rt.status.message || '', new RegExp(`${i}/5`))
      }
      await rt.connect()
      assert.equal(rt.retry, null, 'after 5 retries, key auth must stop retrying')
      assert.match(rt.status.message || '', /停止自动重连/)
    } finally {
      manager.deleteVm('b5-key')
      sshd.close()
    }
  })
})

describe('round 2 monitoring fixes', () => {
  it('clears info and services and emits reset only when host, port, or kind changes (R04)', async () => {
    store.load()
    const resets: string[] = []
    const onReset = (id: string): void => {
      resets.push(id)
    }
    manager.on('reset', onReset)
    try {
      manager.saveVm(vm({ id: 'r04-vm', name: 'VM A', kind: 'demo', host: '10.0.0.1', port: 22 }))
      const rt = manager.rt('r04-vm')
      // Wait for demo VM to populate info and services
      const deadline = Date.now() + 3000
      while (Date.now() < deadline && (!rt.info || rt.services.length === 0)) await sleep(40)
      assert.ok(rt.info, 'demo VM should populate info')
      assert.ok(rt.services.length > 0, 'demo VM should populate services')
      const oldSvcId = rt.services[0].id

      // Reconnecting to the same host must NOT reset or emit reset
      manager.reconnect('r04-vm')
      assert.equal(resets.length, 0)
      assert.ok(rt.info, 'normal reconnect must keep info')
      assert.ok(rt.services.length > 0, 'normal reconnect must keep services')

      // Changing only name must NOT reset
      manager.saveVm(vm({ id: 'r04-vm', name: 'VM A Renamed', kind: 'demo', host: '10.0.0.1', port: 22 }))
      assert.equal(resets.length, 0)

      // Changing kind/host to an unreachable SSH host MUST clear info & services, emit reset, and refuse opening old service
      store.settings.proxy = { type: 'none', host: '', port: 0 }
      manager.saveVm(vm({ id: 'r04-vm', name: 'VM B', kind: 'ssh', host: '127.0.0.1', port: 9 }))
      assert.deepEqual(resets, ['r04-vm'])
      assert.equal(rt.info, null)
      assert.deepEqual(rt.services, [])
      assert.equal(manager.infos()['r04-vm'], undefined)
      assert.deepEqual(manager.servicesAll()['r04-vm'], [])
      await assert.rejects(() => manager.openService('r04-vm', oldSvcId), /服务不存在/)

      // Changing port on SSH host also resets
      resets.length = 0
      manager.saveVm(vm({ id: 'r04-vm', name: 'VM B', kind: 'ssh', host: '127.0.0.1', port: 2222 }))
      assert.deepEqual(resets, ['r04-vm'])
    } finally {
      manager.off('reset', onReset)
      manager.deleteVm('r04-vm')
    }
  })

  it('keeps metrics fast (< 1.5s) while two 4s actions run sequentially without starving sockets (D3)', async () => {
    const { AgentClient } = await import('../src/main/agent.ts')
    let inFlightActions = 0
    let maxConcurrentActions = 0
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url?.includes('/action')) {
        inFlightActions++
        maxConcurrentActions = Math.max(maxConcurrentActions, inFlightActions)
        setTimeout(() => {
          inFlightActions--
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, output: 'done' }))
        }, 4000)
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ts: 123, cpu: { percent: 10 } }))
    })
    await listen(server)
    store.load()
    const client = new AgentClient(port(server), 'tok')
    try {
      // 1. Direct AgentClient check: two 4s POSTs must NOT block GET /api/v1/metrics
      const p1 = client.post('/api/v1/services/a/action', { action: 'restart' }, 10000)
      const p2 = client.post('/api/v1/services/b/action', { action: 'restart' }, 10000)
      await sleep(100)
      const t0 = Date.now()
      const m = await client.get<{ ts: number }>('/api/v1/metrics', 1500)
      const elapsed = Date.now() - t0
      assert.equal(m.ts, 123)
      assert.ok(elapsed < 1500, `metrics took ${elapsed}ms while actions ran`)
      assert.equal(maxConcurrentActions, 1, 'POST action agent must keep maxSockets = 1')

      // 2. VmManager.action serialization check (using a fast stub agent on a runtime)
      manager.saveVm(vm({ id: 'd3-vm', name: 'd3-vm', kind: 'ssh', host: '127.0.0.1', port: 9 }))
      const rt = manager.rt('d3-vm') as unknown as { stop: () => void; agent: unknown }
      rt.stop()
      const order: string[] = []
      let activeMgrActions = 0
      let maxMgrActions = 0
      rt.agent = {
        destroy: () => {},
        post: async (path: string) => {
          activeMgrActions++
          maxMgrActions = Math.max(maxMgrActions, activeMgrActions)
          order.push('start:' + path)
          await sleep(60)
          order.push('end:' + path)
          activeMgrActions--
          return { ok: true, output: '' }
        }
      }
      await Promise.all([
        manager.action('d3-vm', 'svc1', 'restart'),
        manager.action('d3-vm', 'svc2', 'stop')
      ])
      assert.equal(maxMgrActions, 1, 'VmManager.action must run actions for one VM sequentially')
      assert.deepEqual(order, [
        'start:/api/v1/services/svc1/action',
        'end:/api/v1/services/svc1/action',
        'start:/api/v1/services/svc2/action',
        'end:/api/v1/services/svc2/action'
      ])
      manager.deleteVm('d3-vm')

      client.destroy()
      await Promise.allSettled([p1, p2])
    } finally {
      client.destroy()
      server.close()
    }
  })

  it('clears exact outage cooldown after 5m continuous recovery but suppresses flapping (D4)', async () => {
    store.load()
    const prevRules = store.settings.vmAlertRules
    store.settings.vmAlertRules = {
      enabled: true,
      cpuThreshold: 90,
      memThreshold: 90,
      diskThreshold: 90,
      alertOnOffline: true,
      alertOnServiceDown: true,
      cooldownMinutes: 30
    }
    notificationHub.setConfigProvider(() => ({ enabled: true, defaultCooldownMs: 30 * 60_000 }))
    notificationHub.clearCooldown()
    const sent: { key: string }[] = []
    const onNotify = (ev: { key: string }): void => {
      sent.push(ev)
    }
    notificationHub.on('notify', onNotify)
    try {
      manager.saveVm(vm({ id: 'd4-vm', name: 'd4-vm', kind: 'ssh', host: '127.0.0.1', port: 9 }))
      const rt = manager.rt('d4-vm') as unknown as {
        stop: () => void
        stopped: boolean
        agent: unknown
        setStatus: (state: string, msg?: string, now?: number) => void
        pollMetrics: (now?: number) => Promise<void>
        pollServices: (now?: number) => Promise<void>
      }
      rt.stop()
      rt.stopped = false

      let svcHealth = 'down'
      rt.agent = {
        destroy: () => {},
        get: async (path: string) => {
          if (path.includes('metrics')) {
            return { ts: Date.now(), cpu: { percent: 10 }, mem: { percent: 10 }, disks: [], net: { rx_bps: 0, tx_bps: 0 }, disk_io: { read_bps: 0, write_bps: 0 }, load: [0, 0, 0] }
          }
          return {
            services: [{ id: 'docker:web', name: 'web', display_name: 'Web', health: svcHealth, status: 'running' }]
          }
        }
      }

      // 1. Service down -> 6m healthy -> down again => 2 notifications
      const t0 = 1_000_000
      await rt.pollServices(t0)
      await rt.pollServices(t0 + 25_000) // down #1 notifies
      assert.equal(sent.filter((s) => s.key === 'svc:d4-vm:docker:web:down').length, 1)

      svcHealth = 'healthy'
      await rt.pollServices(t0 + 30_000) // recovery starts
      await rt.pollServices(t0 + 30_000 + 6 * 60_000) // 6m continuous healthy -> cooldown cleared

      svcHealth = 'down'
      await rt.pollServices(t0 + 400_000)
      await rt.pollServices(t0 + 425_000) // down #2 notifies!
      assert.equal(sent.filter((s) => s.key === 'svc:d4-vm:docker:web:down').length, 2)

      // 2. Service flapping every 1 minute => still only 1 additional notification (total stays 2)
      svcHealth = 'healthy'
      await rt.pollServices(t0 + 430_000)
      await rt.pollServices(t0 + 480_000) // only 50s healthy (< 5m)
      svcHealth = 'down'
      await rt.pollServices(t0 + 490_000)
      await rt.pollServices(t0 + 515_000) // within 30m cooldown, not cleared
      assert.equal(sent.filter((s) => s.key === 'svc:d4-vm:docker:web:down').length, 2)

      // 3. VM offline -> 6m connected -> offline again => 2 notifications; 1m flapping => still 2
      rt.setStatus('connected', undefined, t0)
      rt.setStatus('error', 'lost 1', t0 + 10_000) // offline #1
      assert.equal(sent.filter((s) => s.key === 'vm:d4-vm:offline').length, 1)

      rt.setStatus('connected', undefined, t0 + 20_000)
      await rt.pollMetrics(t0 + 20_000 + 6 * 60_000) // 6m connected -> clears vm:d4-vm:offline
      rt.setStatus('error', 'lost 2', t0 + 400_000) // offline #2
      assert.equal(sent.filter((s) => s.key === 'vm:d4-vm:offline').length, 2)

      // Flapping every 1m: connected 60s then error again -> suppressed
      rt.setStatus('connected', undefined, t0 + 410_000)
      await rt.pollMetrics(t0 + 470_000) // only 60s connected
      rt.setStatus('error', 'lost 3', t0 + 475_000)
      assert.equal(sent.filter((s) => s.key === 'vm:d4-vm:offline').length, 2)
    } finally {
      notificationHub.off('notify', onNotify)
      store.settings.vmAlertRules = prevRules
      manager.deleteVm('d4-vm')
    }
  })

  it('ignores duplicate metric ts samples for alerts, clears timers on stall, and alerts when ts advances (R05)', async () => {
    store.load()
    const prevRules = store.settings.vmAlertRules
    store.settings.vmAlertRules = {
      enabled: true,
      cpuThreshold: 90,
      memThreshold: 90,
      diskThreshold: 90,
      alertOnOffline: false,
      alertOnServiceDown: false,
      cooldownMinutes: 30
    }
    notificationHub.clearCooldown()
    const sent: { key: string }[] = []
    const emittedMetrics: number[] = []
    const onNotify = (ev: { key: string }): void => {
      sent.push(ev)
    }
    const onMetrics = (id: string, m: { ts: number }): void => {
      if (id === 'r05-vm') emittedMetrics.push(m.ts)
    }
    notificationHub.on('notify', onNotify)
    manager.on('metrics', onMetrics)
    try {
      manager.saveVm(vm({ id: 'r05-vm', name: 'r05-vm', kind: 'ssh', host: '127.0.0.1', port: 9 }))
      const rt = manager.rt('r05-vm') as unknown as {
        stop: () => void
        stopped: boolean
        agent: unknown
        pollMetrics: (now?: number) => Promise<void>
      }
      rt.stop()
      rt.stopped = false

      // Server clock intentionally far behind PC clock (ts = 10) to ensure we never compare server vs PC clocks
      let sampleTs = 10
      rt.agent = {
        destroy: () => {},
        get: async () => ({
          ts: sampleTs,
          cpu: { percent: 96 },
          mem: { percent: 20 },
          disks: [],
          net: { rx_bps: 0, tx_bps: 0 },
          disk_io: { read_bps: 0, write_bps: 0 },
          load: [0, 0, 0]
        })
      }

      // 1. Duplicate ts=10 across 60s MUST NOT emit duplicate metrics or trigger cpu-high
      await rt.pollMetrics(1_000)
      await rt.pollMetrics(30_000)
      await rt.pollMetrics(61_000)
      assert.deepEqual(emittedMetrics, [10])
      assert.equal(sent.length, 0, 'duplicate ts sample must never trigger sustained cpu-high')

      // 2. Sampler recovers after stall (ts advances): sustained timer restarted cleanly at 70_000
      sampleTs = 11
      await rt.pollMetrics(70_000)
      sampleTs = 12
      await rt.pollMetrics(120_000) // 50s since 70_000 -> not yet 60s
      assert.equal(sent.length, 0)
      sampleTs = 13
      await rt.pollMetrics(131_000) // 61s since 70_000 with advancing ts -> fires!
      assert.deepEqual(sent.map((s) => s.key), ['vm:r05-vm:cpu-high'])
      assert.deepEqual(emittedMetrics, [10, 11, 12, 13])
    } finally {
      notificationHub.off('notify', onNotify)
      manager.off('metrics', onMetrics)
      store.settings.vmAlertRules = prevRules
      manager.deleteVm('r05-vm')
    }
  })

  it('passes the chosen agent port to install.sh on first install (R08)', async () => {
    const mod = (await import('../src/main/manager.ts')) as unknown as {
      buildAgentInstallCommand: (tmpDir: string, agentPort?: number) => string
    }
    assert.equal(typeof mod.buildAgentInstallCommand, 'function')
    const cmdCustom = mod.buildAgentInstallCommand('/tmp/vmmon.abc123', 19527)
    assert.match(cmdCustom, /install\.sh' '\/tmp\/vmmon\.abc123\/vmmon_agent\.py' '19527'/)
    const cmdDefault = mod.buildAgentInstallCommand('/tmp/vmmon.abc123')
    assert.match(cmdDefault, /install\.sh' '\/tmp\/vmmon\.abc123\/vmmon_agent\.py' '9527'/)
    assert.throws(() => mod.buildAgentInstallCommand('/tmp/vmmon.abc123', 70000))
  })

  it('persists deleteVm and deleteAccount before stopping runtimes/timers and keeps SshSession on a VM copy (R03)', async () => {
    const { SshSession } = await import('../src/main/ssh.ts')
    store.load()

    // 1. deleteVm: if store.deleteVm throws, runtime must stay intact and not be stopped
    manager.saveVm(vm({ id: 'r03-vm', name: 'r03-vm', kind: 'demo' }))
    const rt = manager.rt('r03-vm') as unknown as { stopped: boolean }
    const origDeleteVm = store.deleteVm.bind(store)
    store.deleteVm = () => {
      throw new Error('simulated disk full')
    }
    try {
      assert.throws(() => manager.deleteVm('r03-vm'), /simulated disk full/)
      assert.equal(rt.stopped, false, 'failed deleteVm must not stop the live runtime')
      assert.doesNotThrow(() => manager.rt('r03-vm'), 'failed deleteVm must not remove runtime from manager')
    } finally {
      store.deleteVm = origDeleteVm
      manager.deleteVm('r03-vm')
    }

    // 2. deleteAccount: if store.deleteCloudBillingAccount throws, timer must stay intact and deleted must not fire
    const accId = 'r03-bill'
    const acc = {
      id: accId,
      name: 'R03 Bill',
      provider: 'aws',
      mode: 'api',
      currency: 'USD',
      autoRefreshMinutes: 720,
      creditGrants: [],
      awsAccessKeyId: 'AKIAEXAMPLE',
      awsSecretAccessKey: 'secret-example'
    }
    store.commitCloudBillingAccount(acc as never, null)
    const timers = (cloudBillingManager as unknown as { timers: Map<string, unknown> }).timers
    const dummyTimer = setTimeout(() => {}, 600_000)
    timers.set(accId, { timeout: dummyTimer })
    let deletedEmitted = false
    const onDeleted = (id: string): void => {
      if (id === accId) deletedEmitted = true
    }
    cloudBillingManager.on('deleted', onDeleted)
    const origDeleteAcc = store.deleteCloudBillingAccount.bind(store)
    store.deleteCloudBillingAccount = () => {
      throw new Error('simulated disk full')
    }
    try {
      assert.throws(() => cloudBillingManager.deleteAccount(accId), /simulated disk full/)
      assert.ok(timers.has(accId), 'failed deleteAccount must not clear active timer')
      assert.equal(deletedEmitted, false, 'failed deleteAccount must not emit deleted')
    } finally {
      store.deleteCloudBillingAccount = origDeleteAcc
      cloudBillingManager.off('deleted', onDeleted)
      clearTimeout(dummyTimer)
      cloudBillingManager.deleteAccount(accId)
    }

    // 3. SshSession works on a copy and does not mutate the caller's VM object when pinning fingerprint
    const hostKey = ssh2.utils.generateKeyPairSync('ed25519')
    const sshd = new ssh2.Server({ hostKeys: [hostKey.private] }, (c) => {
      c.on('error', () => {})
      c.on('authentication', (ctx) => ctx.accept())
      c.on('ready', () => {})
    })
    await new Promise<void>((r) => sshd.listen(0, '127.0.0.1', () => r()))
    const sshPort = (sshd.address() as net.AddressInfo).port
    const sharedVm = vm({ id: 'r03-ssh', kind: 'ssh', host: '127.0.0.1', port: sshPort, hostFingerprint: undefined })
    const sess = new SshSession(sharedVm)
    let pinned = ''
    try {
      await sess.connect({ type: 'none', host: '', port: 0 }, { onPinFingerprint: (fp) => (pinned = fp) })
      assert.ok(pinned.startsWith('SHA256:'), 'should compute SHA256 fingerprint')
      assert.equal(sharedVm.hostFingerprint, undefined, 'SshSession must not mutate shared VM object before save')
    } finally {
      sess.end()
      sshd.close()
    }
  })

  it('detects SSH 2FA partialSuccess, reports clear message, stops retrying, and never sends password twice (E4)', async () => {
    store.load()
    const hostKey = ssh2.utils.generateKeyPairSync('ed25519')
    const methodsAttempted: string[] = []
    const sshd = new ssh2.Server({ hostKeys: [hostKey.private] }, (c) => {
      c.on('error', () => {})
      c.on('authentication', (ctx) => {
        methodsAttempted.push(ctx.method)
        if (ctx.method === 'none') {
          ctx.reject(['password', 'keyboard-interactive'])
          return
        }
        if (ctx.method === 'password') {
          // Password accepted, but server demands a second factor (partialSuccess = true)
          ctx.reject(['keyboard-interactive'], true)
          return
        }
        ctx.reject(['keyboard-interactive'])
      })
    })
    await new Promise<void>((r) => sshd.listen(0, '127.0.0.1', () => r()))
    const sshPort = (sshd.address() as net.AddressInfo).port
    store.settings.proxy = { type: 'none', host: '', port: 0 }
    try {
      manager.saveVm(
        vm({
          id: 'e4-2fa',
          name: 'e4-2fa',
          kind: 'ssh',
          host: '127.0.0.1',
          port: sshPort,
          authType: 'password',
          password: 'right-password'
        })
      )
      const rt = manager.rt('e4-2fa') as unknown as { status: { state: string; message?: string }; retry: unknown }
      const deadline = Date.now() + 5000
      while (Date.now() < deadline && rt.status.state !== 'error') await sleep(30)
      assert.equal(rt.status.state, 'error')
      assert.equal(rt.status.message, '该服务器要求二次验证，暂不支持')
      assert.equal(rt.retry, null, '2FA unsupported must stop automatic reconnect')
      const pwdAttempts = methodsAttempted.filter((m) => m === 'password' || m === 'keyboard-interactive')
      assert.deepEqual(pwdAttempts, ['password'], 'password must still be sent at most once (B5)')
    } finally {
      manager.deleteVm('e4-2fa')
      sshd.close()
    }
  })

  it('persists alert cooldowns across restarts and prunes entries older than 24h (E6)', async () => {
    const mod = (await import('../src/main/notifier.ts')) as unknown as {
      NotificationHub: new () => {
        notify: (ev: unknown, opts?: { force?: boolean; now?: number }) => boolean
        loadCooldowns: (entries: Record<string, number> | null | undefined, now?: number) => void
        exportCooldowns: (now?: number) => Record<string, number>
        setCooldownPersistence: (fn: ((m: Record<string, number>) => void) | null) => void
        clearCooldownKey: (key: string) => void
      }
      pruneAlertCooldowns: (entries: Record<string, number>, now?: number) => Record<string, number>
    }
    assert.equal(typeof mod.pruneAlertCooldowns, 'function')

    const t0 = 1_700_000_000_000
    const DAY = 24 * 3600_000
    let persisted: Record<string, number> = {}

    // Session 1: send a billing alert and persist cooldowns
    const hub1 = new mod.NotificationHub()
    hub1.setCooldownPersistence((m) => {
      persisted = { ...m }
    })
    const alertEv = {
      key: 'billing:acc1:202612:budget-over',
      level: 'critical',
      source: 'billing',
      title: 'Over budget',
      body: 'Over budget',
      cooldownMs: DAY
    }
    assert.equal(hub1.notify(alertEv, { now: t0 }), true)
    assert.equal(persisted[alertEv.key], t0)

    // Session 2 (simulated app restart 2h later): loads persisted map + an expired (>24h) entry
    const hub2 = new mod.NotificationHub()
    hub2.setCooldownPersistence((m) => {
      persisted = { ...m }
    })
    hub2.loadCooldowns(
      {
        ...persisted,
        'billing:old:202611:budget-warn': t0 - DAY - 1000 // older than 24h -> must be pruned
      },
      t0 + 2 * 3600_000
    )
    const exported = hub2.exportCooldowns(t0 + 2 * 3600_000)
    assert.equal(exported[alertEv.key], t0)
    assert.equal(exported['billing:old:202611:budget-warn'], undefined)

    // Active alert within 24h stays suppressed after restart
    assert.equal(hub2.notify(alertEv, { now: t0 + 2 * 3600_000 }), false)
    // After 24h elapses, it notifies again and updates persisted timestamp
    assert.equal(hub2.notify(alertEv, { now: t0 + DAY + 1000 }), true)
    assert.equal(persisted[alertEv.key], t0 + DAY + 1000)

    // Clearing exact key also updates persisted map
    hub2.clearCooldownKey(alertEv.key)
    assert.equal(persisted[alertEv.key], undefined)
  })

  it('returns the action error to the caller without causing an unhandled promise rejection (G3)', async () => {
    store.load()
    store.settings.proxy = { type: 'none', host: '', port: 0 }
    manager.saveVm(vm({ id: 'g3-vm', name: 'g3-vm', kind: 'ssh', host: '127.0.0.1', port: 9 }))
    const rt = manager.rt('g3-vm') as unknown as { stop: () => void; agent: unknown }
    rt.stop()
    rt.agent = {
      destroy: () => {},
      post: async () => {
        throw new Error('simulated action boom')
      }
    }

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      await assert.rejects(() => manager.action('g3-vm', 'docker:app', 'restart'), /simulated action boom/)
      await sleep(25)
      assert.deepEqual(unhandled, [], 'failed action must not emit an unhandledRejection from the queue tail')
    } finally {
      process.off('unhandledRejection', onUnhandled)
      manager.deleteVm('g3-vm')
    }
  })

  it('rejects a queued action if the VM target changes or the VM is deleted before it starts (G1)', async () => {
    store.load()
    store.settings.proxy = { type: 'none', host: '', port: 0 }
    manager.saveVm(vm({ id: 'g1-vm', name: 'VM A', kind: 'ssh', host: '127.0.0.1', port: 9 }))
    const rt = manager.rt('g1-vm') as unknown as { stop: () => void; agent: unknown }
    rt.stop()

    let markFirstStarted!: () => void
    const firstStarted = new Promise<void>((r) => (markFirstStarted = r))
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((r) => (releaseFirst = r))
    const hostBCalls: string[] = []

    rt.agent = {
      destroy: () => {},
      post: async () => {
        markFirstStarted()
        await firstGate
        return { ok: true, output: 'hostA' }
      }
    }

    try {
      // Queue action 1 (blocked on firstGate) and action 2 (stop) while VM points to host A
      const p1 = manager.action('g1-vm', 'docker:app', 'restart')
      const p2 = manager.action('g1-vm', 'docker:app', 'stop')
      const p2Check = assert.rejects(p2, /目标地址已变更/)
      await firstStarted

      // While action 1 is still running, change the VM's host to host B and attach a host B agent stub
      manager.saveVm(vm({ id: 'g1-vm', name: 'VM B', kind: 'ssh', host: '10.0.0.2', port: 9 }))
      rt.stop()
      rt.agent = {
        destroy: () => {},
        post: async (path: string) => {
          hostBCalls.push(path)
          return { ok: true, output: 'hostB' }
        }
      }

      releaseFirst()
      await p1
      await p2Check
      assert.deepEqual(hostBCalls, [], 'queued action for host A must never run on host B')

      // Also verify deleting the VM while an action is queued rejects cleanly
      let markDelStarted!: () => void
      const delStarted = new Promise<void>((r) => (markDelStarted = r))
      let releaseDel!: () => void
      const delGate = new Promise<void>((r) => (releaseDel = r))
      rt.agent = {
        destroy: () => {},
        post: async () => {
          markDelStarted()
          await delGate
          return { ok: true, output: '' }
        }
      }
      const p3 = manager.action('g1-vm', 'docker:app', 'restart')
      const p4 = manager.action('g1-vm', 'docker:app', 'stop')
      const p4Check = assert.rejects(p4, /已删除/)
      await delStarted
      manager.deleteVm('g1-vm')
      releaseDel()
      await p3
      await p4Check
    } finally {
      try {
        manager.deleteVm('g1-vm')
      } catch {
        /* already deleted */
      }
    }
  })

  it('tries none auth first for key and agent login while preserving 2FA partialSuccess detection (G2)', async () => {
    const { SshSession } = await import('../src/main/ssh.ts')
    const hostKey = ssh2.utils.generateKeyPairSync('ed25519')
    const clientKey = ssh2.utils.generateKeyPairSync('ed25519')
    const keyPath = join(dir, 'g2-key')
    writeFileSync(keyPath, clientKey.private)

    // 1. Server that accepts ONLY 'none' auth
    const methodsSeen: string[] = []
    const sshdNone = new ssh2.Server({ hostKeys: [hostKey.private] }, (c) => {
      c.on('error', () => {})
      c.on('authentication', (ctx) => {
        methodsSeen.push(ctx.method)
        if (ctx.method === 'none') {
          ctx.accept()
          return
        }
        ctx.reject(['none'])
      })
      c.on('ready', () => {})
    })
    await new Promise<void>((r) => sshdNone.listen(0, '127.0.0.1', () => r()))
    const nonePort = (sshdNone.address() as net.AddressInfo).port

    // 2. Server that returns partialSuccess after publickey (2FA required)
    const sshd2fa = new ssh2.Server({ hostKeys: [hostKey.private] }, (c) => {
      c.on('error', () => {})
      c.on('authentication', (ctx) => {
        if (ctx.method === 'none') {
          ctx.reject(['publickey'])
          return
        }
        if (ctx.method === 'publickey') {
          ctx.reject(['keyboard-interactive'], true)
          return
        }
        ctx.reject(['keyboard-interactive'])
      })
    })
    await new Promise<void>((r) => sshd2fa.listen(0, '127.0.0.1', () => r()))
    const twoFaPort = (sshd2fa.address() as net.AddressInfo).port

    const keySess = new SshSession(
      vm({ id: 'g2-key', kind: 'ssh', host: '127.0.0.1', port: nonePort, authType: 'key', privateKeyPath: keyPath, password: undefined })
    )
    const agentSess = new SshSession(
      vm({ id: 'g2-agent', kind: 'ssh', host: '127.0.0.1', port: nonePort, authType: 'agent', password: undefined })
    )
    const twoFaSess = new SshSession(
      vm({ id: 'g2-2fa', kind: 'ssh', host: '127.0.0.1', port: twoFaPort, authType: 'key', privateKeyPath: keyPath, password: undefined })
    )
    try {
      await keySess.connect({ type: 'none', host: '', port: 0 })
      assert.equal(keySess.connected, true)

      await agentSess.connect({ type: 'none', host: '', port: 0 })
      assert.equal(agentSess.connected, true)

      assert.deepEqual(methodsSeen, ['none', 'none'])

      await assert.rejects(() => twoFaSess.connect({ type: 'none', host: '', port: 0 }), /二次验证/)
    } finally {
      keySess.end()
      agentSess.end()
      twoFaSess.end()
      sshdNone.close()
      sshd2fa.close()
    }
  })
})

describe('windows startup login item migration (B7/B8)', () => {
  const emptyState = () => ({ openAtLogin: false, launchItems: [] })

  it('does nothing when unpackaged or not on Windows', () => {
    const calls: unknown[] = []
    const setLoginItemSettings = (s: unknown): void => {
      calls.push(s)
    }
    syncWindowsStartupLoginItem({
      platform: 'win32',
      isPackaged: false,
      appName: 'vmmon',
      execPath: 'C:\\dev\\electron.exe',
      settings: { launchAtLogin: true, startMinimized: false },
      getLoginItemSettings: emptyState,
      setLoginItemSettings
    })
    syncWindowsStartupLoginItem({
      platform: 'darwin',
      isPackaged: true,
      appName: 'vmmon',
      execPath: '/Applications/VMMon.app',
      settings: { launchAtLogin: true, startMinimized: false },
      getLoginItemSettings: emptyState,
      setLoginItemSettings
    })
    assert.equal(calls.length, 0)
  })

  it('removes the legacy Run entry and re-registers with portable/current path only when launchAtLogin is on', () => {
    const offCalls: unknown[] = []
    syncWindowsStartupLoginItem({
      platform: 'win32',
      isPackaged: true,
      appName: 'vmmon',
      execPath: 'C:\\Temp\\VMMon.exe',
      portableExecPath: 'D:\\Tools\\VMMon-Portable.exe',
      settings: { launchAtLogin: false, startMinimized: true },
      getLoginItemSettings: emptyState,
      setLoginItemSettings: (s) => offCalls.push(s)
    })
    assert.deepEqual(offCalls, [{ openAtLogin: false, name: 'electron.app.vmmon' }])

    const portableCalls: unknown[] = []
    syncWindowsStartupLoginItem({
      platform: 'win32',
      isPackaged: true,
      appName: 'VMMon',
      execPath: 'C:\\Temp\\VMMon.exe',
      portableExecPath: 'D:\\Tools\\VMMon-Portable.exe',
      settings: { launchAtLogin: true, startMinimized: true },
      getLoginItemSettings: emptyState,
      setLoginItemSettings: (s) => portableCalls.push(s)
    })
    assert.deepEqual(portableCalls, [
      { openAtLogin: false, name: 'electron.app.VMMon' },
      { openAtLogin: true, path: 'D:\\Tools\\VMMon-Portable.exe', args: ['--minimized'] }
    ])

    const installedCalls: unknown[] = []
    syncWindowsStartupLoginItem({
      platform: 'win32',
      isPackaged: true,
      appName: 'vmmon',
      execPath: 'C:\\Program Files\\VMMon\\VMMon.exe',
      settings: { launchAtLogin: true, startMinimized: false },
      getLoginItemSettings: emptyState,
      setLoginItemSettings: (s) => installedCalls.push(s)
    })
    assert.deepEqual(installedCalls, [
      { openAtLogin: false, name: 'electron.app.vmmon' },
      { openAtLogin: true, path: 'C:\\Program Files\\VMMon\\VMMon.exe', args: [] }
    ])
  })

  it('skips re-registering when the current entry is already registered (including when disabled in Task Manager)', () => {
    const calls: unknown[] = []
    const queries: unknown[] = []
    syncWindowsStartupLoginItem({
      platform: 'win32',
      isPackaged: true,
      appName: 'vmmon',
      execPath: 'C:\\Program Files\\VMMon\\VMMon.exe',
      settings: { launchAtLogin: true, startMinimized: true },
      getLoginItemSettings: (q) => {
        queries.push(q)
        return {
          openAtLogin: true,
          launchItems: [{ name: 'com.klind.vmmon', path: q.path, enabled: false, scope: 'user' }]
        }
      },
      setLoginItemSettings: (s) => calls.push(s)
    })
    assert.deepEqual(queries[0], { path: 'C:\\Program Files\\VMMon\\VMMon.exe', args: ['--minimized'] })
    // Only legacy cleanup runs; current com.klind.vmmon entry is NOT rewritten
    assert.deepEqual(calls, [{ openAtLogin: false, name: 'electron.app.vmmon' }])
  })

  it('preserves enabled: false when migrating a legacy entry that was disabled in Task Manager', () => {
    const calls: unknown[] = []
    let legacyRemoved = false
    syncWindowsStartupLoginItem({
      platform: 'win32',
      isPackaged: true,
      appName: 'vmmon',
      execPath: 'C:\\Program Files\\VMMon\\VMMon.exe',
      settings: { launchAtLogin: true, startMinimized: false },
      getLoginItemSettings: (q) =>
        legacyRemoved
          ? { openAtLogin: false, launchItems: [] }
          : {
              openAtLogin: true,
              launchItems: [{ name: 'electron.app.VMMon', path: q.path, enabled: false, scope: 'user' }]
            },
      setLoginItemSettings: (s) => {
        calls.push(s)
        if (!s.openAtLogin && s.name?.toLowerCase() === 'electron.app.vmmon') legacyRemoved = true
      }
    })
    assert.deepEqual(calls, [
      { openAtLogin: false, name: 'electron.app.vmmon' },
      { openAtLogin: true, enabled: false, path: 'C:\\Program Files\\VMMon\\VMMon.exe', args: [] }
    ])
  })
})

describe('silent SSH link', () => {
  it('reports an error quickly, reconnects, and lets a service tunnel be reopened on the same URL', { timeout: 90_000 }, async () => {
    store.load()
    const web = http.createServer((_q, r) => r.end('panel'))
    await listen(web)
    const svc = {
      id: 'docker:g', name: 'g', display_name: 'G', kind: 'grafana', status: 'running', health: 'healthy',
      ports: [{ port: port(web), host_port: port(web), proto: 'tcp', bind: '127.0.0.1' }],
      web: { port: port(web), scheme: 'http', path: '/' }
    }
    const agent = http.createServer((q, r) => {
      const u = q.url || ''
      r.end(JSON.stringify(u.includes('services') ? { services: [svc] } : u.includes('info') ? { agent_version: 'x' } : { ts: 1 }))
    })
    await listen(agent)
    const key = ssh2.utils.generateKeyPairSync('ed25519')
    const sshd = new ssh2.Server({ hostKeys: [key.private] }, (c) => {
      c.on('error', () => {})
      c.on('authentication', (a) => a.accept())
      c.on('ready', () => {
        c.on('tcpip', (accept, reject, i) => {
          const s = net.connect(i.destPort, i.destIP, () => {
            const ch = accept()
            ch.on('error', () => {})
            ch.pipe(s).pipe(ch)
          })
          s.on('error', () => reject?.())
        })
      })
    })
    await new Promise<void>((r) => sshd.listen(0, '127.0.0.1', () => r()))
    // TCP relay that can drop every byte of one connection without closing it
    let conns = 0
    const silent = new Set<number>()
    const relay = net.createServer({ allowHalfOpen: true }, (a) => {
      const id = ++conns
      const b = net.connect((sshd.address() as net.AddressInfo).port, '127.0.0.1')
      a.on('data', (d) => silent.has(id) || b.write(d))
      b.on('data', (d) => silent.has(id) || a.write(d))
      a.on('error', () => {})
      b.on('error', () => {})
    })
    await listen(relay)

    store.settings.proxy = { type: 'none', host: '', port: 0 }
    const log: { state: string; at: number }[] = []
    let t0 = Date.now()
    manager.on('status', (s: { state: string }) => log.push({ state: s.state, at: Date.now() - t0 }))
    manager.saveVm(vm({ id: 'ssh', kind: 'ssh', host: '127.0.0.1', port: port(relay), agentToken: 't', agentPort: port(agent) }))
    await sleep(2500)
    const opened = await manager.openService('ssh', 'docker:g')
    assert.equal((await fetch(opened.url)).status, 200)

    log.length = 0
    t0 = Date.now()
    silent.add(conns)
    while (Date.now() - t0 < 55_000 && !log.some((s) => s.state === 'connected')) await sleep(250)
    const err = log.find((s) => s.state === 'error')
    const ok = log.find((s) => s.state === 'connected')
    console.log(`error after ${err?.at} ms, reconnected after ${ok?.at} ms`)
    assert.ok(err && err.at < 25_000, 'error state must appear within 25 s')
    assert.ok(ok, 'must reconnect within 55 s')

    await sleep(500)
    const again = await manager.openService('ssh', 'docker:g')
    assert.equal(again.url, opened.url)
    assert.equal((await fetch(again.url)).status, 200)
  })
})
