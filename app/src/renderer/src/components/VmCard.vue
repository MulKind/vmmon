<script setup lang="ts">
import { computed } from 'vue'
import type { VmConfig } from '@shared/types'
import { state, healthCounts, visibleServices, openVm, openTerminalTab } from '../store'
import { CONN_COLOR, CONN_LABEL, fmtBytes, fmtDuration, fmtPct, fmtRate, pctBarColor, pctTextColor, HEALTH_COLOR } from '../util'
import { osIcon } from '../icons'
import Sparkline from './Sparkline.vue'
import ServiceIcon from './ServiceIcon.vue'
import Icon from './Icon.vue'
import StatusDot from './StatusDot.vue'

const props = defineProps<{ vm: VmConfig }>()
const emit = defineEmits<{ edit: []; remove: [] }>()

const st = computed(() => state.statuses[props.vm.id])
const m = computed(() => state.metrics[props.vm.id])
const info = computed(() => state.infos[props.vm.id])
const hist = computed(() => state.history[props.vm.id] || [])
const online = computed(() => st.value?.state === 'connected')
const counts = computed(() => healthCounts(props.vm.id))
const svcs = computed(() => visibleServices(props.vm.id))
const rootDisk = computed(() => {
  const d = m.value?.disks || []
  return d.find((x) => x.mount === '/') || d[0]
})
const maxDisk = computed(() => Math.max(0, ...(m.value?.disks || []).map((d) => d.percent)))
const bad = computed(() => svcs.value.filter((s) => s.health === 'down' || s.health === 'degraded'))
const topIcons = computed(() => [...bad.value, ...svcs.value.filter((s) => !bad.value.includes(s))].slice(0, 9))
const osI = computed(() => osIcon(info.value?.os))
</script>

<template>
  <div
    class="vmcard card num"
    role="button"
    tabindex="0"
    :aria-label="`打开虚拟机 ${vm.name}`"
    :class="{ offline: !online, alert: bad.length > 0 }"
    @click="openVm(vm.id)"
    @keydown.enter.self="openVm(vm.id)"
    @keydown.space.self.prevent="openVm(vm.id)"
  >
    <div class="head">
      <span class="os" :style="{ color: osI.color }"><svg viewBox="0 0 24 24" width="20" height="20"><path :d="osI.path" fill="currentColor" /></svg></span>
      <div class="grow">
        <div class="name ellipsis">{{ vm.name }} <span v-if="vm.kind === 'demo'" class="badge demo">演示</span></div>
        <div class="sub ellipsis mono">{{ vm.kind === 'demo' ? 'demo' : `${vm.username}@${vm.host}` }}<template v-if="vm.gcpZone"> · {{ vm.gcpZone }}</template></div>
      </div>
      <span class="badge" :style="{ color: CONN_COLOR[st?.state || 'disconnected'] }">
        <i class="dot" :class="{ pulse: online }" :style="{ background: CONN_COLOR[st?.state || 'disconnected'] }" />
        {{ CONN_LABEL[st?.state || 'disconnected'] }}
      </span>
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

    <template v-if="online && m">
      <div class="spark-wrap">
        <div class="spark-label"><span>CPU</span><b :style="{ color: pctTextColor(m.cpu.percent) }">{{ fmtPct(m.cpu.percent) }}</b></div>
        <Sparkline :values="hist.map((h) => h.cpu)" :max="100" color="var(--chart-1)" :height="42" />
      </div>
      <div class="meters">
        <div>
          <div class="ml"><span>内存</span><span>{{ fmtBytes(m.mem.used) }} / {{ fmtBytes(m.mem.total) }}</span></div>
          <div class="bar"><i :style="{ width: m.mem.percent + '%', background: pctBarColor(m.mem.percent) }" /></div>
        </div>
        <div>
          <div class="ml"><span>磁盘 {{ rootDisk?.mount }}</span><span :style="{ color: maxDisk >= 85 ? 'var(--warn)' : '' }">{{ fmtPct(rootDisk?.percent) }}</span></div>
          <div class="bar"><i :style="{ width: (rootDisk?.percent || 0) + '%', background: pctBarColor(rootDisk?.percent) }" /></div>
        </div>
      </div>
      <div class="stats">
        <span class="stat-i" title="网络下行速率"><Icon name="arrow-down" :size="12" />{{ fmtRate(m.net.rx_bps) }}</span>
        <span class="stat-i" title="网络上行速率"><Icon name="arrow-up" :size="12" />{{ fmtRate(m.net.tx_bps) }}</span>
        <span class="stat-i" title="1 分钟系统负载"><Icon name="gauge" :size="12" />{{ m.load[0].toFixed(2) }}</span>
        <span class="stat-i" title="运行时长"><Icon name="clock" :size="12" />{{ fmtDuration(m.uptime) }}</span>
      </div>
    </template>
    <div v-else class="offline-msg">
      <Icon v-if="st?.state === 'connecting'" name="refresh" :size="14" class="spin" />
      {{ st?.message || CONN_LABEL[st?.state || 'disconnected'] }}
    </div>

    <div class="svcs">
      <div class="icons">
        <span v-for="s in topIcons" :key="s.id" class="si" :title="`${s.display_name} · ${s.health}`">
          <ServiceIcon :kind="s.kind" :category="s.category" :name="s.display_name" :size="26" />
          <i class="dot" :style="{ background: HEALTH_COLOR[s.health] }" />
        </span>
        <span v-if="svcs.length > topIcons.length" class="more">+{{ svcs.length - topIcons.length }}</span>
        <span v-if="!svcs.length" class="dim" style="font-size: 12px">暂无服务数据</span>
      </div>
      <div class="hc">
        <StatusDot v-if="counts.healthy" color="var(--green)" :label="`${counts.healthy} 正常`" :size="7" style="color: var(--green)" />
        <StatusDot v-if="counts.degraded" color="var(--yellow)" :label="`${counts.degraded} 缓慢`" :size="7" style="color: var(--yellow)" />
        <StatusDot v-if="counts.down" color="var(--red)" :label="`${counts.down} 宕机`" :size="7" style="color: var(--red)" />
        <StatusDot v-if="counts.stopped" color="var(--gray)" :label="`${counts.stopped} 停`" :size="7" style="color: var(--gray)" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.vmcard { padding: 14px 16px; cursor: pointer; display: flex; flex-direction: column; gap: 12px; transition: border-color var(--dur-fast) var(--ease-out), background var(--dur-fast) var(--ease-out); position: relative; }
.vmcard:hover { border-color: var(--border-hover); background: var(--surface-3); }
.vmcard.alert { border-color: var(--danger-border); }
.vmcard.offline { opacity: 0.85; }
.head { display: flex; align-items: center; gap: 10px; }
.os { width: 34px; height: 34px; border-radius: var(--radius-md); background: var(--surface-1); border: 1px solid var(--border); display: flex; align-items: center; justify-content: center; flex: none; }
.name { font-weight: 600; font-size: 14.5px; }
.sub { color: var(--text-2); font-size: var(--fs-sm); margin-top: 2px; }
.menu {
  position: absolute; top: 10px; right: 10px; z-index: 2;
  display: flex; gap: 2px; padding: 2px;
  border-radius: var(--radius-md); background: var(--surface-2); border: 1px solid var(--border2);
  box-shadow: var(--shadow-pop);
  opacity: 0; pointer-events: none; transition: opacity var(--dur-fast) var(--ease-out);
}
.vmcard:hover .menu,
.vmcard:focus-within .menu { opacity: 1; pointer-events: auto; }
.spark-wrap { position: relative; background: var(--surface-1); border-radius: var(--radius-md); padding: 6px 8px 0; border: 1px solid var(--border); }
.spark-label { display: flex; justify-content: space-between; font-size: var(--fs-sm); color: var(--text-2); }
.spark-label b { font-size: var(--fs-base); }
.meters { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.ml { display: flex; justify-content: space-between; font-size: 11.5px; color: var(--text-2); margin-bottom: 5px; }
.stats { display: flex; justify-content: space-between; font-size: var(--fs-sm); color: var(--text-2); }
.stat-i { display: inline-flex; align-items: center; gap: 3px; }
.offline-msg { min-height: 112px; display: flex; align-items: center; justify-content: center; gap: 6px; text-align: center; color: var(--text-2); font-size: var(--fs-base); padding: 0 10px; background: var(--surface-1); border-radius: var(--radius-md); border: 1px dashed var(--border2); }
.svcs { display: flex; align-items: center; gap: 8px; border-top: 1px solid var(--border); padding-top: 10px; }
.icons { flex: 1; display: flex; gap: 6px; align-items: center; min-width: 0; overflow: hidden; }
.si { position: relative; display: inline-flex; }
.si .dot { position: absolute; right: -2px; bottom: -2px; width: 8px; height: 8px; border: 2px solid var(--surface-2); box-sizing: content-box; }
.more { font-size: var(--fs-sm); color: var(--text-2); }
.hc { display: flex; gap: 8px; font-size: var(--fs-sm); }
</style>
