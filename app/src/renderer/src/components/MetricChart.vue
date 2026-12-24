<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch, shallowRef } from 'vue'
import * as echarts from 'echarts/core'
import { LineChart } from 'echarts/charts'
import { GridComponent, TooltipComponent, LegendComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import type { Sample } from '../store'
import { fmtRate } from '../util'
import { readChartTheme, withAlpha } from '../theme/chart'

echarts.use([LineChart, GridComponent, TooltipComponent, LegendComponent, CanvasRenderer])

export interface SeriesDef {
  key: keyof Sample
  name: string
  color: string
}

const props = withDefaults(
  defineProps<{
    samples: Sample[]
    series: SeriesDef[]
    unit: 'pct' | 'rate' | 'num'
    max?: number
    variant?: 'ambient' | 'full'
  }>(),
  { variant: 'full' }
)

const el = ref<HTMLDivElement>()
const chart = shallowRef<echarts.ECharts>()
let ro: ResizeObserver | null = null

function fmt(v: number): string {
  if (props.unit === 'pct') return v.toFixed(1) + '%'
  if (props.unit === 'rate') return fmtRate(v)
  return v.toFixed(2)
}

function axisFmt(v: number): string {
  if (props.unit === 'pct') return v + '%'
  if (props.unit === 'rate') return fmtRate(v).replace('.0 ', ' ')
  return String(v)
}

function render(): void {
  if (!chart.value) return
  const theme = readChartTheme()
  const isAmbient = props.variant === 'ambient'

  chart.value.setOption(
    {
      animation: false,
      grid: isAmbient
        ? { left: 0, right: 0, top: 6, bottom: 0, containLabel: false }
        : { left: 8, right: 12, top: props.series.length > 1 ? 26 : 12, bottom: 6, containLabel: true },
      legend: isAmbient
        ? { show: false }
        : {
            show: props.series.length > 1,
            top: 0,
            right: 0,
            itemWidth: 10,
            itemHeight: 3,
            textStyle: { color: theme.axis, fontSize: 11 },
            icon: 'rect'
          },
      tooltip: isAmbient
        ? { show: false }
        : {
            show: true,
            trigger: 'axis',
            axisPointer: {
              type: 'line',
              lineStyle: { color: theme.axis, width: 1, type: 'dashed' }
            },
            backgroundColor: theme.tooltipBg,
            borderColor: theme.border,
            textStyle: { color: theme.text, fontSize: 12 },
            valueFormatter: (v: unknown) => fmt(Number(v))
          },
      xAxis: {
        type: 'time',
        show: !isAmbient,
        boundaryGap: false,
        axisLine: { lineStyle: { color: theme.grid } },
        axisTick: { show: false },
        axisLabel: { color: theme.axis, fontSize: 11, hideOverlap: true, formatter: '{HH}:{mm}:{ss}' },
        splitLine: { show: false }
      },
      yAxis: {
        type: 'value',
        show: !isAmbient,
        min: 0,
        max: props.max,
        splitNumber: 3,
        axisLabel: { color: theme.axis, fontSize: 11, formatter: axisFmt },
        splitLine: { lineStyle: { color: theme.grid } }
      },
      series: props.series.map((s, idx) => {
        const resolvedColor = withAlpha(s.color, 1)
        const showArea = idx === 0 || !isAmbient
        return {
          name: s.name,
          type: 'line',
          showSymbol: false,
          smooth: false,
          lineStyle: { width: isAmbient ? 1.5 : 1.75, color: resolvedColor },
          itemStyle: { color: resolvedColor },
          areaStyle: showArea
            ? {
                color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
                  { offset: 0, color: withAlpha(s.color, isAmbient ? 0.18 : 0.22) },
                  { offset: 1, color: withAlpha(s.color, 0) }
                ])
              }
            : undefined,
          data: props.samples.map((p) => [p.t, p[s.key]])
        }
      })
    },
    { replaceMerge: ['series'] }
  )
}

onMounted(() => {
  chart.value = echarts.init(el.value!, undefined, { renderer: 'canvas' })
  render()
  ro = new ResizeObserver(() => chart.value?.resize())
  ro.observe(el.value!)
})
onBeforeUnmount(() => {
  ro?.disconnect()
  chart.value?.dispose()
})
watch([() => props.samples, () => props.series, () => props.max, () => props.unit, () => props.variant], render)
</script>

<template>
  <div ref="el" class="chart" :class="variant" />
</template>

<style scoped>
.chart { width: 100%; height: 100%; }
.chart.full { min-height: 140px; }
.chart.ambient { min-height: 0; pointer-events: none; }
</style>
