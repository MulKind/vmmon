<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch, nextTick } from 'vue'
import * as echarts from 'echarts/core'
import { BarChart, LineChart } from 'echarts/charts'
import { GridComponent, TooltipComponent, LegendComponent, MarkLineComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import type { CloudBillingAccount, CloudBillingSummary, CloudProvider } from '@shared/types'
import { state, goHome, openGcpConsoleTab, errMsg, toast } from '../store'
import { fmtMoney, readCssVar } from '../util'
import CloudBillingDialog from '../components/CloudBillingDialog.vue'
import Icon from '../components/Icon.vue'

echarts.use([BarChart, LineChart, GridComponent, TooltipComponent, LegendComponent, MarkLineComponent, CanvasRenderer])

const PROVIDER_META: Record<CloudProvider, { name: string; short: string; color: string; consoleUrl: string }> = {
  gcp: { name: 'Google Cloud', short: 'GCP', color: '#4285F4', consoleUrl: 'https://console.cloud.google.com/billing' },
  aws: { name: 'AWS', short: 'AWS', color: '#FF9900', consoleUrl: 'https://us-east-1.console.aws.amazon.com/costmanagement/home' },
  azure: { name: 'Azure', short: 'Azure', color: '#0078D4', consoleUrl: 'https://portal.azure.com/#view/Microsoft_Azure_CostManagement/Menu/~/costanalysis' },
  aliyun: { name: '阿里云', short: '阿里云', color: '#FF6A00', consoleUrl: 'https://billing-cost.console.aliyun.com/home' },
  tencent: { name: '腾讯云', short: '腾讯云', color: '#00A4FF', consoleUrl: 'https://console.cloud.tencent.com/expense/rmc/accountinfo' },
  huawei: { name: '华为云', short: '华为云', color: '#CF0A2C', consoleUrl: 'https://account.huaweicloud.com/usercenter/#/userindex/allview' }
}

const CURRENCY_SYM: Record<string, string> = {
  USD: '$',
  CNY: '¥',
  JPY: '¥',
  EUR: '€',
  HKD: 'HK$',
  TWD: 'NT$',
  GBP: '£'
}

const activeView = ref<'all' | string>('all')
const editingAccount = ref<CloudBillingAccount | null>(null)
const showDialog = ref(false)
const refreshing = ref(false)
const alertsExpanded = ref(false)
const chartEl = ref<HTMLDivElement>()
const chart = shallowRef<echarts.ECharts>()
let ro: ResizeObserver | null = null

const displayedAlerts = computed(() => {
  if (state.budgetAlerts.length <= 2 || alertsExpanded.value) return state.budgetAlerts
  return []
})

const sortedByService = computed(() => {
  if (!bs.value?.byService?.length) return []
  const list = [...bs.value.byService].sort((a, b) => b.net - a.net || b.gross - a.gross)
  const totalGross = list.reduce((s, r) => s + Math.max(0, r.gross), 0)
  return list.map((r) => ({
    ...r,
    sharePct: totalGross > 0 ? Math.round((Math.max(0, r.gross) / totalGross) * 1000) / 10 : 0
  }))
})

const accounts = computed(() => state.cloudBillingAccounts)
const summariesMap = computed(() => state.cloudBillingSummaries)
const allSummaries = computed(() =>
  accounts.value
    .map((a) => summariesMap.value[a.id])
    .filter((s): s is CloudBillingSummary => Boolean(s))
)

const selectedAccount = computed(() =>
  activeView.value === 'all' ? null : accounts.value.find((a) => a.id === activeView.value) || null
)
const bs = computed(() => (selectedAccount.value ? summariesMap.value[selectedAccount.value.id] || null : null))

/** Strictly grouped per currency (no cross-currency FX conversion). */
const currencyGroups = computed(() => {
  const map = new Map<
    string,
    {
      currency: string
      accountCount: number
      monthGross: number
      monthNet: number
      creditRemaining: number
      cashBalance: number
      overBudgetCount: number
    }
  >()
  for (const s of allSummaries.value) {
    const cur = (s.currency || 'USD').toUpperCase()
    const g = map.get(cur) || {
      currency: cur,
      accountCount: 0,
      monthGross: 0,
      monthNet: 0,
      creditRemaining: 0,
      cashBalance: 0,
      overBudgetCount: 0
    }
    g.accountCount++
    g.monthGross += Math.max(0, s.monthGrossCost || 0)
    g.monthNet += s.monthNetCost || 0
    g.creditRemaining += Math.max(0, s.totalCreditRemaining || 0)
    g.cashBalance += Math.max(0, s.cashBalance || 0)
    if (s.budgetStatus?.level === 'over') g.overBudgetCount++
    map.set(cur, g)
  }
  return [...map.values()].sort((a, b) => a.currency.localeCompare(b.currency))
})

function money(val: number | null | undefined, cur?: string): string {
  return fmtMoney(val, cur || bs.value?.currency || 'USD')
}

function fmtYm(ym: string | undefined): string {
  if (!ym || ym.length < 6) return ym || '本月'
  return `${ym.slice(0, 4)}年${ym.slice(4, 6)}月`
}

function accountAlerts(accountId: string) {
  return state.budgetAlerts.filter((a) => a.accountId === accountId)
}

function openAddDialog(): void {
  editingAccount.value = null
  showDialog.value = true
}

function openEditDialog(acc: CloudBillingAccount): void {
  editingAccount.value = acc
  showDialog.value = true
}

function extractUrl(text: string): string | null {
  const matches = text.match(/https:\/\/[^\s）)"'<>]+/g)
  if (!matches) return null
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?]+$/, '')
    try {
      const u = new URL(cleaned)
      if (
        u.protocol === 'https:' &&
        (u.hostname === 'console.cloud.google.com' || u.hostname === 'console.developers.google.com')
      ) {
        return u.toString()
      }
    } catch {
      /* ignore */
    }
  }
  return null
}

function openProviderConsole(acc: CloudBillingAccount, creditsOnly = false): void {
  if (acc.provider === 'gcp') {
    const sum = summariesMap.value[acc.id]
    const acctId = sum?.account?.billingAccountId || acc.gcpBillingAccountId
    const base = acctId && !acctId.includes('DEMO') ? `https://console.cloud.google.com/billing/${acctId}` : 'https://console.cloud.google.com/billing'
    const url = creditsOnly && acctId && !acctId.includes('DEMO') ? `${base}/credits` : base
    openGcpConsoleTab(url, creditsOnly ? 'GCP 赠金明细 (Credits)' : 'GCP 结算总览')
    return
  }
  if (acc.provider === 'huawei' && acc.huaweiSite === 'intl') {
    void window.api.openExternal('https://account-intl.huaweicloud.com/usercenter/#/userindex/allview')
    return
  }
  void window.api.openExternal(PROVIDER_META[acc.provider].consoleUrl)
}

async function refreshAll(): Promise<void> {
  refreshing.value = true
  try {
    const res = await window.api.refreshAllCloudBilling()
    state.cloudBillingSummaries = res
    toast('多云账单已刷新', 'ok')
  } catch (e) {
    toast('刷新失败: ' + errMsg(e), 'error')
  } finally {
    refreshing.value = false
  }
}

async function refreshOne(acc: CloudBillingAccount): Promise<void> {
  refreshing.value = true
  try {
    const s = await window.api.refreshCloudBillingAccount(acc.id)
    state.cloudBillingSummaries[acc.id] = s
    toast(`${acc.name} 账单已刷新`, 'ok')
  } catch (e) {
    toast(`${acc.name} 刷新失败: ` + errMsg(e), 'error')
  } finally {
    refreshing.value = false
  }
}

async function addDemoSuite(): Promise<void> {
  refreshing.value = true
  try {
    const demos: CloudBillingAccount[] = [
      {
        id: '',
        name: 'GCP 演示账号',
        provider: 'gcp',
        mode: 'demo',
        currency: 'USD',
        monthlyBudget: 35,
        budgetAlertPct: 80,
        autoRefreshMinutes: 30,
        creditGrants: [{ id: 'demo-gcp-1', name: 'GCP Free Trial 赠金', totalAmount: 300, expiresAt: '2027-02-15' }],
        gcpDatasetId: 'billing_export'
      },
      {
        id: '',
        name: 'AWS 演示账号',
        provider: 'aws',
        mode: 'demo',
        currency: 'USD',
        monthlyBudget: 15,
        budgetAlertPct: 80,
        autoRefreshMinutes: 720,
        creditGrants: [],
        awsRegion: 'us-east-1'
      },
      {
        id: '',
        name: '阿里云演示账号',
        provider: 'aliyun',
        mode: 'demo',
        currency: 'CNY',
        monthlyBudget: 200,
        budgetAlertPct: 80,
        autoRefreshMinutes: 60,
        creditGrants: []
      },
      {
        id: '',
        name: '腾讯云演示账号',
        provider: 'tencent',
        mode: 'demo',
        currency: 'CNY',
        monthlyBudget: 180,
        budgetAlertPct: 80,
        autoRefreshMinutes: 60,
        creditGrants: []
      },
      {
        id: '',
        name: '华为云演示账号',
        provider: 'huawei',
        mode: 'demo',
        currency: 'CNY',
        monthlyBudget: 220,
        budgetAlertPct: 80,
        autoRefreshMinutes: 60,
        creditGrants: [],
        huaweiSite: 'cn'
      }
    ]
    for (const d of demos) {
      const res = await window.api.saveCloudBillingAccount(d)
      state.cloudBillingAccounts.push(res.account)
      if (res.summary) state.cloudBillingSummaries[res.account.id] = res.summary
    }
    activeView.value = 'all'
    toast('已生成多云演示账单（GCP / AWS / 阿里云 / 腾讯云 / 华为云）', 'ok')
  } catch (e) {
    toast(errMsg(e), 'error')
  } finally {
    refreshing.value = false
  }
}

function renderChart(): void {
  if (!chartEl.value || !bs.value || !bs.value.dailyTrend.length) return
  if (!chart.value) {
    chart.value = echarts.init(chartEl.value, undefined, { renderer: 'canvas' })
    ro = new ResizeObserver(() => chart.value?.resize())
    ro.observe(chartEl.value)
  }
  const trend = bs.value.dailyTrend
  const cur = bs.value.currency || 'USD'
  const cText = readCssVar('--text-2', '#94a3b8')
  const cBorder = readCssVar('--border', '#1f2c47')
  const cGrid = readCssVar('--surface-3', '#16213a')
  const cGross = readCssVar('--chart-1', '#3b82f6')
  const cPromo = readCssVar('--chart-5', '#10b981')
  const cNet = readCssVar('--chart-2', '#a855f7')
  const cWarn = readCssVar('--warn', '#fbbf24')
  const numFmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })
  const dailyBudget =
    selectedAccount.value?.monthlyBudget && selectedAccount.value.monthlyBudget > 0
      ? Number((selectedAccount.value.monthlyBudget / 30).toFixed(2))
      : null
  chart.value.setOption(
    {
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'axis',
        backgroundColor: '#0f172aee',
        borderColor: cBorder,
        textStyle: { color: '#e2e8f0', fontSize: 12 },
        valueFormatter: (v: unknown) => money(Number(v), cur)
      },
      legend: {
        top: 0,
        right: 8,
        textStyle: { color: cText, fontSize: 11.5 },
        itemWidth: 12,
        itemHeight: 8
      },
      grid: { top: 32, left: 64, right: 16, bottom: 26 },
      xAxis: {
        type: 'category',
        data: trend.map((d) => d.date.slice(5)),
        axisLine: { lineStyle: { color: cBorder } },
        axisLabel: { color: cText, fontSize: 11 }
      },
      yAxis: {
        type: 'value',
        splitLine: { lineStyle: { color: cGrid } },
        axisLabel: { color: cText, fontSize: 11, formatter: (v: number) => `${CURRENCY_SYM[cur] || ''}${numFmt.format(v)}` }
      },
      series: [
        { name: '原始消费', type: 'bar', barMaxWidth: 16, itemStyle: { color: cGross, borderRadius: [4, 4, 0, 0] }, data: trend.map((d) => Number(d.gross.toFixed(2))) },
        { name: '赠金/优惠抵扣', type: 'bar', barMaxWidth: 16, itemStyle: { color: cPromo, borderRadius: [4, 4, 0, 0] }, data: trend.map((d) => Number(d.promo.toFixed(2))) },
        {
          name: '实际净应付',
          type: 'line',
          smooth: false,
          symbolSize: 5,
          lineStyle: { width: 2, color: cNet },
          itemStyle: { color: cNet },
          data: trend.map((d) => Number(d.net.toFixed(2))),
          ...(dailyBudget
            ? {
                markLine: {
                  silent: true,
                  symbol: 'none',
                  lineStyle: { color: cWarn, type: 'dashed', width: 1.5 },
                  label: {
                    formatter: `日均预算 ${money(dailyBudget, cur)}`,
                    color: cWarn,
                    fontSize: 11,
                    position: 'insideEndTop'
                  },
                  data: [{ yAxis: dailyBudget }]
                }
              }
            : {})
        }
      ]
    },
    true
  )
}

watch(
  [activeView, () => bs.value?.fetchedAt],
  async () => {
    if (chart.value && (!bs.value || !bs.value.dailyTrend.length)) {
      chart.value.dispose()
      chart.value = undefined
      ro?.disconnect()
      ro = null
    }
    await nextTick()
    renderChart()
  },
  { flush: 'post' }
)

onMounted(async () => {
  await nextTick()
  renderChart()
})

onBeforeUnmount(() => {
  ro?.disconnect()
  chart.value?.dispose()
})
</script>

<template>
  <div class="billing num">
    <header class="bar-top">
      <button class="ghost" @click="goHome"><Icon name="arrow-left" :size="15" /> 返回虚拟机</button>
      <div class="title">
        <h2>
          <Icon name="credit-card" :size="20" style="color: var(--info)" /> 多云账单与预算中心
          <span v-if="accounts.length" class="badge">{{ accounts.length }} 个云账户</span>
        </h2>
        <div class="sub muted">
          支持 GCP / AWS / Azure / 阿里云 / 腾讯云 / 华为云，按币种精确分列
        </div>
      </div>
      <div class="grow" />
      <div class="row">
        <button v-if="accounts.length" :disabled="refreshing" @click="refreshAll">
          <Icon name="refresh" :size="14" :class="{ spin: refreshing }" /> 刷新全部
        </button>
        <button class="primary" @click="openAddDialog"><Icon name="plus" :size="14" /> 添加云账户</button>
      </div>
    </header>

    <!-- Active Budget / Low-Balance Alerts Banner (auto-collapses when > 2) -->
    <div v-if="state.budgetAlerts.length" class="alerts-stack">
      <div
        v-if="state.budgetAlerts.length > 2"
        class="alert-banner card"
        :class="state.budgetAlerts.some((a) => a.level === 'critical') ? 'critical' : 'warn'"
      >
        <Icon
          name="alert"
          :size="17"
          :style="{ color: state.budgetAlerts.some((a) => a.level === 'critical') ? 'var(--danger)' : 'var(--warn)' }"
        />
        <div class="grow">
          <b>共有 {{ state.budgetAlerts.length }} 条预算与余量告警</b>
          <div class="muted" style="font-size: 12.5px">
            {{ state.budgetAlerts[0].title }} 等 {{ state.budgetAlerts.length }} 项需要关注
          </div>
        </div>
        <button class="sm" @click="alertsExpanded = !alertsExpanded">
          {{ alertsExpanded ? '收起告警' : '展开全部' }}
        </button>
      </div>
      <div
        v-for="a in displayedAlerts"
        :key="a.id"
        class="alert-banner card"
        :class="a.level"
      >
        <Icon name="alert" :size="17" :style="{ color: a.level === 'critical' ? 'var(--danger)' : 'var(--warn)' }" />
        <div class="grow">
          <b>{{ a.title }}</b>
          <div class="muted" style="font-size: 12.5px">{{ a.message }}</div>
        </div>
        <button class="sm" @click="activeView = a.accountId">查看明细</button>
      </div>
    </div>

    <!-- Empty Onboarding -->
    <div v-if="!accounts.length" class="empty card">
      <div class="big"><Icon name="credit-card" :size="44" style="color: var(--text-3)" /></div>
      <h2>统一管理你的多云账单、赠金余额与月度预算告警</h2>
      <p class="muted">
        原生支持 <b>GCP (BigQuery)</b>、<b>AWS (Cost Explorer)</b>、<b>Azure (Cost Management)</b>、<b>阿里云 (BSSOpenApi)</b>、<b>腾讯云 (Billing v3)</b> 与 <b>华为云 (BSS v2)</b>，全部采用只读 API 与系统级加密存储，支持月度预算超支桌面通知告警。
      </p>
      <div class="row" style="justify-content: center; flex-wrap: wrap; gap: 10px">
        <button class="primary" @click="openAddDialog"><Icon name="plus" :size="14" /> 添加第一个云账户</button>
        <button @click="addDemoSuite">一键生成多云演示效果</button>
      </div>
    </div>

    <template v-else>
      <!-- Account Switcher Bar -->
      <div class="acct-tabs">
        <button class="atab" :class="{ on: activeView === 'all' }" @click="activeView = 'all'">
          <Icon name="globe" :size="14" /> 全部云总览 ({{ accounts.length }})
        </button>
        <button
          v-for="acc in accounts"
          :key="acc.id"
          class="atab"
          :class="{ on: activeView === acc.id }"
          @click="activeView = acc.id"
        >
          <span class="pdot" :style="{ background: PROVIDER_META[acc.provider].color }" />
          <span>{{ acc.name }}</span>
          <span class="dim mono" style="font-size: 11px">{{ summariesMap[acc.id]?.currency || acc.currency }}</span>
          <span
            v-if="accountAlerts(acc.id).some((x) => x.level === 'critical')"
            class="alert-dot red"
            title="预算超支"
          />
          <span
            v-else-if="accountAlerts(acc.id).length"
            class="alert-dot yellow"
            title="预算预警 / 余量偏低"
          />
        </button>
      </div>

      <!-- VIEW A: Multi-Cloud Overview (Grouped strictly by currency) -->
      <template v-if="activeView === 'all'">
        <!-- Per-Currency Summary Cards -->
        <div v-if="currencyGroups.length" class="cur-grid">
          <div v-for="g in currencyGroups" :key="g.currency" class="cur-card card">
            <div class="row" style="margin-bottom: 10px">
              <span class="cur-badge mono">{{ g.currency }}</span>
              <b>{{ g.currency }} 币种汇总</b>
              <span class="muted" style="font-size: 12px">{{ g.accountCount }} 个账户</span>
              <span class="grow" />
              <span v-if="g.overBudgetCount" class="badge over">{{ g.overBudgetCount }} 个超支</span>
            </div>
            <div class="cur-kpis">
              <div>
                <span class="dim">本月总消费</span>
                <b style="color: #60a5fa">{{ money(g.monthGross, g.currency) }}</b>
              </div>
              <div>
                <span class="dim">本月净应付</span>
                <b :style="{ color: g.monthNet > 0.01 ? 'var(--yellow)' : 'var(--text)' }">{{ money(g.monthNet, g.currency) }}</b>
              </div>
              <div>
                <span class="dim">可用赠金/券</span>
                <b style="color: var(--green)">{{ money(g.creditRemaining, g.currency) }}</b>
              </div>
              <div>
                <span class="dim">账户现金余额</span>
                <b style="color: var(--cyan)">{{ g.cashBalance > 0 ? money(g.cashBalance, g.currency) : '—' }}</b>
              </div>
            </div>
          </div>
        </div>

        <!-- Per-Account Cards -->
        <div class="acct-grid">
          <div v-for="acc in accounts" :key="acc.id" class="acct-card card">
            <div class="row" style="margin-bottom: 10px">
              <span class="ptag" :style="{ borderColor: PROVIDER_META[acc.provider].color, color: PROVIDER_META[acc.provider].color }">
                {{ PROVIDER_META[acc.provider].short }}
              </span>
              <b class="ellipsis" style="font-size: 14.5px">{{ acc.name }}</b>
              <span v-if="acc.mode === 'demo'" class="badge demo">演示</span>
              <span class="grow" />
              <button class="ghost sm icon" title="刷新" aria-label="刷新账单" @click="refreshOne(acc)"><Icon name="refresh" :size="13" /></button>
              <button class="ghost sm icon" title="配置" aria-label="配置账单账户" @click="openEditDialog(acc)"><Icon name="settings" :size="13" /></button>
            </div>

            <template v-if="summariesMap[acc.id]">
              <div class="acct-nums">
                <div>
                  <span class="dim">本月消费</span>
                  <b class="mono">{{ money(summariesMap[acc.id].monthGrossCost, summariesMap[acc.id].currency) }}</b>
                </div>
                <div>
                  <span class="dim">本月净应付</span>
                  <b class="mono" :style="{ color: summariesMap[acc.id].monthNetCost > 0.01 ? 'var(--yellow)' : 'var(--green)' }">
                    {{ money(summariesMap[acc.id].monthNetCost, summariesMap[acc.id].currency) }}
                  </b>
                </div>
                <div>
                  <span class="dim">赠金/券余额</span>
                  <b class="mono" style="color: var(--green)">
                    {{ money(summariesMap[acc.id].totalCreditRemaining, summariesMap[acc.id].currency) }}
                  </b>
                </div>
                <div v-if="summariesMap[acc.id].cashBalance != null">
                  <span class="dim">现金余额</span>
                  <b class="mono" style="color: var(--cyan)">
                    {{ money(summariesMap[acc.id].cashBalance, summariesMap[acc.id].currency) }}
                  </b>
                </div>
              </div>

              <!-- Budget Progress Bar -->
              <div v-if="summariesMap[acc.id].budgetStatus" class="budget-box">
                <div class="row" style="font-size: 12px; margin-bottom: 4px">
                  <span class="muted">月度预算 {{ money(summariesMap[acc.id].budgetStatus!.budget, summariesMap[acc.id].currency) }}</span>
                  <span class="grow" />
                  <b
                    :style="{
                      color:
                        summariesMap[acc.id].budgetStatus!.level === 'over'
                          ? 'var(--red)'
                          : summariesMap[acc.id].budgetStatus!.level === 'warn'
                            ? 'var(--yellow)'
                            : 'var(--green)'
                    }"
                  >
                    {{ summariesMap[acc.id].budgetStatus!.pct }}%
                  </b>
                </div>
                <div class="bar-track">
                  <div
                    class="bar-fill"
                    :class="summariesMap[acc.id].budgetStatus!.level"
                    :style="{ width: Math.min(100, summariesMap[acc.id].budgetStatus!.pct) + '%' }"
                  />
                </div>
              </div>
              <div v-else class="dim" style="font-size: 11.5px; margin-top: 8px">未设置月度预算（点击 ⚙ 可配置告警线）</div>
            </template>
            <div v-else class="dim" style="padding: 16px 0; font-size: 12.5px">尚未拉取账单数据，点击 ⟳ 立即刷新或 ⚙ 配置密钥。</div>

            <div class="row" style="margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--border)">
              <button class="sm" @click="activeView = acc.id">查看详情 <Icon name="arrow-right" :size="13" /></button>
              <span class="grow" />
              <button class="ghost sm" @click="openProviderConsole(acc)"><Icon name="external-link" :size="13" /> 官方控制台</button>
            </div>
          </div>
        </div>
      </template>

      <!-- VIEW B: Single Cloud Account Detail -->
      <template v-else-if="selectedAccount">
        <div class="detail-head card row">
          <span class="ptag" :style="{ borderColor: PROVIDER_META[selectedAccount.provider].color, color: PROVIDER_META[selectedAccount.provider].color }">
            {{ PROVIDER_META[selectedAccount.provider].name }}
          </span>
          <b>{{ selectedAccount.name }}</b>
          <span v-if="bs" class="muted mono" style="font-size: 12px">
            账期 {{ fmtYm(bs.invoiceMonth) }} · 币种 {{ bs.currency }}
          </span>
          <span class="grow" />
          <button v-if="selectedAccount.provider === 'gcp'" class="sm" @click="openProviderConsole(selectedAccount, true)">
            <Icon name="gift" :size="13" /> 内置浏览器查赠金页
          </button>
          <button class="sm" @click="openProviderConsole(selectedAccount)"><Icon name="external-link" :size="13" /> 官方账单控制台</button>
          <button class="sm" :disabled="refreshing" @click="refreshOne(selectedAccount)"><Icon name="refresh" :size="13" :class="{ spin: refreshing }" /> 刷新</button>
          <button class="sm" @click="openEditDialog(selectedAccount)"><Icon name="settings" :size="13" /> 账户与预算设置</button>
        </div>

        <template v-if="bs">
          <div v-for="(w, i) in bs.warnings" :key="i" class="warn-strip card">
            <span class="row"><Icon name="info" :size="14" style="color: var(--info)" /> {{ w }}</span>
            <button
              v-if="selectedAccount.provider === 'gcp' && extractUrl(w)"
              class="sm"
              @click="openGcpConsoleTab(extractUrl(w)!, '启用 GCP API')"
            >
              <Icon name="external-link" :size="13" /> 内置浏览器打开
            </button>
          </div>

          <!-- 4 KPI Cards -->
          <div class="kpi-grid">
            <div class="kpi card highlight">
              <div class="kl"><Icon name="gift" :size="14" style="color: var(--ok)" /> 剩余可用赠金 / 代金券</div>
              <div class="kv" style="color: var(--green)">{{ money(bs.totalCreditRemaining, bs.currency) }}</div>
              <div class="ks muted">
                <template v-if="bs.cashBalance != null">账户现金余额: <b style="color: var(--cyan)">{{ money(bs.cashBalance, bs.currency) }}</b></template>
                <template v-else-if="bs.estimatedRunwayDays != null">按近 7 天日均预计可用 <b>{{ bs.estimatedRunwayDays }} 天</b></template>
                <template v-else>总登记 {{ money(bs.totalCreditGranted, bs.currency) }} · 已用 {{ money(bs.totalCreditUsed, bs.currency) }}</template>
              </div>
            </div>

            <div class="kpi card">
              <div class="kl"><Icon name="bar-chart" :size="14" style="color: var(--info)" /> {{ fmtYm(bs.invoiceMonth) }} 原始消费</div>
              <div class="kv" style="color: var(--info)">{{ money(bs.monthGrossCost, bs.currency) }}</div>
              <div class="ks muted">上月消费 {{ money(bs.prevMonthGrossCost, bs.currency) }}</div>
            </div>

            <div class="kpi card">
              <div class="kl"><Icon name="wallet" :size="14" style="color: var(--warn)" /> 本月实际净应付</div>
              <div class="kv" :style="{ color: bs.monthNetCost > 0.01 ? 'var(--yellow)' : 'var(--text)' }">
                {{ money(bs.monthNetCost, bs.currency) }}
              </div>
              <div class="ks muted">本月赠金/优惠抵扣 -{{ money(bs.monthPromoDeduction + bs.monthOtherDiscounts, bs.currency) }}</div>
            </div>

            <div class="kpi card">
              <div class="kl"><Icon name="target" :size="14" style="color: var(--purple)" /> 月度预算状态</div>
              <template v-if="bs.budgetStatus">
                <div
                  class="kv mono"
                  :style="{
                    color:
                      bs.budgetStatus.level === 'over'
                        ? 'var(--red)'
                        : bs.budgetStatus.level === 'warn'
                          ? 'var(--yellow)'
                          : 'var(--green)'
                  }"
                >
                  {{ bs.budgetStatus.pct }}%
                </div>
                <div class="bar-track" style="margin: 6px 0">
                  <div class="bar-fill" :class="bs.budgetStatus.level" :style="{ width: Math.min(100, bs.budgetStatus.pct) + '%' }" />
                </div>
                <div class="ks muted">预算 {{ money(bs.budgetStatus.budget, bs.currency) }}</div>
              </template>
              <template v-else>
                <div class="kv muted">—</div>
                <div class="ks muted">未设置预算阈值</div>
              </template>
            </div>
          </div>

          <!-- Daily Trend Chart (when provider supplies daily granularity) -->
          <div v-if="bs.dailyTrend.length" class="card panel">
            <div class="ph">
              <b>近 30 天每日消费趋势</b>
              <span class="dim">单位: {{ bs.currency }}</span>
            </div>
            <div ref="chartEl" style="height: 240px; width: 100%" />
          </div>

          <div class="grid2">
            <!-- Service Breakdown -->
            <div class="card panel">
              <div class="ph">
                <b>按云服务 / 产品拆分</b>
                <span class="dim">{{ bs.byService.length }} 项</span>
              </div>
              <table v-if="sortedByService.length" class="tbl">
                <thead>
                  <tr><th>服务/产品</th><th class="r">占比</th><th class="r">原始消费</th><th class="r">抵扣/优惠</th><th class="r">净应付</th></tr>
                </thead>
                <tbody>
                  <tr v-for="s in sortedByService" :key="s.service">
                    <td class="ellipsis">{{ s.service }}</td>
                    <td class="r" style="width: 96px">
                      <div class="share-cell">
                        <div class="share-bar"><i :style="{ width: Math.min(100, s.sharePct) + '%' }" /></div>
                        <span class="muted">{{ s.sharePct.toFixed(1) }}%</span>
                      </div>
                    </td>
                    <td class="r">{{ money(s.gross, bs.currency) }}</td>
                    <td class="r" style="color: var(--green)">-{{ money(s.credits, bs.currency) }}</td>
                    <td class="r">{{ money(s.net, bs.currency) }}</td>
                  </tr>
                </tbody>
              </table>
              <div v-else class="dim" style="padding: 16px 0">本月暂无服务消费明细。</div>
            </div>

            <!-- Grants / Coupons Breakdown -->
            <div class="card panel">
              <div class="ph">
                <b>赠金 / 代金券明细</b>
                <span class="dim">{{ bs.grantsBreakdown.length }} 项</span>
              </div>
              <table v-if="bs.grantsBreakdown.length" class="tbl">
                <thead>
                  <tr><th>名称</th><th class="r">总额</th><th class="r">已用</th><th class="r">剩余</th><th>到期日</th></tr>
                </thead>
                <tbody>
                  <tr v-for="g in bs.grantsBreakdown" :key="g.id">
                    <td class="ellipsis">{{ g.name }}</td>
                    <td class="r mono">{{ money(g.total, bs.currency) }}</td>
                    <td class="r mono">{{ money(g.used, bs.currency) }}</td>
                    <td class="r mono" :style="{ color: g.remaining > 0 ? 'var(--green)' : 'var(--dim)' }">{{ money(g.remaining, bs.currency) }}</td>
                    <td class="mono muted">{{ g.expiresAt || '—' }}</td>
                  </tr>
                </tbody>
              </table>
              <div v-else class="dim" style="padding: 16px 0">当前无有效赠金或代金券记录。</div>
            </div>
          </div>
        </template>
        <div v-else class="empty card">
          <p class="muted">该账户暂无账单数据，请点击右上角「⟳ 刷新」或「⚙ 账户与预算设置」。</p>
        </div>
      </template>
    </template>

    <CloudBillingDialog
      v-if="showDialog"
      :account="editingAccount"
      @close="showDialog = false"
      @saved="(id) => (activeView = id)"
      @deleted="() => (activeView = 'all')"
    />
  </div>
</template>

<style scoped>
.billing { padding: 18px 24px 36px; max-width: 1520px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }
.bar-top { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
.bar-top h2 { margin: 0; font-size: 19px; display: flex; align-items: center; gap: 8px; }
.bar-top .sub { font-size: 12.5px; margin-top: 2px; }
.alerts-stack { display: flex; flex-direction: column; gap: 8px; }
.alert-banner { display: flex; align-items: center; gap: 12px; padding: 10px 14px; }
.alert-banner.critical { background: var(--danger-bg); border-color: var(--danger-border); }
.alert-banner.warn { background: var(--warn-bg); border-color: var(--warn-border); }
.acct-tabs { display: flex; flex-wrap: wrap; gap: 8px; }
.atab { display: inline-flex; align-items: center; gap: 7px; padding: 7px 12px; border-radius: 10px; background: var(--panel); border: 1px solid var(--border); font-size: 13px; }
.atab.on { border-color: var(--blue); background: #1e3a5f55; color: #fff; }
.pdot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
.alert-dot { width: 7px; height: 7px; border-radius: 50%; }
.alert-dot.red { background: var(--red); }
.alert-dot.yellow { background: var(--yellow); }
.cur-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 12px; }
.cur-card { padding: 14px 16px; background: linear-gradient(135deg, #111c34, #0f172a); }
.cur-badge { padding: 2px 8px; border-radius: 6px; background: #1e3a5f; color: #7dd3fc; font-size: 12px; font-weight: 700; }
.badge.over { background: #7f1d1d; color: #fecaca; }
.cur-kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
.cur-kpis > div { display: flex; flex-direction: column; gap: 3px; font-size: 12px; }
.cur-kpis b { font-size: 15px; font-family: var(--mono); }
.acct-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 12px; }
.acct-card { padding: 14px 16px; display: flex; flex-direction: column; }
.ptag { padding: 1px 7px; border: 1px solid; border-radius: 6px; font-size: 11px; font-weight: 600; flex: none; }
.acct-nums { display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; }
.acct-nums > div { display: flex; flex-direction: column; gap: 2px; font-size: 12px; }
.acct-nums b { font-size: 15px; }
.budget-box { margin-top: 12px; }
.bar-track { height: 7px; border-radius: 99px; background: #1e293b; overflow: hidden; }
.bar-fill { height: 100%; border-radius: 99px; transition: width 0.3s; }
.bar-fill.ok { background: var(--green); }
.bar-fill.warn { background: var(--yellow); }
.bar-fill.over { background: var(--red); }
.detail-head { padding: 10px 14px; }
.warn-strip { padding: 10px 14px; background: var(--info-bg); border-color: var(--info-border); display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 12.5px; }
.kpi-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; }
.kpi { padding: 14px 16px; }
.kpi.highlight { border-color: var(--ok-border); }
.kl { display: flex; align-items: center; gap: 6px; font-size: 12.5px; color: var(--text-2); }
.kv { font-size: var(--fs-kpi); font-weight: 700; margin: 6px 0 4px; }
.ks { font-size: 12px; }
.panel { padding: 14px 16px; }
.ph { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; font-size: 13.5px; }
.tbl .r { text-align: right; }
.share-cell { display: inline-flex; align-items: center; gap: 6px; justify-content: flex-end; font-size: 11.5px; }
.share-bar { width: 42px; height: 5px; border-radius: 99px; background: var(--surface-3); overflow: hidden; }
.share-bar > i { display: block; height: 100%; border-radius: 99px; background: var(--chart-1); }
.empty { text-align: center; padding: 48px 28px; display: flex; flex-direction: column; align-items: center; gap: 12px; }
.empty p { max-width: 620px; line-height: 1.65; }
@media (max-width: 960px) { .kpi-grid { grid-template-columns: repeat(2, 1fr); } }
</style>
