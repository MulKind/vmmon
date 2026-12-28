<script setup lang="ts">
import { computed, ref } from 'vue'
import type { Metrics } from '@shared/types'
import type { Sample } from '../store'
import { fmtBytes, fmtDuration, fmtPct, fmtRate, pctBarColor, pctTextColor } from '../util'
import MetricChart, { type SeriesDef } from './MetricChart.vue'
import Icon from './Icon.vue'

type TelemetryKey = 'cpu' | 'mem' | 'net' | 'disk'

const props = defineProps<{
  metrics: Metrics
  samples: Sample[]
  windowMin: 1 | 5 | 15 | null
  capacityMinutes: number
  paused: boolean
}>()

const emit = defineEmits<{
  'update:windowMin': [val: 1 | 5 | 15]
  togglePause: []
}>()

const windows = [1, 5, 15] as const
const selected = ref<TelemetryKey>('cpu')

function splitRate(bps: number | null | undefined): { num: string; unit: string } {
  const s = fmtRate(bps)
  if (s === '—') return { num: '—', unit: '' }
  const idx = s.indexOf(' ')
  if (idx < 0) return { num: s, unit: '' }
  return { num: s.slice(0, idx), unit: s.slice(idx + 1) }
}

const rxParts = computed(() => splitRate(props.metrics.net.rx_bps))
const drParts = computed(() => splitRate(props.metrics.disk_io.read_bps))

const activeConfig = computed<{
  title: string
  unit: 'pct' | 'rate'
  max?: number
  series: SeriesDef[]
}>(() => {
  switch (selected.value) {
    case 'cpu':
      return {
        title: 'CPU 使用率',
        unit: 'pct',
        max: 100,
        series: [{ key: 'cpu', name: 'CPU %', color: 'var(--chart-1)' }]
      }
    case 'mem':
      return {
        title: '内存使用率',
        unit: 'pct',
        max: 100,
        series: [{ key: 'mem', name: '内存 %', color: 'var(--chart-1)' }]
      }
    case 'net':
      return {
        title: '网络吞吐速率',
        unit: 'rate',
        series: [
          { key: 'rx', name: '下行 RX', color: 'var(--chart-1)' },
          { key: 'tx', name: '上行 TX', color: 'var(--chart-2)' }
        ]
      }
    case 'disk':
      return {
        title: '磁盘读写速率',
        unit: 'rate',
        series: [
          { key: 'dr', name: '磁盘读', color: 'var(--chart-1)' },
          { key: 'dw', name: '磁盘写', color: 'var(--chart-2)' }
        ]
      }
  }
})
</script>

<template>
  <section class="telemetry card num">
    <!-- 4-cell unified telemetry strip -->
    <div class="cells" role="tablist" aria-label="主机实时遥测指标">
      <!-- CPU -->
      <button
        type="button"
        role="tab"
        class="cell"
        :class="{ active: selected === 'cpu' }"
        :aria-selected="selected === 'cpu'"
        @click="selected = 'cpu'"
      >
        <div class="cell-head">
          <span class="cell-label">CPU</span>
        </div>
        <div class="cell-val display-num" :style="{ color: pctTextColor(metrics.cpu.percent) }">
          {{ metrics.cpu.percent.toFixed(1) }}<span class="cell-unit">%</span>
        </div>
        <div class="cell-sub ellipsis">
          负载 {{ metrics.load.map((x) => x.toFixed(2)).join(' · ') }}
        </div>
        <div class="cell-spark">
          <MetricChart
            variant="ambient"
            :samples="samples"
            unit="pct"
            :max="100"
            :series="[{ key: 'cpu', name: 'CPU', color: 'var(--chart-1)' }]"
          />
        </div>
      </button>

      <!-- MEMORY -->
      <button
        type="button"
        role="tab"
        class="cell"
        :class="{ active: selected === 'mem' }"
        :aria-selected="selected === 'mem'"
        @click="selected = 'mem'"
      >
        <div class="cell-head">
          <span class="cell-label">内存</span>
        </div>
        <div class="cell-val display-num" :style="{ color: pctTextColor(metrics.mem.percent) }">
          {{ metrics.mem.percent.toFixed(1) }}<span class="cell-unit">%</span>
        </div>
        <div class="cell-sub ellipsis">
          {{ fmtBytes(metrics.mem.used) }} / {{ fmtBytes(metrics.mem.total) }}
        </div>
        <div class="cell-spark">
          <MetricChart
            variant="ambient"
            :samples="samples"
            unit="pct"
            :max="100"
            :series="[{ key: 'mem', name: '内存', color: 'var(--chart-1)' }]"
          />
        </div>
      </button>

      <!-- NETWORK -->
      <button
        type="button"
        role="tab"
        class="cell"
        :class="{ active: selected === 'net' }"
        :aria-selected="selected === 'net'"
        @click="selected = 'net'"
      >
        <div class="cell-head">
          <span class="cell-label">网络</span>
        </div>
        <div class="cell-val display-num">
          {{ rxParts.num }}<span class="cell-unit">{{ rxParts.unit }} ↓</span>
        </div>
        <div class="cell-sub ellipsis">
          ↑ {{ fmtRate(metrics.net.tx_bps) }}
        </div>
        <div class="cell-spark">
          <MetricChart
            variant="ambient"
            :samples="samples"
            unit="rate"
            :series="[
              { key: 'rx', name: '下行', color: 'var(--chart-1)' },
              { key: 'tx', name: '上行', color: 'var(--chart-2)' }
            ]"
          />
        </div>
      </button>

      <!-- DISK I/O -->
      <button
        type="button"
        role="tab"
        class="cell"
        :class="{ active: selected === 'disk' }"
        :aria-selected="selected === 'disk'"
        @click="selected = 'disk'"
      >
        <div class="cell-head">
          <span class="cell-label">磁盘 I/O</span>
        </div>
        <div class="cell-val display-num">
          {{ drParts.num }}<span class="cell-unit">{{ drParts.unit }} 读</span>
        </div>
        <div class="cell-sub ellipsis">
          写 {{ fmtRate(metrics.disk_io.write_bps) }}
        </div>
        <div class="cell-spark">
          <MetricChart
            variant="ambient"
            :samples="samples"
            unit="rate"
            :series="[
              { key: 'dr', name: '读', color: 'var(--chart-1)' },
              { key: 'dw', name: '写', color: 'var(--chart-2)' }
            ]"
          />
        </div>
      </button>
    </div>

    <!-- Expanded full chart for the selected cell -->
    <div class="full-section">
      <div class="full-bar">
        <div class="full-meta">
          <span class="full-title">{{ activeConfig.title }}</span>
          <span v-if="paused" class="paused-tag">已暂停</span>
          <span class="full-detail muted">
            <template v-if="selected === 'cpu'">
              IO 等待 {{ fmtPct(metrics.cpu.iowait) }} · 负载 {{ metrics.load.map((x) => x.toFixed(2)).join(' / ') }} · 进程 {{ metrics.procs }}
            </template>
            <template v-else-if="selected === 'mem'">
              已用 {{ fmtBytes(metrics.mem.used) }} / {{ fmtBytes(metrics.mem.total) }}
              <template v-if="metrics.mem.swap_total"> · Swap {{ fmtBytes(metrics.mem.swap_used) }} / {{ fmtBytes(metrics.mem.swap_total) }}</template>
            </template>
            <template v-else-if="selected === 'net'">
              累计 ↓{{ fmtBytes(metrics.net.rx_total) }} / ↑{{ fmtBytes(metrics.net.tx_total) }} · TCP 已建立 {{ metrics.tcp.established }} · 监听 {{ metrics.tcp.listen }}
            </template>
            <template v-else>
              读 {{ fmtRate(metrics.disk_io.read_bps) }} · 写 {{ fmtRate(metrics.disk_io.write_bps) }} · 运行时长 {{ fmtDuration(metrics.uptime) }}
            </template>
          </span>
        </div>
        <div class="full-controls">
          <div class="seg" :title="capacityMinutes < 15 ? '要启用更长的时间窗口，请在设置中增加历史保留点数' : undefined">
            <button
              v-for="min in windows"
              :key="min"
              :disabled="min > capacityMinutes"
              :class="{ on: windowMin === min }"
              @click="emit('update:windowMin', min)"
            >{{ min }}m</button>
          </div>
          <button class="sm" :class="{ primary: paused }" @click="emit('togglePause')">
            <Icon :name="paused ? 'play' : 'pause'" :size="12" />
            {{ paused ? '恢复' : '暂停' }}
          </button>
        </div>
      </div>
      <div class="full-canvas">
        <MetricChart
          variant="full"
          :samples="samples"
          :unit="activeConfig.unit"
          :max="activeConfig.max"
          :series="activeConfig.series"
        />
      </div>
    </div>

    <!-- Dedicated Storage Row (always visible, even for a single disk) -->
    <div v-if="metrics.disks.length" class="storage-row">
      <span class="storage-label">存储</span>
      <div class="storage-list">
        <div v-for="d in metrics.disks" :key="d.mount" class="disk-item">
          <span class="mono disk-mount" :title="`${d.mount} (${d.fs})`">{{ d.mount }}</span>
          <span class="disk-pct" :style="{ color: pctTextColor(d.percent) }">{{ fmtPct(d.percent, 0) }}</span>
          <div class="bar disk-bar">
            <i :style="{ width: Math.min(100, d.percent) + '%', background: pctBarColor(d.percent) }" />
          </div>
          <span class="disk-cap dim">{{ fmtBytes(d.used) }} / {{ fmtBytes(d.total) }}</span>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.telemetry {
  overflow: hidden;
  container-type: inline-size;
  display: flex;
  flex-direction: column;
}

.cells {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
}

.cell {
  all: unset;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  padding: 14px 0 0;
  cursor: pointer;
  position: relative;
  border-right: 1px solid var(--border);
  background: transparent;
  transition: background var(--dur-fast) var(--ease-out);
  min-width: 0;
}

.cell:last-child {
  border-right: 0;
}

.cell:hover {
  background: var(--surface-3);
}

.cell.active {
  background: var(--surface-3);
  box-shadow: inset 0 2px 0 var(--brand);
}

.cell:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: -2px;
}

.cell-head {
  padding: 0 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.cell-label {
  font-size: var(--fs-xs);
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--text-3);
}

.cell.active .cell-label {
  color: var(--text-2);
}

.cell-val {
  padding: 6px 16px 0;
  font-size: var(--fs-metric);
  font-weight: 600;
  line-height: 1.05;
  color: var(--text-1);
  white-space: nowrap;
}

.cell-unit {
  font-family: var(--font-sans);
  font-size: var(--fs-base);
  font-weight: 400;
  color: var(--text-3);
  margin-left: 3px;
  letter-spacing: 0;
}

.cell-sub {
  padding: 4px 16px 6px;
  font-size: var(--fs-sm);
  color: var(--text-2);
}

.cell-spark {
  height: 64px;
  width: 100%;
  margin-top: auto;
}

@container (max-width: 820px) {
  .cells {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .cell {
    border-bottom: 1px solid var(--border);
  }
  .cell:nth-child(2n) {
    border-right: 0;
  }
  .cell:nth-last-child(-n + 2) {
    border-bottom: 0;
  }
}

.full-section {
  border-top: 1px solid var(--border);
  padding: 12px 16px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.full-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.full-meta {
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
  flex-wrap: wrap;
}

.full-title {
  font-size: var(--fs-base);
  font-weight: 600;
  color: var(--text-1);
}

.paused-tag {
  font-size: var(--fs-xs);
  color: var(--warn);
  background: var(--warn-bg);
  border: 1px solid var(--warn-border);
  border-radius: 999px;
  padding: 0 7px;
  line-height: 18px;
}

.full-detail {
  font-size: var(--fs-sm);
}

.full-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.full-controls .seg button {
  padding: 2px 9px;
  font-size: var(--fs-sm);
}

.full-canvas {
  height: 200px;
  width: 100%;
}

.storage-row {
  border-top: 1px solid var(--border);
  padding: 9px 16px;
  display: flex;
  align-items: center;
  gap: 14px;
  background: var(--surface-1);
  flex-wrap: wrap;
}

.storage-label {
  font-size: var(--fs-xs);
  font-weight: 600;
  letter-spacing: 0.05em;
  color: var(--text-3);
  flex: none;
}

.storage-list {
  display: flex;
  align-items: center;
  gap: 18px;
  flex-wrap: wrap;
  flex: 1;
  min-width: 0;
}

.disk-item {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-sm);
}

.disk-mount {
  color: var(--text-1);
  font-weight: 500;
}

.disk-pct {
  font-weight: 600;
  min-width: 30px;
  text-align: right;
}

.disk-bar {
  width: 76px;
  height: 4px;
}

.disk-cap {
  font-size: var(--fs-sm);
}
</style>
