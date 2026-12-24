<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { VmConfig } from '@shared/types'
import {
  state,
  goHome,
  openBilling,
  openVm,
  openTerminalTab,
  healthCounts,
  askConfirm,
  refreshVms,
  errMsg,
  toast
} from '../store'
import { CONN_COLOR, CONN_LABEL, pctBarColor } from '../util'
import { osIcon } from '../icons'
import Icon from './Icon.vue'

defineProps<{ collapsed: boolean }>()
const emit = defineEmits<{
  toggle: []
  openCommand: []
  openSettings: []
  addVm: []
  editVm: [vm: VmConfig]
}>()

const ctxMenu = ref<{ vm: VmConfig; x: number; y: number } | null>(null)

const onlineCount = computed(() => state.vms.filter((v) => state.statuses[v.id]?.state === 'connected').length)
const criticalAlerts = computed(() => state.budgetAlerts.filter((a) => a.level === 'critical').length)
const totalAlerts = computed(() => state.budgetAlerts.length)

function vmStatusColor(vmId: string): string {
  const st = state.statuses[vmId]?.state || 'disconnected'
  if (st === 'connected') {
    const c = healthCounts(vmId)
    if (c.down > 0) return 'var(--danger)'
    if (c.degraded > 0) return 'var(--warn)'
    return 'var(--ok)'
  }
  return CONN_COLOR[st] || 'var(--idle)'
}

function vmIssueText(vmId: string): string | null {
  const st = state.statuses[vmId]?.state || 'disconnected'
  if (st === 'connected') {
    const c = healthCounts(vmId)
    if (c.down > 0) return `${c.down} 宕机`
    if (c.degraded > 0) return `${c.degraded} 缓慢`
    return null
  }
  if (st === 'connecting') return '连接中'
  if (st === 'no-agent') return '无 Agent'
  if (st === 'error') return '异常'
  return '离线'
}

function vmIssueClass(vmId: string): string {
  const st = state.statuses[vmId]?.state || 'disconnected'
  if (st === 'connected') {
    const c = healthCounts(vmId)
    if (c.down > 0) return 'is-danger'
    if (c.degraded > 0) return 'is-warn'
    return ''
  }
  if (st === 'error') return 'is-danger'
  if (st === 'no-agent') return 'is-warn'
  return 'is-idle'
}

function vmCpuPct(vmId: string): number | null {
  const st = state.statuses[vmId]?.state
  if (st !== 'connected') return null
  const m = state.metrics[vmId]
  return m ? m.cpu.percent : null
}

function openCtx(e: MouseEvent, vm: VmConfig): void {
  e.preventDefault()
  const maxX = Math.max(8, window.innerWidth - 180)
  const maxY = Math.max(8, window.innerHeight - 200)
  ctxMenu.value = { vm, x: Math.min(e.clientX, maxX), y: Math.min(e.clientY, maxY) }
}

function closeCtx(): void {
  if (ctxMenu.value) ctxMenu.value = null
}

async function reconnectVm(vm: VmConfig): Promise<void> {
  closeCtx()
  try {
    await window.api.reconnect(vm.id)
    toast(`正在重新连接「${vm.name}」…`, 'info')
  } catch (e) {
    toast(errMsg(e), 'error')
  }
}

async function deleteVm(vm: VmConfig): Promise<void> {
  closeCtx()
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

onMounted(() => window.addEventListener('click', closeCtx))
onBeforeUnmount(() => window.removeEventListener('click', closeCtx))
</script>

<template>
  <aside class="sidebar" :class="{ collapsed }" aria-label="主侧栏">
    <!-- Top 40px Brand Header (aligned with integrated titlebar) -->
    <div class="sb-top">
      <button v-if="!collapsed" class="sb-brand" title="回到总览" @click="goHome">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="2" y="3" width="20" height="14" rx="3" stroke="currentColor" stroke-width="1.8" opacity=".85" />
          <path d="M6 12l3-3 3 3 4-5 2 2" stroke="var(--brand)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
          <path d="M8 21h8M12 17v4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" opacity=".6" />
        </svg>
        <b>VMMon</b>
      </button>
      <button
        class="ghost icon sb-collapse"
        :title="collapsed ? '展开侧栏 (Ctrl+Shift+B)' : '收起侧栏 (Ctrl+Shift+B)'"
        :aria-label="collapsed ? '展开侧栏' : '收起侧栏'"
        @click="emit('toggle')"
      >
        <Icon :name="collapsed ? 'panel-left-open' : 'panel-left-close'" :size="15" />
      </button>
    </div>

    <!-- Command Palette Quick Trigger -->
    <div class="sb-search-wrap">
      <button
        class="sb-search"
        :title="collapsed ? '命令面板 (Ctrl+Shift+P)' : '快速跳转主机、服务或命令'"
        @click="emit('openCommand')"
      >
        <Icon name="search" :size="14" />
        <template v-if="!collapsed">
          <span class="grow" style="text-align: left">搜索 / 命令</span>
          <kbd class="kbd">Ctrl+⇧+P</kbd>
        </template>
      </button>
    </div>

    <!-- Primary Nav -->
    <nav class="sb-nav" aria-label="主要视图">
      <button
        class="sb-item"
        :class="{ active: state.activeTab === 'home' && state.view === 'overview' }"
        :title="collapsed ? '总览 (Ctrl+1)' : undefined"
        @click="goHome"
      >
        <Icon name="monitor" :size="15" />
        <span v-if="!collapsed" class="grow ellipsis">总览</span>
      </button>
      <button
        class="sb-item"
        :class="{ active: state.activeTab === 'home' && state.view === 'billing' }"
        :title="collapsed ? '多云账单 (Ctrl+2)' : undefined"
        @click="openBilling"
      >
        <Icon name="credit-card" :size="15" />
        <span v-if="!collapsed" class="grow ellipsis">多云账单</span>
        <span
          v-if="!collapsed && totalAlerts > 0"
          class="sb-pill"
          :class="criticalAlerts > 0 ? 'crit' : 'warn'"
        >
          {{ totalAlerts }}
        </span>
        <i
          v-else-if="collapsed && totalAlerts > 0"
          class="dot sb-collapsed-dot"
          :style="{ background: criticalAlerts > 0 ? 'var(--danger)' : 'var(--warn)' }"
        />
      </button>
    </nav>

    <!-- Hosts Section -->
    <div class="sb-hosts-wrap">
      <div v-if="!collapsed" class="sb-sec-head">
        <span>HOSTS</span>
        <span class="num">{{ onlineCount }}/{{ state.vms.length }}</span>
      </div>
      <div v-else class="sb-sep" />

      <div class="sb-hosts" role="list">
        <div
          v-for="vm in state.vms"
          :key="vm.id"
          class="sb-host"
          role="listitem"
          tabindex="0"
          :class="{ active: state.activeTab === 'home' && state.view === 'vm' && state.selectedVm === vm.id }"
          :title="`${vm.name}${vm.host ? ' · ' + vm.host : ''} (${CONN_LABEL[state.statuses[vm.id]?.state || 'disconnected']})`"
          @click="openVm(vm.id)"
          @keydown.enter.self="openVm(vm.id)"
          @keydown.space.self.prevent="openVm(vm.id)"
          @contextmenu="openCtx($event, vm)"
        >
          <template v-if="!collapsed">
            <i class="dot" :style="{ background: vmStatusColor(vm.id) }" />
            <span class="sb-host-name ellipsis">{{ vm.name }}</span>
            <span v-if="vmIssueText(vm.id)" class="sb-issue" :class="vmIssueClass(vm.id)">
              {{ vmIssueText(vm.id) }}
            </span>
            <span v-else-if="vmCpuPct(vm.id) != null" class="sb-cpu num">
              <span class="sb-cpu-bar">
                <i :style="{ width: Math.min(100, vmCpuPct(vm.id)!) + '%', background: pctBarColor(vmCpuPct(vm.id)!) }" />
              </span>
              <span class="sb-cpu-val">{{ Math.round(vmCpuPct(vm.id)!) }}</span>
            </span>
            <button
              v-if="vm.kind === 'ssh'"
              class="ghost icon sb-term-btn"
              title="打开 SSH 终端"
              aria-label="打开 SSH 终端"
              @click.stop="openTerminalTab(vm.id)"
            >
              <Icon name="terminal" :size="13" />
            </button>
          </template>
          <template v-else>
            <span class="sb-os-ico" :style="{ color: osIcon(state.infos[vm.id]?.os).color }">
              <svg viewBox="0 0 24 24" width="16" height="16">
                <path :d="osIcon(state.infos[vm.id]?.os).path" fill="currentColor" />
              </svg>
              <i class="dot sb-mini-dot" :style="{ background: vmStatusColor(vm.id) }" />
            </span>
          </template>
        </div>

        <div v-if="!collapsed && state.vms.length === 0" class="sb-empty dim">
          暂无主机
        </div>
      </div>
    </div>

    <!-- Bottom Pinned Actions -->
    <div class="sb-foot">
      <button class="sb-item" :title="collapsed ? '添加主机' : undefined" @click="emit('addVm')">
        <Icon name="plus" :size="15" />
        <span v-if="!collapsed">添加主机</span>
      </button>
      <button class="sb-item" :title="collapsed ? '软件设置' : undefined" @click="emit('openSettings')">
        <Icon name="settings" :size="15" />
        <span v-if="!collapsed">软件设置</span>
      </button>
    </div>

    <!-- Host Row Context Menu -->
    <div
      v-if="ctxMenu"
      class="ctx-menu card"
      :style="{ left: ctxMenu.x + 'px', top: ctxMenu.y + 'px' }"
      @click.stop
    >
      <button class="ctx-item" @click="openVm(ctxMenu.vm.id); closeCtx()">
        <Icon name="monitor" :size="13" /> 打开主机详情
      </button>
      <button
        v-if="ctxMenu.vm.kind === 'ssh'"
        class="ctx-item"
        @click="openTerminalTab(ctxMenu.vm.id); closeCtx()"
      >
        <Icon name="terminal" :size="13" /> 打开 SSH 终端
      </button>
      <button class="ctx-item" @click="reconnectVm(ctxMenu.vm)">
        <Icon name="refresh" :size="13" /> 重新连接
      </button>
      <button class="ctx-item" @click="emit('editVm', ctxMenu.vm); closeCtx()">
        <Icon name="pencil" :size="13" /> 编辑主机
      </button>
      <div class="ctx-sep" />
      <button class="ctx-item danger-txt" @click="deleteVm(ctxMenu.vm)">
        <Icon name="trash" :size="13" /> 删除主机
      </button>
    </div>
  </aside>
</template>

<style scoped>
.sidebar {
  width: 232px;
  flex: none;
  height: 100%;
  background: var(--surface-0);
  border-right: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  user-select: none;
  transition: width var(--dur-base) var(--ease-out);
  overflow: hidden;
}
.sidebar.collapsed {
  width: 52px;
}

.sb-top {
  height: 40px;
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 8px 0 12px;
  border-bottom: 1px solid var(--border);
  -webkit-app-region: drag;
}
.sidebar.collapsed .sb-top {
  justify-content: center;
  padding: 0 6px;
}
.sb-brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 4px 6px;
  border: 0;
  background: transparent;
  color: var(--text-1);
  font-size: var(--fs-md);
  letter-spacing: 0.3px;
  -webkit-app-region: no-drag;
}
.sb-brand:hover {
  background: transparent;
}
.sb-collapse {
  -webkit-app-region: no-drag;
  padding: 5px;
}

.sb-search-wrap {
  padding: 8px 8px 4px;
  flex: none;
}
.sb-search {
  width: 100%;
  height: 30px;
  padding: 0 8px;
  border-radius: var(--radius-md);
  background: var(--surface-2);
  border: 1px solid var(--border);
  color: var(--text-3);
  font-size: var(--fs-sm);
  display: flex;
  align-items: center;
  gap: 7px;
}
.sidebar.collapsed .sb-search {
  justify-content: center;
  padding: 0;
}
.sb-search:hover {
  background: var(--surface-3);
  border-color: var(--border2);
  color: var(--text-2);
}
.kbd {
  font-family: var(--font-mono);
  font-size: 10px;
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--surface-3);
  border: 1px solid var(--border2);
  color: var(--text-3);
}

.sb-nav {
  padding: 4px 8px 8px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: none;
}
.sb-item {
  width: 100%;
  height: 32px;
  padding: 0 9px;
  border-radius: var(--radius-md);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-2);
  font-size: var(--fs-base);
  display: flex;
  align-items: center;
  gap: 9px;
  text-align: left;
  position: relative;
}
.sidebar.collapsed .sb-item {
  justify-content: center;
  padding: 0;
}
.sb-item:hover {
  background: var(--surface-2);
  color: var(--text-1);
}
.sb-item.active {
  background: var(--surface-3);
  color: var(--text-1);
  border-color: var(--border);
  box-shadow: var(--edge);
}
.sb-pill {
  font-size: 11px;
  font-weight: 600;
  padding: 0 6px;
  height: 17px;
  line-height: 17px;
  border-radius: 999px;
}
.sb-pill.crit {
  background: var(--danger-bg);
  color: var(--danger);
  border: 1px solid var(--danger-border);
}
.sb-pill.warn {
  background: var(--warn-bg);
  color: var(--warn);
  border: 1px solid var(--warn-border);
}
.sb-collapsed-dot {
  position: absolute;
  top: 6px;
  right: 8px;
  width: 6px;
  height: 6px;
}

.sb-hosts-wrap {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 0 8px;
}
.sb-sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 8px 6px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.6px;
  color: var(--text-3);
}
.sb-sep {
  height: 1px;
  background: var(--border);
  margin: 4px 6px 8px;
}
.sb-hosts {
  flex: 1;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-bottom: 8px;
}
.sb-host {
  height: 34px;
  padding: 0 8px;
  border-radius: var(--radius-md);
  border: 1px solid transparent;
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  color: var(--text-2);
  font-size: var(--fs-base);
  position: relative;
  transition: background var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
}
.sidebar.collapsed .sb-host {
  justify-content: center;
  padding: 0;
}
.sb-host:hover {
  background: var(--surface-2);
  color: var(--text-1);
}
.sb-host.active {
  background: var(--surface-3);
  border-color: var(--border);
  color: var(--text-1);
  box-shadow: var(--edge);
}
.sb-host-name {
  flex: 1;
  min-width: 0;
}
.sb-cpu {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: none;
}
.sb-cpu-bar {
  width: 36px;
  height: 3px;
  border-radius: 2px;
  background: var(--meter-track);
  overflow: hidden;
  display: inline-block;
}
.sb-cpu-bar > i {
  display: block;
  height: 100%;
  border-radius: 2px;
}
.sb-cpu-val {
  font-size: 11px;
  color: var(--text-3);
  width: 20px;
  text-align: right;
}
.sb-issue {
  font-size: 11px;
  flex: none;
}
.sb-issue.is-danger { color: var(--danger); }
.sb-issue.is-warn { color: var(--warn); }
.sb-issue.is-idle { color: var(--text-3); }

.sb-term-btn {
  position: absolute;
  right: 4px;
  top: 50%;
  transform: translateY(-50%);
  padding: 4px 5px;
  background: var(--surface-3);
  border: 1px solid var(--border2);
  opacity: 0;
  pointer-events: none;
}
.sb-host:hover .sb-term-btn,
.sb-host:focus-within .sb-term-btn {
  opacity: 1;
  pointer-events: auto;
}

.sb-os-ico {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.sb-mini-dot {
  position: absolute;
  right: -3px;
  bottom: -2px;
  width: 6px;
  height: 6px;
  border: 1.5px solid var(--surface-0);
  box-sizing: content-box;
}
.sb-empty {
  font-size: var(--fs-sm);
  padding: 8px;
}

.sb-foot {
  flex: none;
  padding: 8px;
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.ctx-menu {
  position: fixed;
  z-index: 250;
  width: 168px;
  padding: 5px;
  background: var(--glass-bg);
  backdrop-filter: var(--glass-blur);
  box-shadow: var(--edge), var(--shadow-pop);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ctx-item {
  width: 100%;
  padding: 6px 8px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-2);
  font-size: var(--fs-sm);
  justify-content: flex-start;
  gap: 8px;
}
.ctx-item:hover {
  background: var(--surface-3);
  color: var(--text-1);
}
.ctx-item.danger-txt {
  color: var(--danger);
}
.ctx-item.danger-txt:hover {
  background: var(--danger-bg);
}
.ctx-sep {
  height: 1px;
  background: var(--border);
  margin: 3px 2px;
}
</style>
