import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ssh2 from 'ssh2'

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
      const mockAgent = {
        destroy: () => {},
        get: async (path: string) => {
          if (path.includes('metrics')) {
            return { ts: 1, cpu: { percent: cpuPct }, mem: { percent: memPct }, disks: [], net: { rx_bps: 0, tx_bps: 0 }, disk_io: { read_bps: 0, write_bps: 0 }, load: [0, 0, 0] }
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
