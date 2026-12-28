<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import type { VmConfig } from '@shared/types'
import { state, closeTab, goHome, openBilling } from './store'
import Overview from './views/Overview.vue'
import VmDetail from './views/VmDetail.vue'
import BillingView from './views/BillingView.vue'
import BrowserTab from './components/BrowserTab.vue'
import TerminalTab from './components/TerminalTab.vue'
import AppSidebar from './components/AppSidebar.vue'
import SessionTabs from './components/SessionTabs.vue'
import CommandPalette from './components/CommandPalette.vue'
import SettingsDialog from './components/SettingsDialog.vue'
import VmDialog from './components/VmDialog.vue'
import ConfirmDialog from './components/ConfirmDialog.vue'
import Icon from './components/Icon.vue'

const showSettings = ref(false)
const showCommand = ref(false)
const addingVm = ref(false)
const editingVm = ref<VmConfig | null>(null)
const sidebarCollapsed = ref(localStorage.getItem('vmmon:sidebar') === 'collapsed')

let offShortcut: (() => void) | null = null

function toggleSidebar(): void {
  sidebarCollapsed.value = !sidebarCollapsed.value
  try {
    localStorage.setItem('vmmon:sidebar', sidebarCollapsed.value ? 'collapsed' : 'expanded')
  } catch {
    /* ignore */
  }
}

function activateTabIndex(idx: number): void {
  if (idx === 0) {
    goHome()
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

function handleShortcut(action: string, index?: number): void {
  const total = 2 + state.tabs.length
  if (action === 'command-palette') {
    showCommand.value = !showCommand.value
    return
  }
  if (action === 'toggle-sidebar') {
    toggleSidebar()
    return
  }
  if (action === 'tab-next') {
    activateTabIndex((currentTabIndex() + 1) % total)
    return
  }
  if (action === 'tab-prev') {
    activateTabIndex((currentTabIndex() - 1 + total) % total)
    return
  }
  if (action === 'goto-index' && typeof index === 'number' && index >= 0 && index < total) {
    activateTabIndex(index)
    return
  }
  if (action === 'close-tab' && state.activeTab !== 'home') {
    const activeObj = state.tabs.find((t) => t.id === state.activeTab)
    if (activeObj?.tabType === 'terminal') return
    closeTab(state.activeTab)
  }
}

function onGlobalKeydown(e: KeyboardEvent): void {
  if (!e.ctrlKey || e.altKey || e.metaKey) return
  const key = e.key.toLowerCase()
  if (e.shiftKey && key === 'p') {
    e.preventDefault()
    handleShortcut('command-palette')
    return
  }
  if (e.shiftKey && key === 'b') {
    e.preventDefault()
    handleShortcut('toggle-sidebar')
    return
  }
  if (e.key === 'Tab') {
    e.preventDefault()
    handleShortcut(e.shiftKey ? 'tab-prev' : 'tab-next')
    return
  }
  if (!e.shiftKey && /^[1-9]$/.test(e.key)) {
    const idx = Number(e.key) - 1
    if (idx < 2 + state.tabs.length) {
      e.preventDefault()
      handleShortcut('goto-index', idx)
    }
    return
  }
  if (!e.shiftKey && key === 'w' && state.activeTab !== 'home') {
    const activeObj = state.tabs.find((t) => t.id === state.activeTab)
    if (activeObj?.tabType === 'terminal') return
    e.preventDefault()
    handleShortcut('close-tab')
  }
}

function dismissToast(id: number): void {
  const i = state.toasts.findIndex((t) => t.id === id)
  if (i >= 0) state.toasts.splice(i, 1)
}

onMounted(() => {
  window.addEventListener('keydown', onGlobalKeydown)
  offShortcut = window.api.onShortcut(({ action, index }) => handleShortcut(action, index))
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onGlobalKeydown)
  offShortcut?.()
})
</script>

<template>
  <div class="app-shell">
    <AppSidebar
      :collapsed="sidebarCollapsed"
      @toggle="toggleSidebar"
      @open-command="showCommand = true"
      @open-settings="showSettings = true"
      @add-vm="addingVm = true"
      @edit-vm="(vm) => (editingVm = vm)"
    />

    <div class="main-shell">
      <SessionTabs />

      <main class="content">
        <section v-show="state.activeTab === 'home'" class="home">
          <Overview v-if="state.view === 'overview'" />
          <BillingView v-else-if="state.view === 'billing'" />
          <VmDetail v-else-if="state.selectedVm" :key="`${state.selectedVm}:${state.targetRevision[state.selectedVm] ?? 0}`" :vm-id="state.selectedVm" />
        </section>
        <template v-for="t in state.tabs" :key="t.id">
          <TerminalTab v-if="t.tabType === 'terminal'" v-show="state.activeTab === t.id" :tab="t" :active="state.activeTab === t.id" />
          <BrowserTab v-else v-show="state.activeTab === t.id" :tab="t" :active="state.activeTab === t.id" />
        </template>
      </main>
    </div>

    <div class="toasts" role="status" aria-live="polite">
      <div v-for="t in state.toasts" :key="t.id" class="toast" :class="t.type">
        <Icon v-if="t.type === 'error'" name="alert" :size="15" style="color: var(--danger); margin-top: 2px" />
        <Icon v-else-if="t.type === 'ok'" name="check" :size="15" style="color: var(--ok); margin-top: 2px" />
        <Icon v-else name="info" :size="15" style="color: var(--brand); margin-top: 2px" />
        <span class="toast-msg">{{ t.text }}</span>
        <button v-if="t.type === 'error'" class="ghost toast-close" aria-label="关闭提示" @click="dismissToast(t.id)">
          <Icon name="x" :size="12" />
        </button>
      </div>
    </div>

    <CommandPalette
      v-if="showCommand"
      @close="showCommand = false"
      @toggle-sidebar="toggleSidebar"
      @open-settings="showSettings = true"
      @add-vm="addingVm = true"
    />
    <SettingsDialog v-if="showSettings" @close="showSettings = false" />
    <VmDialog v-if="addingVm" @close="addingVm = false" />
    <VmDialog v-if="editingVm" :vm="editingVm" @close="editingVm = null" />
    <ConfirmDialog />
  </div>
</template>

<style scoped>
.app-shell {
  display: flex;
  height: 100%;
  width: 100%;
  overflow: hidden;
  background: var(--surface-1);
}
.main-shell {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  height: 100%;
}
.content {
  flex: 1;
  min-height: 0;
  position: relative;
}
.home {
  height: 100%;
  overflow: auto;
}
.toasts {
  position: fixed;
  right: 18px;
  bottom: 18px;
  display: grid;
  gap: 8px;
  z-index: 200;
}
.toast {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 10px 14px;
  border-radius: var(--radius-lg);
  background: var(--surface-3);
  border: 1px solid var(--border2);
  box-shadow: var(--edge), var(--shadow-pop);
  max-width: 440px;
  font-size: var(--fs-base);
  color: var(--text-1);
}
.toast-msg {
  flex: 1;
  line-height: 1.45;
}
.toast-close {
  padding: 2px 4px;
  font-size: 11px;
  color: var(--text-2);
}
.toast-close:hover {
  color: var(--text-1);
}
.toast.error {
  border-color: var(--danger-border);
}
.toast.ok {
  border-color: var(--ok-border);
}
</style>
