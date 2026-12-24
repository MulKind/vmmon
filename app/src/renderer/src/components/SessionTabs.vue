<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { state, closeTab, goHome, openBilling, vmById } from '../store'
import ServiceIcon from './ServiceIcon.vue'
import Icon from './Icon.vue'

const tabsEl = ref<HTMLDivElement | null>(null)
const canScrollLeft = ref(false)
const canScrollRight = ref(false)
const showTabMenu = ref(false)
let tabsRo: ResizeObserver | null = null

const currentVm = computed(() => (state.selectedVm ? vmById(state.selectedVm) : null))

function termDotColor(st?: string): string {
  if (st === 'connected') return 'var(--ok)'
  if (st === 'connecting') return 'var(--idle)'
  if (st === 'closed') return 'var(--warn)'
  if (st === 'error') return 'var(--danger)'
  return 'var(--idle)'
}

function updateTabScroll(): void {
  const el = tabsEl.value
  if (!el) return
  canScrollLeft.value = el.scrollLeft > 4
  canScrollRight.value = el.scrollLeft + el.clientWidth < el.scrollWidth - 4
}

function onTabsWheel(e: WheelEvent): void {
  const el = tabsEl.value
  if (!el || el.scrollWidth <= el.clientWidth) return
  e.preventDefault()
  el.scrollLeft += e.deltaY || e.deltaX
  updateTabScroll()
}

function onTabKeydown(e: KeyboardEvent, tabId: string): void {
  const el = tabsEl.value
  if (!el) return
  if (e.key === 'Delete') {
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

function middleClose(e: MouseEvent, id: string): void {
  if (e.button === 1) {
    e.preventDefault()
    closeTab(id)
  }
}

function closeMenuOnClick(): void {
  if (showTabMenu.value) showTabMenu.value = false
}

onMounted(() => {
  updateTabScroll()
  if (tabsEl.value) {
    tabsRo = new ResizeObserver(updateTabScroll)
    tabsRo.observe(tabsEl.value)
  }
  window.addEventListener('click', closeMenuOnClick)
})

onBeforeUnmount(() => {
  tabsRo?.disconnect()
  window.removeEventListener('click', closeMenuOnClick)
})

watch(
  () => state.tabs.length,
  () => void nextTick(updateTabScroll)
)
</script>

<template>
  <header class="session-bar">
    <!-- When no sessions are open, show clean workspace breadcrumb -->
    <div v-if="state.tabs.length === 0" class="crumb-row">
      <template v-if="state.view === 'overview'">
        <span class="crumb-cur">总览</span>
      </template>
      <template v-else-if="state.view === 'billing'">
        <button class="crumb-link" @click="goHome">总览</button>
        <Icon name="chevron-right" :size="13" class="dim" />
        <span class="crumb-cur">多云账单</span>
      </template>
      <template v-else-if="state.view === 'vm' && currentVm">
        <button class="crumb-link" @click="goHome">总览</button>
        <Icon name="chevron-right" :size="13" class="dim" />
        <span class="crumb-cur">{{ currentVm.name }}</span>
        <span v-if="currentVm.host" class="dim mono crumb-host">{{ currentVm.host }}</span>
      </template>
    </div>

    <!-- Active Terminal & Browser Session Tabs -->
    <template v-else>
      <button
        class="sess-home-btn"
        :class="{ on: state.activeTab === 'home' }"
        title="返回监控主视图"
        @click="state.activeTab = 'home'"
      >
        <Icon :name="state.view === 'billing' ? 'credit-card' : 'monitor'" :size="13" />
        <span class="ellipsis">
          {{ state.view === 'billing' ? '账单' : state.view === 'vm' && currentVm ? currentVm.name : '总览' }}
        </span>
      </button>

      <div class="sess-sep" />

      <div class="tabs-wrap" :class="{ 'fade-l': canScrollLeft, 'fade-r': canScrollRight }">
        <div
          ref="tabsEl"
          class="tabs"
          role="tablist"
          aria-label="终端与浏览器会话"
          @wheel="onTabsWheel"
          @scroll="updateTabScroll"
        >
          <div
            v-for="t in state.tabs"
            :key="t.id"
            class="stab"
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
            <Icon v-if="t.tabType === 'browser' && t.loading" name="refresh" :size="13" class="spin" style="color: var(--brand)" />
            <Icon v-else-if="t.tabType === 'terminal'" name="terminal" :size="13" />
            <ServiceIcon v-else :kind="t.kind" category="app" :name="t.title" :size="15" />
            <i
              v-if="t.tabType === 'terminal'"
              class="dot tab-term-dot"
              :style="{ background: termDotColor(t.termStatus) }"
            />
            <span class="ellipsis">{{ t.title }}</span>
            <button class="ghost x" :aria-label="`关闭 ${t.title}`" @click.stop="closeTab(t.id)">
              <Icon name="x" :size="11" />
            </button>
          </div>
        </div>
      </div>

      <div class="all-tabs-wrap" @click.stop>
        <button
          class="ghost icon sm"
          title="全部会话 (Ctrl+Tab)"
          aria-label="全部会话"
          @click="showTabMenu = !showTabMenu"
        >
          <Icon name="chevron-down" :size="14" />
        </button>
        <div v-if="showTabMenu" class="tab-dropdown card">
          <div class="td-head muted">打开的会话 ({{ state.tabs.length }})</div>
          <button
            class="td-item"
            :class="{ on: state.activeTab === 'home' && state.view !== 'billing' }"
            @click="goHome(); showTabMenu = false"
          >
            <Icon name="monitor" :size="13" />
            <span class="ellipsis grow">主机总览</span>
          </button>
          <button
            class="td-item"
            :class="{ on: state.activeTab === 'home' && state.view === 'billing' }"
            @click="openBilling(); showTabMenu = false"
          >
            <Icon name="credit-card" :size="13" />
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
            <Icon v-if="t.tabType === 'terminal'" name="terminal" :size="13" />
            <ServiceIcon v-else :kind="t.kind" category="app" :name="t.title" :size="14" />
            <span class="ellipsis grow">{{ t.title }}</span>
            <button class="ghost x" :aria-label="`关闭 ${t.title}`" @click.stop="closeTab(t.id)">
              <Icon name="x" :size="11" />
            </button>
          </div>
        </div>
      </div>
    </template>

    <!-- Reserve space for native Windows titleBarOverlay minimize/maximize/close controls -->
    <div class="win-controls-spacer" aria-hidden="true" />
  </header>
</template>

<style scoped>
.session-bar {
  height: 40px;
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 8px 0 12px;
  background: var(--surface-0);
  border-bottom: 1px solid var(--border);
  -webkit-app-region: drag;
  user-select: none;
}

.crumb-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
  font-size: var(--fs-base);
}
.crumb-link {
  border: 0;
  background: transparent;
  padding: 3px 6px;
  border-radius: var(--radius-sm);
  color: var(--text-2);
  font-size: var(--fs-base);
  -webkit-app-region: no-drag;
}
.crumb-link:hover {
  background: var(--surface-2);
  color: var(--text-1);
}
.crumb-cur {
  color: var(--text-1);
  font-weight: 500;
}
.crumb-host {
  font-size: var(--fs-xs);
  margin-left: 4px;
}

.sess-home-btn {
  height: 28px;
  padding: 0 9px;
  max-width: 140px;
  border-radius: var(--radius-md);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-2);
  font-size: var(--fs-sm);
  flex: none;
  -webkit-app-region: no-drag;
}
.sess-home-btn:hover {
  background: var(--surface-2);
  color: var(--text-1);
}
.sess-home-btn.on {
  background: var(--surface-3);
  border-color: var(--border);
  color: var(--text-1);
  box-shadow: var(--edge);
}

.sess-sep {
  width: 1px;
  height: 16px;
  background: var(--border2);
  flex: none;
}

.tabs-wrap {
  flex: 1;
  min-width: 0;
  position: relative;
  height: 30px;
  display: flex;
  align-items: center;
}
.tabs-wrap::before,
.tabs-wrap::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  width: 24px;
  pointer-events: none;
  z-index: 2;
  opacity: 0;
  transition: opacity var(--dur-fast) var(--ease-out);
}
.tabs-wrap::before { left: 0; background: linear-gradient(90deg, var(--surface-0), transparent); }
.tabs-wrap::after { right: 0; background: linear-gradient(270deg, var(--surface-0), transparent); }
.tabs-wrap.fade-l::before { opacity: 1; }
.tabs-wrap.fade-r::after { opacity: 1; }

.tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  overflow-x: auto;
  overflow-y: hidden;
  width: 100%;
  height: 30px;
  scroll-behavior: smooth;
}
.tabs::-webkit-scrollbar { height: 0; }

.stab {
  height: 28px;
  padding: 0 6px 0 9px;
  min-width: 110px;
  max-width: 210px;
  border-radius: var(--radius-md);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-2);
  font-size: var(--fs-sm);
  display: flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  flex-shrink: 0;
  -webkit-app-region: no-drag;
  transition: background var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
}
.stab:hover {
  background: var(--surface-2);
  color: var(--text-1);
}
.stab.on {
  background: var(--surface-3);
  border-color: var(--border2);
  color: var(--text-1);
  box-shadow: var(--edge);
}
.tab-term-dot {
  width: 6px;
  height: 6px;
}
.stab .x {
  margin-left: auto;
  padding: 2px 3px;
  color: var(--text-3);
  opacity: 0.55;
}
.stab:hover .x,
.stab.on .x,
.stab:focus-within .x {
  opacity: 1;
}

.all-tabs-wrap {
  position: relative;
  flex: none;
  -webkit-app-region: no-drag;
}
.tab-dropdown {
  position: absolute;
  right: 0;
  top: calc(100% + 6px);
  width: 260px;
  max-height: 360px;
  overflow-y: auto;
  padding: 6px;
  z-index: 150;
  background: var(--glass-bg);
  backdrop-filter: var(--glass-blur);
  box-shadow: var(--edge), var(--shadow-pop);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.td-head { font-size: 11px; padding: 4px 8px 6px; }
.td-sep { height: 1px; background: var(--border); margin: 4px 2px; }
.td-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  border: 0;
  background: transparent;
  color: var(--text-2);
  font-size: 12.5px;
  cursor: pointer;
  text-align: left;
}
.td-item:hover { background: var(--surface-3); color: var(--text-1); }
.td-item.on { background: var(--brand-soft); color: var(--text-1); }

.win-controls-spacer {
  width: max(136px, calc(100vw - env(titlebar-area-width, 100vw)));
  flex: none;
  height: 100%;
}
</style>
