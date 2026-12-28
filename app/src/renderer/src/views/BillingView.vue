<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch, nextTick } from 'vue'
import * as echarts from 'echarts/core'
import { BarChart, LineChart } from 'echarts/charts'
import { GridComponent, TooltipComponent, LegendComponent, MarkLineComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import type { CloudBillingAccount, CloudBillingSummary, CloudProvider } from '@shared/types'
import { state, billingTotalAccounts, openGcpConsoleTab, errMsg, toast } from '../store'
import { fmtMoney } from '../util'
import { readChartTheme } from '../theme/chart'
import BillingHero, { type CurrencyHeroRow } from '../components/BillingHero.vue'
import AccountTable from '../components/AccountTable.vue'
import CloudBillingDialog from '../components/CloudBillingDialog.vue'
import Icon from '../components/Icon.vue'

echarts.use([BarChart, LineChart, GridComponent, TooltipComponent, LegendComponent, MarkLineComponent, CanvasRenderer])

interface ProviderMeta {
  name: string
  short: string
  color: string
  /** Empty when there is no console to open */
  consoleUrl: string
}

const PROVIDER_META: Record<CloudProvider, ProviderMeta> = {
  gcp: { name: 'Google Cloud', short: 'GCP', color: '#4285F4', consoleUrl: 'https://console.cloud.google.com/billing' },
  aws: { name: 'AWS', short: 'AWS', color: '#FF9900', consoleUrl: 'https://us-east-1.console.aws.amazon.com/costmanagement/home' },
  azure: { name: 'Azure', short: 'Azure', color: '#0078D4', consoleUrl: 'https://portal.azure.com/#view/Microsoft_Azure_CostManagement/Menu/~/costanalysis' },
  aliyun: { name: '阿里云', short: '阿里云', color: '#FF6A00', consoleUrl: 'https://billing-cost.console.aliyun.com/home' },
  tencent: { name: '腾讯云', short: '腾讯云', color: '#00A4FF', consoleUrl: 'https://console.cloud.tencent.com/expense/rmc/accountinfo' },
  huawei: { name: '华为云', short: '华为云', color: '#CF0A2C', consoleUrl: 'https://account.huaweicloud.com/usercenter/#/userindex/allview' },
  custom: { name: '自定义云厂商', short: '自定义', color: '#8B93A1', consoleUrl: '' }
}

/** Custom providers carry their own vendor name, color and console URL on the account. */
function metaOf(acc: CloudBillingAccount): ProviderMeta {
  const base = PROVIDER_META[acc.provider]
  if (acc.provider !== 'custom') return base
  return {
    name: acc.customProviderName || base.name,
    short: acc.customProviderName || base.short,
    color: acc.customProviderColor || base.color,
    consoleUrl: acc.customConsoleUrl || ''
  }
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
const servicesExpanded = ref(false)
const chartEl = ref<HTMLDivElement>()
const chart = shallowRef<echarts.ECharts>()
let ro: ResizeObserver | null = null

const accounts = computed(() => state.cloudBillingAccounts)
const summariesMap = computed(() => state.cloudBillingSummaries)

const selectedAccount = computed(() =>
  activeView.value === 'all' ? null : accounts.value.find((a) => a.id === activeView.value) || null
)
const bs = computed(() => (selectedAccount.value ? summariesMap.value[selectedAccount.value.id] || null : null))

const currentMonthLabel = computed(() => {
  const ym = bs.value?.invoiceMonth || billingTotalAccounts.value.map((a) => summariesMap.value[a.id]).find(Boolean)?.invoiceMonth
  if (ym && ym.length >= 6) return `${ym.slice(0, 4)}年${ym.slice(4, 6)}月`
  const now = new Date()
  return `${now.getFullYear()}年${String(now.getMonth() + 1).padStart(2, '0')}月`
})

const hasCriticalAlert = computed(() => state.budgetAlerts.some((a) => a.level === 'critical'))

/** Strictly grouped per currency (no FX conversion). */
const currencyHeroRows = computed<CurrencyHeroRow[]>(() => {
  const map = new Map<string, CurrencyHeroRow>()
  for (const acc of billingTotalAccounts.value) {
    const s = summariesMap.value[acc.id]
    if (!s) continue
    const cur = (s.currency || acc.currency || 'USD').toUpperCase()
    const row = map.get(cur) || { currency: cur, items: [] }
    row.items.push({ account: acc, summary: s })
    map.set(cur, row)
  }
  return [...map.values()].sort((a, b) => a.currency.localeCompare(b.currency))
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

const visibleServicesList = computed(() =>
  servicesExpanded.value ? sortedByService.value : sortedByService.value.slice(0, 8)
)

function money(val: number | null | undefined, cur?: string): string {
  return fmtMoney(val, cur || bs.value?.currency || 'USD')
}

function fmtYm(ym: string | undefined): string {
  if (!ym || ym.length < 6) return ym || '本月'
  return `${ym.slice(0, 4)}年${ym.slice(4, 6)}月`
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
  const { consoleUrl } = metaOf(acc)
  if (consoleUrl) void window.api.openExternal(consoleUrl)
}

async function refreshAll(): Promise<void> {
  refreshing.value = true
  try {
    const res = await window.api.refreshAllCloudBilling()
    state.cloudBillingSummaries = res.summaries
    if (!res.failures.length) toast('多云账单已刷新', 'ok')
    else {
      const names = res.failures.map((x) => `${x.accountName}: ${x.message}`).join('；')
      toast(`${res.failures.length}/${res.attempted} 个账户刷新失败，仍显示旧数据。${names}`, 'error')
    }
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
    // B2: Null means the refresh was superseded by a delete/config change; never resurrect stale data
    if (s && state.cloudBillingAccounts.some((a) => a.id === acc.id)) {
      state.cloudBillingSummaries[acc.id] = s
      toast(`${acc.name} 账单已刷新`, 'ok')
    }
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
  const theme = readChartTheme()
  const numFmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })
  const dailyBudget =
    selectedAccount.value?.monthlyBudget && selectedAccount.value.monthlyBudget > 0
      ? Number((selectedAccount.value.monthlyBudget / 30).toFixed(2))
      : null
  chart.value.setOption(
    {
      animation: false,
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'axis',
        backgroundColor: theme.tooltipBg,
        borderColor: theme.border,
        textStyle: { color: theme.text, fontSize: 12 },
        valueFormatter: (v: unknown) => money(Number(v), cur)
      },
      legend: {
        top: 0,
        right: 8,
        textStyle: { color: theme.axis, fontSize: 11.5 },
        itemWidth: 10,
        itemHeight: 6
      },
      grid: { top: 32, left: 60, right: 16, bottom: 26 },
      xAxis: {
        type: 'category',
        data: trend.map((d) => d.date.slice(5)),
        axisLine: { lineStyle: { color: theme.grid } },
        axisLabel: { color: theme.axis, fontSize: 11 }
      },
      yAxis: {
        type: 'value',
        splitLine: { lineStyle: { color: theme.grid } },
        axisLabel: { color: theme.axis, fontSize: 11, formatter: (v: number) => `${CURRENCY_SYM[cur] || ''}${numFmt.format(v)}` }
      },
      series: [
        { name: '原始消费', type: 'bar', barMaxWidth: 14, itemStyle: { color: theme.series1, borderRadius: [3, 3, 0, 0] }, data: trend.map((d) => Number(d.gross.toFixed(2))) },
        { name: '抵扣', type: 'bar', barMaxWidth: 14, itemStyle: { color: theme.series5, borderRadius: [3, 3, 0, 0] }, data: trend.map((d) => Number(d.promo.toFixed(2))) },
        {
          name: '净应付',
          type: 'line',
          smooth: false,
          symbolSize: 4,
          lineStyle: { width: 1.75, color: theme.series2 },
          itemStyle: { color: theme.series2 },
          data: trend.map((d) => Number(d.net.toFixed(2))),
          ...(dailyBudget
            ? {
                markLine: {
                  silent: true,
                  symbol: 'none',
                  lineStyle: { color: theme.warn, type: 'dashed', width: 1.2 },
                  label: {
                    formatter: `日均预算 ${money(dailyBudget, cur)}`,
                    color: theme.warn,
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
    servicesExpanded.value = false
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
    <!-- Top page header -->
    <header class="bar-top">
      <div class="head-left">
        <h1>多云账单</h1>
        <span class="muted month-tag">{{ currentMonthLabel }}</span>
      </div>
      <div class="grow" />
      <div class="row">
        <button v-if="accounts.length" :disabled="refreshing" @click="refreshAll">
          <Icon name="refresh" :size="14" :class="{ spin: refreshing }" /> 刷新全部
        </button>
        <button class="primary" @click="openAddDialog">
          <Icon name="plus" :size="14" /> 添加账户
        </button>
      </div>
    </header>

    <!-- Single-line collapsible Alerts bar -->
    <div v-if="state.budgetAlerts.length" class="alert-bar card" :class="{ crit: hasCriticalAlert }">
      <button type="button" class="alert-head" @click="alertsExpanded = !alertsExpanded">
        <Icon name="alert" :size="15" :style="{ color: hasCriticalAlert ? 'var(--danger)' : 'var(--warn)' }" />
        <span class="alert-summary ellipsis">
          <b>{{ state.budgetAlerts.length }} 条预算告警</b>
          <span class="muted"> · {{ state.budgetAlerts[0].title }}</span>
        </span>
        <span class="grow" />
        <span class="dim alert-toggle">
          {{ alertsExpanded ? '收起' : '展开' }}
          <Icon :name="alertsExpanded ? 'chevron-up' : 'chevron-down'" :size="13" />
        </span>
      </button>
      <div v-if="alertsExpanded" class="alert-list">
        <div v-for="a in state.budgetAlerts" :key="a.id" class="alert-item">
          <i class="dot" :style="{ background: a.level === 'critical' ? 'var(--danger)' : 'var(--warn)' }" />
          <div class="grow min0">
            <div class="ai-t">{{ a.title }}</div>
            <div class="dim ai-m">{{ a.message }}</div>
          </div>
          <button class="ghost sm" @click="activeView = a.accountId">查看</button>
        </div>
      </div>
    </div>

    <!-- Empty Onboarding -->
    <div v-if="!accounts.length" class="empty card">
      <div class="big"><Icon name="credit-card" :size="40" style="color: var(--text-3)" /></div>
      <h2>统一管理多云账单、赠金余额与月度预算</h2>
      <p class="muted">
        支持 GCP (BigQuery)、AWS (Cost Explorer)、Azure (Cost Management)、阿里云 (BSSOpenApi)、腾讯云 (Billing v3) 与华为云 (BSS v2)，均使用只读 API 与系统级加密存储；其他厂商可通过「自定义云厂商」接入 JSON API 或手动记账。
      </p>
      <div class="row" style="justify-content: center; flex-wrap: wrap; gap: 10px">
        <button class="primary" @click="openAddDialog"><Icon name="plus" :size="14" /> 添加第一个云账户</button>
        <button @click="addDemoSuite">生成多云演示数据</button>
      </div>
    </div>

    <template v-else>
      <!-- VIEW A: Multi-Cloud Overview -->
      <template v-if="activeView === 'all'">
        <!-- Per-Currency Hero Strips -->
        <div v-if="currencyHeroRows.length" class="hero-stack">
          <BillingHero v-for="row in currencyHeroRows" :key="row.currency" :row="row" />
        </div>

        <!-- Account Table -->
        <AccountTable
          :accounts="accounts"
          :summaries="summariesMap"
          :alerts="state.budgetAlerts"
          :provider-meta="PROVIDER_META"
          @select="(id) => (activeView = id)"
          @refresh="refreshOne"
          @edit="openEditDialog"
        />
      </template>

      <!-- VIEW B: Single Cloud Account Detail -->
      <template v-else-if="selectedAccount">
        <div class="detail-bar card">
          <button class="ghost sm" @click="activeView = 'all'">
            <Icon name="arrow-left" :size="13" /> 全部账单
          </button>
          <span class="v-sep" />
          <div class="acct-switcher">
            <button
              v-for="acc in accounts"
              :key="acc.id"
              class="sw-btn"
              :class="{ on: acc.id === selectedAccount.id }"
              :title="metaOf(acc).name"
              @click="activeView = acc.id"
            >
              <span class="pdot" :style="{ background: metaOf(acc).color }" />
              <span>{{ acc.name }}</span>
              <span v-if="acc.provider === 'custom' && metaOf(acc).short !== acc.name" class="dim">{{ metaOf(acc).short }}</span>
            </button>
          </div>
          <span class="grow" />
          <div class="row">
            <button v-if="selectedAccount.provider === 'gcp'" class="sm" @click="openProviderConsole(selectedAccount, true)">
              <Icon name="gift" :size="12" /> 查赠金页
            </button>
            <button v-if="metaOf(selectedAccount).consoleUrl" class="sm" @click="openProviderConsole(selectedAccount)">
              <Icon name="external-link" :size="12" /> 官方控制台
            </button>
            <button class="sm" :disabled="refreshing" @click="refreshOne(selectedAccount)">
              <Icon name="refresh" :size="12" :class="{ spin: refreshing }" /> 刷新
            </button>
            <button class="sm" @click="openEditDialog(selectedAccount)">
              <Icon name="settings" :size="12" /> 设置
            </button>
          </div>
        </div>

        <template v-if="bs">
          <div v-for="(w, i) in bs.warnings" :key="i" class="warn-strip card">
            <span class="row"><Icon name="info" :size="14" style="color: var(--info)" /> {{ w }}</span>
            <button
              v-if="selectedAccount.provider === 'gcp' && extractUrl(w)"
              class="sm"
              @click="openGcpConsoleTab(extractUrl(w)!, '启用 GCP API')"
            >
              <Icon name="external-link" :size="12" /> 内置浏览器打开
            </button>
          </div>

          <!-- Unified 4-cell KPI Strip (neutral amounts; only budget status colored) -->
          <div class="kpi-strip card">
            <div class="kpi-cell">
              <div class="kl">{{ fmtYm(bs.invoiceMonth) }} 净应付 · 更新于 {{ new Date(bs.fetchedAt).toLocaleString() }}</div>
              <div class="kv display-num">{{ money(bs.monthNetCost, bs.currency) }}</div>
              <div class="ks muted">
                抵扣 -{{ money(bs.monthPromoDeduction + bs.monthOtherDiscounts, bs.currency) }}
              </div>
            </div>

            <div class="kpi-cell">
              <div class="kl">原始消费</div>
              <div class="kv display-num">{{ money(bs.monthGrossCost, bs.currency) }}</div>
              <div class="ks muted">上月 {{ money(bs.prevMonthGrossCost, bs.currency) }}</div>
            </div>

            <div class="kpi-cell">
              <div class="kl">剩余赠金 / 余额</div>
              <div class="kv display-num">{{ money(bs.totalCreditRemaining, bs.currency) }}</div>
              <div class="ks muted">
                <template v-if="bs.cashBalance != null">现金余额 {{ money(bs.cashBalance, bs.currency) }}</template>
                <template v-else-if="bs.estimatedRunwayDays != null">预计可用 {{ bs.estimatedRunwayDays }} 天</template>
                <template v-else>总登记 {{ money(bs.totalCreditGranted, bs.currency) }}</template>
              </div>
            </div>

            <div class="kpi-cell">
              <div class="kl">月度预算</div>
              <template v-if="bs.budgetStatus">
                <div
                  class="kv display-num"
                  :style="{
                    color:
                      bs.budgetStatus.level === 'over'
                        ? 'var(--danger)'
                        : bs.budgetStatus.level === 'warn'
                          ? 'var(--warn)'
                          : 'var(--text-1)'
                  }"
                >
                  {{ bs.budgetStatus.pct }}<span class="kv-u">%</span>
                </div>
                <div class="bar" style="height: 4px; margin: 2px 0">
                  <i
                    :style="{
                      width: Math.min(100, bs.budgetStatus.pct) + '%',
                      background:
                        bs.budgetStatus.level === 'over'
                          ? 'var(--danger)'
                          : bs.budgetStatus.level === 'warn'
                            ? 'var(--warn)'
                            : 'var(--meter)'
                    }"
                  />
                </div>
                <div class="ks muted">预算 {{ money(bs.budgetStatus.budget, bs.currency) }}</div>
              </template>
              <template v-else>
                <div class="kv display-num dim">—</div>
                <div class="ks dim">未设置预算阈值</div>
              </template>
            </div>
          </div>

          <!-- Daily Trend Chart -->
          <div v-if="bs.dailyTrend.length" class="card panel">
            <div class="ph">
              <span class="panel-title">近 30 天每日消费趋势</span>
              <span class="dim mono" style="font-size: 11px">{{ bs.currency }}</span>
            </div>
            <div ref="chartEl" style="height: 230px; width: 100%" />
          </div>

          <div class="grid2">
            <!-- Service Breakdown (row-background share bar, top 8 expandable) -->
            <div class="card panel">
              <div class="ph">
                <span class="panel-title">按服务拆分</span>
                <span class="dim">{{ bs.byService.length }} 项</span>
              </div>
              <template v-if="sortedByService.length">
                <table class="tbl svc-tbl">
                  <thead>
                    <tr>
                      <th>服务 / 产品</th>
                      <th class="r">占比</th>
                      <th class="r">原始消费</th>
                      <th class="r">抵扣</th>
                      <th class="r">净应付</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr
                      v-for="s in visibleServicesList"
                      :key="s.service"
                      :style="{
                        background: `linear-gradient(90deg, rgba(106,161,255,0.10) ${Math.min(100, s.sharePct)}%, transparent ${Math.min(100, s.sharePct)}%)`
                      }"
                    >
                      <td class="ellipsis" style="max-width: 220px" :title="s.service">{{ s.service }}</td>
                      <td class="r muted">{{ s.sharePct.toFixed(1) }}%</td>
                      <td class="r muted">{{ money(s.gross, bs.currency) }}</td>
                      <td class="r muted">{{ s.credits > 0 ? '-' + money(s.credits, bs.currency) : '—' }}</td>
                      <td class="r net-col">{{ money(s.net, bs.currency) }}</td>
                    </tr>
                  </tbody>
                </table>
                <div v-if="sortedByService.length > 8" class="expand-row">
                  <button class="ghost sm" @click="servicesExpanded = !servicesExpanded">
                    {{ servicesExpanded ? '收起' : `展开其余 ${sortedByService.length - 8} 项` }}
                  </button>
                </div>
              </template>
              <div v-else class="dim" style="padding: 16px 0">本月暂无服务消费明细。</div>
            </div>

            <!-- Grants / Coupons Breakdown -->
            <div class="card panel">
              <div class="ph">
                <span class="panel-title">赠金 / 代金券明细</span>
                <span class="dim">{{ bs.grantsBreakdown.length }} 项</span>
              </div>
              <table v-if="bs.grantsBreakdown.length" class="tbl">
                <thead>
                  <tr>
                    <th>名称</th>
                    <th class="r">总额</th>
                    <th class="r">已用</th>
                    <th class="r">剩余</th>
                    <th>到期日</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="g in bs.grantsBreakdown" :key="g.id">
                    <td class="ellipsis" style="max-width: 180px" :title="g.name">{{ g.name }}</td>
                    <td class="r muted">{{ money(g.total, bs.currency) }}</td>
                    <td class="r muted">{{ money(g.used, bs.currency) }}</td>
                    <td class="r" :class="g.remaining > 0 ? 'net-col' : 'dim'">{{ money(g.remaining, bs.currency) }}</td>
                    <td class="mono muted">{{ g.expiresAt || '—' }}</td>
                  </tr>
                </tbody>
              </table>
              <div v-else class="dim" style="padding: 16px 0">当前无有效赠金或代金券记录。</div>
            </div>
          </div>
        </template>
        <div v-else class="empty card">
          <p class="muted">该账户暂无账单数据，请点击右上角刷新或检查配置。</p>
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
.billing {
  padding: 20px 24px 36px;
  max-width: 1520px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.bar-top {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.head-left {
  display: flex;
  align-items: baseline;
  gap: 10px;
}

h1 {
  margin: 0;
  font-size: var(--fs-xl);
  font-weight: 600;
}

.month-tag {
  font-size: var(--fs-sm);
}

.alert-bar {
  overflow: hidden;
  border-color: var(--warn-border);
}

.alert-bar.crit {
  border-color: var(--danger-border);
}

.alert-head {
  width: 100%;
  border: 0;
  border-radius: 0;
  background: transparent;
  padding: 9px 14px;
  font-size: var(--fs-sm);
  display: flex;
  align-items: center;
  gap: 8px;
}

.alert-head:hover {
  background: var(--surface-3);
}

.alert-summary {
  min-width: 0;
  text-align: left;
}

.alert-toggle {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: var(--fs-xs);
  flex: none;
}

.alert-list {
  border-top: 1px solid var(--border);
  padding: 6px 14px;
  display: flex;
  flex-direction: column;
}

.alert-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 0;
  border-bottom: 1px solid var(--border);
}

.alert-item:last-child {
  border-bottom: 0;
}

.alert-item .dot {
  width: 7px;
  height: 7px;
}

.min0 {
  min-width: 0;
}

.ai-t {
  font-size: var(--fs-base);
  font-weight: 500;
}

.ai-m {
  font-size: var(--fs-xs);
  margin-top: 2px;
}

.hero-stack {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.detail-bar {
  padding: 8px 12px;
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.v-sep {
  width: 1px;
  height: 18px;
  background: var(--border2);
}

.acct-switcher {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.sw-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  font-size: var(--fs-sm);
  background: transparent;
  border-color: transparent;
  color: var(--text-2);
  border-radius: var(--radius-sm);
}

.sw-btn:hover {
  background: var(--surface-3);
  color: var(--text-1);
}

.sw-btn.on {
  background: var(--surface-4);
  color: var(--text-1);
  border-color: var(--border2);
}

.pdot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: none;
}

.warn-strip {
  padding: 9px 14px;
  background: var(--info-bg);
  border-color: var(--info-border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: var(--fs-sm);
}

.kpi-strip {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  overflow: hidden;
}

.kpi-cell {
  padding: 15px 18px;
  border-right: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.kpi-cell:last-child {
  border-right: 0;
}

.kl {
  font-size: var(--fs-xs);
  font-weight: 600;
  color: var(--text-3);
  letter-spacing: 0.03em;
}

.kv {
  font-size: 26px;
  font-weight: 600;
  line-height: 1.05;
  color: var(--text-1);
}

.kv-u {
  font-family: var(--font-sans);
  font-size: var(--fs-base);
  font-weight: 400;
  color: var(--text-3);
  margin-left: 2px;
}

.ks {
  font-size: var(--fs-sm);
}

.panel {
  padding: 14px 16px;
}

.ph {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 10px;
}

.panel-title {
  font-size: var(--fs-base);
  font-weight: 600;
  color: var(--text-1);
}

.tbl .r {
  text-align: right;
}

.net-col {
  font-weight: 500;
  color: var(--text-1);
}

.expand-row {
  padding-top: 8px;
  display: flex;
  justify-content: center;
}

.empty {
  text-align: center;
  padding: 48px 28px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
}

.empty h2 {
  margin: 0;
  font-size: var(--fs-lg);
  font-weight: 600;
}

.empty p {
  max-width: 580px;
  line-height: 1.65;
  font-size: var(--fs-base);
  margin: 0;
}

@media (max-width: 960px) {
  .kpi-strip {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .kpi-cell {
    border-bottom: 1px solid var(--border);
  }
  .kpi-cell:nth-child(2n) {
    border-right: 0;
  }
  .kpi-cell:nth-last-child(-n + 2) {
    border-bottom: 0;
  }
}
</style>
