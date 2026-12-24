<script setup lang="ts">
import { computed, ref } from 'vue'
import type { VmConfig } from '@shared/types'
import { state, healthCounts, openBilling, refreshVms, errMsg, toast, askConfirm } from '../store'
import { fmtMoney } from '../util'
import VmCard from '../components/VmCard.vue'
import VmDialog from '../components/VmDialog.vue'
import Icon from '../components/Icon.vue'

const editing = ref<VmConfig | null>(null)
const adding = ref(false)
const filter = ref('')
const statusFilter = ref<'all' | 'online' | 'offline' | 'alert'>('all')
const sortBy = ref<'default' | 'name' | 'status' | 'cpu'>('default')

const vms = computed(() => {
  const q = filter.value.trim().toLowerCase()
  const list = state.vms.filter((v) => {
    if (q && !v.name.toLowerCase().includes(q) && !v.host.toLowerCase().includes(q)) return false
    const st = state.statuses[v.id]?.state
    const c = healthCounts(v.id)
    const hasBad = c.down + c.degraded > 0
    if (statusFilter.value === 'online' && st !== 'connected') return false
    if (statusFilter.value === 'offline' && st === 'connected') return false
    if (statusFilter.value === 'alert' && !hasBad && st !== 'error' && st !== 'no-agent') return false
    return true
  })
  if (sortBy.value === 'name') {
    return [...list].sort((a, b) => a.name.localeCompare(b.name))
  }
  if (sortBy.value === 'status') {
    const rank = (id: string): number => {
      const s = state.statuses[id]?.state
      if (s === 'error') return 0
      if (s === 'no-agent') return 1
      if (s === 'connected') return 2
      if (s === 'connecting') return 3
      return 4
    }
    return [...list].sort((a, b) => rank(a.id) - rank(b.id))
  }
  if (sortBy.value === 'cpu') {
    return [...list].sort((a, b) => (state.metrics[b.id]?.cpu.percent ?? -1) - (state.metrics[a.id]?.cpu.percent ?? -1))
  }
  return list
})

const summary = computed(() => {
  let online = 0
  let svc = 0
  let bad = 0
  for (const v of state.vms) {
    if (state.statuses[v.id]?.state === 'connected') online++
    const c = healthCounts(v.id)
    svc += Object.values(c).reduce((a, b) => a + b, 0)
    bad += c.down + c.degraded
  }
  return { total: state.vms.length, online, svc, bad }
})

const multiCloudByCurrency = computed(() => {
  const map = new Map<string, { currency: string; gross: number; net: number; credit: number; cash: number }>()
  for (const acc of state.cloudBillingAccounts) {
    const s = state.cloudBillingSummaries[acc.id]
    if (!s) continue
    const cur = (s.currency || acc.currency || 'USD').toUpperCase()
    const g = map.get(cur) || { currency: cur, gross: 0, net: 0, credit: 0, cash: 0 }
    g.gross += Math.max(0, s.monthGrossCost || 0)
    g.net += s.monthNetCost || 0
    g.credit += Math.max(0, s.totalCreditRemaining || 0)
    g.cash += Math.max(0, s.cashBalance || 0)
    map.set(cur, g)
  }
  return [...map.values()].sort((a, b) => a.currency.localeCompare(b.currency))
})

async function remove(vm: VmConfig): Promise<void> {
  const ok = await askConfirm({
    title: `删除虚拟机「${vm.name}」`,
    message: '仅从本地监控列表移除，不会影响远程云服务器本身及已安装的 Agent。',
    confirmText: '确认删除',
    danger: true
  })
  if (!ok) return
  try {
    await window.api.deleteVm(vm.id)
    await refreshVms()
    toast(`已移除「${vm.name}」`, 'ok')
  } catch (e) {
    toast(errMsg(e), 'error')
  }
}

async function addDemo(): Promise<void> {
  const n = state.vms.filter((v) => v.kind === 'demo').length + 1
  const names = ['Tokyo-Server-1', 'Singapore-Prod', 'Oregon-Edge', 'Sydney-Node', 'Frankfurt-DB']
  await window.api.saveVm({
    id: '',
    name: names[(n - 1) % names.length] + (n > names.length ? `-${n}` : ''),
    kind: 'demo',
    host: '',
    port: 22,
    username: 'demo',
    authType: 'key',
    agentPort: 9527,
    gcpZone: ['ap-northeast-1', 'ap-southeast-1', 'us-west-1', 'ap-southeast-2', 'eu-central-1'][(n - 1) % 5]
  })
  await refreshVms()
}
</script>

<template>
  <div class="overview">
    <header class="top">
      <div>
        <h1>虚拟机总览</h1>
        <div class="kpi-pills num">
          <button class="kpill" :class="{ on: statusFilter === 'all' }" @click="statusFilter = 'all'">
            <span class="muted">全部主机</span><b>{{ summary.total }}</b>
          </button>
          <button
            class="kpill"
            :class="{ on: statusFilter === 'online' }"
            @click="statusFilter = statusFilter === 'online' ? 'all' : 'online'"
          >
            <i class="dot" style="background: var(--green)" /><span class="muted">在线</span><b>{{ summary.online }}</b>
          </button>
          <div class="kpill static">
            <span class="muted">监控服务</span><b>{{ summary.svc }}</b>
          </div>
          <button
            class="kpill"
            :class="{ on: statusFilter === 'alert', hasbad: summary.bad > 0 }"
            @click="statusFilter = statusFilter === 'alert' ? 'all' : 'alert'"
          >
            <i class="dot" :style="{ background: summary.bad > 0 ? 'var(--red)' : 'var(--gray)' }" />
            <span class="muted">异常</span>
            <b :style="{ color: summary.bad > 0 ? 'var(--danger)' : '' }">{{ summary.bad }}</b>
          </button>
        </div>
      </div>
      <div class="row" style="flex-wrap: wrap">
        <input v-model="filter" placeholder="搜索名称 / IP" style="width: 180px" />
        <select v-model="statusFilter" aria-label="按状态筛选" style="width: 112px">
          <option value="all">全部状态</option>
          <option value="online">仅在线</option>
          <option value="offline">离线/异常</option>
          <option value="alert">有异常告警</option>
        </select>
        <select v-model="sortBy" aria-label="排序方式" style="width: 116px">
          <option value="default">默认排序</option>
          <option value="name">按名称</option>
          <option value="status">按状态</option>
          <option value="cpu">按 CPU 降序</option>
        </select>
        <button @click="addDemo">＋ 演示 VM</button>
        <button class="primary" @click="adding = true">＋ 添加虚拟机</button>
      </div>
    </header>

    <!-- Multi-Cloud Billing & Budget Quick Strip -->
    <div
      class="billing-strip card num"
      :class="{
        'strip-crit': state.budgetAlerts.some((a) => a.level === 'critical'),
        'strip-warn': !state.budgetAlerts.some((a) => a.level === 'critical') && state.budgetAlerts.length > 0
      }"
      role="button"
      tabindex="0"
      aria-label="打开多云账单与预算中心"
      @click="openBilling"
      @keydown.enter.self="openBilling"
      @keydown.space.self.prevent="openBilling"
    >
      <template v-if="multiCloudByCurrency.length">
        <div class="bs-left">
          <span class="bs-ico">
            <Icon
              v-if="state.budgetAlerts.length"
              name="alert"
              :size="18"
              :style="{ color: state.budgetAlerts.some((a) => a.level === 'critical') ? 'var(--danger)' : 'var(--warn)' }"
            />
            <Icon v-else name="credit-card" :size="18" style="color: var(--info)" />
          </span>
          <div>
            <div class="row" style="gap: 6px">
              <b>多云账单</b>
              <span class="badge">{{ state.cloudBillingAccounts.length }} 个云账户</span>
              <span
                v-if="state.budgetAlerts.length"
                class="bs-alert-txt"
                :style="{ color: state.budgetAlerts.some((a) => a.level === 'critical') ? 'var(--danger)' : 'var(--warn)' }"
              >
                · {{ state.budgetAlerts[0].title }}
              </span>
            </div>
          </div>
        </div>
        <div class="bs-metrics">
          <template v-for="g in multiCloudByCurrency" :key="g.currency">
            <div class="bs-pair">
              <span class="muted">{{ g.currency }} 本月</span>
              <b style="color: var(--info)">{{ fmtMoney(g.gross, g.currency) }}</b>
            </div>
            <div class="bs-pair">
              <span class="muted">{{ g.currency }} 余/赠</span>
              <b style="color: var(--ok)">{{ fmtMoney(g.credit + g.cash, g.currency) }}</b>
            </div>
          </template>
        </div>
        <span class="muted bs-go">账单中心 <Icon name="arrow-right" :size="14" /></span>
      </template>
      <template v-else>
        <div class="bs-left">
          <span class="bs-ico"><Icon name="credit-card" :size="18" style="color: var(--info)" /></span>
          <div>
            <b>多云账单与预算中心</b>
            <span class="muted" style="font-size: 12px; margin-left: 8px">
              支持 GCP / AWS / Azure / 阿里云 / 腾讯云 / 华为云
            </span>
          </div>
        </div>
        <span class="muted bs-go">配置 / 查看 <Icon name="arrow-right" :size="14" /></span>
      </template>
    </div>

    <div v-if="!state.vms.length" class="empty card">
      <div class="big"><Icon name="monitor" :size="44" style="color: var(--text-3)" /></div>
      <h2>还没有服务器</h2>
      <p class="muted">通过 SSH 添加任意 Linux 云服务器（GCP / AWS / VPS 等）。软件支持经代理连接，在主机上安装轻量 Agent 采集指标与发现服务，并内置浏览器与 SSH 终端。</p>
      <div class="row" style="justify-content: center">
        <button class="primary" @click="adding = true">＋ 添加服务器</button>
        <button @click="addDemo">先用演示数据体验</button>
      </div>
    </div>

    <div v-else class="grid">
      <VmCard v-for="vm in vms" :key="vm.id" :vm="vm" @edit="editing = vm" @remove="remove(vm)" />
    </div>

    <VmDialog v-if="adding" @close="adding = false" />
    <VmDialog v-if="editing" :vm="editing" @close="editing = null" />
  </div>
</template>

<style scoped>
.overview { padding: 22px 26px 40px; max-width: 1800px; margin: 0 auto; }
.top { display: flex; align-items: flex-end; justify-content: space-between; margin-bottom: 20px; gap: 16px; flex-wrap: wrap; }
h1 { margin: 0 0 8px; font-size: 22px; font-weight: 600; }
.kpi-pills { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.kpill {
  display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px;
  border-radius: var(--radius-md); background: var(--surface-2); border: 1px solid var(--border);
  font-size: var(--fs-sm); color: var(--text-1);
}
.kpill.static { cursor: default; }
.kpill.on { border-color: var(--blue); background: var(--info-bg); }
.kpill.hasbad { border-color: var(--danger-border); }
.kpill b { font-size: var(--fs-md); }
.billing-strip { padding: 10px 16px; margin-bottom: 18px; display: flex; align-items: center; justify-content: space-between; gap: 16px; cursor: pointer; transition: border-color var(--dur-base) var(--ease-out), background var(--dur-base) var(--ease-out); flex-wrap: wrap; }
.billing-strip:hover { border-color: var(--border2); background: var(--surface-3); }
.billing-strip.strip-warn { border-color: var(--warn-border); background: var(--warn-bg); }
.billing-strip.strip-crit { border-color: var(--danger-border); background: var(--danger-bg); }
.bs-left { display: flex; align-items: center; gap: 10px; }
.bs-ico { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; border-radius: 8px; background: var(--surface-1); border: 1px solid var(--border); }
.bs-alert-txt { font-size: var(--fs-sm); font-weight: 500; }
.bs-metrics { display: flex; gap: 20px; flex-wrap: wrap; }
.bs-pair { display: flex; align-items: baseline; gap: 6px; font-size: var(--fs-sm); }
.bs-pair b { font-size: var(--fs-md); }
.bs-go { display: inline-flex; align-items: center; gap: 4px; font-size: var(--fs-sm); }
.badge.demo { font-size: 10px; padding: 0 6px; color: var(--purple); border-color: #4c2a7a; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(340px, 1fr)); gap: 16px; }
.empty { padding: 60px 20px; text-align: center; max-width: 620px; margin: 60px auto; }
.empty .big { font-size: 48px; }
.empty h2 { margin: 10px 0 6px; font-weight: 600; }
.empty p { line-height: 1.7; margin: 0 0 20px; }
</style>
