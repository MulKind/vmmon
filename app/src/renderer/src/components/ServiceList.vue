<script setup lang="ts">
import type { Service } from '@shared/types'
import { HEALTH_COLOR, HEALTH_LABEL, SOURCE_LABEL, fmtBytes, fmtPct, pctTextColor } from '../util'
import ServiceIcon from './ServiceIcon.vue'
import Icon from './Icon.vue'

defineProps<{
  services: Service[]
  selectedId: string | null
}>()

const emit = defineEmits<{
  open: [svc: Service]
  details: [svc: Service]
}>()

function portsText(s: Service): string {
  if (!s.ports.length) return '—'
  const uniq = [...new Set(s.ports.map((p) => p.host_port || p.port))]
  const shown = uniq.slice(0, 3).join(',')
  return ':' + shown + (uniq.length > 3 ? '…' : '')
}

function cpuVal(s: Service): number | null {
  return s.container?.cpu_percent ?? s.process?.cpu_percent ?? null
}

function memVal(s: Service): number | null {
  return s.container?.mem_bytes ?? s.process?.mem_bytes ?? null
}

function onRowClick(s: Service): void {
  if (s.web) emit('open', s)
  else emit('details', s)
}
</script>

<template>
  <div class="svc-list card num" role="list">
    <div class="svc-head" aria-hidden="true">
      <span />
      <span />
      <span>服务</span>
      <span>来源</span>
      <span>端口</span>
      <span class="r">状态 / 延迟</span>
      <span class="r">CPU</span>
      <span class="r">内存</span>
      <span class="r">操作</span>
    </div>
    <div
      v-for="s in services"
      :key="s.id"
      role="listitem"
      tabindex="0"
      class="svc-row"
      :class="[s.health, { selected: selectedId === s.id }]"
      :title="s.web ? '点击在内置浏览器中打开后台' : '无 Web 后台，点击查看详情'"
      @click="onRowClick(s)"
      @keydown.enter.self="onRowClick(s)"
      @keydown.space.self.prevent="onRowClick(s)"
    >
      <span class="hdot-cell">
        <i class="dot" :style="{ background: HEALTH_COLOR[s.health] }" :title="HEALTH_LABEL[s.health]" />
      </span>

      <ServiceIcon :kind="s.kind" :category="s.category" :name="s.display_name" :size="20" />

      <div class="svc-name ellipsis">
        <span class="nm">{{ s.display_name }}</span>
        <span v-if="s.name !== s.display_name" class="sub-id dim mono ellipsis">{{ s.name }}</span>
      </div>

      <span class="svc-src muted ellipsis">{{ SOURCE_LABEL[s.source] || s.source }}</span>

      <span class="svc-ports mono muted ellipsis" :title="portsText(s)">{{ portsText(s) }}</span>

      <span class="svc-lat r ellipsis">
        <template v-if="s.health === 'healthy'">
          <span v-if="s.check?.latency_ms != null" class="muted">{{ Math.round(s.check.latency_ms) }} ms</span>
          <span v-else class="dim">—</span>
        </template>
        <template v-else-if="s.health === 'down'">
          <span class="st-bad">{{ s.check?.error || HEALTH_LABEL.down }}</span>
        </template>
        <template v-else-if="s.health === 'degraded'">
          <span class="st-warn">
            {{ s.check?.latency_ms != null ? `${Math.round(s.check.latency_ms)} ms` : HEALTH_LABEL.degraded }}
          </span>
        </template>
        <template v-else>
          <span class="dim">{{ HEALTH_LABEL[s.health] }}</span>
        </template>
      </span>

      <span class="svc-cpu r" :style="{ color: cpuVal(s) != null ? pctTextColor(cpuVal(s)) : 'var(--text-3)' }">
        {{ cpuVal(s) != null ? fmtPct(cpuVal(s)) : '—' }}
      </span>

      <span class="svc-mem r" :class="{ dim: memVal(s) == null }">
        {{ memVal(s) != null ? fmtBytes(memVal(s)) : '—' }}
      </span>

      <div class="svc-acts" @click.stop>
        <button
          v-if="s.web"
          class="ghost sm"
          title="在内置浏览器打开后台"
          @click="emit('open', s)"
        >
          <Icon name="external-link" :size="12" /> 打开
        </button>
        <button
          class="ghost icon sm"
          title="详情 / 日志 / 设置"
          aria-label="详情、日志与设置"
          @click="emit('details', s)"
        >
          <Icon name="info" :size="13" />
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.svc-list {
  overflow: hidden;
}

.svc-head,
.svc-row {
  display: grid;
  grid-template-columns: 14px 22px minmax(140px, 1.8fr) 74px minmax(78px, 0.9fr) minmax(82px, 0.9fr) 64px 78px 94px;
  align-items: center;
  gap: 10px;
  padding: 0 14px;
}

.svc-head {
  height: 30px;
  font-size: var(--fs-xs);
  font-weight: 500;
  color: var(--text-3);
  border-bottom: 1px solid var(--border);
  background: var(--surface-1);
}

.svc-row {
  height: 40px;
  border-bottom: 1px solid var(--border);
  cursor: pointer;
  font-size: var(--fs-base);
  transition: background var(--dur-fast) var(--ease-out);
}

.svc-row:last-child {
  border-bottom: 0;
}

.svc-row:hover {
  background: var(--surface-3);
}

.svc-row.selected {
  background: var(--surface-3);
  box-shadow: inset 2px 0 0 var(--brand);
}

.svc-row.stopped {
  opacity: 0.58;
}

.svc-row:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: -2px;
}

.hdot-cell {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.hdot-cell .dot {
  width: 7px;
  height: 7px;
}

.svc-name {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.nm {
  font-weight: 500;
  color: var(--text-1);
}

.sub-id {
  font-size: var(--fs-xs);
}

.svc-src,
.svc-ports,
.svc-lat,
.svc-cpu,
.svc-mem {
  font-size: var(--fs-sm);
}

.r {
  text-align: right;
}

.st-bad {
  color: var(--danger);
  font-weight: 500;
}

.st-warn {
  color: var(--warn);
  font-weight: 500;
}

.svc-acts {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 2px;
}

@media (max-width: 980px) {
  .svc-head,
  .svc-row {
    grid-template-columns: 14px 22px minmax(120px, 1.8fr) 68px minmax(72px, 0.9fr) 76px 88px;
  }
  .svc-head span:nth-child(7),
  .svc-head span:nth-child(8),
  .svc-cpu,
  .svc-mem {
    display: none;
  }
}
</style>
