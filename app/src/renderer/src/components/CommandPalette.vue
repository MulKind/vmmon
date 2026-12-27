<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  state,
  goHome,
  openBilling,
  openVm,
  openServiceTab,
  openTerminalTab,
  visibleServices,
  errMsg,
  toast
} from '../store'
import Icon, { type IconName } from './Icon.vue'

const emit = defineEmits<{
  close: []
  toggleSidebar: []
  openSettings: []
  addVm: []
}>()

interface PaletteItem {
  id: string
  group: '会话' | '服务' | '主机' | '命令'
  title: string
  subtitle?: string
  meta?: string
  actionLabel: string
  icon: IconName
  keywords: string
  run: (opts?: { terminal?: boolean }) => void
}

const recentUsage = new Map<string, number>()

const query = ref('')
const activeIdx = ref(0)
const inputEl = ref<HTMLInputElement | null>(null)
const listEl = ref<HTMLDivElement | null>(null)
let prevFocus: HTMLElement | null = null

const allItems = computed<PaletteItem[]>(() => {
  const items: PaletteItem[] = []

  // Open sessions
  for (const t of state.tabs) {
    items.push({
      id: `tab:${t.id}`,
      group: '会话',
      title: t.title,
      subtitle: t.tabType === 'terminal' ? 'SSH 终端会话' : t.url,
      actionLabel: '切换',
      icon: t.tabType === 'terminal' ? 'terminal' : 'globe',
      keywords: `${t.title} ${t.url} tab session`.toLowerCase(),
      run: () => {
        state.activeTab = t.id
      }
    })
  }

  // Discovered services across all VMs
  for (const vm of state.vms) {
    for (const svc of visibleServices(vm.id)) {
      const ports = svc.ports.map((p) => String(p.host_port || p.port)).join(', ')
      items.push({
        id: `svc:${vm.id}:${svc.id}`,
        group: '服务',
        title: svc.display_name,
        subtitle: vm.name,
        meta: ports ? `:${ports}` : undefined,
        actionLabel: svc.web ? '打开后台' : '查看详情',
        icon: svc.web ? 'external-link' : 'server',
        keywords: `${svc.display_name} ${svc.name} ${svc.kind} ${vm.name} ${ports}`.toLowerCase(),
        run: () => {
          if (svc.web) {
            void openServiceTab(vm.id, svc)
          } else {
            openVm(vm.id)
          }
        }
      })
    }
  }

  // VMs / Hosts
  for (const vm of state.vms) {
    items.push({
      id: `vm:${vm.id}`,
      group: '主机',
      title: vm.name,
      subtitle: vm.kind === 'demo' ? '演示主机' : `${vm.username}@${vm.host}`,
      meta: vm.gcpZone || undefined,
      actionLabel: vm.kind === 'ssh' ? '打开 / Ctrl+↵ 终端' : '打开',
      icon: 'monitor',
      keywords: `${vm.name} ${vm.host} ${vm.username} ${vm.gcpZone || ''} host vm`.toLowerCase(),
      run: (opts) => {
        if (opts?.terminal && vm.kind === 'ssh') {
          openTerminalTab(vm.id)
        } else {
          openVm(vm.id)
        }
      }
    })
  }

  // Safe global commands (no destructive actions)
  items.push(
    {
      id: 'cmd:overview',
      group: '命令',
      title: '前往主机总览',
      subtitle: 'Overview',
      meta: 'Ctrl+1',
      actionLabel: '跳转',
      icon: 'monitor',
      keywords: 'overview 总览 首页 home vm'.toLowerCase(),
      run: () => goHome()
    },
    {
      id: 'cmd:billing',
      group: '命令',
      title: '前往多云账单中心',
      subtitle: 'GCP / AWS / Azure / 阿里云 / 腾讯云 / 华为云',
      meta: 'Ctrl+2',
      actionLabel: '跳转',
      icon: 'credit-card',
      keywords: 'billing 账单 预算 赠金 cost'.toLowerCase(),
      run: () => openBilling()
    },
    {
      id: 'cmd:refresh-billing',
      group: '命令',
      title: '刷新全部多云账单',
      subtitle: '立即同步所有已配置的云账单账户',
      actionLabel: '执行',
      icon: 'refresh',
      keywords: 'refresh billing 刷新 账单 同步'.toLowerCase(),
      run: () => {
        void window.api
          .refreshAllCloudBilling()
          .then((res) => {
            state.cloudBillingSummaries = res.summaries
            if (!res.failures.length) toast('多云账单已刷新', 'ok')
            else {
              const names = res.failures.map((x) => `${x.accountName}: ${x.message}`).join('；')
              toast(`${res.failures.length}/${res.attempted} 个账户刷新失败，仍显示旧数据。${names}`, 'error')
            }
          })
          .catch((e) => toast('刷新失败: ' + errMsg(e), 'error'))
      }
    },
    {
      id: 'cmd:add-vm',
      group: '命令',
      title: '添加新虚拟机',
      subtitle: '配置 SSH 连接或演示节点',
      actionLabel: '打开',
      icon: 'plus',
      keywords: 'add host vm 添加 新建 虚拟机 服务器'.toLowerCase(),
      run: () => emit('addVm')
    },
    {
      id: 'cmd:toggle-sidebar',
      group: '命令',
      title: '展开 / 收起左侧栏',
      meta: 'Ctrl+Shift+B',
      actionLabel: '切换',
      icon: 'panel-left-close',
      keywords: 'sidebar 侧栏 收起 展开 toggle'.toLowerCase(),
      run: () => emit('toggleSidebar')
    },
    {
      id: 'cmd:settings',
      group: '命令',
      title: '打开软件设置',
      subtitle: '代理、告警通知、安全与更新',
      actionLabel: '打开',
      icon: 'settings',
      keywords: 'settings proxy 设置 代理 告警 更新'.toLowerCase(),
      run: () => emit('openSettings')
    }
  )

  return items
})

function matchScore(item: PaletteItem, q: string): number {
  if (!q) return recentUsage.get(item.id) ? 10 : 1
  const t = item.title.toLowerCase()
  if (t === q) return 100
  if (t.startsWith(q)) return 80
  if (t.includes(q)) return 60
  if (item.keywords.includes(q)) return 40
  return 0
}

const filtered = computed<PaletteItem[]>(() => {
  const q = query.value.trim().toLowerCase()
  const scored = allItems.value
    .map((item) => ({ item, score: matchScore(item, q) }))
    .filter((x) => x.score > 0)
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    const ra = recentUsage.get(a.item.id) || 0
    const rb = recentUsage.get(b.item.id) || 0
    return rb - ra
  })
  return scored.slice(0, 24).map((x) => x.item)
})

const grouped = computed(() => {
  const groups: { name: string; items: { item: PaletteItem; flatIdx: number }[] }[] = []
  const map = new Map<string, { item: PaletteItem; flatIdx: number }[]>()
  filtered.value.forEach((item, flatIdx) => {
    let arr = map.get(item.group)
    if (!arr) {
      arr = []
      map.set(item.group, arr)
      groups.push({ name: item.group, items: arr })
    }
    arr.push({ item, flatIdx })
  })
  return groups
})

watch(query, () => {
  activeIdx.value = 0
})

function execute(item: PaletteItem, opts?: { terminal?: boolean }): void {
  recentUsage.set(item.id, Date.now())
  emit('close')
  item.run(opts)
}

function onKeydown(e: KeyboardEvent): void {
  // Ignore keystrokes while composing Chinese/CJK IME input
  if (e.isComposing) return
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    emit('close')
    return
  }
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    if (filtered.value.length) activeIdx.value = (activeIdx.value + 1) % filtered.value.length
    void scrollActiveIntoView()
    return
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault()
    if (filtered.value.length) activeIdx.value = (activeIdx.value - 1 + filtered.value.length) % filtered.value.length
    void scrollActiveIntoView()
    return
  }
  if (e.key === 'Enter') {
    e.preventDefault()
    const target = filtered.value[activeIdx.value]
    if (target) execute(target, { terminal: e.ctrlKey })
  }
}

async function scrollActiveIntoView(): Promise<void> {
  await nextTick()
  const el = listEl.value?.querySelector<HTMLElement>('.cp-row.active')
  el?.scrollIntoView({ block: 'nearest' })
}

onMounted(() => {
  prevFocus = document.activeElement as HTMLElement | null
  void nextTick(() => inputEl.value?.focus())
})

onBeforeUnmount(() => {
  prevFocus?.focus?.()
})
</script>

<template>
  <div class="modal-mask cp-mask" @mousedown.self="emit('close')">
    <div class="cp-box card" role="dialog" aria-modal="true" aria-label="全局命令面板" @keydown="onKeydown">
      <div class="cp-input-row">
        <Icon name="search" :size="15" class="muted" />
        <input
          ref="inputEl"
          v-model="query"
          class="cp-input"
          placeholder="搜索主机、IP、服务、端口或全局命令…"
          spellcheck="false"
        />
        <kbd class="kbd">Esc</kbd>
      </div>

      <div ref="listEl" class="cp-list">
        <template v-if="grouped.length">
          <div v-for="g in grouped" :key="g.name" class="cp-group">
            <div class="cp-group-title">{{ g.name }}</div>
            <button
              v-for="entry in g.items"
              :key="entry.item.id"
              class="cp-row"
              :class="{ active: entry.flatIdx === activeIdx }"
              @mouseenter="activeIdx = entry.flatIdx"
              @click="execute(entry.item)"
            >
              <Icon :name="entry.item.icon" :size="14" class="cp-ico" />
              <span class="cp-title ellipsis">{{ entry.item.title }}</span>
              <span v-if="entry.item.subtitle" class="cp-sub ellipsis muted">{{ entry.item.subtitle }}</span>
              <span v-if="entry.item.meta" class="cp-meta mono dim">{{ entry.item.meta }}</span>
              <span class="cp-act dim">{{ entry.item.actionLabel }}</span>
            </button>
          </div>
        </template>
        <div v-else class="cp-empty muted">没有匹配的主机、服务或命令</div>
      </div>

      <div class="cp-foot dim">
        <span>↑↓ 选择</span>
        <span>Enter 执行</span>
        <span>Ctrl+Enter 打开主机终端</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.cp-mask {
  align-items: flex-start;
  padding-top: 12vh;
  z-index: 260;
}
.cp-box {
  width: 580px;
  max-width: calc(100vw - 32px);
  background: var(--glass-bg);
  backdrop-filter: var(--glass-blur);
  border: 1px solid var(--border2);
  border-radius: var(--radius-xl);
  box-shadow: var(--edge), var(--shadow-pop);
  overflow: hidden;
  display: flex;
  flex-direction: column;
  animation: cp-in var(--dur-base) var(--ease-out);
}
@keyframes cp-in {
  from { opacity: 0; transform: translateY(-6px); }
  to { opacity: 1; transform: translateY(0); }
}

.cp-input-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--border);
}
.cp-input {
  border: 0;
  background: transparent;
  padding: 0;
  font-size: var(--fs-md);
  color: var(--text-1);
  box-shadow: none;
}
.cp-input:focus-visible {
  outline: none;
}
.kbd {
  font-family: var(--font-mono);
  font-size: 10px;
  padding: 2px 5px;
  border-radius: 4px;
  background: var(--surface-3);
  border: 1px solid var(--border2);
  color: var(--text-3);
}

.cp-list {
  max-height: 360px;
  overflow-y: auto;
  padding: 6px;
}
.cp-group {
  margin-bottom: 6px;
}
.cp-group:last-child {
  margin-bottom: 0;
}
.cp-group-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-3);
  padding: 6px 10px 4px;
  letter-spacing: 0.4px;
}
.cp-row {
  width: 100%;
  height: 34px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-1);
  font-size: var(--fs-base);
  display: flex;
  align-items: center;
  gap: 9px;
  text-align: left;
}
.cp-row.active {
  background: var(--surface-4);
}
.cp-ico {
  color: var(--text-2);
}
.cp-row.active .cp-ico {
  color: var(--brand);
}
.cp-title {
  font-weight: 500;
  max-width: 210px;
}
.cp-sub {
  font-size: var(--fs-sm);
  flex: 1;
  min-width: 0;
}
.cp-meta {
  font-size: var(--fs-xs);
}
.cp-act {
  font-size: var(--fs-xs);
  margin-left: auto;
}
.cp-empty {
  padding: 32px 16px;
  text-align: center;
  font-size: var(--fs-base);
}
.cp-foot {
  display: flex;
  gap: 16px;
  padding: 8px 14px;
  border-top: 1px solid var(--border);
  font-size: 11px;
  background: rgba(0, 0, 0, 0.2);
}
</style>
