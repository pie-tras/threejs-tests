<script setup lang="ts">
import { onBeforeUnmount, onMounted, useTemplateRef } from 'vue'
import { OrbitRenderer } from './three-orbit'

const props = withDefaults(
  defineProps<{
    textureBaseUrl?: string
    maxPixelRatio?: number
  }>(),
  {
    textureBaseUrl: `${import.meta.env.BASE_URL}textures/`,
    maxPixelRatio: 2,
  },
)

const container = useTemplateRef<HTMLDivElement>('container')

// Deliberately a plain variable, not ref()/reactive(): Vue's deep proxies on three.js
// objects break identity checks and tank performance. Three state stays outside Vue.
let renderer: OrbitRenderer | null = null

onMounted(() => {
  if (!container.value) return
  renderer = new OrbitRenderer(container.value, {
    textureBaseUrl: props.textureBaseUrl,
    maxPixelRatio: props.maxPixelRatio,
  })
})

onBeforeUnmount(() => {
  renderer?.dispose()
  renderer = null
})
</script>

<template>
  <!-- Size this element from the parent; the canvas fills it and never affects layout. -->
  <div ref="container" class="orbit-render" />
</template>

<style scoped>
.orbit-render {
  position: relative;
  width: 100%;
  height: 100%;
  /* Allow shrinking inside flex/grid parents (default min-size is auto). */
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
</style>
