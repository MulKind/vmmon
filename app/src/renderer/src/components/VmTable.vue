<script setup lang="ts">
import { computed, ref } from 'vue'
import type { VmConfig } from '@shared/types'
import { state, visibleServices, openVm, openTerminalTab } from '../store'
import { CONN_COLOR, CONN_LABEL, fmtBytes, fmtDuration, fmtRate, pctTextColor } from '../util'
import Sparkline from './Sparkline.vue'
import Icon from './Icon.vue'

type SortCol = 'default' | 'host' | 'cpu' | 'mem' | 'disk' | 'net' | 'load' | 'uptime' | 'services'

const props = defineProps<{ vms: VmConfig[] }>()
const emit = defineEmits<{ edit: [vm: VmConfig]; remove: [vm: VmConfig] }>()

const sortCol = ref<SortCol>('default')
const sortDir = ref<'asc' | 'desc'>('desc')

function toggleSort(col: Exclude<SortCol, 'default'>): void {
  if (sortCol.value === col) {
    if (sortDir.value === 'desc') sortDir.value = 'asc'
    else sortCol.value = 'default'
  } else {
    sortCol.value = col
    sortDir.value = col === 'host' ? 'asc' : 'desc'
  }
}

function maxDiskPct(vmId: string): number | null {
  const disks = state.metrics[vmId]?.disks
  if (!disks?.length) return null
  return Math.max(...disks.map((d) => d.percent))
}

function badServices(vmId: string) {
  return visibleServices(vmId).filter((s) => s.health === 'down' || s.health === 'degraded')
}

function dotColor(vmId: string): string {
  const st = state.statuses[vmId]?.state || 'disconnected'
  if (st !== 'connected') return CONN_COLOR[st]
  const bad = badServices(vmId)
  if (bad.some((s) => s.health === 'down')) return 'var(--danger)'
  if (bad.length > 0) return 'var(--warn)'
  return 'var(--ok)'
}

function svcSummary(vmId: string): { text: string; color: string } {
  const all = visibleServices(vmId)
  const bad = all.filter((s) => s.health === 'down' || s.health === 'degraded')
  if (bad.length > 0) {
    const hasDown = bad.some((s) => s.health === 'down')
    const first = bad[0]
    const extra = bad.length > 1 ? ` +${bad.length - 1}` : ''
    return {
      text: `${first.display_name} ${first.health === 'down' ? '宕机' : '缓慢'}${extra}`,
      color: hasDown ? 'var(--danger)' : 'var(--warn)'
    }
  }
  if (!all.length) return { text: '—', color: 'var(--text-3)' }
  return { text: `${all.length} 正常`, color: 'var(--text-2)' }
}

const sortedVms = computed(() => {
  if (sortCol.value === 'default') return props.vms
  const mul = sortDir.value === 'asc' ? 1 : -1
  return [...props.vms].sort((a, b) => {
    const ma = state.metrics[a.id]
    const mb = state.metrics[b.id]
    switch (sortCol.value) {
      case 'host':
        return a.name.localeCompare(b.name) * mul
      case 'cpu':
        return ((ma?.cpu.percent ?? -1) - (mb?.cpu.percent ?? -1)) * mul
      case 'mem':
        return ((ma?.mem.percent ?? -1) - (mb?.mem.percent ?? -1)) * mul
      case 'disk':
        return ((maxDiskPct(a.id) ?? -1) - (maxDiskPct(b.id) ?? -1)) * mul
      case 'net':
        return (((ma?.net.rx_bps ?? -1) + (ma?.net.tx_bps ?? 0)) - ((mb?.net.rx_bps ?? -1) + (mb?.net.tx_bps ?? 0))) * mul
      case 'load':
        return ((ma?.load[0] ?? -1) - (mb?.load[0] ?? -1)) * mul
      case 'uptime':
        return ((ma?.uptime ?? -1) - (mb?.uptime ?? -1)) * mul
      case 'services': {
        const ba = badServices(a.id).length
        const bb = badServices(b.id).length
        if (ba !== bb) return (ba - bb) * mul
        return (visibleServices(a.id).length - visibleServices(b.id).length) * mul
      }
      default:
        return 0
    }
  })
})
</script>

<template>
  <div class="vmtbl-wrap card num">
    <table class="vmtbl">
      <thead>
        <tr>
          <th class="sortable" @click="toggleSort('host')">
            主机 <Icon v-if="sortCol === 'host'" :name="sortDir === 'asc' ? 'chevron-up' : 'chevron-down'" :size="11" />
          </th>
          <th class="sortable r" @click="toggleSort('cpu')">
            CPU <Icon v-if="sortCol === 'cpu'" :name="sortDir === 'asc' ? 'chevron-up' : 'chevron-down'" :size="11" />
          </th>
          <th class="sortable r" @click="toggleSort('mem')">
            内存 <Icon v-if="sortCol === 'mem'" :name="sortDir === 'asc' ? 'chevron-up' : 'chevron-down'" :size="11" />
          </th>
          <th class="sortable r" @click="toggleSort('disk')">
            磁盘 <Icon v-if="sortCol === 'disk'" :name="sortDir === 'asc' ? 'chevron-up' : 'chevron-down'" :size="11" />
          </th>
          <th class="sortable r" @click="toggleSort('net')">
            上下行 <Icon v-if="sortCol === 'net'" :name="sortDir === 'asc' ? 'chevron-up' : 'chevron-down'" :size="11" />
          </th>
          <th class="sortable r col-load" @click="toggleSort('load')">
            负载 <Icon v-if="sortCol === 'load'" :name="sortDir === 'asc' ? 'chevron-up' : 'chevron-down'" :size="11" />
          </th>
          <th class="sortable r col-up" @click="toggleSort('uptime')">
            运行时长 <Icon v-if="sortCol === 'uptime'" :name="sortDir === 'asc' ? 'chevron-up' : 'chevron-down'" :size="11" />
          </th>
          <th class="sortable" @click="toggleSort('services')">
            服务 <Icon v-if="sortCol === 'services'" :name="sortDir === 'asc' ? 'chevron-up' : 'chevron-down'" :size="11" />
          </th>
          <th class="r" style="width: 96px">操作</th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="vm in sortedVms"
          :key="vm.id"
          tabindex="0"
          :class="{ offline: state.statuses[vm.id]?.state !== 'connected' }"
          @click="openVm(vm.id)"
          @keydown.enter.self="openVm(vm.id)"
          @keydown.space.self.prevent="openVm(vm.id)"
        >
          <td>
            <div class="host-cell">
              <i class="dot" :style="{ background: dotColor(vm.id) }" />
              <div class="min0">
                <div class="h-name ellipsis">
                  {{ vm.name }}
                  <span v-if="vm.kind === 'demo'" class="badge demo">演示</span>
                </div>
                <div class="h-sub mono dim ellipsis">
                  {{ vm.kind === 'demo' ? 'demo' : vm.host }}<template v-if="vm.gcpZone"> · {{ vm.gcpZone }}</template>
                </div>
              </div>
            </div>
          </td>

          <template v-if="state.statuses[vm.id]?.state === 'connected' && state.metrics[vm.id]">
            <td class="r">
              <div class="cpu-cell">
                <div class="mini-spark">
                  <Sparkline
                    :values="(state.history[vm.id] || []).map((h) => h.cpu)"
                    :max="100"
                    color="var(--chart-1)"
                    :height="18"
                    :width="56"
                  />
                </div>
                <span class="pct-val" :style="{ color: pctTextColor(state.metrics[vm.id].cpu.percent) }">
                  {{ Math.round(state.metrics[vm.id].cpu.percent) }}%
                </span>
              </div>
            </td>
            <td class="r">
              <span :style="{ color: pctTextColor(state.metrics[vm.id].mem.percent) }">
                {{ Math.round(state.metrics[vm.id].mem.percent) }}%
              </span>
              <span class="dim sub-val"> {{ fmtBytes(state.metrics[vm.id].mem.used, 0) }}</span>
            </td>
            <td class="r">
              <span :style="{ color: pctTextColor(maxDiskPct(vm.id)) }">
                {{ maxDiskPct(vm.id) != null ? Math.round(maxDiskPct(vm.id)!) + '%' : '—' }}
              </span>
            </td>
            <td class="r mono net-cell">
              <span>↓{{ fmtRate(state.metrics[vm.id].net.rx_bps).replace('.0 ', ' ') }}</span>
              <span class="dim"> ↑{{ fmtRate(state.metrics[vm.id].net.tx_bps).replace('.0 ', ' ') }}</span>
            </td>
            <td class="r muted col-load">{{ state.metrics[vm.id].load[0].toFixed(2) }}</td>
            <td class="r muted col-up">{{ fmtDuration(state.metrics[vm.id].uptime) }}</td>
            <td>
              <span class="ellipsis svc-txt" :style="{ color: svcSummary(vm.id).color }">
                {{ svcSummary(vm.id).text }}
              </span>
            </td>
          </template>
          <template v-else>
            <td colspan="7" class="dim">
              <span :style="{ color: CONN_COLOR[state.statuses[vm.id]?.state || 'disconnected'] }">
                {{ CONN_LABEL[state.statuses[vm.id]?.state || 'disconnected'] }}
              </span>
              <span v-if="state.statuses[vm.id]?.message"> · {{ state.statuses[vm.id].message }}</span>
            </td>
          </template>

          <td class="r" @click.stop>
            <div class="row-acts">
              <button
                class="ghost icon sm"
                :disabled="vm.kind === 'demo'"
                :title="vm.kind === 'demo' ? '演示虚拟机不支持 SSH 终端' : '打开 SSH 终端'"
                aria-label="打开 SSH 终端"
                @click="openTerminalTab(vm.id)"
              >
                <Icon name="terminal" :size="13" />
              </button>
              <button class="ghost icon sm" title="编辑" aria-label="编辑虚拟机" @click="emit('edit', vm)">
                <Icon name="pencil" :size="13" />
              </button>
              <button class="ghost icon sm" title="删除" aria-label="删除虚拟机" @click="emit('remove', vm)">
                <Icon name="trash" :size="13" />
              </button>
            </div>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
.vmtbl-wrap {
  overflow-x: auto;
}

.vmtbl {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--fs-base);
}

.vmtbl th {
  text-align: left;
  font-size: var(--fs-xs);
  font-weight: 500;
  color: var(--text-3);
  padding: 0 12px;
  height: 32px;
  border-bottom: 1px solid var(--border);
  background: var(--surface-1);
  white-space: nowrap;
  user-select: none;
}

.vmtbl th.sortable {
  cursor: pointer;
  transition: color var(--dur-fast) var(--ease-out);
}

.vmtbl th.sortable:hover {
  color: var(--text-1);
}

.vmtbl tbody tr {
  height: 44px;
  border-bottom: 1px solid var(--border);
  cursor: pointer;
  transition: background var(--dur-fast) var(--ease-out);
}

.vmtbl tbody tr:last-child {
  border-bottom: 0;
}

.vmtbl tbody tr:hover {
  background: var(--surface-3);
}

.vmtbl tbody tr.offline {
  opacity: 0.72;
}

.vmtbl tbody tr:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: -2px;
}

.vmtbl td {
  padding: 0 12px;
  white-space: nowrap;
}

.r {
  text-align: right;
}

.host-cell {
  display: flex;
  align-items: center;
  gap: 9px;
  max-width: 240px;
}

.host-cell .dot {
  width: 7px;
  height: 7px;
}

.min0 {
  min-width: 0;
}

.h-name {
  font-weight: 500;
  color: var(--text-1);
  display: flex;
  align-items: center;
  gap: 6px;
}

.h-sub {
  font-size: var(--fs-xs);
}

.cpu-cell {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}

.mini-spark {
  width: 52px;
  height: 18px;
  flex: none;
}

.pct-val {
  min-width: 32px;
  text-align: right;
  font-weight: 500;
}

.sub-val {
  font-size: var(--fs-xs);
}

.net-cell {
  font-size: var(--fs-xs);
}

.svc-txt {
  display: inline-block;
  max-width: 160px;
  font-size: var(--fs-sm);
}

.row-acts {
  display: inline-flex;
  gap: 2px;
  opacity: 0.65;
  transition: opacity var(--dur-fast) var(--ease-out);
}

.vmtbl tbody tr:hover .row-acts,
.vmtbl tbody tr:focus-within .row-acts {
  opacity: 1;
}

@media (max-width: 1080px) {
  .col-up {
    display: none;
  }
}

@media (max-width: 920px) {
  .col-load {
    display: none;
  }
}
</style>
