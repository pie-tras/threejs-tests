<script setup lang="ts">
import ImageView from '../three/vue/ImageView.vue'
import { useImageWorkspace } from './image-workspace'

defineProps<{ stats?: boolean }>()
const ws = useImageWorkspace()
</script>

<template>
  <div class="image-pane">
    <ImageView
      :image="ws.image.value"
      :image-stats="ws.stats.value"
      :stretch="ws.stretch.value"
      :stats="stats"
      @hover="ws.hover.value = $event"
      @error="ws.error.value = $event"
    />
    <p v-if="!ws.image.value" class="placeholder">
      {{ ws.loading.value ? 'Loading…' : 'Pick a sample or open an image from the sidebar.' }}
    </p>
  </div>
</template>

<style scoped>
.image-pane {
  position: relative;
  width: 100%;
  height: 100%;
}
.placeholder {
  position: absolute;
  inset: 0;
  margin: auto;
  height: 1.5em;
  text-align: center;
  color: #888;
  pointer-events: none;
}
</style>
