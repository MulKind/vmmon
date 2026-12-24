<script setup lang="ts">
import { computed, ref } from 'vue'
import type { VmConfig } from '@shared/types'
import { state, healthCounts, openBilling, refreshVms, errMsg, toast } from '../store'
import VmCard from '../components/VmCard.vue'
import VmDialog from '../components/VmDialog.vue'

const editing = ref<VmConfig | null>(null)
const adding = ref(false)
const filter = ref('')

const vms = computed(() => {
  const q = filter.value.trim().toLowerCase()
  return state.vms.filter((v) => !q || v.name.toLowerCase().includes(q) || v.host.toLowerCase().includes(q))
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
  if (!confirm(`确定删除「${vm.name}」吗？（不会影响 VM 本身和上面的 Agent）`)) return
  try {
    await window.api.deleteVm(vm.id)
    await refreshVms()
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
        <div class="kpis num">
          <span>共 <b>{{ summary.total }}</b> 台</span>
          <span><i class="dot" style="background: var(--green)" /> 在线 <b>{{ summary.online }}</b></span>
          <span>服务 <b>{{ summary.svc }}</b></span>
          <span v-if="summary.bad" style="color: var(--red)"><i class="dot" style="background: var(--red)" /> 异常 <b>{{ summary.bad }}</b></span>
        </div>
      </div>
      <div class="row">
        <input v-model="filter" placeholder="搜索名称 / IP" style="width: 200px" />
        <button @click="addDemo">＋ 演示 VM</button>
        <button class="primary" @click="adding = true">＋ 添加虚拟机</button>
      </div>
    </header>

    <!-- Multi-Cloud Billing & Budget Quick Strip -->
    <div
      class="billing-strip card num"
      role="button"
      tabindex="0"
      aria-label="打开多云账单与预算中心"
      @click="openBilling"
      @keydown.enter.self="openBilling"
      @keydown.space.self.prevent="openBilling"
    >
      <template v-if="multiCloudByCurrency.length">
        <div class="bs-left">
          <span class="bs-icon">{{ state.budgetAlerts.some((a) => a.level === 'critical') ? '🚨' : state.budgetAlerts.length ? '⚠️' : '💳' }}</span>
          <div>
            <b>多云账单与预算中心</b>
            <span class="badge" style="margin-left: 6px">{{ state.cloudBillingAccounts.length }} 个云账户</span>
            <div class="muted" style="font-size: 12px">
              <template v-if="state.budgetAlerts.length">
                <span :style="{ color: state.budgetAlerts.some((a) => a.level === 'critical') ? 'var(--red)' : 'var(--yellow)' }">
                  {{ state.budgetAlerts[0].title }}
                </span>
              </template>
              <template v-else>按币种汇总 GCP / AWS / Azure / 阿里云 / 腾讯云 / 华为云</template>
            </div>
          </div>
        </div>
        <div class="bs-metrics">
          <template v-for="g in multiCloudByCurrency" :key="g.currency">
            <div>
              <span class="muted">{{ g.currency }} 本月消费</span>
              <b style="color: #60a5fa">{{ g.currency }} {{ g.gross.toFixed(2) }}</b>
            </div>
            <div>
              <span class="muted">{{ g.currency }} 可用赠金/余额</span>
              <b style="color: var(--green)">{{ g.currency }} {{ (g.credit + g.cash).toFixed(2) }}</b>
            </div>
          </template>
        </div>
        <button class="sm" @click.stop="openBilling">打开账单中心 →</button>
      </template>
      <template v-else>
        <div class="bs-left">
          <span class="bs-icon">💳</span>
          <div>
            <b>多云账单与预算告警中心</b>
            <div class="muted" style="font-size: 12px">
              统一监控 GCP / AWS / Azure / 阿里云 / 腾讯云 / 华为云 消费、赠金/代金券余额与月度预算超支告警
            </div>
          </div>
        </div>
        <button class="sm primary" @click.stop="openBilling">立即配置 / 查看 →</button>
      </template>
    </div>

    <div v-if="!state.vms.length" class="empty card">
      <div class="big">🖥️</div>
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
.kpis { display: flex; gap: 18px; color: var(--muted); font-size: 13px; align-items: center; }
.kpis span { display: inline-flex; align-items: center; gap: 6px; }
.kpis b { color: var(--text); }
.billing-strip { padding: 12px 18px; margin-bottom: 18px; display: flex; align-items: center; justify-content: space-between; gap: 18px; cursor: pointer; transition: border-color .18s, background .18s; flex-wrap: wrap; border-color: #1f3356; background: linear-gradient(90deg, #0e1a32 0%, var(--panel) 65%); }
.billing-strip:hover { border-color: #3b82f6; }
.bs-left { display: flex; align-items: center; gap: 12px; }
.bs-icon { font-size: 24px; }
.bs-metrics { display: flex; gap: 28px; flex-wrap: wrap; }
.bs-metrics > div { display: flex; flex-direction: column; gap: 2px; font-size: 12px; }
.bs-metrics b { font-size: 15px; }
.badge.demo { font-size: 10px; padding: 0 6px; color: var(--purple); border-color: #4c2a7a; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(340px, 1fr)); gap: 16px; }
.empty { padding: 60px 20px; text-align: center; max-width: 620px; margin: 60px auto; }
.empty .big { font-size: 48px; }
.empty h2 { margin: 10px 0 6px; font-weight: 600; }
.empty p { line-height: 1.7; margin: 0 0 20px; }
</style>
