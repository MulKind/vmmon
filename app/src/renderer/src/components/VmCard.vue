<script setup lang="ts">
import { computed } from 'vue'
import type { VmConfig } from '@shared/types'
import { state, visibleServices, openVm, openTerminalTab } from '../store'
import { CONN_COLOR, CONN_LABEL, fmtRate, pctTextColor } from '../util'
import Sparkline from './Sparkline.vue'
import Icon from './Icon.vue'

const props = defineProps<{ vm: VmConfig }>()
const emit = defineEmits<{ edit: []; remove: [] }>()

const st = computed(() => state.statuses[props.vm.id])
const m = computed(() => state.metrics[props.vm.id])
const hist = computed(() => state.history[props.vm.id] || [])
const online = computed(() => st.value?.state === 'connected')
const svcs = computed(() => visibleServices(props.vm.id))
const rootDisk = computed(() => {
  const d = m.value?.disks || []
  return d.find((x) => x.mount === '/') || d[0]
})
const maxDisk = computed(() => {
  const disks = m.value?.disks || []
  return disks.length ? Math.max(...disks.map((d) => d.percent)) : rootDisk.value?.percent ?? null
})
const bad = computed(() => svcs.value.filter((s) => s.health === 'down' || s.health === 'degraded'))
const hasDown = computed(() => bad.value.some((s) => s.health === 'down'))

const badSummary = computed(() => {
  if (!bad.value.length) return ''
  const parts = bad.value.slice(0, 2).map((s) => `${s.display_name} ${s.health === 'down' ? '宕机' : '缓慢'}`)
  if (bad.value.length > 2) parts.push(`等 ${bad.value.length} 项`)
  return parts.join(', ')
})

const dotColor = computed(() => {
  if (!online.value) return CONN_COLOR[st.value?.state || 'disconnected']
  if (hasDown.value) return 'var(--danger)'
  if (bad.value.length > 0) return 'var(--warn)'
  return 'var(--ok)'
})
</script>

<template>
  <div
    class="vmcard card num"
    role="button"
    tabindex="0"
    :aria-label="`打开虚拟机 ${vm.name}`"
    :class="{ offline: !online }"
    @click="openVm(vm.id)"
    @keydown.enter.self="openVm(vm.id)"
    @keydown.space.self.prevent="openVm(vm.id)"
  >
    <!-- Tier 1: Identity -->
    <div class="head">
      <i class="dot status-dot" :style="{ background: dotColor }" />
      <div class="grow min0">
        <div class="name-row">
          <span class="name ellipsis">{{ vm.name }}</span>
          <span v-if="vm.kind === 'demo'" class="badge demo">演示</span>
          <span v-if="!online" class="state-txt" :style="{ color: CONN_COLOR[st?.state || 'disconnected'] }">
            {{ CONN_LABEL[st?.state || 'disconnected'] }}
          </span>
        </div>
        <div class="sub ellipsis mono">
          {{ vm.kind === 'demo' ? 'demo' : `${vm.username}@${vm.host}` }}<template v-if="vm.gcpZone"> · {{ vm.gcpZone }}</template>
        </div>
      </div>

      <div class="menu" @click.stop>
        <button
          class="ghost icon sm"
          :disabled="vm.kind === 'demo'"
          :title="vm.kind === 'demo' ? '演示虚拟机不支持 SSH 终端' : '打开 SSH 终端'"
          aria-label="打开 SSH 终端"
          @click="openTerminalTab(vm.id)"
        >
          <Icon name="terminal" :size="14" />
        </button>
        <button class="ghost icon sm" title="编辑" aria-label="编辑虚拟机" @click="emit('edit')"><Icon name="pencil" :size="14" /></button>
        <button class="ghost icon sm" title="删除" aria-label="删除虚拟机" @click="emit('remove')"><Icon name="trash" :size="14" /></button>
      </div>
    </div>

    <!-- Tier 2: Three 22px metrics + CPU sparkline -->
    <template v-if="online && m">
      <div class="tri-metrics">
        <div class="tm">
          <div class="tm-val display-num" :style="{ color: pctTextColor(m.cpu.percent) }">
            {{ Math.round(m.cpu.percent) }}<span class="tm-u">%</span>
          </div>
          <div class="tm-lbl">CPU</div>
        </div>
        <div class="tm">
          <div class="tm-val display-num" :style="{ color: pctTextColor(m.mem.percent) }">
            {{ Math.round(m.mem.percent) }}<span class="tm-u">%</span>
          </div>
          <div class="tm-lbl">内存</div>
        </div>
        <div class="tm">
          <div class="tm-val display-num" :style="{ color: pctTextColor(maxDisk) }">
            {{ maxDisk != null ? Math.round(maxDisk) : '—' }}<span v-if="maxDisk != null" class="tm-u">%</span>
          </div>
          <div class="tm-lbl">磁盘</div>
        </div>
      </div>

      <div class="spark-line">
        <Sparkline :values="hist.map((h) => h.cpu)" :max="100" color="var(--chart-1)" :height="32" />
      </div>
    </template>
    <div v-else class="offline-msg">
      <Icon v-if="st?.state === 'connecting'" name="refresh" :size="13" class="spin" />
      <span class="ellipsis">{{ st?.message || CONN_LABEL[st?.state || 'disconnected'] }}</span>
    </div>

    <!-- Tier 3: One-line summary -->
    <div class="foot">
      <span
        v-if="bad.length > 0"
        class="foot-main ellipsis"
        :style="{ color: hasDown ? 'var(--danger)' : 'var(--warn)' }"
        :title="badSummary"
      >
        {{ badSummary }}
      </span>
      <span v-else-if="svcs.length > 0" class="foot-main muted">
        {{ svcs.length }} 个服务
      </span>
      <span v-else class="foot-main dim">暂无服务</span>

      <span v-if="online && m && bad.length === 0" class="foot-net dim" title="网络下行速率">
        ↓ {{ fmtRate(m.net.rx_bps) }}
      </span>
    </div>
  </div>
</template>

<style scoped>
.vmcard {
  padding: 14px 16px 12px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 12px;
  transition: border-color var(--dur-fast) var(--ease-out), background var(--dur-fast) var(--ease-out);
  position: relative;
}

.vmcard:hover {
  border-color: var(--border-hover);
  background: var(--surface-3);
}

.vmcard.offline {
  opacity: 0.78;
}

.head {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.min0 {
  min-width: 0;
}

.status-dot {
  width: 7px;
  height: 7px;
  margin-top: 6px;
}

.name-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.name {
  font-weight: 600;
  font-size: var(--fs-md);
  color: var(--text-1);
}

.state-txt {
  font-size: var(--fs-xs);
  font-weight: 500;
  flex: none;
}

.sub {
  color: var(--text-2);
  font-size: var(--fs-sm);
  margin-top: 2px;
}

.menu {
  position: absolute;
  top: 10px;
  right: 10px;
  z-index: 2;
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: var(--radius-md);
  background: var(--surface-2);
  border: 1px solid var(--border2);
  box-shadow: var(--shadow-pop);
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--dur-fast) var(--ease-out);
}

.vmcard:hover .menu,
.vmcard:focus-within .menu {
  opacity: 1;
  pointer-events: auto;
}

.tri-metrics {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
}

.tm {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.tm-val {
  font-size: 22px;
  font-weight: 600;
  line-height: 1.1;
  color: var(--text-1);
}

.tm-u {
  font-family: var(--font-sans);
  font-size: var(--fs-xs);
  font-weight: 400;
  color: var(--text-3);
  margin-left: 1px;
}

.tm-lbl {
  font-size: var(--fs-xs);
  color: var(--text-3);
  letter-spacing: 0.03em;
}

.spark-line {
  margin: -2px -16px 0;
  padding: 0 2px;
}

.offline-msg {
  min-height: 76px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  text-align: center;
  color: var(--text-2);
  font-size: var(--fs-sm);
  padding: 0 10px;
  background: var(--surface-1);
  border-radius: var(--radius-md);
  border: 1px dashed var(--border2);
}

.foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  border-top: 1px solid var(--border);
  padding-top: 9px;
  font-size: var(--fs-sm);
}

.foot-main {
  min-width: 0;
  font-weight: 500;
}

.foot-net {
  flex: none;
  font-size: var(--fs-xs);
}
</style>
