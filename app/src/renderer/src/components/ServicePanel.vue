<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch, nextTick } from 'vue'
import type { ServiceOverride } from '@shared/types'
import { state, vmById, openServiceTab, openTerminalTab, errMsg, toast, askConfirm } from '../store'
import ServiceIcon from './ServiceIcon.vue'
import Icon from './Icon.vue'
import { CATEGORY_LABEL, HEALTH_COLOR, HEALTH_LABEL, SOURCE_LABEL, fmtBytes, fmtDuration, fmtPct } from '../util'

const props = withDefaults(
  defineProps<{ vmId: string; svcId: string; active: boolean; compact?: boolean; hideOpen?: boolean; showPin?: boolean; pinned?: boolean }>(),
  { compact: false, hideOpen: false, showPin: false, pinned: false }
)
const emit = defineEmits<{ close: []; togglePin: []; overrideSaved: [] }>()

const svc = computed(() => (state.services[props.vmId] || []).find((s) => s.id === props.svcId))
const vm = computed(() => vmById(props.vmId))
const tab = ref<'info' | 'logs' | 'settings'>('info')
const busy = ref('')
const logs = ref<string[]>([])
const logBox = ref<HTMLDivElement>()
const autoLogs = ref(false)
const logQuery = ref('')
const logErrorsOnly = ref(false)
const logsVisible = computed(() => props.active && tab.value === 'logs')
let logRequest = 0
let loadingLogs = false

const filteredLogs = computed(() => {
  const q = logQuery.value.trim().toLowerCase()
  return logs.value.filter((line) => {
    if (logErrorsOnly.value && !/error|fatal|panic|fail|warn|exception/i.test(line)) return false
    if (q && !line.toLowerCase().includes(q)) return false
    return true
  })
})

const ov = reactive<ServiceOverride>({})
function resetOv(): void {
  const o = vm.value?.serviceOverrides?.[props.svcId] || {}
  Object.keys(ov).forEach((k) => delete (ov as Record<string, unknown>)[k])
  Object.assign(ov, { openMode: 'tunnel', ...o })
}
resetOv()
watch([() => props.vmId, () => props.svcId], () => {
  resetOv()
  logs.value = []
})

async function act(a: 'start' | 'stop' | 'restart'): Promise<void> {
  const label = { start: '启动', stop: '停止', restart: '重启' }[a]
  if (a !== 'start') {
    const ok = await askConfirm({
      title: `${label}服务「${svc.value?.display_name}」`,
      message: a === 'stop' ? '停止后该服务将暂时不可访问，确定要继续吗？' : '重启期间服务会有短暂中断，确定要继续吗？',
      confirmText: `确认${label}`,
      danger: a === 'stop'
    })
    if (!ok) return
  }
  busy.value = a
  try {
    const r = await window.api.action(props.vmId, props.svcId, a)
    toast(r.ok ? `${label}成功` : `${label}失败: ${r.output}`, r.ok ? 'ok' : 'error')
  } catch (e) {
    toast(`${label}失败: ${errMsg(e)}`, 'error')
  } finally {
    busy.value = ''
  }
}

async function loadLogs(forceScroll = false): Promise<void> {
  if (!logsVisible.value || (!forceScroll && loadingLogs)) return
  const { vmId, svcId } = props
  const request = ++logRequest
  const current = () => request === logRequest && logsVisible.value && props.vmId === vmId && props.svcId === svcId
  loadingLogs = true
  const box = logBox.value
  const wasNearBottom = forceScroll || !box || box.scrollHeight - box.scrollTop - box.clientHeight < 40
  try {
    const lines = await window.api.logs(vmId, svcId, 300)
    if (!current()) return
    logs.value = lines
    await nextTick()
    if (current() && wasNearBottom && logBox.value) {
      logBox.value.scrollTop = logBox.value.scrollHeight
    }
  } catch (e) {
    if (current()) logs.value = ['加载日志失败: ' + errMsg(e)]
  } finally {
    if (request === logRequest) loadingLogs = false
  }
}

watch([logsVisible, () => props.vmId, () => props.svcId], () => {
  logRequest++
  loadingLogs = false
  if (logsVisible.value) void loadLogs(true)
})
watch([logsVisible, autoLogs], ([visible, auto], _, onCleanup) => {
  if (!visible || !auto) return
  const timer = setInterval(() => void loadLogs(), 3000)
  onCleanup(() => clearInterval(timer))
})
onBeforeUnmount(() => { logRequest++ })

async function saveOv(): Promise<void> {
  const clean: ServiceOverride = {}
  for (const [k, v] of Object.entries(ov)) if (v !== '' && v != null) (clean as Record<string, unknown>)[k] = v
  try {
    await window.api.setOverride(props.vmId, props.svcId, clean)
    toast('已保存', 'ok')
    emit('overrideSaved')
  } catch (e) {
    toast(errMsg(e), 'error')
  }
}

async function resetOverride(): Promise<void> {
  await window.api.setOverride(props.vmId, props.svcId, null)
  Object.keys(ov).forEach((k) => delete (ov as Record<string, unknown>)[k])
  ov.openMode = 'tunnel'
  toast('已恢复默认', 'ok')
  emit('overrideSaved')
}

const canControl = computed(() => svc.value && (svc.value.source === 'docker' || svc.value.source === 'systemd'))
</script>

<template>
  <div class="panel" :class="{ compact }">
    <template v-if="svc">
      <div class="ph">
        <ServiceIcon :kind="svc.kind" :category="svc.category" :name="svc.display_name" :size="40" />
        <div class="grow">
          <div class="t ellipsis">{{ svc.display_name }}</div>
          <div class="row" style="gap: 6px; margin-top: 3px">
            <span class="badge" :style="{ color: HEALTH_COLOR[svc.health] }"><i class="dot" :style="{ background: HEALTH_COLOR[svc.health] }" />{{ HEALTH_LABEL[svc.health] }}</span>
            <span class="badge">{{ SOURCE_LABEL[svc.source] }}</span>
            <span class="badge">{{ CATEGORY_LABEL[svc.category] || svc.category }}</span>
          </div>
        </div>
        <button
          v-if="showPin && !compact"
          class="ghost icon"
          :class="{ pinned }"
          :title="pinned ? '取消固定（恢复悬浮毛玻璃）' : '固定到右侧并排显示'"
          :aria-label="pinned ? '取消固定详情面板' : '固定详情面板'"
          @click="emit('togglePin')"
        >
          <Icon :name="pinned ? 'pin-off' : 'pin'" :size="14" />
        </button>
        <button v-if="!compact" class="ghost icon" aria-label="关闭详情面板" @click="emit('close')"><Icon name="x" :size="15" /></button>
      </div>

      <div class="actions">
        <button v-if="svc.web && !hideOpen" class="primary sm" @click="openServiceTab(vmId, svc)"><Icon name="external-link" :size="13" /> 打开后台</button>
        <button
          v-if="svc.source === 'docker' && svc.status === 'running' && svc.container?.id"
          class="sm"
          :disabled="vm?.kind === 'demo'"
          :title="vm?.kind === 'demo' ? '演示虚拟机不支持容器终端' : '通过独立 SSH 通道进入容器交互 Shell'"
          @click="openTerminalTab(vmId, { containerId: svc.container.id, containerName: svc.display_name })"
        >
          <Icon name="terminal" :size="13" /> 进入容器
        </button>
        <template v-if="canControl">
          <button class="sm" :disabled="!!busy || svc.status === 'running'" @click="act('start')"><Icon name="play" :size="12" /> 启动</button>
          <button class="sm" :disabled="!!busy" @click="act('restart')"><Icon name="refresh" :size="12" :class="{ spin: busy === 'restart' }" /> 重启</button>
          <button class="sm danger" :disabled="!!busy || svc.status === 'stopped'" @click="act('stop')"><Icon name="square" :size="11" /> 停止</button>
        </template>
      </div>

      <div class="seg tabs">
        <button :class="{ on: tab === 'info' }" @click="tab = 'info'">详情</button>
        <button :class="{ on: tab === 'logs' }" @click="tab = 'logs'">日志</button>
        <button :class="{ on: tab === 'settings' }" @click="tab = 'settings'">设置</button>
      </div>

      <div v-if="tab === 'info'" class="kv">
        <div><span>状态</span><b>{{ svc.status }}</b></div>
        <div><span>名称</span><b class="mono">{{ svc.name }}</b></div>
        <div><span>类型</span><b>{{ svc.kind }}</b></div>
        <div v-if="svc.uptime != null"><span>运行时长</span><b>{{ fmtDuration(svc.uptime) }}</b></div>
        <div v-if="svc.web"><span>后台地址</span><b class="mono">{{ svc.web.scheme }}://127.0.0.1:{{ svc.web.port }}{{ svc.web.path }}</b></div>
        <div v-if="svc.ports.length"><span>端口</span><b class="mono">{{ svc.ports.map((p) => `${p.bind}:${p.host_port || p.port}/${p.proto}`).join('  ') }}</b></div>
        <div v-if="svc.check">
          <span>健康检查</span>
          <b :style="{ color: svc.check.ok ? 'var(--ok)' : 'var(--danger)' }">
            {{ svc.check.ok ? '通过' : '失败' }}<template v-if="svc.check.code"> · HTTP {{ svc.check.code }}</template><template v-if="svc.check.latency_ms != null"> · {{ svc.check.latency_ms.toFixed(0) }} ms</template>
            <template v-if="svc.check.error"> · {{ svc.check.error }}</template>
          </b>
        </div>
        <template v-if="svc.container">
          <div><span>镜像</span><b class="mono">{{ svc.container.image }}</b></div>
          <div><span>容器 ID</span><b class="mono">{{ svc.container.id.slice(0, 12) }}</b></div>
          <div v-if="svc.container.compose_project"><span>Compose</span><b>{{ svc.container.compose_project }}</b></div>
          <div><span>容器状态</span><b>{{ svc.container.state }}<template v-if="svc.container.health"> ({{ svc.container.health }})</template></b></div>
          <div><span>重启次数</span><b :style="{ color: svc.container.restarts > 3 ? 'var(--danger)' : '' }">{{ svc.container.restarts }}</b></div>
          <div v-if="svc.container.cpu_percent != null"><span>CPU / 内存</span><b>{{ fmtPct(svc.container.cpu_percent) }} · {{ fmtBytes(svc.container.mem_bytes) }}<template v-if="svc.container.mem_limit"> / {{ fmtBytes(svc.container.mem_limit) }}</template></b></div>
        </template>
        <template v-if="svc.systemd">
          <div><span>Unit</span><b class="mono">{{ svc.systemd.unit }}</b></div>
          <div><span>systemd</span><b>{{ svc.systemd.active }} / {{ svc.systemd.sub }}</b></div>
        </template>
        <template v-if="svc.process">
          <div><span>PID</span><b class="mono">{{ svc.process.pid }}</b></div>
          <div v-if="svc.process.cpu_percent != null"><span>CPU / 内存</span><b>{{ fmtPct(svc.process.cpu_percent) }} · {{ fmtBytes(svc.process.mem_bytes) }}</b></div>
          <div><span>命令</span><b class="mono cmd">{{ svc.process.cmdline }}</b></div>
        </template>
      </div>

      <div v-else-if="tab === 'logs'" class="logs-wrap">
        <div class="row" style="margin-bottom: 6px; flex-wrap: wrap">
          <button class="sm" @click="loadLogs(true)"><Icon name="refresh" :size="12" /> 刷新</button>
          <label class="row" style="margin: 0; cursor: pointer"><input v-model="autoLogs" type="checkbox" style="width: auto" /> 自动刷新</label>
          <label class="row" style="margin: 0; cursor: pointer"><input v-model="logErrorsOnly" type="checkbox" style="width: auto" /> 仅看错误</label>
          <span class="grow" />
          <span class="dim num" style="font-size: 12px">{{ filteredLogs.length }} / {{ logs.length }} 行</span>
        </div>
        <div class="log-search">
          <Icon name="search" :size="13" class="muted" />
          <input v-model="logQuery" placeholder="搜索日志关键字…" />
        </div>
        <div ref="logBox" class="logs mono">
          <div v-for="(l, i) in filteredLogs" :key="i" :class="{ err: /error|fatal|panic/i.test(l), warn: /warn/i.test(l) }">{{ l }}</div>
          <div v-if="!filteredLogs.length" class="dim">{{ logs.length ? '没有匹配的日志行' : '暂无日志（进程类服务不支持读取日志）' }}</div>
        </div>
      </div>

      <div v-else class="settings">
        <div>
          <label>显示名称</label>
          <input v-model="ov.displayName" :placeholder="svc.display_name" />
        </div>
        <div>
          <label>后台打开方式</label>
          <div class="seg">
            <button :class="{ on: ov.openMode !== 'url' }" @click="ov.openMode = 'tunnel'">SSH 隧道</button>
            <button :class="{ on: ov.openMode === 'url' }" @click="ov.openMode = 'url'">外部 URL / 域名</button>
          </div>
        </div>
        <template v-if="ov.openMode !== 'url'">
          <div class="grid3">
            <div>
              <label>协议</label>
              <select v-model="ov.scheme"><option :value="undefined">自动 ({{ svc.web?.scheme || 'http' }})</option><option value="http">http</option><option value="https">https</option></select>
            </div>
            <div>
              <label>VM 端口</label>
              <input v-model.number="ov.port" type="number" :placeholder="String(svc.web?.port || svc.ports[0]?.host_port || svc.ports[0]?.port || '')" />
            </div>
            <div>
              <label>路径</label>
              <input v-model="ov.path" :placeholder="svc.web?.path || '/'" class="mono" />
            </div>
          </div>
          <div class="dim hint">例如宝塔面板的安全入口：路径填 <span class="mono">/xxxxxxxx</span></div>
        </template>
        <div v-else>
          <label>外部 URL</label>
          <input v-model="ov.externalUrl" placeholder="https://panel.example.com" class="mono" />
          <div class="dim hint">内置浏览器访问外部地址时会走代理（可在设置中关闭）</div>
        </div>
        <label class="row" style="cursor: pointer; color: var(--text-1)"><input v-model="ov.hidden" type="checkbox" style="width: auto" /> 隐藏此服务</label>
        <div class="row">
          <button class="primary sm" @click="saveOv">保存</button>
          <button class="sm" @click="resetOverride">恢复默认</button>
        </div>
      </div>
    </template>
    <div v-else class="dim" style="padding: 20px">服务已不存在（可能已被删除）</div>
  </div>
</template>

<style scoped>
.panel { display: flex; flex-direction: column; gap: 12px; padding: 16px; height: 100%; min-height: 0; }
.ph { display: flex; gap: 12px; align-items: center; }
.t { font-weight: 600; font-size: 16px; }
.actions { display: flex; gap: 6px; flex-wrap: wrap; }
.tabs { align-self: flex-start; }
.kv { display: grid; gap: 0; font-size: 12.5px; overflow: auto; }
.kv > div { display: grid; grid-template-columns: 84px 1fr; gap: 10px; padding: 7px 0; border-bottom: 1px solid var(--border); }
.kv span { color: var(--text-2); }
.kv b { font-weight: 500; word-break: break-all; }
.cmd { font-size: 11.5px; color: var(--brand); }
.logs-wrap { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.log-search { display: flex; align-items: center; gap: 6px; padding: 0 8px; margin-bottom: 6px; background: var(--surface-3); border: 1px solid var(--border2); border-radius: var(--radius-sm); transition: border-color var(--dur-fast) var(--ease-out), box-shadow var(--dur-fast) var(--ease-out); }
.log-search:focus-within { border-color: var(--brand); box-shadow: 0 0 0 3px var(--brand-soft); }
.log-search input { border: 0; background: transparent; padding: 5px 0; font-size: var(--fs-sm); box-shadow: none; }
.log-search input:focus-visible { outline: none; }
.logs { flex: 1; min-height: 200px; overflow: auto; background: var(--surface-0); border: 1px solid var(--border); border-radius: var(--radius-md); padding: 8px 10px; font-size: 11.5px; line-height: 1.55; white-space: pre-wrap; word-break: break-all; }
.logs .err { color: var(--danger); }
.logs .warn { color: var(--warn); }
.settings { display: grid; gap: 12px; }
.grid3 { display: grid; grid-template-columns: 1.2fr 1fr 1.4fr; gap: 8px; }
.hint { font-size: 12px; margin-top: 4px; }
</style>
