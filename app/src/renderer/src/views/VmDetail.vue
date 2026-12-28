<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Service, ServiceHealth, TopProc } from '@shared/types'
import { EXPECTED_AGENT_VERSION, isAgentOutdated } from '@shared/agentVersion'
import { HISTORY, state, vmById, goHome, openServiceTab, openTerminalTab, visibleServices, healthCounts, errMsg, toast, type Sample } from '../store'
import {
  CATEGORY_LABEL,
  CONN_COLOR,
  CONN_LABEL,
  fmtBytes,
  fmtDuration,
  fmtPct,
  pctTextColor
} from '../util'
import { osIcon } from '../icons'
import TelemetryPanel from '../components/TelemetryPanel.vue'
import ServiceList from '../components/ServiceList.vue'
import ServiceTile from '../components/ServiceTile.vue'
import ServicePanel from '../components/ServicePanel.vue'
import InstallDialog from '../components/InstallDialog.vue'
import VmDialog from '../components/VmDialog.vue'
import Icon from '../components/Icon.vue'
import BaseModal from '../components/BaseModal.vue'

const props = defineProps<{ vmId: string }>()

const vm = computed(() => vmById(props.vmId))
const st = computed(() => state.statuses[props.vmId])
const info = computed(() => state.infos[props.vmId])
const m = computed(() => state.metrics[props.vmId])
const hist = computed(() => state.history[props.vmId] || [])
const online = computed(() => st.value?.state === 'connected')
const osI = computed(() => osIcon(info.value?.os))
const agentOutdated = computed(
  () => vm.value?.kind === 'ssh' && online.value && isAgentOutdated(info.value?.agent_version)
)

const search = ref('')
const catFilter = ref('all')
const healthFilter = ref<'all' | 'issues' | 'stopped'>('all')
const svcView = ref<'list' | 'tile'>((localStorage.getItem('vmmon:svcView') as 'list' | 'tile') === 'tile' ? 'tile' : 'list')
const showHidden = ref(false)
const activeSvcId = ref<string | null>(null)
const installing = ref(false)
const editing = ref(false)
const showTop = ref(false)
const topProcs = ref<TopProc[]>([])
const loadingTop = ref(false)
const moreOpen = ref(false)
const moreWrap = ref<HTMLDivElement>()

function setSvcView(v: 'list' | 'tile'): void {
  svcView.value = v
  try {
    localStorage.setItem('vmmon:svcView', v)
  } catch {
    /* ignore */
  }
}

// Chart time window (minutes) & pause toggle
const chartWindowMin = ref<1 | 5 | 15>(5)
const intervalMs = computed(() => Math.max(500, state.settings?.metricsIntervalMs || 1000))
const capacityMinutes = computed(() => (state.settings?.historyPoints || HISTORY) * intervalMs.value / 60_000)
const effectiveWindow = computed(() =>
  ([15, 5, 1] as const).find((min) => min <= chartWindowMin.value && min <= capacityMinutes.value) ?? null
)
const chartPaused = ref(false)
const frozenHist = ref<Sample[]>([])

function toggleChartPause(): void {
  if (!chartPaused.value) {
    frozenHist.value = hist.value.slice()
    chartPaused.value = true
  } else {
    chartPaused.value = false
  }
}

const displayedHist = computed(() => {
  const src = chartPaused.value ? frozenHist.value : hist.value
  if (!effectiveWindow.value) return src
  const maxPts = Math.ceil((effectiveWindow.value * 60_000) / intervalMs.value)
  return src.length > maxPts ? src.slice(src.length - maxPts) : src
})

// Floating frosted-glass drawer (default) with Pin-to-dock toggle & persisted width
const drawerPinned = ref(localStorage.getItem('vmmon:drawerPinned') === '1')
const drawerWidth = ref(Math.min(680, Math.max(320, Number(localStorage.getItem('vmmon:drawerWidth')) || 400)))
let resizingDrawer = false
let resizeStartX = 0
let resizeStartW = 400

function togglePinDrawer(): void {
  drawerPinned.value = !drawerPinned.value
  try {
    localStorage.setItem('vmmon:drawerPinned', drawerPinned.value ? '1' : '0')
  } catch {
    /* ignore */
  }
}

function onDrawerMouseMove(e: MouseEvent): void {
  if (!resizingDrawer) return
  const next = Math.min(680, Math.max(320, resizeStartW + (resizeStartX - e.clientX)))
  drawerWidth.value = next
}

function onDrawerMouseUp(): void {
  if (!resizingDrawer) return
  resizingDrawer = false
  window.removeEventListener('mousemove', onDrawerMouseMove)
  window.removeEventListener('mouseup', onDrawerMouseUp)
  try {
    localStorage.setItem('vmmon:drawerWidth', String(Math.round(drawerWidth.value)))
  } catch {
    /* ignore */
  }
}

function startResizeDrawer(e: MouseEvent): void {
  e.preventDefault()
  resizingDrawer = true
  resizeStartX = e.clientX
  resizeStartW = drawerWidth.value
  window.addEventListener('mousemove', onDrawerMouseMove)
  window.addEventListener('mouseup', onDrawerMouseUp)
}

function onDocClick(e: MouseEvent): void {
  if (moreOpen.value && moreWrap.value && !moreWrap.value.contains(e.target as Node)) {
    moreOpen.value = false
  }
}

function onDocKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    if (moreOpen.value) {
      moreOpen.value = false
      return
    }
    if (activeSvcId.value && !showTop.value && !installing.value && !editing.value) {
      activeSvcId.value = null
    }
  }
}

onMounted(() => {
  document.addEventListener('click', onDocClick)
  document.addEventListener('keydown', onDocKeydown)
})

onBeforeUnmount(() => {
  document.removeEventListener('click', onDocClick)
  document.removeEventListener('keydown', onDocKeydown)
  window.removeEventListener('mousemove', onDrawerMouseMove)
  window.removeEventListener('mouseup', onDrawerMouseUp)
})

watch(
  () => props.vmId,
  () => {
    activeSvcId.value = null
    moreOpen.value = false
  }
)

const rawServices = computed(() => state.services[props.vmId] || [])
const allVisible = computed(() => (showHidden.value ? rawServices.value : visibleServices(props.vmId)))
const counts = computed(() => healthCounts(props.vmId))
const issuesCount = computed(() => (counts.value.down || 0) + (counts.value.degraded || 0))
watch(issuesCount, (count) => {
  if (!count && healthFilter.value === 'issues') healthFilter.value = 'all'
})

const categories = computed(() => {
  const s = new Set<string>()
  for (const x of allVisible.value) s.add(x.category)
  return ['all', ...s]
})

const HEALTH_RANK: Record<ServiceHealth, number> = {
  down: 0,
  degraded: 1,
  healthy: 2,
  stopped: 3,
  unknown: 4
}

const filteredServices = computed(() => {
  const q = search.value.trim().toLowerCase()
  const list = allVisible.value.filter((s) => {
    if (catFilter.value !== 'all' && s.category !== catFilter.value) return false
    if (healthFilter.value === 'issues' && s.health !== 'down' && s.health !== 'degraded') return false
    if (healthFilter.value === 'stopped' && s.health !== 'stopped') return false
    if (q) {
      const ports = s.ports.map((p) => String(p.host_port || p.port)).join(' ')
      const hit =
        s.display_name.toLowerCase().includes(q) ||
        s.name.toLowerCase().includes(q) ||
        s.kind.toLowerCase().includes(q) ||
        ports.includes(q)
      if (!hit) return false
    }
    return true
  })
  return [...list].sort((a, b) => {
    const r = (HEALTH_RANK[a.health] ?? 4) - (HEALTH_RANK[b.health] ?? 4)
    if (r !== 0) return r
    return a.display_name.localeCompare(b.display_name)
  })
})

const hiddenCount = computed(() => rawServices.value.length - visibleServices(props.vmId).length)

async function reconnect(): Promise<void> {
  moreOpen.value = false
  try {
    await window.api.reconnect(props.vmId)
    toast('正在重新连接…', 'info')
  } catch (e) {
    toast(errMsg(e), 'error')
  }
}

async function openTop(): Promise<void> {
  showTop.value = true
  loadingTop.value = true
  try {
    topProcs.value = await window.api.top(props.vmId)
  } catch (e) {
    toast('获取进程列表失败: ' + errMsg(e), 'error')
  } finally {
    loadingTop.value = false
  }
}

function handleOpen(s: Service): void {
  void openServiceTab(props.vmId, s)
}

function toggleServiceDetails(s: Service): void {
  activeSvcId.value = activeSvcId.value === s.id ? null : s.id
}
</script>

<template>
  <div v-if="vm" class="detail">
    <!-- Top header -->
    <header class="bar-top">
      <button class="ghost icon" title="返回总览" aria-label="返回总览" @click="goHome">
        <Icon name="arrow-left" :size="15" />
      </button>
      <span class="os" :style="{ color: osI.color }">
        <svg viewBox="0 0 24 24" width="18" height="18"><path :d="osI.path" fill="currentColor" /></svg>
      </span>
      <div class="title">
        <div class="title-row">
          <h1>{{ vm.name }}</h1>
          <span v-if="vm.kind === 'demo'" class="badge demo">演示</span>
          <span class="state-pill" :style="{ color: CONN_COLOR[st?.state || 'disconnected'] }">
            <i class="dot" :style="{ background: CONN_COLOR[st?.state || 'disconnected'] }" />
            {{ CONN_LABEL[st?.state || 'disconnected'] }}
          </span>
          <span
            v-if="st?.resolvedForwardMode === 'exec-relay'"
            class="badge"
            title="当前主机通过 SSH exec Python Socket 双向中继传输（无需 direct-tcpip）"
          >
            Exec 中继
          </span>
        </div>
        <div class="sub mono ellipsis">
          {{ vm.kind === 'demo' ? 'demo-host' : `${vm.username}@${vm.host}:${vm.port}` }}
          <template v-if="info"> · {{ info.os }} · {{ info.cpu_count }} 核</template>
          <template v-if="m"> · 运行 {{ fmtDuration(m.uptime) }}</template>
          <template v-if="info"> · Agent v{{ info.agent_version }}</template>
        </div>
      </div>

      <div class="grow" />

      <div class="head-actions">
        <button
          :class="{ primary: st?.state !== 'no-agent' && !agentOutdated }"
          :disabled="vm.kind === 'demo'"
          :title="vm.kind === 'demo' ? '演示虚拟机不支持 SSH 终端' : '通过独立 SSH 连接打开交互式服务器控制台'"
          @click="openTerminalTab(vmId)"
        >
          <Icon name="terminal" :size="14" /> SSH 终端
        </button>
        <button v-if="online" @click="openTop">
          <Icon name="activity" :size="14" /> 进程 Top
        </button>
        <div ref="moreWrap" class="more-wrap">
          <button class="icon" title="更多操作" aria-label="更多操作" :aria-expanded="moreOpen" @click="moreOpen = !moreOpen">
            <Icon name="more" :size="15" />
          </button>
          <div v-if="moreOpen" class="more-menu" role="menu">
            <button role="menuitem" @click="reconnect">
              <Icon name="refresh" :size="13" /> 重新连接
            </button>
            <button role="menuitem" @click="moreOpen = false; editing = true">
              <Icon name="pencil" :size="13" /> 编辑主机配置
            </button>
            <button
              v-if="vm.kind === 'ssh'"
              role="menuitem"
              @click="moreOpen = false; installing = true"
            >
              <Icon name="zap" :size="13" /> {{ st?.state === 'no-agent' ? '安装 Agent' : '重装 / 升级 Agent' }}
            </button>
          </div>
        </div>
      </div>
    </header>

    <!-- No-agent / error / outdated-agent banner -->
    <div v-if="st?.state === 'no-agent'" class="banner warn card">
      <div>
        <b>Agent 尚未就绪</b>
        <p class="muted">
          <template v-if="st.message">{{ st.message }}</template>
          <template v-else>
            SSH 已就绪，安装单文件 Python Agent（仅监听 <span class="mono">127.0.0.1:9527</span>）后即可采集指标与发现服务。
          </template>
        </p>
      </div>
      <button class="primary" @click="installing = true"><Icon name="zap" :size="14" /> 一键安装 Agent</button>
    </div>

    <div v-else-if="agentOutdated" class="banner warn card">
      <div>
        <b>发现新版监控 Agent（v{{ info?.agent_version }} → v{{ EXPECTED_AGENT_VERSION }}）</b>
        <p class="muted">
          覆盖升级不会重置配置或中断业务，包含并发采集、低开销 sockstat 与 UDP 服务发现。
        </p>
      </div>
      <button class="primary" @click="installing = true"><Icon name="arrow-up-circle" :size="14" /> 一键升级 Agent</button>
    </div>

    <div v-else-if="st?.state === 'error'" class="banner err card">
      <div>
        <b>连接异常</b>
        <p class="muted">{{ st.message }}</p>
      </div>
      <button @click="reconnect"><Icon name="refresh" :size="14" /> 立即重试</button>
    </div>

    <div class="workspace">
      <div class="main-col">
        <!-- Unified 4-cell Telemetry Panel -->
        <TelemetryPanel
          v-if="m"
          :metrics="m"
          :samples="displayedHist"
          :window-min="effectiveWindow"
          :capacity-minutes="capacityMinutes"
          :paused="chartPaused"
          @update:window-min="(v) => (chartWindowMin = v)"
          @toggle-pause="toggleChartPause"
        />

        <!-- Services section -->
        <section class="services-sec">
          <div class="svc-toolbar">
            <div class="row" style="gap: 10px">
              <h2 class="sec-h">服务 <span class="dim num">{{ filteredServices.length }}</span></h2>
              <div class="seg num">
                <button :class="{ on: healthFilter === 'all' }" @click="healthFilter = 'all'">全部</button>
                <button v-if="issuesCount > 0" :class="{ on: healthFilter === 'issues' }" @click="healthFilter = 'issues'">
                  <i class="dot" style="background: var(--danger); width: 6px; height: 6px" />
                  异常 {{ issuesCount }}
                </button>
                <button v-if="counts.stopped" :class="{ on: healthFilter === 'stopped' }" @click="healthFilter = 'stopped'">
                  已停止 {{ counts.stopped }}
                </button>
              </div>
            </div>

            <div class="row" style="flex-wrap: wrap">
              <select v-model="catFilter" aria-label="按分类筛选" style="width: 120px">
                <option v-for="c in categories" :key="c" :value="c">
                  {{ c === 'all' ? '所有分类' : CATEGORY_LABEL[c] || c }}
                </option>
              </select>
              <input v-model="search" placeholder="筛选名称 / 端口…" style="width: 180px" />
              <label v-if="hiddenCount > 0" class="row" style="margin: 0; cursor: pointer; font-size: 12px">
                <input v-model="showHidden" type="checkbox" style="width: auto" /> 隐藏 ({{ hiddenCount }})
              </label>
              <div class="seg" role="group" aria-label="服务视图模式">
                <button :class="{ on: svcView === 'list' }" title="列表视图" aria-label="列表视图" @click="setSvcView('list')">
                  <Icon name="list" :size="13" />
                </button>
                <button :class="{ on: svcView === 'tile' }" title="磁贴视图" aria-label="磁贴视图" @click="setSvcView('tile')">
                  <Icon name="layout-grid" :size="13" />
                </button>
              </div>
            </div>
          </div>

          <template v-if="filteredServices.length">
            <ServiceList
              v-if="svcView === 'list'"
              :services="filteredServices"
              :selected-id="activeSvcId"
              @open="handleOpen"
              @details="toggleServiceDetails"
            />
            <div v-else class="wall-tiles">
              <ServiceTile
                v-for="s in filteredServices"
                :key="s.id"
                :svc="s"
                :selected="activeSvcId === s.id"
                @open="handleOpen(s)"
                @details="toggleServiceDetails(s)"
              />
            </div>
          </template>
          <div v-else class="empty-svc card muted">
            {{ online ? '没有匹配的服务' : '连接并安装 Agent 后将自动发现 Docker 容器、systemd 服务和监听端口' }}
          </div>
        </section>
      </div>

      <!-- Service Drawer: floating frosted-glass by default, or docked when pinned -->
      <Transition name="drawer-fade">
        <aside
          v-if="activeSvcId"
          class="drawer"
          :class="{ floating: !drawerPinned, docked: drawerPinned }"
          :style="{ width: drawerWidth + 'px' }"
        >
          <div class="drawer-resizer" title="拖拽调整宽度" @mousedown="startResizeDrawer" />
          <ServicePanel
            :active="state.activeTab === 'home'"
            :vm-id="vmId"
            :svc-id="activeSvcId"
            :show-pin="true"
            :pinned="drawerPinned"
            @toggle-pin="togglePinDrawer"
            @close="activeSvcId = null"
          />
        </aside>
      </Transition>
    </div>

    <!-- Top processes modal -->
    <BaseModal v-if="showTop" title="进程资源占用 Top 15" width="720px" @close="showTop = false">
      <template #default="{ titleId }">
        <header :id="titleId">
          进程资源占用 Top 15 · {{ vm.name }}
          <span class="grow" />
          <button class="sm" :disabled="loadingTop" @click="openTop"><Icon name="refresh" :size="12" :class="{ spin: loadingTop }" /> 刷新</button>
        </header>
        <div class="body">
          <table class="tbl">
            <thead>
              <tr>
                <th>PID</th>
                <th>进程</th>
                <th>用户</th>
                <th style="text-align: right">CPU</th>
                <th style="text-align: right">内存</th>
                <th>命令行</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="p in topProcs" :key="p.pid">
                <td class="mono">{{ p.pid }}</td>
                <td><b>{{ p.name }}</b></td>
                <td class="muted">{{ p.user }}</td>
                <td style="text-align: right" :style="{ color: pctTextColor(p.cpu_percent) }">{{ fmtPct(p.cpu_percent) }}</td>
                <td style="text-align: right">{{ fmtBytes(p.mem_bytes) }}</td>
                <td class="mono muted ellipsis" style="max-width: 280px" :title="p.cmdline">{{ p.cmdline }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <footer>
          <button @click="showTop = false">关闭</button>
        </footer>
      </template>
    </BaseModal>

    <InstallDialog v-if="installing" :vm-id="vmId" :vm-name="vm.name" @close="installing = false" />
    <VmDialog v-if="editing" :vm="vm" @close="editing = false" />
  </div>
</template>

<style scoped>
.detail {
  display: flex;
  flex-direction: column;
  height: 100%;
  padding: 14px 20px 20px;
  gap: 14px;
  overflow: hidden;
}

.bar-top {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: none;
  flex-wrap: wrap;
}

.os {
  width: 32px;
  height: 32px;
  border-radius: var(--radius-md);
  background: var(--surface-2);
  border: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
}

.title {
  min-width: 0;
}

.title-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.title h1 {
  margin: 0;
  font-size: var(--fs-xl);
  font-weight: 600;
  line-height: 1.2;
}

.state-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: var(--fs-sm);
  font-weight: 500;
}

.state-pill .dot {
  width: 7px;
  height: 7px;
}

.title .sub {
  font-size: var(--fs-sm);
  color: var(--text-2);
  margin-top: 2px;
}

.head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.more-wrap {
  position: relative;
}

.more-menu {
  position: absolute;
  right: 0;
  top: calc(100% + 6px);
  z-index: 40;
  min-width: 176px;
  padding: 5px;
  background: var(--glass-bg);
  backdrop-filter: var(--glass-blur);
  border: 1px solid var(--border2);
  border-radius: var(--radius-lg);
  box-shadow: var(--edge), var(--shadow-pop);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.more-menu button {
  width: 100%;
  justify-content: flex-start;
  background: transparent;
  border-color: transparent;
  font-size: var(--fs-base);
  padding: 6px 10px;
  border-radius: var(--radius-sm);
}

.more-menu button:hover {
  background: var(--surface-4);
}

.banner {
  padding: 11px 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex: none;
}

.banner.warn {
  border-color: var(--warn-border);
  background: var(--warn-bg);
}

.banner.err {
  border-color: var(--danger-border);
  background: var(--danger-bg);
}

.banner p {
  margin: 4px 0 0;
  font-size: var(--fs-sm);
}

.workspace {
  flex: 1;
  min-height: 0;
  display: flex;
  gap: 14px;
  position: relative;
}

.main-col {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding-right: 4px;
}

.drawer {
  width: 400px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.drawer.floating {
  position: absolute;
  top: 8px;
  right: 8px;
  bottom: 8px;
  z-index: 25;
  max-width: calc(100% - 16px);
  background: var(--glass-bg);
  backdrop-filter: var(--glass-blur);
  border: 1px solid var(--border2);
  border-radius: var(--radius-xl);
  box-shadow: var(--edge), var(--shadow-pop);
}

.drawer.docked {
  position: relative;
  flex: none;
  height: 100%;
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--edge);
}

.drawer-resizer {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 6px;
  cursor: col-resize;
  z-index: 4;
}

.drawer-resizer:hover {
  background: var(--brand-soft);
}

.drawer-fade-enter-active,
.drawer-fade-leave-active {
  transition: opacity var(--dur-panel) var(--ease-out), transform var(--dur-panel) var(--ease-out);
}

.drawer-fade-enter-from,
.drawer-fade-leave-to {
  opacity: 0;
  transform: translateX(8px);
}

.services-sec {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.svc-toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.sec-h {
  margin: 0;
  font-size: var(--fs-base);
  font-weight: 600;
  color: var(--text-1);
}

.svc-toolbar .seg button {
  padding: 3px 9px;
  font-size: var(--fs-sm);
}

.wall-tiles {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 10px;
}

.empty-svc {
  padding: 32px;
  text-align: center;
  font-size: var(--fs-base);
}
</style>
