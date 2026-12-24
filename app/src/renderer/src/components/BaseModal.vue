<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { askConfirm } from '../store'

const props = withDefaults(
  defineProps<{
    title?: string
    dirty?: boolean
    width?: string
    modalClass?: string
    closeOnMask?: boolean
  }>(),
  {
    dirty: false,
    closeOnMask: true
  }
)

const emit = defineEmits<{ close: [] }>()
const modalEl = ref<HTMLDivElement | null>(null)
const titleId = `modal-title-${Math.random().toString(16).slice(2, 8)}`
let prevFocus: HTMLElement | null = null

async function requestClose(): Promise<void> {
  if (props.dirty) {
    const ok = await askConfirm({
      title: '放弃未保存的更改？',
      message: '当前页面还有尚未保存的修改，直接关闭将丢失这些改动。',
      confirmText: '放弃更改',
      cancelText: '继续编辑',
      danger: true
    })
    if (!ok) return
  }
  emit('close')
}

function onMaskMouseDown(): void {
  if (props.closeOnMask) void requestClose()
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.stopPropagation()
    void requestClose()
    return
  }
  if (e.key === 'Tab' && modalEl.value) {
    const focusables = modalEl.value.querySelectorAll<HTMLElement>(
      'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
    )
    if (!focusables.length) return
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault()
      first.focus()
    }
  }
}

onMounted(() => {
  prevFocus = document.activeElement as HTMLElement | null
  window.addEventListener('keydown', onKeydown)
  const firstFocusable = modalEl.value?.querySelector<HTMLElement>(
    'input:not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled)'
  )
  firstFocusable?.focus()
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  prevFocus?.focus?.()
})
</script>

<template>
  <div class="modal-mask" @mousedown.self="onMaskMouseDown">
    <div
      ref="modalEl"
      class="modal"
      :class="modalClass"
      :style="width ? { width } : undefined"
      role="dialog"
      aria-modal="true"
      :aria-labelledby="title ? titleId : undefined"
    >
      <slot :title-id="titleId" :request-close="requestClose" />
    </div>
  </div>
</template>
