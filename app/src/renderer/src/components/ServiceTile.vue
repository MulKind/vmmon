<script setup lang="ts">
import type { Service } from '@shared/types'
import ServiceIcon from './ServiceIcon.vue'
import Icon from './Icon.vue'
import { HEALTH_COLOR, HEALTH_LABEL, SOURCE_LABEL, fmtBytes, fmtPct } from '../util'

defineProps<{ svc: Service; selected?: boolean }>()
const emit = defineEmits<{ open: []; details: [] }>()
</script>

<template>
  <div
    class="tile num"
    role="button"
    tabindex="0"
    :aria-label="`${svc.display_name}（${HEALTH_LABEL[svc.health]}）`"
    :class="[svc.health, { selected, noweb: !svc.web }]"
    :title="svc.web ? '点击在内置浏览器中打开后台' : '无 Web 后台，点击查看详情'"
    @click="svc.web ? emit('open') : emit('details')"
    @keydown.enter.self="svc.web ? emit('open') : emit('details')"
    @keydown.space.self.prevent="svc.web ? emit('open') : emit('details')"
  >
    <div class="ic">
      <ServiceIcon :kind="svc.kind" :category="svc.category" :name="svc.display_name" :size="30" />
      <i class="hdot" :style="{ background: HEALTH_COLOR[svc.health] }" />
    </div>
    <div class="info">
      <div class="nm-row">
        <span class="nm ellipsis">{{ svc.display_name }}</span>
        <span v-if="svc.web" class="go" title="可在内置浏览器打开"><Icon name="external-link" :size="11" /></span>
      </div>
      <div class="meta ellipsis">
        <span>{{ SOURCE_LABEL[svc.source] || svc.source }}</span>
        <span v-if="svc.ports.length" class="mono">:{{ svc.ports.map((p) => p.host_port || p.port).slice(0, 2).join(',') }}</span>
        <template v-if="svc.health === 'down' || svc.health === 'degraded'">
          <span :style="{ color: HEALTH_COLOR[svc.health] }">· {{ HEALTH_LABEL[svc.health] }}</span>
        </template>
        <template v-else-if="svc.check?.latency_ms != null && svc.status === 'running'">
          <span>· {{ Math.round(svc.check.latency_ms) }}ms</span>
        </template>
        <template v-else-if="svc.container && svc.container.cpu_percent != null">
          <span>· {{ fmtPct(svc.container.cpu_percent, 0) }} {{ fmtBytes(svc.container.mem_bytes) }}</span>
        </template>
      </div>
    </div>
    <button class="ghost icon sm det" title="详情 / 日志 / 设置" aria-label="详情、日志与设置" @click.stop="emit('details')">
      <Icon name="info" :size="13" />
    </button>
  </div>
</template>

<style scoped>
.tile {
  position: relative;
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--edge);
  padding: 10px 12px;
  min-height: 64px;
  display: flex;
  align-items: center;
  gap: 10px;
  cursor: pointer;
  transition: border-color var(--dur-fast) var(--ease-out), background var(--dur-fast) var(--ease-out);
  min-width: 0;
}
.tile:hover,
.tile:focus-visible {
  border-color: var(--border-hover);
  background: var(--surface-3);
}
.tile.selected {
  border-color: var(--brand);
  box-shadow: 0 0 0 1px var(--brand) inset;
}
.tile.stopped {
  opacity: 0.6;
}
.ic {
  position: relative;
  flex: none;
}
.hdot {
  position: absolute;
  right: -2px;
  bottom: -2px;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  border: 2px solid var(--surface-2);
}
.info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.nm-row {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}
.nm {
  font-weight: 600;
  font-size: var(--fs-base);
  color: var(--text-1);
}
.go {
  color: var(--text-3);
  opacity: 0.7;
  flex: none;
  transition: color var(--dur-fast) var(--ease-out), opacity var(--dur-fast) var(--ease-out);
}
.tile:hover .go {
  opacity: 1;
  color: var(--brand);
}
.meta {
  font-size: var(--fs-xs);
  color: var(--text-2);
  display: flex;
  gap: 5px;
  align-items: center;
}
.det {
  flex: none;
  opacity: 0;
  color: var(--text-2);
  transition: opacity var(--dur-fast) var(--ease-out);
}
.tile:hover .det,
.tile:focus-within .det {
  opacity: 1;
}
</style>
