<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'
import type { Tab } from '../store'
import { errMsg, openVm, toast, vmById } from '../store'
import { OBSIDIAN_TERMINAL_THEME } from '../theme/terminal'
import Icon from './Icon.vue'
import BaseModal from './BaseModal.vue'

const props = defineProps<{ tab: Tab; active: boolean }>()

const hostEl = ref<HTMLDivElement>()
const status = ref<'connecting' | 'connected' | 'closed' | 'error'>('connecting')
const statusMsg = ref('正在连接…')
const fontSize = ref(14)
const showMore = ref(false)

function closeMoreOnClick(): void {
  if (showMore.value) showMore.value = false
}

watch(
  status,
  (s) => {
    props.tab.termStatus = s
  },
  { immediate: true }
)
const termId = ref<string | null>(null)
const pasteConfirmText = ref<string | null>(null)

const vm = computed(() => vmById(props.tab.vmId))
const pasteLineCount = computed(() => (pasteConfirmText.value ? pasteConfirmText.value.split(/\r\n|\r|\n/).length : 0))
const pastePreview = computed(() => {
  if (!pasteConfirmText.value) return ''
  const lines = pasteConfirmText.value.split(/\r\n|\r|\n/)
  const head = lines.slice(0, 12).join('\n')
  return lines.length > 12 ? `${head}\n…（共 ${lines.length} 行）` : head
})

let term: Terminal | null = null
let fitAddon: FitAddon | null = null
let ro: ResizeObserver | null = null
let resizeTimer: ReturnType<typeof setTimeout> | null = null
let ackTimer: ReturnType<typeof setTimeout> | null = null
let ackPending = 0
let lastCols = 0
let lastRows = 0
let offData: (() => void) | null = null
let offExit: (() => void) | null = null

function flushAck(): void {
  if (ackTimer) {
    clearTimeout(ackTimer)
    ackTimer = null
  }
  if (ackPending > 0 && termId.value) {
    const bytes = ackPending
    ackPending = 0
    window.api.ackTerminal(termId.value, bytes)
  }
}

function isContainerVisible(): boolean {
  const el = hostEl.value
  return Boolean(props.active && el && el.clientWidth > 20 && el.clientHeight > 20)
}

function fitAndResize(forceSend = false): { cols: number; rows: number } {
  if (!term || !fitAddon || !isContainerVisible()) {
    return { cols: lastCols || 100, rows: lastRows || 30 }
  }
  try {
    fitAddon.fit()
  } catch {
    return { cols: lastCols || 100, rows: lastRows || 30 }
  }
  const cols = term.cols
  const rows = term.rows
  if (cols > 0 && rows > 0) {
    const changed = cols !== lastCols || rows !== lastRows
    lastCols = cols
    lastRows = rows
    if (termId.value && status.value === 'connected' && (changed || forceSend)) {
      window.api.resizeTerminal(termId.value, cols, rows)
    }
  }
  return { cols: cols || 100, rows: rows || 30 }
}

function scheduleFit(): void {
  if (resizeTimer) clearTimeout(resizeTimer)
  resizeTimer = setTimeout(() => {
    resizeTimer = null
    fitAndResize()
  }, 50)
}

async function copySelection(): Promise<boolean> {
  if (!term || !term.hasSelection()) return false
  const text = term.getSelection()
  if (!text) return false
  await window.api.writeClipboard(text)
  term.clearSelection()
  toast('已复制到剪贴板', 'ok')
  return true
}

async function handlePaste(): Promise<void> {
  if (!term || status.value !== 'connected') return
  const text = await window.api.readClipboard()
  if (!text) return
  if (/\r|\n/.test(text)) {
    pasteConfirmText.value = text
    return
  }
  term.paste(text)
  term.focus()
}

function confirmPaste(): void {
  const text = pasteConfirmText.value
  pasteConfirmText.value = null
  if (text && term && status.value === 'connected') {
    term.paste(text)
    term.focus()
  }
}

function cancelPaste(): void {
  pasteConfirmText.value = null
  term?.focus()
}

async function handleContextMenu(): Promise<void> {
  if (await copySelection()) return
  await handlePaste()
}

function adjustFont(delta: number): void {
  const next = Math.min(22, Math.max(11, fontSize.value + delta))
  if (next === fontSize.value) return
  fontSize.value = next
  if (term) {
    term.options.fontSize = next
    fitAndResize(true)
    term.focus()
  }
}

let unmounted = false
let connectSeq = 0

function stripAnsi(input: string): string {
  // Strip CSI, OSC, and control escape sequences from untrusted error/reason strings
  return input
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
}

function clearScreen(): void {
  term?.clear()
  term?.focus()
}

async function connect(): Promise<void> {
  if (!term || unmounted) return
  const seq = ++connectSeq
  if (termId.value) {
    const oldId = termId.value
    termId.value = null
    props.tab.termId = undefined
    await window.api.closeTerminal(oldId).catch(() => {})
    if (unmounted || seq !== connectSeq || !term) return
  }

  flushAck()
  ackPending = 0
  status.value = 'connecting'
  statusMsg.value = '正在建立独立 SSH 连接…'

  const dims = fitAndResize()
  const targetLabel = stripAnsi(
    props.tab.containerId
      ? `容器 ${props.tab.containerName || props.tab.containerId.slice(0, 12)}`
      : `${vm.value?.username || ''}@${vm.value?.host || ''}`
  )
  term.writeln(`\x1b[90m正在通过独立 SSH 通道连接到 ${targetLabel}…\x1b[0m`)

  try {
    const res = await window.api.openTerminal(props.tab.vmId, {
      cols: dims.cols,
      rows: dims.rows,
      containerId: props.tab.containerId,
      containerName: props.tab.containerName
    })
    if (unmounted || seq !== connectSeq || !term) {
      void window.api.closeTerminal(res.termId).catch(() => {})
      return
    }
    termId.value = res.termId
    props.tab.termId = res.termId
    status.value = 'connected'
    statusMsg.value = '已连接'
    await nextTick()
    if (unmounted || !term) return
    fitAndResize(true)
    term.focus()
  } catch (e) {
    if (unmounted || seq !== connectSeq) return
    const msg = stripAnsi(errMsg(e))
    status.value = 'error'
    statusMsg.value = '连接失败'
    term?.writeln(`\r\n\x1b[31m[连接失败] ${msg}\x1b[0m`)
    toast('终端连接失败: ' + msg, 'error')
  }
}

onMounted(async () => {
  const el = hostEl.value
  if (!el) return

  term = new Terminal({
    cursorBlink: true,
    fontSize: fontSize.value,
    fontFamily: "'Cascadia Mono', 'JetBrains Mono', Consolas, 'Microsoft YaHei UI', monospace",
    scrollback: 5000,
    theme: OBSIDIAN_TERMINAL_THEME
  })

  fitAddon = new FitAddon()
  term.loadAddon(fitAddon)
  term.loadAddon(
    new WebLinksAddon((_event, uri) => {
      void window.api.openExternal(uri)
    })
  )

  term.open(el)

  term.attachCustomKeyEventHandler((ev) => {
    if (ev.type !== 'keydown') return true
    const key = ev.key.toLowerCase()
    // Let host app handle global shell shortcuts without leaking escape sequences to remote shell
    if (ev.ctrlKey && !ev.altKey && !ev.metaKey) {
      if (ev.shiftKey && (key === 'p' || key === 'b')) return false
      if (ev.key === 'Tab') return false
      if (!ev.shiftKey && /^[1-9]$/.test(ev.key)) return false
    }
    if (ev.ctrlKey && ev.shiftKey && key === 'c') {
      ev.preventDefault()
      void copySelection()
      return false
    }
    if (ev.ctrlKey && !ev.shiftKey && !ev.altKey && key === 'c' && term?.hasSelection()) {
      ev.preventDefault()
      void copySelection()
      return false
    }
    if ((ev.ctrlKey && ev.shiftKey && key === 'v') || (ev.ctrlKey && !ev.altKey && key === 'v')) {
      ev.preventDefault()
      void handlePaste()
      return false
    }
    return true
  })

  term.onData((data) => {
    if (termId.value && status.value === 'connected') {
      window.api.sendTermInput(termId.value, data)
    } else if ((status.value === 'closed' || status.value === 'error') && data === '\r') {
      void connect()
    }
  })

  offData = window.api.onTermData((id, chunk) => {
    if (id !== termId.value || !term) return
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
    term.write(bytes, () => {
      ackPending += bytes.byteLength
      if (ackPending >= 10 * 1024) {
        flushAck()
      } else if (!ackTimer) {
        ackTimer = setTimeout(flushAck, 50)
      }
    })
  })

  offExit = window.api.onTermExit((ev) => {
    if (ev.termId !== termId.value) return
    flushAck()
    status.value = 'closed'
    termId.value = null
    props.tab.termId = undefined
    const detail = ev.reason
      ? ev.reason
      : ev.code != null
        ? `会话已结束（退出码 ${ev.code}）`
        : ev.signal
          ? `会话被信号终止（${ev.signal}）`
          : '会话已结束'
    statusMsg.value = stripAnsi(detail)
    term?.writeln(`\r\n\x1b[33m[${stripAnsi(detail)}] 按 Enter 或点击右上角「重新连接」可重启会话。\x1b[0m`)
  })

  ro = new ResizeObserver(() => scheduleFit())
  ro.observe(el)
  window.addEventListener('click', closeMoreOnClick)

  await nextTick()
  await connect()
})

watch(
  () => props.active,
  async (isActive) => {
    if (!isActive) return
    await nextTick()
    requestAnimationFrame(() => {
      fitAndResize()
      term?.focus()
    })
  }
)

onBeforeUnmount(() => {
  unmounted = true
  connectSeq++
  if (resizeTimer) clearTimeout(resizeTimer)
  if (ackTimer) clearTimeout(ackTimer)
  ro?.disconnect()
  window.removeEventListener('click', closeMoreOnClick)
  offData?.()
  offExit?.()
  if (termId.value) {
    const id = termId.value
    termId.value = null
    props.tab.termId = undefined
    void window.api.closeTerminal(id)
  }
  term?.dispose()
  term = null
})
</script>

<template>
  <div class="ttab">
    <div class="bar">
      <button v-if="tab.vmId" class="ghost sm" title="返回该主机详情" @click="openVm(tab.vmId)">
        <Icon name="monitor" :size="13" />
        <span>{{ vm?.name || '主机' }}</span>
      </button>
      <span class="mono dim ellipsis target">
        <template v-if="tab.containerId">
          docker exec · {{ tab.containerName || tab.containerId.slice(0, 12) }}
        </template>
        <template v-else-if="vm">
          {{ vm.username }}@{{ vm.host }}:{{ vm.port }}
        </template>
      </span>
      <span v-if="status !== 'connected'" class="t-status" :class="status">{{ statusMsg }}</span>
      <span class="grow" />
      <button
        :class="status === 'closed' || status === 'error' ? 'primary sm' : 'ghost sm'"
        :disabled="status === 'connecting'"
        @click="connect"
      >
        <Icon name="refresh" :size="12" :class="{ spin: status === 'connecting' }" /> 重新连接
      </button>
      <div class="more-wrap" @click.stop>
        <button class="ghost icon sm" title="终端选项" aria-label="终端选项" @click="showMore = !showMore">
          <Icon name="more" :size="14" />
        </button>
        <div v-if="showMore" class="more-menu card">
          <div class="mm-row">
            <span class="muted">字号</span>
            <div class="seg font-seg">
              <button title="缩小字号" @click="adjustFont(-1)">A-</button>
              <span class="dim mono font-px">{{ fontSize }}</span>
              <button title="放大字号" @click="adjustFont(1)">A+</button>
            </div>
          </div>
          <button class="mm-item" @click="clearScreen(); showMore = false">清空屏幕</button>
          <div class="mm-sep" />
          <div class="mm-hint dim">选中 Ctrl+C 复制 · 右键复制/粘贴</div>
        </div>
      </div>
    </div>

    <div ref="hostEl" class="term-host" @contextmenu.prevent="handleContextMenu" />

    <!-- Multi-line paste safety confirmation modal -->
    <BaseModal v-if="pasteConfirmText !== null" title="确认粘贴多行文本" width="560px" @close="cancelPaste">
      <template #default="{ titleId }">
        <header :id="titleId" class="row">
          <Icon name="alert" :size="17" style="color: var(--warn)" />
          <span>确认粘贴多行文本（共 {{ pasteLineCount }} 行）</span>
        </header>
        <div class="body">
          <div class="muted" style="font-size: 12.5px">
            剪贴板包含换行符，直接粘贴到终端可能会立即依次执行其中的命令。请确认内容无误后再粘贴：
          </div>
          <pre class="paste-pre mono">{{ pastePreview }}</pre>
        </div>
        <footer>
          <button @click="cancelPaste">取消</button>
          <button class="primary" @click="confirmPaste">确认粘贴</button>
        </footer>
      </template>
    </BaseModal>
  </div>
</template>

<style scoped>
.ttab { display: flex; flex-direction: column; height: 100%; background: var(--surface-0); }
.bar { height: 34px; flex: none; display: flex; align-items: center; gap: 8px; padding: 0 10px; background: var(--surface-0); border-bottom: 1px solid var(--border); }
.target { font-size: var(--fs-xs); }
.t-status { font-size: var(--fs-xs); }
.t-status.connecting { color: var(--idle); }
.t-status.closed { color: var(--warn); }
.t-status.error { color: var(--danger); }
.more-wrap { position: relative; }
.more-menu {
  position: absolute; right: 0; top: calc(100% + 6px); width: 210px; padding: 6px; z-index: 150;
  background: var(--glass-bg); backdrop-filter: var(--glass-blur); box-shadow: var(--edge), var(--shadow-pop);
  display: flex; flex-direction: column; gap: 4px;
}
.mm-row { display: flex; align-items: center; justify-content: space-between; padding: 4px 6px; font-size: var(--fs-sm); }
.mm-item { width: 100%; border: 0; background: transparent; padding: 6px 8px; border-radius: var(--radius-sm); font-size: var(--fs-sm); color: var(--text-2); justify-content: flex-start; }
.mm-item:hover { background: var(--surface-3); color: var(--text-1); }
.mm-sep { height: 1px; background: var(--border); margin: 2px 0; }
.mm-hint { font-size: 11px; padding: 2px 6px; }
.font-seg { align-items: center; }
.font-seg button { padding: 2px 7px; font-size: var(--fs-sm); }
.font-px { font-size: var(--fs-xs); padding: 0 4px; }
.term-host { flex: 1; min-height: 0; padding: 8px 10px 6px; overflow: hidden; }
.term-host :deep(.xterm) { height: 100%; }
.paste-pre { margin: 0; max-height: 240px; overflow: auto; background: var(--surface-0); border: 1px solid var(--border2); border-radius: var(--radius-md); padding: 10px 12px; font-size: var(--fs-sm); line-height: 1.5; white-space: pre-wrap; word-break: break-all; color: var(--text-1); }
</style>
