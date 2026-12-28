<script setup lang="ts">
import { computed, ref } from 'vue'
import type { VmConfig } from '@shared/types'
import { state, billingTotalAccounts, healthCounts, openBilling, refreshVms, errMsg, toast, askConfirm } from '../store'
import { fmtMoney } from '../util'
import VmCard from '../components/VmCard.vue'
import VmTable from '../components/VmTable.vue'
import VmDialog from '../components/VmDialog.vue'
import Icon from '../components/Icon.vue'

const editing = ref<VmConfig | null>(null)
const adding = ref(false)
const filter = ref('')
const statusFilter = ref<'all' | 'online' | 'offline' | 'alert'>('all')
const sortBy = ref<'default' | 'name' | 'status' | 'cpu'>('default')

const savedMode = localStorage.getItem('vmmon:overviewMode') as 'card' | 'table' | null
const userViewMode = ref<'card' | 'table' | null>(savedMode === 'card' || savedMode === 'table' ? savedMode : null)

const effectiveViewMode = computed<'card' | 'table'>(() => {
  if (userViewMode.value) return userViewMode.value
  return state.vms.length > 8 ? 'table' : 'card'
})

function setViewMode(mode: 'card' | 'table'): void {
  userViewMode.value = mode
  try {
    localStorage.setItem('vmmon:overviewMode', mode)
  } catch {
    /* ignore */
  }
}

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
  let issues = 0
  for (const v of state.vms) {
    const st = state.statuses[v.id]?.state
    if (st === 'connected') online++
    const c = healthCounts(v.id)
    if (c.down + c.degraded > 0 || st === 'error' || st === 'no-agent') issues++
  }
  return { total: state.vms.length, online, offline: state.vms.length - online, issues }
})

const multiCloudByCurrency = computed(() => {
  const map = new Map<string, { currency: string; net: number }>()
  for (const acc of billingTotalAccounts.value) {
    const s = state.cloudBillingSummaries[acc.id]
    if (!s) continue
    const cur = (s.currency || acc.currency || 'USD').toUpperCase()
    const g = map.get(cur) || { currency: cur, net: 0 }
    g.net += s.monthNetCost || 0
    map.set(cur, g)
  }
  return [...map.values()].sort((a, b) => a.currency.localeCompare(b.currency))
})

const topAlert = computed(() => {
  if (!state.budgetAlerts.length) return null
  return state.budgetAlerts.find((a) => a.level === 'critical') || state.budgetAlerts[0]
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
  <div class="overview num">
    <header class="top">
      <div class="top-left">
        <h1>总览</h1>
        <span class="top-stats muted">
          {{ summary.total }} 台主机 / {{ summary.online }} 在线<template v-if="summary.issues > 0">
            / <span class="issue-cnt">{{ summary.issues }} 异常</span>
          </template>
        </span>
      </div>

      <div class="top-tools">
        <div class="seg" role="group" aria-label="按状态筛选">
          <button :class="{ on: statusFilter === 'all' }" @click="statusFilter = 'all'">全部</button>
          <button :class="{ on: statusFilter === 'online' }" @click="statusFilter = 'online'">在线</button>
          <button :class="{ on: statusFilter === 'offline' }" @click="statusFilter = 'offline'">离线</button>
          <button :class="{ on: statusFilter === 'alert' }" @click="statusFilter = 'alert'">有异常</button>
        </div>
        <input v-model="filter" placeholder="搜索名称 / IP" style="width: 164px" />
        <select v-if="effectiveViewMode === 'card'" v-model="sortBy" aria-label="排序方式" style="width: 112px">
          <option value="default">默认排序</option>
          <option value="name">按名称</option>
          <option value="status">按状态</option>
          <option value="cpu">按 CPU</option>
        </select>
        <div class="seg" role="group" aria-label="视图切换">
          <button :class="{ on: effectiveViewMode === 'card' }" title="卡片视图" aria-label="卡片视图" @click="setViewMode('card')">
            <Icon name="layout-grid" :size="13" />
          </button>
          <button :class="{ on: effectiveViewMode === 'table' }" title="表格视图" aria-label="表格视图" @click="setViewMode('table')">
            <Icon name="list" :size="13" />
          </button>
        </div>
        <button @click="addDemo"><Icon name="plus" :size="13" /> 演示</button>
        <button class="primary" @click="adding = true"><Icon name="plus" :size="13" /> 添加主机</button>
      </div>
    </header>

    <!-- Slim 36px Multi-Cloud Billing Strip -->
    <div
      class="billing-strip card"
      role="button"
      tabindex="0"
      aria-label="打开多云账单与预算中心"
      @click="openBilling"
      @keydown.enter.self="openBilling"
      @keydown.space.self.prevent="openBilling"
    >
      <span class="bs-title">账单</span>
      <template v-if="multiCloudByCurrency.length">
        <div class="bs-nums">
          <span v-for="g in multiCloudByCurrency" :key="g.currency" class="bs-cur">
            <span class="dim mono">{{ g.currency }}</span>
            <b class="display-num">{{ fmtMoney(g.net, g.currency) }}</b>
            <span class="dim">净应付</span>
          </span>
        </div>
        <span class="grow" />
        <span
          v-if="topAlert"
          class="bs-alert ellipsis"
          :style="{ color: topAlert.level === 'critical' ? 'var(--danger)' : 'var(--warn)' }"
        >
          <i class="dot" :style="{ background: topAlert.level === 'critical' ? 'var(--danger)' : 'var(--warn)' }" />
          {{ topAlert.title }}
        </span>
      </template>
      <template v-else>
        <span class="muted bs-empty">配置 GCP / AWS / Azure / 阿里云 / 腾讯云 / 华为云账单与预算监控</span>
        <span class="grow" />
      </template>
      <Icon name="chevron-right" :size="14" class="dim" />
    </div>

    <div v-if="!state.vms.length" class="empty card">
      <div class="big"><Icon name="monitor" :size="40" style="color: var(--text-3)" /></div>
      <h2>还没有主机</h2>
      <p class="muted">通过 SSH 添加任意 Linux 云服务器（GCP / AWS / VPS 等）。支持经代理连接，在主机上安装轻量 Agent 采集指标与发现服务，并内置浏览器与 SSH 终端。</p>
      <div class="row" style="justify-content: center">
        <button class="primary" @click="adding = true"><Icon name="plus" :size="14" /> 添加主机</button>
        <button @click="addDemo">先用演示数据体验</button>
      </div>
    </div>

    <template v-else>
      <div v-if="!vms.length" class="empty-filter card muted">
        没有符合筛选条件的主机
      </div>
      <div v-else-if="effectiveViewMode === 'card'" class="grid">
        <VmCard v-for="vm in vms" :key="vm.id" :vm="vm" @edit="editing = vm" @remove="remove(vm)" />
      </div>
      <VmTable v-else :vms="vms" @edit="(vm) => (editing = vm)" @remove="remove" />
    </template>

    <VmDialog v-if="adding" @close="adding = false" />
    <VmDialog v-if="editing" :vm="editing" @close="editing = null" />
  </div>
</template>

<style scoped>
.overview {
  padding: 20px 24px 36px;
  max-width: 1800px;
  margin: 0 auto;
}

.top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 14px;
  gap: 12px;
  flex-wrap: wrap;
}

.top-left {
  display: flex;
  align-items: baseline;
  gap: 12px;
}

h1 {
  margin: 0;
  font-size: var(--fs-xl);
  font-weight: 600;
}

.top-stats {
  font-size: var(--fs-sm);
}

.issue-cnt {
  color: var(--danger);
  font-weight: 500;
}

.top-tools {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.top-tools .seg button {
  padding: 3px 9px;
  font-size: var(--fs-sm);
}

.billing-strip {
  min-height: 36px;
  padding: 0 14px;
  margin-bottom: 16px;
  display: flex;
  align-items: center;
  gap: 14px;
  cursor: pointer;
  font-size: var(--fs-sm);
  transition: border-color var(--dur-fast) var(--ease-out), background var(--dur-fast) var(--ease-out);
}

.billing-strip:hover {
  border-color: var(--border-hover);
  background: var(--surface-3);
}

.bs-title {
  font-weight: 600;
  color: var(--text-2);
  flex: none;
}

.bs-nums {
  display: flex;
  align-items: center;
  gap: 18px;
  flex-wrap: wrap;
}

.bs-cur {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
}

.bs-cur b {
  font-size: var(--fs-base);
  font-weight: 600;
  color: var(--text-1);
}

.bs-alert {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fs-sm);
  font-weight: 500;
  max-width: 320px;
}

.bs-alert .dot {
  width: 6px;
  height: 6px;
}

.bs-empty {
  font-size: var(--fs-sm);
}

.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: 14px;
}

.empty {
  padding: 56px 20px;
  text-align: center;
  max-width: 580px;
  margin: 56px auto;
}

.empty h2 {
  margin: 12px 0 6px;
  font-weight: 600;
  font-size: var(--fs-lg);
}

.empty p {
  line-height: 1.7;
  margin: 0 0 20px;
  font-size: var(--fs-base);
}

.empty-filter {
  padding: 36px;
  text-align: center;
  font-size: var(--fs-base);
}
</style>
