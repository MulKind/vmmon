<script setup lang="ts">
withDefaults(
  defineProps<{
    color: string
    label?: string
    pulse?: boolean
    size?: number
  }>(),
  {
    pulse: false,
    size: 8
  }
)
</script>

<template>
  <span class="sdot-wrap">
    <i
      class="dot"
      :class="{ pulse }"
      :style="{ background: color, color, width: size + 'px', height: size + 'px' }"
      aria-hidden="true"
    />
    <span v-if="label">{{ label }}</span>
  </span>
</template>

<style scoped>
.sdot-wrap {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}
</style>
