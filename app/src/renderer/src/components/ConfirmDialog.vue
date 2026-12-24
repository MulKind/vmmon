<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { confirmState, resolveConfirm } from '../store'
import Icon from './Icon.vue'

const confirmBtn = ref<HTMLButtonElement | null>(null)

function onKeydown(e: KeyboardEvent): void {
  if (!confirmState.open) return
  if (e.key === 'Escape') {
    e.stopImmediatePropagation()
    resolveConfirm(false)
  }
}

watch(
  () => confirmState.open,
  (isOpen) => {
    if (isOpen) {
      setTimeout(() => confirmBtn.value?.focus(), 0)
    }
  }
)

onMounted(() => window.addEventListener('keydown', onKeydown, true))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown, true))
</script>

<template>
  <div v-if="confirmState.open" class="modal-mask confirm-mask" @mousedown.self="resolveConfirm(false)">
    <div class="modal confirm-box" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title">
      <header id="confirm-title" class="confirm-head">
        <Icon v-if="confirmState.danger" name="alert" :size="18" style="color: var(--danger)" />
        <Icon v-else name="info" :size="18" style="color: var(--info)" />
        <span>{{ confirmState.title }}</span>
      </header>
      <div class="body">
        <p class="confirm-msg">{{ confirmState.message }}</p>
      </div>
      <footer>
        <button @click="resolveConfirm(false)">{{ confirmState.cancelText }}</button>
        <button
          ref="confirmBtn"
          :class="confirmState.danger ? 'danger' : 'primary'"
          @click="resolveConfirm(true)"
        >
          {{ confirmState.confirmText }}
        </button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.confirm-mask {
  z-index: 300;
}
.confirm-box {
  width: 420px;
}
.confirm-head {
  gap: 8px;
}
.confirm-msg {
  margin: 0;
  color: var(--text-2);
  line-height: 1.55;
  font-size: var(--fs-base);
}
</style>
