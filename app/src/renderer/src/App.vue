<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { state, closeTab, goHome, openBilling, vmById } from './store'
import Overview from './views/Overview.vue'
import VmDetail from './views/VmDetail.vue'
import BillingView from './views/BillingView.vue'
import BrowserTab from './components/BrowserTab.vue'
import TerminalTab from './components/TerminalTab.vue'
import ServiceIcon from './components/ServiceIcon.vue'
import SettingsDialog from './components/SettingsDialog.vue'
import ConfirmDialog from './components/ConfirmDialog.vue'
import Icon from './components/Icon.vue'

const showSettings = ref(false)
const showTabMenu = ref(false)
const tabsEl = ref<HTMLDivElement | null>(null)
const canScrollLeft = ref(false)
const canScrollRight = ref(false)
let tabsRo: ResizeObserver | null = null

function termDotColor(st?: string): string {
  if (st === 'connected') return 'var(--green)'
  if (st === 'connecting') return 'var(--blue)'
  if (st === 'closed') return 'var(--yellow)'
  if (st === 'error') return 'var(--red)'
  return 'var(--gray)'
}

function activateTabIndex(idx: number): void {
  if (idx === 0) {
    clickVmNav()
  } else if (idx === 1) {
    openBilling()
  } else {
    const dyn = state.tabs[idx - 2]
    if (dyn) state.activeTab = dyn.id
  }
}

function currentTabIndex(): number {
  if (state.activeTab === 'home') return state.view === 'billing' ? 1 : 0
  const i = state.tabs.findIndex((t) => t.id === state.activeTab)
  return i >= 0 ? i + 2 : 0
}

function onGlobalKeydown(e: KeyboardEvent): void {
  if (!e.ctrlKey || e.altKey || e.metaKey) return
  const total = 2 + state.tabs.length
  if (e.key === 'Tab') {
    e.preventDefault()
    const cur = currentTabIndex()
    const next = e.shiftKey ? (cur - 1 + total) % total : (cur + 1) % total
    activateTabIndex(next)
    return
  }
  if (/^[1-9]$/.test(e.key)) {
    const idx = Number(e.key) - 1
    if (idx < total) {
      e.preventDefault()
      activateTabIndex(idx)
    }
    return
  }
  if (e.key.toLowerCase() === 'w' && state.activeTab !== 'home') {
    const activeObj = state.tabs.find((t) => t.id === state.activeTab)
    // Preserve Ctrl+W word-delete inside active interactive SSH terminals
    if (activeObj?.tabType === 'terminal') return
    e.preventDefault()
    closeTab(state.activeTab)
  }
}

function closeTabMenuOnClick(): void {
  if (showTabMenu.value) showTabMenu.value = false
}

const homeTitle = computed(() => (state.view === 'vm' && state.selectedVm ? vmById(state.selectedVm)?.name || '虚拟机' : '虚拟机'))

const billingAlertLevel = computed<'critical' | 'warn' | null>(() => {
  if (state.budgetAlerts.some((a) => a.level === 'critical')) return 'critical'
  if (state.budgetAlerts.length) return 'warn'
  return null
})

const billingTabTitle = computed(() => {
  if (billingAlertLevel.value === 'critical') return `多云账单 · ${state.budgetAlerts[0]?.title || '预算超支'}`
  if (billingAlertLevel.value === 'warn') return `多云账单 · ${state.budgetAlerts[0]?.title || '预算预警'}`
  if (state.cloudBillingAccounts.length) return `多云账单 · 已配置 ${state.cloudBillingAccounts.length} 个云账户`
  return '多云账单与预算中心'
})

function updateTabScroll(): void {
  const el = tabsEl.value
  if (!el) return
  canScrollLeft.value = el.scrollLeft > 4
  canScrollRight.value = el.scrollLeft + el.clientWidth < el.scrollWidth - 4
}

function onTabsWheel(e: WheelEvent): void {
  const el = tabsEl.value
  if (!el) return
  if (el.scrollWidth <= el.clientWidth) return
  e.preventDefault()
  el.scrollLeft += e.deltaY || e.deltaX
  updateTabScroll()
}

function onTabKeydown(e: KeyboardEvent, tabId?: string): void {
  const el = tabsEl.value
  if (!el) return
  if (e.key === 'Delete' && tabId) {
    e.preventDefault()
    closeTab(tabId)
    return
  }
  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    e.preventDefault()
    const items = Array.from(el.querySelectorAll<HTMLElement>('[role="tab"]'))
    const cur = items.indexOf(e.currentTarget as HTMLElement)
    if (cur < 0) return
    const next = e.key === 'ArrowRight' ? (cur + 1) % items.length : (cur - 1 + items.length) % items.length
    items[next]?.focus()
    items[next]?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
  }
}

function clickVmNav(): void {
  state.activeTab = 'home'
  if (state.view === 'billing') state.view = 'overview'
}

function middleClose(e: MouseEvent, id: string): void {
  if (e.button === 1) {
    e.preventDefault()
    closeTab(id)
  }
}

function dismissToast(id: number): void {
  const i = state.toasts.findIndex((t) => t.id === id)
  if (i >= 0) state.toasts.splice(i, 1)
}

onMounted(() => {
  updateTabScroll()
  if (tabsEl.value) {
    tabsRo = new ResizeObserver(updateTabScroll)
    tabsRo.observe(tabsEl.value)
  }
  window.addEventListener('keydown', onGlobalKeydown)
  window.addEventListener('click', closeTabMenuOnClick)
})

onBeforeUnmount(() => {
  tabsRo?.disconnect()
  window.removeEventListener('keydown', onGlobalKeydown)
  window.removeEventListener('click', closeTabMenuOnClick)
})

watch(
  () => state.tabs.length,
  () => void nextTick(updateTabScroll)
)
</script>

<template>
  <div class="shell">
    <nav class="tabbar" aria-label="主导航">
      <div class="brand" title="VMMon">
        <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="3" stroke="currentColor" stroke-width="1.8" opacity=".8" /><path d="M6 12l3-3 3 3 4-5 2 2" stroke="var(--brand)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /><path d="M8 21h8M12 17v4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" opacity=".6" /></svg>
        <b>VMMon</b>
      </div>
      <div class="tabs-wrap" :class="{ 'fade-l': canScrollLeft, 'fade-r': canScrollRight }">
        <div
          ref="tabsEl"
          class="tabs"
          role="tablist"
          aria-label="工作区标签页"
          @wheel="onTabsWheel"
          @scroll="updateTabScroll"
        >
          <div
            class="tab"
            role="tab"
            tabindex="0"
            :aria-selected="state.activeTab === 'home' && state.view !== 'billing'"
            :class="{ on: state.activeTab === 'home' && state.view !== 'billing' }"
            @click="clickVmNav"
            @dblclick="goHome"
            @keydown.enter.prevent="clickVmNav"
            @keydown.space.prevent="clickVmNav"
            @keydown="onTabKeydown($event)"
          >
            <Icon name="monitor" :size="14" /><span class="ellipsis">{{ homeTitle }}</span>
          </div>
          <div
            class="tab"
            role="tab"
            tabindex="0"
            :aria-selected="state.activeTab === 'home' && state.view === 'billing'"
            :class="{ on: state.activeTab === 'home' && state.view === 'billing' }"
            :title="billingTabTitle"
            @click="openBilling"
            @keydown.enter.prevent="openBilling"
            @keydown.space.prevent="openBilling"
            @keydown="onTabKeydown($event)"
          >
            <Icon name="credit-card" :size="14" />
            <span class="ellipsis">
              多云账单<template v-if="state.cloudBillingAccounts.length"> · {{ state.cloudBillingAccounts.length }}云</template>
            </span>
            <i
              v-if="billingAlertLevel"
              class="dot tab-alert"
              :style="{ background: billingAlertLevel === 'critical' ? 'var(--red)' : 'var(--yellow)' }"
            />
          </div>
          <div
            v-for="t in state.tabs"
            :key="t.id"
            class="tab"
            role="tab"
            tabindex="0"
            :aria-selected="state.activeTab === t.id"
            :class="{ on: state.activeTab === t.id }"
            :title="t.tabType === 'terminal' ? t.title : t.title + '\n' + t.url"
            @click="state.activeTab = t.id"
            @mousedown="middleClose($event, t.id)"
            @keydown.enter.prevent="state.activeTab = t.id"
            @keydown.space.prevent="state.activeTab = t.id"
            @keydown="onTabKeydown($event, t.id)"
          >
            <Icon v-if="t.tabType === 'browser' && t.loading" name="refresh" :size="14" class="spin" style="color: var(--info)" />
            <ServiceIcon v-else :kind="t.kind" category="app" :name="t.title" :size="16" />
            <i
              v-if="t.tabType === 'terminal'"
              class="dot tab-term-dot"
              :style="{ background: termDotColor(t.termStatus) }"
              :title="t.termStatus || ''"
            />
            <span class="ellipsis">{{ t.title }}</span>
            <button class="ghost x" :aria-label="`关闭 ${t.title}`" @click.stop="closeTab(t.id)"><Icon name="x" :size="12" /></button>
          </div>
        </div>
      </div>
      <div v-if="state.tabs.length" class="all-tabs-wrap" @click.stop>
        <button
          class="ghost icon sm"
          title="全部标签页 (Ctrl+Tab / Ctrl+1..9)"
          aria-label="全部标签页"
          @click="showTabMenu = !showTabMenu"
        >
          <Icon name="chevron-down" :size="15" />
        </button>
        <div v-if="showTabMenu" class="tab-dropdown card">
          <div class="td-head muted">打开的标签页 ({{ 2 + state.tabs.length }})</div>
          <button
            class="td-item"
            :class="{ on: state.activeTab === 'home' && state.view !== 'billing' }"
            @click="clickVmNav(); showTabMenu = false"
          >
            <Icon name="monitor" :size="14" />
            <span class="ellipsis grow">{{ homeTitle }}</span>
          </button>
          <button
            class="td-item"
            :class="{ on: state.activeTab === 'home' && state.view === 'billing' }"
            @click="openBilling(); showTabMenu = false"
          >
            <Icon name="credit-card" :size="14" />
            <span class="ellipsis grow">多云账单</span>
          </button>
          <div class="td-sep" />
          <div
            v-for="t in state.tabs"
            :key="t.id"
            class="td-item"
            :class="{ on: state.activeTab === t.id }"
            @click="state.activeTab = t.id; showTabMenu = false"
          >
            <ServiceIcon :kind="t.kind" category="app" :name="t.title" :size="14" />
            <span class="ellipsis grow">{{ t.title }}</span>
            <button class="ghost x" :aria-label="`关闭 ${t.title}`" @click.stop="closeTab(t.id)"><Icon name="x" :size="12" /></button>
          </div>
        </div>
      </div>
      <button class="ghost icon" title="软件设置" aria-label="软件设置" @click="showSettings = true"><Icon name="settings" :size="16" /></button>
    </nav>

    <main class="content">
      <section v-show="state.activeTab === 'home'" class="home">
        <Overview v-if="state.view === 'overview'" />
        <BillingView v-else-if="state.view === 'billing'" />
        <VmDetail v-else-if="state.selectedVm" :key="state.selectedVm" :vm-id="state.selectedVm" />
      </section>
      <template v-for="t in state.tabs" :key="t.id">
        <TerminalTab v-if="t.tabType === 'terminal'" v-show="state.activeTab === t.id" :tab="t" :active="state.activeTab === t.id" />
        <BrowserTab v-else v-show="state.activeTab === t.id" :tab="t" :active="state.activeTab === t.id" />
      </template>
    </main>

    <div class="toasts" role="status" aria-live="polite">
      <div v-for="t in state.toasts" :key="t.id" class="toast" :class="t.type">
        <Icon
          v-if="t.type === 'error'"
          name="alert"
          :size="15"
          style="color: var(--danger); margin-top: 2px"
        />
        <Icon
          v-else-if="t.type === 'ok'"
          name="check"
          :size="15"
          style="color: var(--ok); margin-top: 2px"
        />
        <Icon
          v-else
          name="info"
          :size="15"
          style="color: var(--brand); margin-top: 2px"
        />
        <span class="toast-msg">{{ t.text }}</span>
        <button v-if="t.type === 'error'" class="ghost toast-close" aria-label="关闭提示" @click="dismissToast(t.id)"><Icon name="x" :size="12" /></button>
      </div>
    </div>
    <SettingsDialog v-if="showSettings" @close="showSettings = false" />
    <ConfirmDialog />
  </div>
</template>

<style scoped>
.shell { display: flex; flex-direction: column; height: 100%; }
.tabbar { height: 42px; flex: none; display: flex; align-items: flex-end; gap: 8px; padding: 0 8px; background: var(--surface-0); border-bottom: 1px solid var(--border); }
.brand { display: flex; align-items: center; gap: 8px; height: 42px; padding: 0 10px 0 4px; font-size: 14px; letter-spacing: .5px; }
.tabs-wrap { flex: 1; min-width: 0; position: relative; height: 36px; }
.tabs-wrap::before,
.tabs-wrap::after {
  content: ''; position: absolute; top: 0; bottom: 0; width: 28px; pointer-events: none; z-index: 2;
  opacity: 0; transition: opacity var(--dur-fast) var(--ease-out);
}
.tabs-wrap::before { left: 0; background: linear-gradient(90deg, var(--surface-0), transparent); }
.tabs-wrap::after { right: 0; background: linear-gradient(270deg, var(--surface-0), transparent); }
.tabs-wrap.fade-l::before { opacity: 1; }
.tabs-wrap.fade-r::after { opacity: 1; }
.tabs { display: flex; gap: 2px; overflow-x: auto; overflow-y: hidden; height: 36px; scroll-behavior: smooth; }
.tabs::-webkit-scrollbar { height: 0; }
.tab {
  display: flex; align-items: center; gap: 7px; height: 36px; padding: 0 8px 0 12px;
  min-width: 120px; max-width: 220px; border-radius: 9px 9px 0 0; color: var(--text-2);
  cursor: pointer; user-select: none; border: 1px solid transparent; border-bottom: 0; font-size: var(--fs-base);
  flex-shrink: 0;
}
.tab:hover { background: var(--surface-2); color: var(--text-1); }
.tab.on { background: var(--surface-1); color: var(--text-1); border-color: var(--border); position: relative; top: 1px; }
.tab .tab-alert { width: 7px; height: 7px; margin-left: 2px; }
.tab .tab-term-dot { width: 6px; height: 6px; }
.tab .x { margin-left: auto; padding: 1px 5px; font-size: 11px; color: var(--text-2); opacity: .55; }
.tab:hover .x, .tab.on .x, .tab:focus-within .x { opacity: 1; }
.all-tabs-wrap { position: relative; margin-bottom: 5px; }
.tab-dropdown {
  position: absolute; right: 0; top: calc(100% + 6px); width: 260px; max-height: 360px; overflow-y: auto;
  padding: 6px; z-index: 150; background: var(--glass-bg); backdrop-filter: var(--glass-blur);
  box-shadow: var(--edge), var(--shadow-pop); display: flex; flex-direction: column; gap: 2px;
}
.td-head { font-size: 11px; padding: 4px 8px 6px; }
.td-sep { height: 1px; background: var(--border); margin: 4px 2px; }
.td-item {
  display: flex; align-items: center; gap: 8px; width: 100%; padding: 6px 8px; border-radius: var(--radius-sm);
  border: 0; background: transparent; color: var(--text-2); font-size: 12.5px; cursor: pointer; text-align: left;
}
.td-item:hover { background: var(--surface-3); color: var(--text-1); }
.td-item.on { background: var(--brand-soft); color: var(--text-1); }
.tabbar > button { margin-bottom: 4px; font-size: 16px; }
.content { flex: 1; min-height: 0; position: relative; }
.home { height: 100%; overflow: auto; }
.toasts { position: fixed; right: 18px; bottom: 18px; display: grid; gap: 8px; z-index: 200; }
.toast {
  display: flex; align-items: flex-start; gap: 9px;
  padding: 10px 14px; border-radius: var(--radius-lg); background: var(--surface-3);
  border: 1px solid var(--border2); box-shadow: var(--edge), var(--shadow-pop); max-width: 440px; font-size: var(--fs-base); color: var(--text-1);
}
.toast-msg { flex: 1; line-height: 1.45; }
.toast-close { padding: 2px 4px; font-size: 11px; color: var(--text-2); }
.toast-close:hover { color: var(--text-1); }
.toast.error { border-color: var(--danger-border); }
.toast.ok { border-color: var(--ok-border); }
</style>
